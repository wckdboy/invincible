import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { bodyFingerprint, ceilingThreads, clientIdentity, decodeInvite, fromB64u, newClientSecret, pairProof, REFERENCE_SINGLE, type RouteName, type RouteScope, routes, signRequest, type TeamGivenView, type TeamReplyEvent, type TeamTask, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import type { Measure } from "../src/compute/service.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { sseData } from "../src/inv/client.ts";
import { createMcpServer } from "../src/mcp.ts";
import { toolsFor } from "../src/tools.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * To talk to your agents and give them work, without fleet:admin (core's TEAM_SCOPE): what it opens (four routes), what
 * it doesn't (everything else that is fleet:admin's), that what is given with it is held to what your agent may commit on
 * its own, and that it is your word, given on this node and taken back here. A real node, a stand-in model.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "team-scope", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: true, vm: { kvm: false, tools: [] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true } };
const docker = fakeDocker();
const measure: Measure = async (reason, body, limit) => {
  const threads = ceilingThreads(body, limit);
  return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads }, memoryGbps: 9.5 };
};
const root = mkdtempSync(join(tmpdir(), "inv-team-scope-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => new Response(["The door ", "is blue, ", "as it was ", "last week."].map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
});
type As = { token: string } | { device: ReturnType<typeof clientIdentity> };
async function call(as: As, name: RouteName, input?: unknown): Promise<Response> {
  const route = routes[name];
  const body = route.method === "POST" ? JSON.stringify(input ?? {}) : undefined;
  const headers = "token" in as ? { authorization: `Bearer ${as.token}` } : await signRequest(as.device.id, as.device.sign, route.method, route.path, body === undefined ? new Uint8Array() : utf8(body), Date.now(), daemon.identity.id);
  return fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { ...headers, "content-type": "application/json" }, body });
}
const you = (): As => ({ token: home.adminToken() });
async function api<T = any>(name: RouteName, input?: unknown, as: As = you()): Promise<T> {
  const response = await call(as, name, input);
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${name}: ${response.status} ${body.error}`);
  return body;
}
async function pair(name: string, scopes: string[]) {
  const device = clientIdentity(newClientSecret());
  const invite = decodeInvite((await api<{ invite: string }>("createInvite", { kind: "client", scopes })).invite);
  const fields = { invite: invite.i, device: device.id, name, kind: "client" as const };
  expect((await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...fields, proof: pairProof(fromB64u(invite.s), fields) }) })).status).toBe(200);
  await api("approvePairing", { invite: invite.i, device: device.id });
  return { device };
}
let server: { device: ReturnType<typeof clientIdentity> };
let arm: As;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, docker: docker.runner, measure });
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  await api("setRoster", { role: "planner", models: ["stand-in/m"] });
  await api("saveAgent", { id: "ada", name: "Ada", role: "planner" });
  server = await pair("server", []);
  arm = { token: (await api<{ token: string }>("mintArm", { label: "threads", scopes: ["mind:read", "team"] })).token };
}, 30_000);
afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const OPENED: [RouteName, object][] = [["waits", {}], ["directAgent", { id: "ada" }], ["postTeamMessage", { room: "nowhere", text: "Hello." }], ["teamReplies", { room: "nowhere", message: "message-x" }], ["stopTeamReplies", { room: "nowhere", message: "message-x" }], ["giveTeamTask", { goal: "Fix the importer.", gates: ["true"] }], ["teamGiven", {}]];

/** What a route answers with: its status alone (a stream it opens is let go). */
async function status(as: As, name: RouteName, input: object): Promise<number> {
  const response = await call(as, name, input);
  await response.body?.cancel();
  return response.status;
}

test("without it, none of these is this device's; with it they are, and it says so of itself", async () => {
  for (const [name, input] of OPENED) expect([name, await status(server, name, input)]).toEqual([name, 403]);
  expect((await api<{ scopes: string[] }>("whoami", undefined, server)).scopes).toEqual([]);
  await api("allowTeam", { device: server.device.id, allow: true });
  for (const [name, input] of OPENED) expect([name, await status(server, name, input)]).not.toEqual([name, 403]);
  expect((await api<{ scopes: string[] }>("whoami", undefined, server)).scopes).toEqual(["team"]);
  expect((await api<{ devices: { id: string; team?: true; scopes: string[] }[] }>("fleet")).devices.find((d) => d.id === server.device.id)).toMatchObject({ team: true, scopes: [] });
});

test("an agent is talked to, its answer told as it writes it, and kept in the room as ever", async () => {
  const { room } = await api<{ room: { id: string } }>("directAgent", { id: "ada" }, server);
  const { message } = await api<{ message: { id: string } }>("postTeamMessage", { room: room.id, text: "What colour is the door?" }, server);
  const events: TeamReplyEvent[] = [];
  for await (const data of sseData((await call(server, "teamReplies", { room: room.id, message: message.id })).body!)) events.push(JSON.parse(data));
  expect(events[0]).toMatchObject({ type: "begins", agent: "ada", name: "Ada" });
  expect(events.filter((e) => e.type === "text").length).toBeGreaterThan(0);
  expect(events.slice(-2)).toMatchObject([{ type: "said", text: "The door is blue, as it was last week." }, { type: "done" }]);
  const view = await api<{ messages: { speaker: string; text: string }[] }>("teamRoom", { id: room.id }, server);
  expect(view.messages.map((m) => [m.speaker, m.text])).toEqual([["outside", "What colour is the door?"], ["ada", "The door is blue, as it was last week."]]);
});

describe("what it doesn't open", () => {
  test("every other route that is fleet:admin's, and every other scope's, is refused as before", async () => {
    const mine = new Set(OPENED.map(([name]) => name));
    for (const name of Object.keys(routes) as RouteName[]) {
      const { scope } = routes[name];
      if (scope === null || scope === "chat" || scope === "mind:read" || mine.has(name)) continue;
      expect([name, (await call(server, name, {})).status]).toEqual([name, 403]);
      if (scope !== "team") expect([name, (await call(arm, name, {})).status]).toEqual([name, 403]);
    }
  });

  test("it is yours to give: no device gives it itself, nor another, nor an invite or a scope change carry it", async () => {
    expect((await call(server, "allowTeam", { device: server.device.id, allow: true })).status).toBe(403);
    expect((await call(arm, "allowTeam", { device: server.device.id, allow: true })).status).toBe(403);
    const phone = await pair("phone", ["chat", "mind:read", "fleet:admin"]);
    expect((await call(phone, "allowTeam", { device: phone.device.id, allow: true })).status).toBe(403);
    expect((await call(you(), "createInvite", { kind: "client", scopes: ["chat", "team"] })).status).toBe(400);
    expect((await call(you(), "setDeviceScopes", { device: server.device.id, scopes: ["chat", "team"] })).status).toBe(400);
    expect((await call(phone, "allowTeam", { device: daemon.identity.id, allow: true })).status).toBe(404);
    expect((await call(you(), "allowTeam", { device: `c_${"x".repeat(87)}`, allow: true })).status).toBe(404);
    // fleet:admin holds it.
    expect((await api<{ room: { id: string } }>("directAgent", { id: "ada" }, phone)).room.id).toBeTruthy();
  });

  test("an agent you connected gives work with it, and speaks in no room, reads no reply and hears of nothing that waits", async () => {
    for (const [name, input] of OPENED.slice(0, 5)) expect([name, await status(arm, name, input)]).toEqual([name, 403]);
    expect(await api("teamGiven", {}, arm)).toEqual({ tasks: [] });
    await api("saveAgent", { id: "lin", name: "Lin", role: "planner" });
    const nobody = await call(arm, "giveTeamTask", { goal: "Look at the importer.", agent: "bob" });
    expect([nobody.status, ((await nobody.json()) as { error: string }).error]).toEqual([404, "no agent bob (there are: ada, lin)"]);
    const named = await api<{ task: TeamTask }>("giveTeamTask", { goal: "Look at the notes.", gates: ["true"], budgetUsd: 1, agent: "lin" }, arm);
    expect(named.task.assignee).toBe("lin");
    await api("controlTeam", { action: "stop", task: named.task.id });
    const { task } = await api<{ task: TeamTask }>("giveTeamTask", { goal: "Look at the importer.", gates: ["true"], budgetUsd: 1, agent: "ada" }, arm);
    expect(task).toMatchObject({ assignee: "ada", budgetUsd: 1 });
    const { entries } = await api<{ entries: { text: string }[] }>("teamTrail", { task: task.id });
    expect(entries.map((e) => e.text).join("\n")).toContain("Given from the agent threads, which may not spend for you, within its budget of $1");
    await api("controlTeam", { action: "stop", task: task.id });
    // It reads back what it gave, and nobody else's.
    const own = await api<{ tasks: TeamGivenView[] }>("teamGiven", {}, arm);
    expect(own.tasks.map((one) => [one.id, one.agent, one.verified, one.budgetUsd])).toEqual([[task.id, "Ada", false, 1], [named.task.id, "Lin", false, 1]]);
    // (Neither was let go on: it ended, and what this node says of how is the owner's to read.)
    for (const one of own.tasks) expect([["failed", "stopped"].includes(one.status), one.error, one.output]).toEqual([true, null, ""]);
    expect((await api<{ tasks: TeamGivenView[] }>("teamGiven", { task: named.task.id }, arm)).tasks.map((one) => one.id)).toEqual([named.task.id]);
    const its = new Set(own.tasks.map((one) => one.id));
    expect((await api<{ tasks: TeamGivenView[] }>("teamGiven", {}, server)).tasks.some((one) => its.has(one.id))).toBe(false);
    expect((await call(you(), "teamGiven", {})).status).toBe(403);
    await api("removeAgent", { id: "lin" });
  });

  test("the tools for it are an agent's that was given it, over MCP, and nobody else's", async () => {
    const offered = async (scopes: RouteScope[]): Promise<string[]> => {
      const mcp = createMcpServer({ base: `http://127.0.0.1:${port}`, token: "token" in arm ? arm.token : "", version: "test", scopes });
      const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
      await mcp.connect(serverSide);
      const client = new Client({ name: "team-scope", version: "1" });
      await client.connect(clientSide);
      const names = (await client.listTools()).tools.map((one) => one.name);
      if (names.includes("team_ask")) {
        const said = async (name: string, args: object) => ((await client.callTool({ name, arguments: args as Record<string, unknown> })).content as { text: string }[])[0]!.text;
        const gave = await said("team_ask", { goal: "Tidy the notes once more.", agent: "ada", budgetUsd: 1 });
        const id = /task (task-\S+),/.exec(gave)![1]!;
        expect(gave).toContain("Given to Ada");
        expect(await said("team_asked", {})).toContain(`${id} · Ada`);
        expect(await said("team_asked", { task: `task-${"x".repeat(12)}` })).toBe(`No task task-${"x".repeat(12)} was given from here.`);
        expect(await said("team_ask", { goal: "Spend it all.", budgetUsd: 50 })).toContain("budgetUsd");
        await api("controlTeam", { action: "stop", task: id });
      }
      await client.close();
      return names.filter((name) => name.startsWith("team_"));
    };
    expect(await offered(["mind:read", "team"])).toEqual(["team_ask", "team_asked"]);
    expect(await offered(["mind:read", "mind:write", "connect", "sandbox", "chat"])).toEqual([]);
    expect(toolsFor(["mind:read", "chat", "fleet:admin"]).some((one) => one.name === "team_ask" || one.name === "team_asked")).toBe(false);
  });

  test("what it gives is held to what your agent may commit on its own: its budget, and the day's", async () => {
    const over = await call(server, "giveTeamTask", { goal: "Rewrite everything.", gates: ["true"], budgetUsd: 50 });
    expect([over.status, (await over.json()) as object]).toEqual([400, { error: expect.stringContaining("more is yours to give") }]);
    const { task } = await api<{ task: TeamTask }>("giveTeamTask", { goal: "Look at the notes.", gates: ["true"] }, server);
    expect(task.budgetUsd).toBe(3);
    expect((await api<{ entries: { text: string }[] }>("teamTrail", { task: task.id })).entries.map((e) => e.text).join("\n")).toContain("Given from server, which may not spend for you");
    await api("controlTeam", { action: "stop", task: task.id });
    await api("teamOwnDaily", { usd: 1 });
    expect((await call(server, "giveTeamTask", { goal: "One more thing.", gates: ["true"], budgetUsd: 2 })).status).toBe(409);
    // Yours is yours to give, whatever the day's.
    const own = await api<{ task: TeamTask }>("giveTeamTask", { goal: "Mine to give.", gates: ["true"], budgetUsd: 20 });
    expect(own.task.budgetUsd).toBe(20);
    await api("controlTeam", { action: "stop", task: own.task.id });
  });

  test("your agent, answering a chat from there, is given nothing more by it", async () => {
    const whole = JSON.stringify((await api<{ devices: object[] }>("fleet")).devices);
    expect(whole).toContain("server");
    const asked = await call(server, "chat", { messages: [{ role: "user", content: "Hello." }] });
    for await (const _ of sseData(asked.body!));
    expect(asked.status).toBe(200);
  });
});

