import { afterAll, describe, expect, test } from "bun:test";
import { type BuiltMcpCall, type ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { callMcpTool, describeMcpTool, discoverMcpTools, OutcomeUnknown } from "../src/index.ts";

/*
 * An MCP server that never answers one thing it is told or asked (a notification, a goodbye) holds nothing up: all of
 * connecting ends with one time, a goodbye with a short one of its own, and a Stop ends any of it at once. A 2025 server
 * written out here, on this machine.
 */

const never = () => new Promise<Response>(() => {});
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});
/** A server that never answers `held` (a method, or an HTTP one), and what it was asked. */
function serving(held: string) {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      if (req.method === "GET") return new Response(null, { status: 405 });
      if (req.method === "DELETE") {
        asked.push("DELETE");
        return held === "DELETE" ? never() : new Response(null, { status: 200 });
      }
      const body = (await req.json()) as { id?: number; method: string };
      asked.push(body.method);
      if (body.method === held) return never();
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } : body.method === "tools/list" ? { tools: [{ name: "post", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "done" }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result }, body.method === "initialize" ? { headers: { "mcp-session-id": "s1" } } : {});
    },
  });
  servers.push(server);
  return { asked, manifest: { id: "srv", label: "Server", origin: `http://127.0.0.1:${server.port}`, mcp: { path: "/mcp" }, tools: {} } as unknown as ConnectorManifest };
}
const vault = () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  return new Vault(store, identity);
};
const call = { kind: "mcp", remote: "post", args: {}, class: "outward", target: "mcp post" } as BuiltMcpCall;
/** How a job ended, and after how long; "still going" past 8 s. */
const ended = async (job: Promise<unknown>) => {
  const started = performance.now();
  const how = await Promise.race([
    job.then(
      (value) => value,
      (error: unknown) => error,
    ),
    Bun.sleep(8_000).then(() => "still going"),
  ]);
  return { how, ms: performance.now() - started };
};

// (Each test has a server of its own: their waits pass beside each other.)
describe.concurrent("an MCP server that never answers", () => {
  for (const held of ["initialize", "notifications/initialized"]) {
    test(`${held}: the call, a listing and a tool's definition each end with connecting's time, and nothing was asked of its tool`, async () => {
      await Promise.all(([(ctx: { vault: Vault; timeoutMs: number }, m: ConnectorManifest) => callMcpTool(ctx, m, call), (ctx: { vault: Vault; timeoutMs: number }, m: ConnectorManifest) => discoverMcpTools(ctx, m), (ctx: { vault: Vault; timeoutMs: number }, m: ConnectorManifest) => describeMcpTool(ctx, m, "post")]).map(async (job) => {
        const { asked, manifest } = serving(held);
        const { how, ms } = await ended(job({ vault: vault(), timeoutMs: 500 }, manifest));
        // (Not unknown: its tool was never asked.)
        expect([how !== "still going", (how as { ok?: boolean }).ok ?? how instanceof Error, how instanceof OutcomeUnknown, (how as { unknown?: string }).unknown]).toEqual([true, expect.anything(), false, undefined]);
        expect(ms).toBeLessThan(4_000);
        expect(asked).not.toContain("tools/call");
        expect(asked).not.toContain("tools/list");
      }));
    }, 40_000);

    test(`${held}: a Stop ends it at once`, async () => {
      const { asked, manifest } = serving(held);
      const stop = new AbortController();
      setTimeout(() => stop.abort(new Error("stopped")), 200);
      const { how, ms } = await ended(callMcpTool({ vault: vault(), signal: stop.signal }, manifest, call));
      expect([how instanceof Error || (how as { ok?: boolean }).ok === false, how instanceof OutcomeUnknown, (how as { unknown?: string }).unknown]).toEqual([true, false, undefined]);
      expect(ms).toBeLessThan(3_500);
      expect(asked).not.toContain("tools/call");
    }, 20_000);
  }

  test("nor is a fetch that takes no Stop waited on", async () => {
    const { manifest } = serving("nothing");
    const deaf = ((input: string | URL | Request, init?: RequestInit) => (String(init?.body ?? "").includes("notifications/initialized") ? never() : fetch(input, init))) as typeof fetch;
    const { how, ms } = await ended(callMcpTool({ vault: vault(), fetch: deaf, timeoutMs: 500 }, manifest, call));
    expect([how === "still going", (how as { unknown?: string }).unknown]).toEqual([false, undefined]);
    expect(ms).toBeLessThan(4_000);
    const goodbye = ((input: string | URL | Request, init?: RequestInit) => (init?.method === "DELETE" ? never() : fetch(input, init))) as typeof fetch;
    expect((await ended(callMcpTool({ vault: vault(), fetch: goodbye, timeoutMs: 2_000 }, manifest, call))).how).toMatchObject({ ok: true, body: "done" });
  }, 20_000);

  test("its goodbye: what it answered is had all the same, once the goodbye's short time is over", async () => {
    const { asked, manifest } = serving("DELETE");
    const { how, ms } = await ended(callMcpTool({ vault: vault() }, manifest, call));
    expect(how).toMatchObject({ ok: true, body: "done" });
    expect(ms).toBeLessThan(4_000);
    expect(asked).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/call", "DELETE"]);
  }, 20_000);

  test("one that answers is as it was", async () => {
    const { asked, manifest } = serving("nothing");
    expect((await ended(callMcpTool({ vault: vault(), timeoutMs: 2_000 }, manifest, call))).how).toMatchObject({ ok: true, body: "done" });
    expect(asked).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/call", "DELETE"]);
  });
});
