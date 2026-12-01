import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientIdentity, decodeInvite, fromB64u, newClientSecret, pairProof, type RouteName, routes, signRequest, type TeamReplyEvent, type TeamTask, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { sseData } from "../src/inv/client.ts";
import { freePort } from "./ports.ts";

/*
 * To talk to your agents and give them work, without fleet:admin (core's TEAM_SCOPE): what it opens (four routes), what
 * it doesn't (everything else that is fleet:admin's), that what is given with it is held to what your agent may commit on
 * its own, and that it is your word, given on this node and taken back here. A real node, a stand-in model.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "team-scope", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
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
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  await api("setRoster", { role: "planner", models: ["stand-in/m"] });
  await api("saveAgent", { id: "ada", name: "Ada", role: "planner" });
  server = await pair("server", ["chat", "mind:read"]);
  arm = { token: (await api<{ token: string }>("mintArm", { label: "threads", scopes: ["mind:read", "team"] })).token };
}, 30_000);
afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const OPENED: [RouteName, object][] = [["directAgent", { id: "ada" }], ["postTeamMessage", { room: "nowhere", text: "Hello." }], ["teamReplies", { room: "nowhere", message: "message-x" }], ["stopTeamReplies", { room: "nowhere", message: "message-x" }], ["giveTeamTask", { goal: "Fix the importer.", gates: ["true"] }]];

test("without it, none of the four is this device's; with it they are, and it says so of itself", async () => {
  for (const [name, input] of OPENED) expect([name, (await call(server, name, input)).status]).toEqual([name, 403]);
  expect((await api<{ scopes: string[] }>("whoami", undefined, server)).scopes).toEqual(["chat", "mind:read"]);
  await api("allowTeam", { device: server.device.id, allow: true });
  for (const [name, input] of OPENED) expect([name, (await call(server, name, input)).status]).not.toEqual([name, 403]);
  expect((await api<{ scopes: string[] }>("whoami", undefined, server)).scopes).toEqual(["chat", "mind:read", "team"]);
  expect((await api<{ devices: { id: string; team?: true; scopes: string[] }[] }>("fleet")).devices.find((d) => d.id === server.device.id)).toMatchObject({ team: true, scopes: ["chat", "mind:read"] });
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
  expect(view.messages.map((m) => [m.speaker, m.text])).toEqual([["owner", "What colour is the door?"], ["ada", "The door is blue, as it was last week."]]);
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

  test("an agent you connected gives work with it, and speaks in no room and reads no reply", async () => {
    for (const [name, input] of OPENED.slice(0, 4)) expect([name, (await call(arm, name, input)).status]).toEqual([name, 403]);
    const { task } = await api<{ task: TeamTask }>("giveTeamTask", { goal: "Look at the importer.", gates: ["true"], budgetUsd: 1 }, arm);
    expect(task).toMatchObject({ assignee: "ada", budgetUsd: 1 });
    const { entries } = await api<{ entries: { text: string }[] }>("teamTrail", { task: task.id });
    expect(entries.map((e) => e.text).join("\n")).toContain("Given from the agent threads, which may not spend for you, within its budget of $1");
    await api("controlTeam", { action: "stop", task: task.id });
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

test("taken back, or the device revoked, it is gone, and it outlives a restart till then", async () => {
  await daemon.stop();
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(200);
  await api("allowTeam", { device: server.device.id, allow: false });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(403);
  await api("allowTeam", { device: server.device.id, allow: true });
  await api("revokeDevice", { device: server.device.id });
  expect((await call(server, "directAgent", { id: "ada" })).status).toBe(401);
}, 30_000);
