import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer as McpServer2025 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { BuiltMcpCall, ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { z } from "zod";
import { callMcpTool, discoverMcpTools } from "../src/mcp-connectors.ts";

/*
 * One client for the MCP servers in the wild: each speaks one of 2025-06-18, 2025-11-25 and 2026-07-28, and the node
 * finds which by asking (server/discover, the 2026 way), falling back to initialize where that isn't understood. Real
 * servers, the SDKs' own, on this machine; nothing leaves it.
 */

const seen: Record<string, { method: string; meta: Record<string, unknown> | null; version: string | null; session: string | null }[]> = { old: [], mid: [], new: [] };

function legacy(): McpServer2025 {
  const server = new McpServer2025({ name: "tracker", version: "1.0.0" });
  server.registerTool("search", { description: "Search issues by text.", inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } }, async ({ query }) => ({ content: [{ type: "text", text: `2 issues match "${query}"` }] }));
  return server;
}

function modern(): McpServer {
  const server = new McpServer({ name: "tracker", version: "2.0.0" });
  server.registerTool("search", { description: "Search issues by text.", inputSchema: z.object({ query: z.string() }), annotations: { readOnlyHint: true } }, async ({ query }) => ({ content: [{ type: "text", text: `2 issues match "${query}"` }] }));
  return server;
}

/** What each request asked, as the server saw it. */
async function note(name: string, req: Request): Promise<unknown> {
  const body = req.method === "POST" ? ((await req.clone().json().catch(() => null)) as { method?: string; params?: { _meta?: Record<string, unknown> } } | null) : null;
  if (body?.method) seen[name]!.push({ method: body.method, meta: body.params?._meta ?? null, version: req.headers.get("mcp-protocol-version"), session: req.headers.get("mcp-session-id") });
  return body;
}

let upstream: ReturnType<typeof Bun.serve>;
const handle2026 = createMcpHandler(modern, { legacy: "reject" });

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/new") return (await note("new", req), handle2026.fetch(req));
      if (path !== "/old" && path !== "/mid") return new Response("not found", { status: 404 });
      const body = (await note(path.slice(1), req)) as { method?: string; params?: { protocolVersion?: string } } | null;
      // A server of June 2025 knows nothing later: what it is asked to begin, it begins at 2025-06-18.
      if (path === "/old" && body?.method === "initialize") {
        body.params!.protocolVersion = "2025-06-18";
        req = new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(body) });
      }
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await legacy().connect(transport);
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

const manifest = (path: string) => ({ id: "tracker", label: "Tracker", origin: `http://127.0.0.1:${upstream.port}`, mcp: { path } }) as unknown as ConnectorManifest;
const search: BuiltMcpCall = { kind: "mcp", remote: "search", args: { query: "login" }, class: "read", target: "mcp search" };
const vault = {} as Vault;

describe("each server in the version it speaks", () => {
  for (const [name, version] of [["old", "2025-06-18"], ["mid", "2025-11-25"], ["new", "2026-07-28"]] as const) {
    test(`${version}: its tools listed and called, and the version said`, async () => {
      const found = await discoverMcpTools({ vault }, manifest(`/${name}`));
      expect(found.protocol).toBe(version);
      expect(found.tools.map((t) => t.remote)).toEqual(["search"]);
      expect(found.tools[0]!.hints).toEqual({ readOnly: true });
      const result = await callMcpTool({ vault }, manifest(`/${name}`), search);
      expect(result).toMatchObject({ ok: true, body: '2 issues match "login"' });
    });
  }

  test("a 2026 server is asked server/discover, never initialize, and each request carries its version and the client's capabilities", async () => {
    const methods = seen.new!.map((s) => s.method);
    expect(methods).toContain("server/discover");
    expect(methods).not.toContain("initialize");
    const call = seen.new!.find((s) => s.method === "tools/call")!;
    expect(call.version).toBe("2026-07-28");
    expect(call.session).toBeNull();
    expect(call.meta?.["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
    expect(call.meta?.["io.modelcontextprotocol/clientCapabilities"]).toBeDefined();
  });

  test("a 2025 server is asked server/discover first, then begun with initialize", async () => {
    for (const name of ["old", "mid"]) {
      const methods = seen[name]!.map((s) => s.method);
      expect(methods.indexOf("server/discover")).toBeLessThan(methods.indexOf("initialize"));
      expect(methods).toContain("tools/call");
    }
  });
});

test("the SDK it is spoken with is one exact version, in each manifest that names it and in the lock", async () => {
  const root = new URL("../../../", import.meta.url);
  const named = await Promise.all(
    ["models", "node"].map(async (of) => {
      const manifest = (await Bun.file(new URL(`packages/${of}/package.json`, root)).json()) as Record<"dependencies" | "devDependencies", Record<string, string>>;
      return Object.entries({ ...manifest.dependencies, ...manifest.devDependencies }).filter(([name]) => name === "@modelcontextprotocol/client" || name === "@modelcontextprotocol/server");
    }),
  );
  expect(named.flat().map(([name, version]) => `${name.split("/")[1]} ${version}`).sort()).toEqual(["client 2.4.0", "server 2.4.0", "server 2.4.0"]);
  const lock = await Bun.file(new URL("bun.lock", root)).text();
  expect([...lock.matchAll(/"@modelcontextprotocol\/(client|server|core)@([^"]+)"/g)].map(([, name, version]) => `${name} ${version}`).sort()).toEqual(["client 2.4.0", "core 2.4.0", "server 2.4.0"]);
});
