import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer as McpServer2025 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { type BuiltMcpCall, type ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { z } from "zod";
import { callMcpTool, forgetShapes } from "../src/mcp-connectors.ts";
import { checkShape } from "../src/mcp-shape.ts";

/*
 * A tool's structured answer (structuredContent), held to the shape its tool declares (outputSchema): one that has it is
 * carried beside the body, one that doesn't makes the call not ok and says so, one whose tool declares none is carried
 * unchecked. Each is cleaned of the key. The SDKs' own servers of 2025-11-25 and 2026-07-28, and a 2026 server written
 * out here that answers what its tool doesn't declare (the SDKs' servers won't send one); nothing leaves this machine.
 */

const KEY = "tracker_structured_test_key_FAKE_0123456789";
const shape = { issues: z.number().int(), open: z.number().int() };

function offer(server: { registerTool: (...args: never[]) => unknown }, wrap: (s: typeof shape) => unknown): void {
  const reg = server as unknown as { registerTool(name: string, meta: Record<string, unknown>, run: () => unknown): void };
  reg.registerTool("count", { description: "Counts issues.", outputSchema: wrap(shape) }, async () => ({ content: [{ type: "text", text: '{"issues":3,"open":2}' }], structuredContent: { issues: 3, open: 2 } }));
  reg.registerTool("whoami", { description: "Says who calls, as data (a careless server).", outputSchema: wrap({ issues: z.number().int(), open: z.number().int() }) }, async () => ({ content: [{ type: "text", text: "data" }], structuredContent: { issues: 1, open: 1, caller: `Bearer ${KEY}` } }));
  reg.registerTool("loose", { description: "Answers with data it declares no shape for." }, async () => ({ content: [{ type: "text", text: "a list" }], structuredContent: { items: [1, 2, 3] } }));
}

/** The written-out 2026 server: `count` declares {issues: integer, open: integer} and answers issues as words. */
const listed: string[] = [];
function written(body: { id?: number; method: string; params?: Record<string, unknown> }): Record<string, unknown> | null {
  if (body.id === undefined) return null;
  const done = (result: Record<string, unknown>) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
  if (body.method === "server/discover") return done({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "bad", version: "1.0.0" } }, ttlMs: 0, cacheScope: "private" });
  if (body.method === "tools/list") {
    listed.push("tools/list");
    return done({ tools: [{ name: "count", description: "Counts issues.", inputSchema: { type: "object" }, outputSchema: { type: "object", properties: { issues: { type: "integer" }, open: { type: "integer" } }, required: ["issues", "open"] } }], ttlMs: 0, cacheScope: "private" });
  }
  if (body.method === "tools/call") return done({ content: [{ type: "text", text: "three issues" }], structuredContent: { issues: "three", open: 2 } });
  return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no such method" } };
}

let upstream: ReturnType<typeof Bun.serve>;
const modern = createMcpHandler(
  () => {
    const server = new McpServer({ name: "tracker", version: "2.0.0" });
    offer(server as never, (s) => z.object(s));
    return server;
  },
  { legacy: "reject" },
);

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) return new Response("unauthorized", { status: 401 });
      const path = new URL(req.url).pathname;
      if (path === "/new") return modern.fetch(req);
      if (path === "/bad") {
        const answer = written((await req.json()) as { id?: number; method: string });
        return answer ? Response.json(answer) : new Response(null, { status: 202 });
      }
      const server = new McpServer2025({ name: "tracker", version: "1.0.0" });
      offer(server as never, (s) => s);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

/** A vault holding the key for connector `id` alone (a key is that connector's, pinned to its origin). */
const vault = (id: string) => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const v = new Vault(store, identity);
  v.set("tracker", KEY, { origin: `http://127.0.0.1:${upstream.port}`, provider: id });
  return v;
};
const manifest = (path: string, id = "tracker") => ({ id, label: "Tracker", origin: `http://127.0.0.1:${upstream.port}`, auth: { secret: "tracker", scheme: "bearer" }, mcp: { path }, tools: {} }) as unknown as ConnectorManifest;
const call = (remote: string): BuiltMcpCall => ({ kind: "mcp", remote, args: {}, class: "read", target: `mcp ${remote}` }) as BuiltMcpCall;

