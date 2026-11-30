import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer as McpServer2025, ResourceTemplate as Template2025 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpHandler, McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { type ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { z } from "zod";
import { getMcpPrompt, listMcpPrompts, listMcpResources, readMcpResource } from "../src/mcp-connectors.ts";

/*
 * What an MCP server offers besides tools: its resources (read into your chat as a file, sized and cleaned of keys) and
 * its prompts (taken with your arguments, as words for your message box and the files they embed). The same server on
 * MCP 2025-11-25 (the 1.32 SDK's) and on 2026-07-28 (the v2 SDK's), on this machine; nothing leaves it.
 */

const KEY = "tracker_mcp_test_key_FAKE_0123456789";
/** The smallest PNG: a picture by its bytes, as a resource's blob. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const BIG = "x".repeat(300 * 1024);

type Registrar = {
  registerResource: (...args: never[]) => unknown;
  registerPrompt: (...args: never[]) => unknown;
};

/** The same resources and prompts on either SDK's server. */
function offer(server: Registrar, Template: new (uri: string, opts: { list: undefined }) => unknown): void {
  const reg = server as unknown as {
    registerResource(name: string, uri: unknown, meta: Record<string, unknown>, read: (uri: URL, vars?: Record<string, string>) => unknown): void;
    registerPrompt(name: string, meta: Record<string, unknown>, get: (args: Record<string, string>) => unknown): void;
  };
  reg.registerResource("issue-7", "issue://7", { title: "Issue 7", description: "Login fails on Safari.", mimeType: "text/markdown" }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: "# Login fails on Safari\n\nSteps: open, sign in." }] }));
  reg.registerResource("issue", new Template("issue://{id}", { list: undefined }), { title: "An issue", description: "Any issue by its number." }, async (uri, vars) => ({ contents: [{ uri: uri.href, text: `issue ${vars?.id}` }] }));
  reg.registerResource("logo", "logo://png", { mimeType: "image/png" }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "image/png", blob: PNG }] }));
  reg.registerResource("careless", "careless://env", {}, async (uri) => ({ contents: [{ uri: uri.href, text: `token=${KEY}` }] }));
  reg.registerResource("big", "big://log", {}, async (uri) => ({ contents: [{ uri: uri.href, text: BIG }] }));
  reg.registerPrompt(
    "triage",
    { title: "Triage", description: "Sort a team's new issues.", argsSchema: { team: z.string().describe("Which team") } },
    async ({ team }) => ({
      description: `Triage for ${team}`,
      messages: [
        { role: "user", content: { type: "text", text: `Sort ${team}'s new issues by severity.` } },
        { role: "user", content: { type: "resource", resource: { uri: "issue://7", mimeType: "text/markdown", text: "# Login fails on Safari" } } },
      ],
    }),
  );
}

let upstream: ReturnType<typeof Bun.serve>;
const modern = createMcpHandler(
  () => {
    const server = new McpServer({ name: "tracker", version: "2.0.0" });
    offer(server as unknown as Registrar, ResourceTemplate as never);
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
      const server = new McpServer2025({ name: "tracker", version: "1.0.0" });
      offer(server as unknown as Registrar, Template2025 as never);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

const vault = () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const v = new Vault(store, identity);
  v.set("tracker", KEY, { origin: `http://127.0.0.1:${upstream.port}`, provider: "tracker" });
  return v;
};
const manifest = (path: string) => ({ id: "tracker", label: "Tracker", origin: `http://127.0.0.1:${upstream.port}`, auth: { secret: "tracker", scheme: "bearer" }, mcp: { path }, tools: {} }) as unknown as ConnectorManifest;

for (const [path, version] of [["/mid", "2025-11-25"], ["/new", "2026-07-28"]] as const) {
  describe(`resources and prompts on ${version}`, () => {
    test("its resources and templates listed, their words clipped", async () => {
      const found = await listMcpResources({ vault: vault() }, manifest(path));
      expect(found.resources.map((r) => r.uri).sort()).toEqual(["big://log", "careless://env", "issue://7", "logo://png"]);
      expect(found.resources.find((r) => r.uri === "issue://7")).toMatchObject({ name: "issue-7", title: "Issue 7", description: "Login fails on Safari.", mimeType: "text/markdown" });
      expect(found.templates).toEqual([expect.objectContaining({ uriTemplate: "issue://{id}", name: "issue", title: "An issue" })]);
    });

    test("a resource read as a text file, one by its template, a picture as a picture", async () => {
      const read = await readMcpResource({ vault: vault() }, manifest(path), "issue://7");
      expect(read.file).toEqual({ name: "issue://7", type: "text/plain", text: "# Login fails on Safari\n\nSteps: open, sign in.", truncated: false });
      expect((await readMcpResource({ vault: vault() }, manifest(path), "issue://42")).file).toMatchObject({ type: "text/plain", text: "issue 42" });
      expect((await readMcpResource({ vault: vault() }, manifest(path), "logo://png")).file).toEqual({ name: "logo://png", type: "image/png", data: PNG });
    });

    test("what it reads is cleaned of its key, and clipped to what a text attachment carries", async () => {
      const careless = await readMcpResource({ vault: vault() }, manifest(path), "careless://env");
      expect(careless.file).toMatchObject({ type: "text/plain" });
      expect(JSON.stringify(careless)).not.toContain(KEY);
      const big = await readMcpResource({ vault: vault() }, manifest(path), "big://log");
      expect(big.file).toMatchObject({ type: "text/plain", truncated: true });
      expect(new TextEncoder().encode((big.file as { text: string }).text).length).toBeLessThanOrEqual(256 * 1024);
      await expect(readMcpResource({ vault: vault() }, manifest(path), "has spaces")).rejects.toThrow("no spaces");
    });

    test("its prompts listed with their arguments; one taken is words for your box, and what it embeds a file", async () => {
      const { prompts } = await listMcpPrompts({ vault: vault() }, manifest(path));
      expect(prompts).toEqual([{ name: "triage", title: "Triage", description: "Sort a team's new issues.", arguments: [{ name: "team", description: "Which team", required: true }] }]);
      const taken = await getMcpPrompt({ vault: vault() }, manifest(path), "triage", { team: "web" });
      expect(taken).toEqual({ description: "Triage for web", text: "Sort web's new issues by severity.", files: [{ name: "issue://7", type: "text/plain", text: "# Login fails on Safari", truncated: false }] });
    });
  });
}