test("a device that stands where others are too is invited with what it may do and no more", async () => {
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "invite", ...args, "--origin", "https://keep.example.test", "--no-qr", "--no-wait"], { env: { INVINCIBLE_HOME: home.dir, INVINCIBLE_KEYSTORE: "file", HOME: root, NO_COLOR: "1", PATH: process.env.PATH ?? "" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  };
  const made = await run("--client", "--scopes", "chat, mind:read");
  expect([made.code, made.err]).toEqual([0, ""]);
  const invite = decodeInvite(made.out.match(/https:\S+/)![0]);
  const device = clientIdentity(newClientSecret());
  const fields = { invite: invite.i, device: device.id, name: "app's server", kind: "client" as const };
  expect((await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...fields, proof: pairProof(fromB64u(invite.s), fields) }) })).status).toBe(200);
  await api("approvePairing", { invite: invite.i, device: device.id });
  const held = (await api<{ devices: { id: string; scopes: string[]; team?: boolean }[] }>("fleet")).devices.find((one) => one.id === device.id)!;
  expect([[...held.scopes].sort(), held.team ?? false]).toEqual([["chat", "mind:read"], false]);

  // One others speak through is invited as that, and holds nothing else.
  const speaks = await run("--client", "--scopes", "team");
  expect([speaks.code, speaks.err]).toEqual([0, ""]);
  const its = decodeInvite(speaks.out.match(/https:\S+/)![0]);
  const other = clientIdentity(newClientSecret());
  const asked = { invite: its.i, device: other.id, name: "app's server", kind: "client" as const };
  expect((await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...asked, proof: pairProof(fromB64u(its.s), asked) }) })).status).toBe(200);
  expect((await api<{ pairings: { device: string; team?: true }[] }>("pairings")).pairings.find((one) => one.device === other.id)?.team).toBe(true);
  await api("approvePairing", { invite: its.i, device: other.id });
  expect((await api<{ devices: { id: string; scopes: string[]; team?: boolean }[] }>("fleet")).devices.find((one) => one.id === other.id)).toMatchObject({ scopes: [], team: true });

  // What an invite can't carry, or what it says of a machine, is said and nothing is made.
  for (const [args, why] of [
    [["--client", "--scopes", "chat,team"], "--scopes team alone"],
    [["--client", "--scopes", ","], "--scopes"],
    [["--client", "--scopes", "chat,everything"], "everything"],
    [["--scopes", "chat"], "--client"],
  ] as const) {
    const refused = await run(...args);
    expect([refused.code, refused.out]).toEqual([1, ""]);
    expect(refused.err).toContain(why);
  }
}, 30_000);

test("taken back, or the device revoked, it is gone, and it outlives a restart till then", async () => {
  await daemon.stop();
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, docker: docker.runner, measure });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(200);
  await api("allowTeam", { device: server.device.id, allow: false });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(403);
  await api("allowTeam", { device: server.device.id, allow: true });
  await api("revokeDevice", { device: server.device.id });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(401);
}, 30_000);
