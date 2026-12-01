import { afterAll, describe, expect, test } from "bun:test";
import type { BuiltMcpCall, ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, discoverMcpTools, listMcpResources } from "../src/index.ts";
import { writeKeep } from "../src/oauth.ts";

/*
 * A server (or its sign-in) that never answers one thing holds nothing up: your Stop, and the time a call has, end it
 * wherever it stands (signing in, asking what it speaks, beginning, the notice after it, the call, its task, its goodbye),
 * in either era. Servers on this machine; nothing leaves it. Test keys are fakes.
 */

const never = () => new Promise<Response>(() => {});
const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});
let nth = 0;
/** A server of one era that never answers `held`, at which it signs in too; what it was asked ("!": after the Stop). */
function serving(era: "2026" | "2025", held: string) {
  const asked: string[] = [];
  /** What it was asked and hasn't answered, that is still open. */
  const open = new Set<Request>();
  const stopped = { yet: false };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const told = (what: string) => void asked.push(`${stopped.yet ? "!" : ""}${what}`);
      if (new URL(req.url).pathname === "/token") {
        told("token");
        return held === "token" ? never() : Response.json({ access_token: "x", token_type: "bearer", expires_in: 3600 });
      }
      if (req.method === "GET") return new Response(null, { status: 405 });
      if (req.method === "DELETE") {
        told("DELETE");
        return held === "DELETE" ? never() : new Response(null);
      }
      const body = (await req.json()) as { id?: number; method: string };
      told(body.method);
      if (body.method === held) {
        open.add(req);
        req.signal.addEventListener("abort", () => open.delete(req));
        return never();
      }
      const J = (result: object, headers = {}) => Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } }, { headers });
      if (body.method === "server/discover") return era === "2026" ? J({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "e", version: "1" } }, ttlMs: 0, cacheScope: "private" }) : Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } });
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "e", version: "1" } } }, { headers: { "mcp-session-id": "s1" } });
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === "tools/list") return J({ tools: [{ name: "t", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" });
      if (body.method === "resources/list") return J({ resources: [], ttlMs: 0, cacheScope: "private" });
      if (body.method === "tools/call") return held === "tasks/cancel" ? Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "task", taskId: "T", status: "working", pollIntervalMs: 1000 } }) : J({ content: [{ type: "text", text: "done" }] });
      if (body.method === "tasks/get") return J({ taskId: "T", status: "working", pollIntervalMs: 1000 });
      return J({});
    },
  });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  const id = `held${nth++}`;
  const manifest = { id, label: "Held", origin, mcp: { path: "/mcp" }, tools: {}, auth: { scheme: "oauth", secret: "k", oauth: { provider: "mcp", scopes: [] } } } as unknown as ConnectorManifest;
  const vault = { unlocked: () => true, has: () => true, reveal: () => writeKeep({ client: "c", refresh: `FAKE-refresh-${id}`, token: `${origin}/token`, resource: `${origin}/mcp` }), info: () => ({ origin, provider: id }) } as unknown as Vault;
  return { asked, open, stopped, manifest, vault };
}
const call = { kind: "mcp", remote: "t", args: {}, class: "outward", target: "t" } as BuiltMcpCall;
const ended = async (job: Promise<unknown>, most = 9_000) => {
  const started = performance.now();
  const how = await Promise.race([job.then((v) => v, (e: unknown) => e), Bun.sleep(most).then(() => "still going")]);
  return { how: how as { ok?: boolean; body?: string } | Error | "still going", ms: performance.now() - started };
};
const PLACES: [era: "2026" | "2025", held: string, asksItsTool: boolean][] = [
  ["2026", "token", false],
  ["2026", "server/discover", false],
  ["2026", "tools/call", true],
  ["2026", "tasks/cancel", true],
  ["2025", "token", false],
  ["2025", "server/discover", false],
  ["2025", "initialize", false],
  ["2025", "notifications/initialized", false],
  ["2025", "tools/call", true],
  ["2025", "tasks/cancel", true],
];

