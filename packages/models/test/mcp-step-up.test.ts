import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { type BuiltMcpCall, ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { z } from "zod";
import { callMcpTool, McpScopeError } from "../src/mcp-connectors.ts";
import { forgetAccess, readKeep, writeKeep } from "../src/oauth.ts";

/*
 * MCP's step-up (2025-11-25, 2026-07-28): a server you signed in to answers a call that needs more than you allowed it
 * with 403 and insufficient_scope. The client never widens a sign-in by itself: the call is refused saying what it
 * needs, and that is kept beside your sign-in for the one you start next. A real 2026 server on this machine.
 */

const TOKEN = "test-access-FAKE-narrow";
let upstream: ReturnType<typeof Bun.serve>;
const calls: string[] = [];
const handler = createMcpHandler(
  () => {
    const server = new McpServer({ name: "issues", version: "1.0.0" });
    server.registerTool("list", { description: "List issues.", inputSchema: z.object({}) }, async () => (calls.push("list"), { content: [{ type: "text", text: "3 open" }] }));
    server.registerTool("close", { description: "Close an issue.", inputSchema: z.object({ id: z.number() }) }, async () => (calls.push("close"), { content: [{ type: "text", text: "closed" }] }));
    return server;
  },
  { legacy: "reject" },
);

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("unauthorized", { status: 401 });
      const body = (await req.clone().json().catch(() => null)) as { method?: string; params?: { name?: string } } | null;
      if (body?.method === "tools/call" && body.params?.name === "close") {
        return new Response(JSON.stringify({ error: "insufficient_scope" }), {
          status: 403,
          headers: { "content-type": "application/json", "www-authenticate": `Bearer error="insufficient_scope", scope="issues:read issues:write", error_description="closing needs issues:write"` },
        });
      }
      return handler.fetch(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

const vault = () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  return new Vault(store, identity);
};
const call = (remote: string, args: Record<string, unknown> = {}): BuiltMcpCall => ({ kind: "mcp", remote, args, class: "read", target: `mcp ${remote}` }) as BuiltMcpCall;

describe("a server that wants more than you allowed", () => {
  test("the call is refused saying what it needs, nothing is widened by itself, and what it wants waits for your next sign-in", async () => {
    const origin = `http://127.0.0.1:${upstream.port}`;
    const manifest = ConnectorManifest.parse({ id: "issues", label: "Issues", origin, auth: { secret: "issues", scheme: "oauth", oauth: { provider: "mcp", scopes: [] } }, mcp: { path: "/mcp" }, tools: {} });
    const v = vault();
    v.set("issues", writeKeep({ client: "client-123", token: "https://auth.example.test/token", resource: `${origin}/mcp`, issuer: "https://auth.example.test", scope: "issues:read", access: TOKEN }), { origin, provider: "issues" });
    forgetAccess("issues");
    const save = (name: string, value: string) => v.set(name, value, { origin, provider: "issues" });
    expect(await callMcpTool({ vault: v, oauth: { save } }, manifest, call("list"))).toMatchObject({ ok: true, body: "3 open" });
    const refused = await callMcpTool({ vault: v, oauth: { save } }, manifest, call("close", { id: 7 })).catch((e) => e);
    expect(refused).toBeInstanceOf(McpScopeError);
    expect(refused).toMatchObject({ connector: "issues", scopes: ["issues:read", "issues:write"] });
    expect(String(refused.message)).toMatch(/needs more than you allowed it \(issues:read issues:write\).*signing in again/);
    expect(calls).toEqual(["list"]);
    expect(readKeep(v.reveal("issues"))).toMatchObject({ scope: "issues:read", wants: "issues:read issues:write", access: TOKEN });
  });
});

describe("a sign-in made at another of a server's addresses", () => {
  test("is never used: no token of its is sent, nor asked for, and the call is refused saying to sign in again", async () => {
    const origin = `http://127.0.0.1:${upstream.port}`;
    const manifest = ConnectorManifest.parse({ id: "issues", label: "Issues", origin, auth: { secret: "issues", scheme: "oauth", oauth: { provider: "mcp", scopes: [] } }, mcp: { path: "/mcp" }, tools: { list: { remote: "list", description: "List.", params: {}, class: "read", schema: "x".repeat(43) } } });
    for (const at of [`${origin}/other`, `${origin}/mcp/more`, `${origin}/`, "https://issues.example.test/mcp", undefined]) {
      const v = vault();
      const asked: string[] = [];
      v.set("issues", writeKeep({ client: "client-123", token: `${origin}/token`, ...(at ? { resource: at } : {}), issuer: origin, refresh: "FAKE-refresh" }), { origin, provider: "issues" });
      forgetAccess("issues");
      const counting = (async (url: string | URL | Request, init?: RequestInit) => (asked.push(String(url)), fetch(url, init))) as typeof fetch;
      const refused = await callMcpTool({ vault: v, fetch: counting }, manifest, call("list")).catch((e: Error) => e);
      expect([at, String((refused as Error).message), asked]).toEqual([at, "your sign-in to Issues was made at another address than the one it is at now: sign in again from its card in Connectors", []]);
    }
    // (The same address, however it is written.)
    const v = vault();
    v.set("issues", writeKeep({ client: "client-123", token: `${origin}/token`, resource: `${origin.replace("http://", "HTTP://")}/mcp`, issuer: origin, access: TOKEN }), { origin, provider: "issues" });
    forgetAccess("issues");
    expect(await callMcpTool({ vault: v }, manifest, call("list"))).toMatchObject({ ok: true });
  });
});
