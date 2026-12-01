import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConversationView, type RouteName, routes, signRequest, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../../src/capabilities.ts";
import { type Daemon, startDaemon } from "../../src/daemon.ts";
import { Home } from "../../src/home.ts";
import { CliHome } from "../../src/inv/config.ts";
import { freePort } from "../ports.ts";

/*
 * inv acp, end to end: the real command as an app starts it, paired with a throwaway node as a device that may not answer
 * approvals, over a stand-in model and a stand-in service. Its sessions are the node's conversations, across restarts of
 * the app; and what it asks waits in Needs you, whatever the app would answer by itself.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "acp-front", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "inv-acp-"));
const home = new Home(join(root, "node"));
const port = freePort();
const MAIN = join(import.meta.dir, "../../src/inv/main.ts");
const posts: unknown[] = [];
let daemon: Daemon;

// The model: it posts when asked to (a connector's outward call), says what it was last asked otherwise, in two pieces.
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const { messages } = (await request.json()) as { messages: { role: string; content: unknown }[] };
    const asked = messages.findLast((one) => one.role === "user");
    const words = typeof asked?.content === "string" ? asked.content : JSON.stringify(asked?.content ?? "");
    const deltas = words.includes("POST IT") && messages.at(-1)?.role !== "tool" ? [{ tool_calls: [{ index: 0, id: "call_post", function: { name: "connector_call", arguments: JSON.stringify({ connector: "forge", tool: "post", args: { text: "0.4 is out" }, why: "You asked." }) } }] }] : [{ content: "You said: " }, { content: words.trim().split("\n").at(-1)!.slice(0, 80) }];
    return new Response(`${deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});
const service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => (posts.push(await request.json().catch(() => null)), Response.json({ ok: true })) });

async function api<T = any>(name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${name}: ${response.status} ${body.error}`);
  return body;
}
async function until(condition: () => unknown): Promise<void> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error("not in time");
}
const env = (name: string) => ({ INVINCIBLE_CLI_HOME: join(root, name), INVINCIBLE_HOME: join(root, "no-node-here"), INVINCIBLE_KEYSTORE: "file", HOME: root, NO_COLOR: "1", PATH: process.env.PATH ?? "" });

/** A device paired as its owner pairs one, with these scopes. */
async function pair(name: string, scopes: string[], team = false) {
  const { invite } = await api<{ invite: string }>("createInvite", { kind: "client", scopes, ...(team ? { team } : {}) });
  const proc = Bun.spawn([process.execPath, MAIN, "pair", invite, "--name", name, "--json"], { env: env(name), stdout: "pipe", stderr: "pipe" });
  let pending: { invite: string; device: string } | undefined;
  await until(async () => (pending = (await api<{ pairings: { invite: string; device: string; name: string }[] }>("pairings")).pairings.find((one) => one.name === name)) !== undefined);
  await api("approvePairing", { invite: pending!.invite, device: pending!.device });
  expect(await proc.exited).toBe(0);
}

/** inv acp, as an app starts it and speaks to it. */
function acp(name: string, capabilities: object = {}) {
  const proc = Bun.spawn([process.execPath, MAIN, "acp"], { env: env(name), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const out: any[] = [];
  const reading = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        out.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    }
  })();
  let next = 0;
  const write = (message: object) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    proc.stdin.flush();
  };
  const ask = async (method: string, params: object = {}): Promise<any> => {
    const id = ++next;
    write({ id, method, params });
    await until(() => out.some((one) => one.id === id && one.method === undefined));
    return out.find((one) => one.id === id && one.method === undefined);
  };
  const said = () => out.filter((one) => one.params?.update?.sessionUpdate === "agent_message_chunk").map((one) => one.params.update.content.text).join("");
  const start = () => ask("initialize", { protocolVersion: 1, clientCapabilities: capabilities });
  const end = async () => {
    proc.stdin.end();
    const code = await proc.exited;
    await reading;
    return code;
  };
  return { out, write, ask, said, start, end, prompt: (sessionId: string, text: string) => ask("session/prompt", { sessionId, prompt: [{ type: "text", text }] }) };
}

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  await api("setRoster", { role: "planner", models: ["stand-in/m"] });
  await api("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${service.port}`, auth: { secret: "forge", scheme: "bearer" }, tools: { post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } } } });
  await api("setSecret", { name: "forge", value: "fake-forge-token-for-acp-tests", connector: "forge" });
  // The app's own device: what a sign-in is given, and nothing that answers for its owner.
  await pair("desk", ["chat", "mind:read", "mind:write", "connect"]);
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  service.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("a session is a conversation on the node, the same one after the app has started again, and in any other of yours", async () => {
  const first = acp("desk");
  expect((await first.start()).result.agentCapabilities).toMatchObject({ loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, list: {} } });
  const { sessionId } = (await first.ask("session/new", { cwd: root, mcpServers: [] })).result;
  expect((await first.prompt(sessionId, "Remember the blue door.")).result).toEqual({ stopReason: "end_turn" });
  expect(first.said()).toBe("You said: Remember the blue door.");
  expect(await first.end()).toBe(0);

  const second = acp("desk");
  await second.start();
  expect((await second.ask("session/resume", { sessionId, cwd: root, mcpServers: [] })).error).toBeUndefined();
  expect((await second.prompt(sessionId, "Which door?")).result).toEqual({ stopReason: "end_turn" });
  expect((await second.ask("session/list", { cwd: root })).result.sessions.map((one: { sessionId: string }) => one.sessionId)).toEqual([sessionId]);
  expect(await second.end()).toBe(0);

  const kept = (await api<{ conversation: ConversationView }>("conversation", { id: sessionId })).conversation;
  expect(kept.messages.map((one) => one.content)).toEqual(["Remember the blue door.", "You said: Remember the blue door.", "Which door?", "You said: Which door?"]);

  // Deleted on the node, it is gone: the app can't take it up, or begin it over.
  await api("deleteConversation", { id: sessionId });
  const third = acp("desk");
  await third.start();
  expect((await third.ask("session/resume", { sessionId, cwd: root, mcpServers: [] })).error.message).toBe("no such conversation");
  await third.end();
}, 30_000);

