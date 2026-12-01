import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { HlcClock, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { type Caller, ConnectorService } from "../src/connectors.ts";
import { TurnToolCalls } from "../src/tool-calls.ts";

/*
 * A connected app's read of an MCP server is held for two minutes at most, however its server goes on with it (a task, its
 * progress): nobody is there to stop it, as you are in your chat. Your own, and your agents', are waited for as long as any.
 */

const app: Caller = { kind: "agent", by: `arm:app.ag_${"a".repeat(22)}` };
const primary: Caller = { kind: "agent", by: "primary" };
const heard: string[] = [];
/** A 2026 server whose task never ends, and one whose call says how it's going for ever. */
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const body = (await req.json()) as { id?: number; method: string; params?: { name?: string; _meta?: { progressToken?: number } } };
    heard.push(body.method);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const done = (result: object) => Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
    const task = { taskId: "t1", status: "working", createdAt: "2026-12-01T09:00:00Z", lastUpdatedAt: "2026-12-01T09:00:00Z", ttlMs: 60_000, pollIntervalMs: 10 };
    if (body.method === "server/discover") return done({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "board", version: "1.0.0" } }, ttlMs: 0, cacheScope: "private" });
    if (body.method === "tasks/get") return done(task);
    if (body.params?.name === "task") return Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "task", ...task } });
    // (It says how it's going, for ever.)
    let going: ReturnType<typeof setInterval> | undefined;
    const token = body.params?._meta?.progressToken;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => void (going = setInterval(() => c.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 1 } })}\n\n`)), 100)),
      cancel: () => clearInterval(going),
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  },
});
afterAll(() => server.stop(true));

function world() {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => Date.now()));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  const tool = (remote: string) => ({ remote, description: "Read it.", params: {}, class: "read", schema: "x".repeat(43) });
  store.emit(identity, "connector.set", { id: "board", manifest: { id: "board", label: "Board", origin: `http://127.0.0.1:${server.port}`, mcp: { path: "/mcp" }, tools: { task: tool("task"), long: tool("long") } } });
  return new ConnectorService({ store, vault: new Vault(store, identity), identity, local: new Database(":memory:"), ledger: () => {}, log: () => {}, appReadMs: 1_500 });
}

// (Each in a node of its own: their waits pass beside each other.)
describe.concurrent("a connected app's read", () => {
  for (const tool of ["task", "long"])
    test(`of one that goes on for ever (${tool}) ends at its time; an agent's of your own isn't held to it`, async () => {
      const connectors = world();
      const began = performance.now();
      const turn = new TurnToolCalls();
      const yours = turn.run("c", () => connectors.call({ connector: "board", tool }, primary)).then(() => "ended");
      const longer = Bun.sleep(3_500).then(() => "goes on");
      const said = await connectors.call({ connector: "board", tool }, app);
      expect([said.status, (said as { result?: { ok: boolean } }).result?.ok, performance.now() - began < 8_000]).toEqual(["done", false, true]);
      expect(await Promise.race([yours, longer])).toBe("goes on");
      // (You may stop yours, in its turn.)
      expect([turn.cancel("c"), await yours]).toEqual([true, "ended"]);
    }, 20_000);
});
