import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type ActionView, type ChatStreamEvent, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { currentToolCall, TurnToolCalls } from "../src/tool-calls.ts";
import { freePort } from "./ports.ts";

/*
 * A long MCP call in your chat, end to end: a real daemon, a stand-in model that calls the tool, and a real MCP server
 * (the 1.32 SDK's, keeping its sessions) whose tool says how far it's got. How it's going comes into the turn's stream
 * as it's said, before its result; and one call stopped alone ends with its answer saying so, the turn going on.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "long-calls-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "invincible-mcp-long-calls-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;

/* The stand-in model: each request gets the next reply; what it was sent is kept. */
const bodies: any[] = [];
let script: ((body: any) => Response)[] = [];
const frame = (chunk: object) => `data: ${JSON.stringify(chunk)}\n\n`;
const sse = (...chunks: object[]) => () => new Response(chunks.map(frame).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const say = (text: string) => sse({ choices: [{ delta: { content: text } }] });
const callTool = (id: string, tool: string) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: "connector_call", arguments: JSON.stringify({ connector: "builder", tool, args: {} }) } }] } }] });
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: async (req) => (bodies.push(await req.json()), (script.shift() ?? say("OK."))(bodies.at(-1))) });

/* The MCP server: `build` says how far it's got, four times, each when the test lets it; `forever` ends when it's stopped. */
let step: () => void = () => {};
/** Which step `build` waits at now, and whether `forever` has begun: what the tests wait on, never a time. */
let waitingAt = 0;
let begun = false;
let stopped = false;
let publishing: { started: boolean; aborted: boolean; finish: () => void } = { started: false, aborted: false, finish: () => {} };
const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
function builder(): McpServer {
  const server = new McpServer({ name: "builder", version: "1.0.0" });
  server.registerTool("build", { description: "Builds, saying how far it's got.", annotations: { readOnlyHint: true } }, async (extra) => {
    for (let n = 1; n <= 4; n++) {
      await new Promise<void>((done) => ((step = done), (waitingAt = n)));
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken: extra._meta!.progressToken!, progress: n, total: 4, message: `Compiling part ${n}` } });
    }
    return { content: [{ type: "text", text: "built in 4 parts" }] };
  });
  server.registerTool("forever", { description: "Never ends by itself.", annotations: { readOnlyHint: true } }, async (extra) => {
    await new Promise<void>((done) => (extra.signal.addEventListener("abort", () => ((stopped = true), done())), (begun = true)));
    return { content: [{ type: "text", text: "stopped" }] };
  });
  server.registerTool("publish", { description: "Publishes the build (others see it)." }, async (extra) => {
    publishing.started = true;
    extra.signal.addEventListener("abort", () => (publishing.aborted = true));
    await new Promise<void>((done) => (publishing.finish = done));
    return { content: [{ type: "text", text: "published" }] };
  });
  return server;
}
const upstream = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const id = req.headers.get("mcp-session-id");
    let transport = id ? sessions.get(id) : undefined;
    if (!transport) {
      const made: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), onsessioninitialized: (sid) => void sessions.set(sid, made) });
      transport = made;
      await builder().connect(transport);
    }
    return transport.handleRequest(req);
  },
});

const admin = (name: RouteName, input?: unknown) => {
  const route = routes[name];
  return fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
};
const json = async <T = any>(response: Promise<Response>): Promise<T> => {
  const r = await response;
  const body = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(`${r.status} ${body.error ?? ""}`);
  return body;
};
async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await Bun.sleep(10);
  if (!check()) throw new Error("not in time");
}

/** A chat turn, its events read as they come. */
async function ask(content: string) {
  const response = await admin("chat", { messages: [{ role: "user", content }] });
  if (!response.ok) throw new Error(`chat: ${response.status}`);
  const events: ChatStreamEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const done = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        for (const line of buffer.slice(0, cut).split("\n")) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)) as ChatStreamEvent);
        buffer = buffer.slice(cut + 2);
      }
    }
  })();
  return { events, done };
}

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  await json(admin("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` }));
  await json(admin("setRoster", { role: "planner", models: ["stand-in/m"] }));
  await json(admin("setConnector", { id: "builder", mcp: { url: `http://127.0.0.1:${upstream.port}/mcp`, label: "Builder" } }));
});

afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("a long MCP call in your chat", () => {
  test("how it's going comes into the turn as it's said, before its result", async () => {
    script = [callTool("c1", "build"), say("It's built.")];
    const turn = await ask("Build it");
    for (let n = 1; n <= 4; n++) {
      await until(() => waitingAt === n);
      step();
      await until(() => turn.events.some((e) => e.type === "tool_progress" && e.done === n));
    }
    await turn.done;
    const progress = turn.events.filter((e): e is Extract<ChatStreamEvent, { type: "tool_progress" }> => e.type === "tool_progress");
    // (First that it can be stopped, saying nothing yet of how it's going.)
    expect(progress[0]).toEqual({ type: "tool_progress", id: "c1", done: null, total: null, message: null });
    expect(progress.slice(1).map((p) => [p.id, p.done, p.total, p.message])).toEqual([1, 2, 3, 4].map((n) => ["c1", n, 4, `Compiling part ${n}`]));
    const order = turn.events.map((e) => e.type);
    expect(order.lastIndexOf("tool_progress")).toBeLessThan(order.indexOf("tool_result"));
    expect(JSON.stringify(bodies.at(-1))).toContain("built in 4 parts");
  }, 60_000);

  test("one call stopped alone: its server hears it, its answer says so, and the turn goes on", async () => {
    script = [callTool("c2", "forever"), say("You stopped it.")];
    const turn = await ask("Run it until I say");
    await until(() => begun);
    const id = (turn.events.find((e) => e.type === "turn") as Extract<ChatStreamEvent, { type: "turn" }>).id;
    expect(await json(admin("cancelToolCall", { turn: id, call: "c2" }))).toEqual({ cancelled: true });
    await turn.done;
    expect(turn.events.some((e) => e.type === "tool_result" && e.id === "c2")).toBe(true);
    expect(turn.events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("You stopped it.");
    expect(JSON.stringify(bodies.at(-1))).toContain("Stopped by you before Builder answered.");
    await until(() => stopped);
    // (Once it has ended, there's nothing to stop.)
    expect(await json(admin("cancelToolCall", { turn: id, call: "c2" }))).toEqual({ cancelled: false });
  }, 60_000);

  test("your stop of the whole turn stops it too; the turn's time running out, or the node's own stop, leaves it to finish", async () => {
    stopped = begun = false;
    script = [callTool("c3", "forever"), say("never said")];
    const turn = await ask("Run it until I stop you");
    await until(() => begun);
    const id = (turn.events.find((e) => e.type === "turn") as Extract<ChatStreamEvent, { type: "turn" }>).id;
    await json(admin("stopTurn", { turn: id }));
    await until(() => stopped);
    await turn.done;
    const calls = new TurnToolCalls();
    let aborted = false;
    const spec = { calls, controller: new AbortController() };
    const running = calls.run("x", async () => (currentToolCall()!.stop().addEventListener("abort", () => (aborted = true)), await Bun.sleep(150), "finished"));
    spec.controller.abort();
    expect([await running, aborted]).toEqual(["finished", false]);
  }, 60_000);

  test("a call sent under your standing order is sent once and left to finish: neither its stop nor the turn's reaches it", async () => {
    await json(admin("setOrder", { connector: "builder", tool: "publish", args: {}, label: "Publish builds" }));
    script = [callTool("c4", "publish"), say("Published.")];
    const turn = await ask("Publish it");
    await until(() => publishing.started);
    const id = (turn.events.find((e) => e.type === "turn") as Extract<ChatStreamEvent, { type: "turn" }>).id;
    expect(await json(admin("cancelToolCall", { turn: id, call: "c4" }))).toEqual({ cancelled: false });
    await json(admin("stopTurn", { turn: id }));
    await Bun.sleep(400);
    expect(publishing.aborted).toBe(false);
    publishing.finish();
    await turn.done;
    const done = async () => (await json<{ actions: ActionView[] }>(admin("actions"))).actions.find((a) => a.connector === "builder");
    const end = Date.now() + 8000;
    while (Date.now() < end && (await done())?.state !== "done") await Bun.sleep(25);
    expect(await done()).toMatchObject({ state: "done", receipt: expect.stringContaining("published") });
  }, 60_000);
});