test("a picture and a text file go with the message, kept on the node as any of yours", async () => {
  const app = acp("desk");
  await app.start();
  const { sessionId } = (await app.ask("session/new", { cwd: root, mcpServers: [] })).result;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const prompt = [{ type: "text", text: "What are these?" }, { type: "image", mimeType: "image/png", data: png, uri: "file:///cat.png" }, { type: "resource", resource: { uri: "file:///notes.md", mimeType: "text/plain", blob: btoa("The door is blue.\n") } }];
  expect((await app.ask("session/prompt", { sessionId, prompt })).result).toEqual({ stopReason: "end_turn" });
  const { messages } = (await api<{ conversation: ConversationView }>("conversation", { id: sessionId })).conversation;
  expect(messages[0]).toMatchObject({ content: "What are these?", attachments: [{ name: "cat.png", type: "image/png" }, { name: "notes.md", type: "text/plain" }] });
  expect(await app.end()).toBe(0);
}, 30_000);

test("what it asks is shown whole and waits in Needs you: nothing is asked of the app, and its device may not answer", async () => {
  const app = acp("desk");
  await app.start();
  const { sessionId } = (await app.ask("session/new", { cwd: root, mcpServers: [] })).result;
  expect((await app.prompt(sessionId, "POST IT.")).result).toEqual({ stopReason: "end_turn" });
  const shown = app.out.find((one) => one.params?.update?.toolCallId?.startsWith("ask-"))!.params.update;
  const id = (shown.toolCallId as string).slice(4);
  expect(shown.content[0].content.text).toContain("text: 0.4 is out");
  expect(app.out.some((one) => one.method === "session/request_permission")).toBe(false);
  expect(await app.end()).toBe(0);

  // Its device asks for a yes as itself: the node has none for it.
  const cli = CliHome.resolve(env("desk"));
  const key = await cli.key(cli.pairing()!);
  const body = JSON.stringify({ id, approve: true });
  const said = await fetch(`http://127.0.0.1:${port}${routes.decideAction.path}`, { method: "POST", headers: { ...(await signRequest(key.id, key.sign, "POST", routes.decideAction.path, utf8(body), Date.now(), daemon.identity.id)), "content-type": "application/json" }, body });
  expect(said.status).toBe(403);
  expect((await api<{ actions: { id: string; state: string }[] }>("actions")).actions.find((one) => one.id === id)!.state).toBe("waiting");
  expect(posts).toHaveLength(0);
}, 60_000);

test("an agent of yours answers a thread of its own: its conversation through this device, apart from yours, taken up again after the app has", async () => {
  await api("saveAgent", { id: "ada", name: "Ada", instructions: "Keeps the importer.", role: "planner" });
  const before = acp("desk");
  await before.start();
  expect((await before.ask("session/new", { cwd: root, mcpServers: [] })).result.configOptions[0].options).toHaveLength(1);
  expect(await before.end()).toBe(0);

  // A device others speak through: it holds nothing else.
  await pair("server", [], true);
  const device = CliHome.resolve(env("server")).pairing()!.device;
  const listed = Bun.spawn([process.execPath, MAIN, "who", "--json"], { env: env("server"), stdout: "pipe" });
  expect(JSON.parse(await new Response(listed.stdout).text()).who.map((one: { id: string }) => one.id)).toEqual(["primary", "ada"]);
  const app = acp("server");
  await app.start();
  const { sessionId } = (await app.ask("session/new", { cwd: root, mcpServers: [] })).result;
  expect((await app.ask("session/set_config_option", { sessionId, configId: "who", value: "ada" })).result.configOptions[0].currentValue).toBe("ada");
  expect((await app.prompt(sessionId, "The importer?")).result).toEqual({ stopReason: "end_turn" });
  expect(app.said().length).toBeGreaterThan(0);
  expect(await app.end()).toBe(0);

  const again = acp("server");
  await again.start();
  expect((await again.ask("session/resume", { sessionId, cwd: root, mcpServers: [] })).error).toBeUndefined();
  expect((await again.ask("session/set_config_option", { sessionId, configId: "who", value: "ada" })).error).toBeUndefined();
  expect((await again.prompt(sessionId, "And the notes?")).result).toEqual({ stopReason: "end_turn" });
  expect(await again.end()).toBe(0);
  const rooms = (await api<{ rooms: { id: string; name: string; outside?: { id: string } }[] }>("team")).rooms;
  expect(rooms.map((room) => [room.name, room.outside?.id])).toEqual([["Ada, through server", device]]);
  const view = await api<{ messages: { speaker: string; text: string }[] }>("teamRoom", { id: rooms[0]!.id });
  expect(view.messages.map((m) => m.speaker)).toEqual(["outside", "ada", "outside", "ada"]);
  expect(view.messages[1]!.text).toBe(app.said());
}, 30_000);