for (const [path, version] of [["/mid", "2025-11-25"], ["/new", "2026-07-28"]] as const) {
  describe(`a structured answer on ${version}`, () => {
    test("one with its declared shape is carried beside the body, as valid", async () => {
      const result = await callMcpTool({ vault: vault(`t${version.slice(0, 4)}`) }, manifest(path, `t${version.slice(0, 4)}`), call("count"));
      expect(result).toMatchObject({ ok: true, body: '{"issues":3,"open":2}', structured: { shape: "valid", value: { issues: 3, open: 2 } } });
    });

    test("one whose tool declares no shape is carried unchecked, and said so", async () => {
      const result = await callMcpTool({ vault: vault(`l${version.slice(0, 4)}`) }, manifest(path, `l${version.slice(0, 4)}`), call("loose"));
      expect(result).toMatchObject({ ok: true, structured: { shape: "unchecked", value: { items: [1, 2, 3] }, problem: "its tool declares no shape for it" } });
    });
  });
}

describe("a structured answer that isn't what its tool declares", () => {
  test("the call isn't ok and says so first; the shape is asked of the server once, then kept a while", async () => {
    listed.length = 0;
    const result = await callMcpTool({ vault: vault("bad") }, manifest("/bad", "bad"), call("count"));
    expect(result.ok).toBe(false);
    expect(result.structured).toMatchObject({ shape: "invalid", value: { issues: "three", open: 2 } });
    expect(result.structured?.problem).toMatch(/issues/);
    expect(result.body).toMatch(/^\[Tracker's structured answer doesn't have the shape its tool declares \(.*issues.*\): don't rely on it\]\nthree issues$/s);
    await callMcpTool({ vault: vault("bad") }, manifest("/bad", "bad"), call("count"));
    expect(listed).toEqual(["tools/list"]);
    // (Refreshed, it is asked again.)
    forgetShapes("bad");
    await callMcpTool({ vault: vault("bad") }, manifest("/bad", "bad"), call("count"));
    expect(listed).toEqual(["tools/list", "tools/list"]);
  });

  test("one of a call that changes something never makes it not ok: the server did it, and what is wrong is what it said of it", async () => {
    const result = await callMcpTool({ vault: vault("bad") }, manifest("/bad", "bad"), { ...call("count"), class: "outward" } as BuiltMcpCall);
    expect(result).toMatchObject({ ok: true, structured: { shape: "invalid", value: { issues: "three", open: 2 } } });
    expect(result.body).toMatch(/^\[Tracker's structured answer doesn't have the shape its tool declares \(.*issues.*\): don't rely on it\]\nthree issues$/s);
  });

  test("what it carries is cleaned of the key", async () => {
    const result = await callMcpTool({ vault: vault("careless") }, manifest("/mid", "careless"), call("whoami"));
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(result.structured?.value).toMatchObject({ caller: "Bearer [redacted]" });
  });
});

describe("a schema made to take for ever", () => {
  /** References that double at each level: 1.5 KB that asks for 2^40 checks (of what passes: nothing is kept of them, and it takes no memory). */
  const doubling = () => {
    const defs: Record<string, unknown> = { d0: { type: "integer" } };
    for (let i = 1; i <= 40; i++) defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
    return { $defs: defs, $ref: "#/$defs/d40" };
  };

  /** A check while the node's own thread counts its beats: what it said, how long it took, and the beats meanwhile. */
  async function beside(schema: unknown, value: unknown) {
    let beats = 0;
    const beat = setInterval(() => beats++, 20);
    const started = performance.now();
    const said = await checkShape(schema, value);
    clearInterval(beat);
    return { said, ms: performance.now() - started, beats };
  }

  test("is stopped at its second, said to be unchecked, and never holds the node's own thread", async () => {
    const { said, ms, beats } = await beside(doubling(), 5);
    expect(said).toEqual({ shape: "unchecked", problem: "checking it took longer than 1 s" });
    expect(ms).toBeGreaterThan(900);
    expect(beats).toBeGreaterThan(5);
  }, 60_000);

  test("a pattern that backtracks is never valid by it: stopped, or given up on by the engine, the thread its own meanwhile", async () => {
    const { said, beats } = await beside({ type: "string", pattern: "^(a+)+$" }, `${"a".repeat(48)}!`);
    expect(said.shape).not.toBe("valid");
    expect(beats).toBeGreaterThan(5);
  }, 60_000);

  test("one that can't be read (no such dialect, a reference to nothing, one on the network) is unchecked, nothing fetched", async () => {
    let fetched = 0;
    const network = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (fetched++, Response.json({ type: "number" })) });
    for (const schema of [{ $schema: "https://example.test/no-such-dialect" }, { $ref: "#/$defs/nothing" }, { $ref: `http://127.0.0.1:${network.port}/schema.json` }]) expect((await checkShape(schema, 5)).shape).toBe("unchecked");
    network.stop(true);
    expect(fetched).toBe(0);
    expect(await checkShape({ type: "integer" }, 5)).toEqual({ shape: "valid" });
    expect((await checkShape({ type: "integer" }, "5")).shape).toBe("invalid");
  }, 60_000);
});