// (Each test has a server of its own: their waits pass beside each other.)
describe.concurrent("a server that never answers one thing", () => {
  for (const [era, held, asksItsTool] of PLACES)
    test(`${era}, ${held}: your Stop ends the call`, async () => {
      const { asked, open, stopped, manifest, vault } = serving(era, held);
      const stop = new AbortController();
      setTimeout(() => {
        stopped.yet = true;
        stop.abort(new Error("stopped"));
      }, 400);
      const { how, ms } = await ended(callMcpTool({ vault, signal: stop.signal }, manifest, call));
      // (One its tool was asked may have been done.)
      const said = how as { ok?: boolean; body?: string; unknown?: string };
      expect([said.ok, said.body, said.unknown]).toEqual(asksItsTool ? [false, "", "you stopped it before an answer came"] : [false, "Stopped by you before Held answered.", undefined]);
      // (At once but for a goodbye, and a task's being called off, each given a moment and no more.)
      expect(ms).toBeLessThan(400 + (asksItsTool ? 4_800 : 1_500));
      // (Nothing of it is left on its way, and one that was never begun with has no goodbye to hear.)
      await Bun.sleep(100);
      expect([open.size, asksItsTool || !asked.some((m) => m.endsWith("DELETE"))]).toEqual([0, true]);
      expect(asked.some((m) => m === "tools/call")).toBe(asksItsTool);
      if (held === "tasks/cancel") expect(asked).toContain("!tasks/cancel");
      // (What tells a server it was stopped still goes out after it.)
      if (era === "2025" && held === "tools/call") expect(asked).toContain("!notifications/cancelled");
    }, 20_000);

  for (const [era, held] of PLACES.filter(([, , asksItsTool]) => !asksItsTool)) {
    test(`${era}, ${held}: so does its time, all of connecting having one; a listing's too`, async () => {
      await Promise.all(([(m: ReturnType<typeof serving>) => callMcpTool({ vault: m.vault, timeoutMs: 600 }, m.manifest, call), (m: ReturnType<typeof serving>) => discoverMcpTools({ vault: m.vault, timeoutMs: 600 }, m.manifest), (m: ReturnType<typeof serving>) => listMcpResources({ vault: m.vault, timeoutMs: 600 }, m.manifest)]).map(async (job) => {
        const server = serving(era, held);
        const { how, ms } = await ended(job(server));
        expect([how !== "still going", how instanceof Error || (how as { ok?: boolean }).ok === false]).toEqual([true, true]);
        expect(ms).toBeLessThan(5_200);
        await Bun.sleep(100);
        expect(server.open.size).toBe(0);
        expect(server.asked).not.toContain("tools/call");
      }));
    }, 40_000);
  }

  test("its goodbye: what it answered is had all the same", async () => {
    const { asked, manifest, vault } = serving("2025", "DELETE");
    const { how, ms } = await ended(callMcpTool({ vault, timeoutMs: 8_000 }, manifest, call));
    expect(how).toMatchObject({ ok: true, body: "done" });
    expect(ms).toBeLessThan(4_500);
    expect(asked.at(-1)).toBe("DELETE");
  }, 20_000);

  test("all of connecting has one time, though each thing said in it is answered just in time", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: number; method: string };
        await Bun.sleep(700);
        if (body.method === "server/discover") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } });
        if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "e", version: "1" } } });
        return body.id === undefined ? new Response(null, { status: 202 }) : Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "done" }] } });
      },
    });
    servers.push(server);
    const manifest = { id: "slow", label: "Slow", origin: `http://127.0.0.1:${server.port}`, mcp: { path: "/mcp" }, tools: {} } as unknown as ConnectorManifest;
    const bare = { unlocked: () => true, has: () => false, info: () => null } as unknown as Vault;
    const { how, ms } = await ended(discoverMcpTools({ vault: bare, timeoutMs: 1_000 }, manifest));
    expect(how).toBeInstanceOf(Error);
    expect(ms).toBeLessThan(3_500);
    const { how: called } = await ended(callMcpTool({ vault: bare, timeoutMs: 3_000 }, manifest, call));
    expect(called).toMatchObject({ ok: true, body: "done" });
  }, 20_000);

  test("a fetch that takes no Stop holds nothing up either", async () => {
    const { manifest, vault } = serving("2025", "nothing");
    const deaf = ((input: string | URL | Request, init?: RequestInit) => (String(init?.body ?? "").includes("notifications/initialized") ? never() : fetch(input, init))) as typeof fetch;
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 300);
    const { how, ms } = await ended(callMcpTool({ vault, fetch: deaf, signal: stop.signal }, manifest, call));
    expect(how).toMatchObject({ ok: false });
    expect(ms).toBeLessThan(5_000);
  }, 20_000);
});
