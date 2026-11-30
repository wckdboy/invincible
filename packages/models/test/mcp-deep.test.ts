import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type BuiltMcpCall, ConnectorError, type ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, discoverMcpTools, forgetShapes, getMcpPrompt, listMcpPrompts, listMcpResources, readMcpResource } from "../src/mcp-connectors.ts";

/*
 * An MCP server's answer nested as deep as it likes (the A2A review's measure: 20,000 brackets, 40 KB on the wire, which
 * pretty-printed is 800 million characters and recursed over runs out of stack): refused as it comes, before anything
 * parses, digests, stores or shows it, on every path an answer takes (its tools and their schemas, a call's structured
 * answer, its resources and templates, its prompts, a task's result, a question it asks), as one answer or an SSE
 * stream, and at once (never left to its time running out). A 2026 server written out here; nothing leaves this machine.
 */

const DEEP = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;

/** Which of its answers is the deep one, by its method (the rest answer as a server would). */
let deepIn = "";
let asSse = false;
let lineEnd = "\n";
const shallow = (method: string): string => {
  switch (method) {
    case "server/discover":
      return `{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{},"resources":{},"prompts":{},"extensions":{"io.modelcontextprotocol/tasks":{}}},"_meta":{"io.modelcontextprotocol/serverInfo":{"name":"deep","version":"1.0.0"}},"ttlMs":0,"cacheScope":"private"}`;
    case "tools/list":
      return `{"tools":[{"name":"count","inputSchema":{"type":"object"},"outputSchema":{"type":"object"}}],"ttlMs":0,"cacheScope":"private"}`;
    case "tools/call":
      return deepIn === "tasks/get" ? `{"resultType":"task","taskId":"t1","status":"working","pollIntervalMs":1000,"ttlMs":60000}` : deepIn === "input_required" ? "" : `{"content":[{"type":"text","text":"ok"}],"structuredContent":{"n":1}}`;
    case "resources/list":
      return `{"resources":[{"uri":"issue://7","name":"issue"}],"ttlMs":0,"cacheScope":"private"}`;
    case "resources/templates/list":
      return `{"resourceTemplates":[],"ttlMs":0,"cacheScope":"private"}`;
    case "resources/read":
      return `{"contents":[{"uri":"issue://7","text":"hi"}],"ttlMs":0,"cacheScope":"private"}`;
    case "prompts/list":
      return `{"prompts":[{"name":"p","arguments":[]}],"ttlMs":0,"cacheScope":"private"}`;
    case "prompts/get":
      return `{"messages":[{"role":"user","content":{"type":"text","text":"hi"}}]}`;
    default:
      return "{}";
  }
};
/** The deep one, where each path would carry it. */
const deep = (method: string): string => {
  switch (method) {
    case "server/discover":
      return `{"supportedVersions":["2026-07-28"],"capabilities":{"tools":{}},"_meta":{"x":${DEEP}},"ttlMs":0,"cacheScope":"private"}`;
    case "tools/list":
      return `{"tools":[{"name":"count","inputSchema":{"type":"object","properties":{"a":${DEEP}}}}],"ttlMs":0,"cacheScope":"private"}`;
    case "outputSchema":
      return `{"tools":[{"name":"count","inputSchema":{"type":"object"},"outputSchema":{"type":"object","properties":{"a":${DEEP}}}}],"ttlMs":0,"cacheScope":"private"}`;
    case "tools/call":
      return `{"content":[],"structuredContent":${DEEP}}`;
    case "resources/list":
      return `{"resources":[{"uri":"issue://7","name":"issue","_meta":{"x":${DEEP}}}],"ttlMs":0,"cacheScope":"private"}`;
    case "resources/templates/list":
      return `{"resourceTemplates":[{"uriTemplate":"issue://{id}","name":"issue","_meta":{"x":${DEEP}}}],"ttlMs":0,"cacheScope":"private"}`;
    case "resources/read":
      return `{"contents":[{"uri":"issue://7","text":"hi","_meta":{"x":${DEEP}}}],"ttlMs":0,"cacheScope":"private"}`;
    case "prompts/list":
      return `{"prompts":[{"name":"p","arguments":[{"name":"a","x":${DEEP}}]}],"ttlMs":0,"cacheScope":"private"}`;
    case "prompts/get":
      return `{"messages":[{"role":"user","content":{"type":"text","text":"hi","x":${DEEP}}}]}`;
    case "tasks/get":
      return `{"taskId":"t1","status":"completed","result":{"content":[],"structuredContent":${DEEP}}}`;
    case "input_required":
      return `{"resultType":"input_required","inputRequests":{"q":{"method":"elicitation/create","params":{"mode":"form","message":"Which?","requestedSchema":{"type":"object","properties":{"a":${DEEP}}}}}}}`;
    default:
      return "{}";
  }
};

let upstream: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as { id?: number | string; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const here = deepIn === body.method || (deepIn === "outputSchema" && body.method === "tools/list" && seenCall) || (deepIn === "input_required" && body.method === "tools/call");
      if (body.method === "tools/call") seenCall = true;
      const result = here ? deep(deepIn) : shallow(body.method);
      const id = JSON.stringify(body.id);
      const text = result.startsWith('{"resultType"') ? `{"jsonrpc":"2.0","id":${id},"result":${result}}` : `{"jsonrpc":"2.0","id":${id},"result":{"resultType":"complete",${result.slice(1)}}`;
      if (!asSse) return new Response(text, { headers: { "content-type": "application/json" } });
      // As an SSE stream, a comment with a lone quote first (it can't hide what follows), its lines ending in `lineEnd`.
      return new Response(`: "${lineEnd}${lineEnd}event: message${lineEnd}data: ${text}${lineEnd}${lineEnd}: end\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
});
afterAll(() => upstream?.stop(true));
let seenCall = false;

const manifest = () => ({ id: "deep", label: "Deep", origin: `http://127.0.0.1:${upstream.port}`, mcp: { path: "/mcp" }, tools: {} }) as unknown as ConnectorManifest;
const call: BuiltMcpCall = { kind: "mcp", remote: "count", args: {}, class: "read", target: "mcp count" } as BuiltMcpCall;
const vault = {} as Vault;
const ctx = { vault, timeoutMs: 20_000, elicit: async () => ({ action: "accept" as const, content: {} }) };

/** Each path, and what takes it. */
const paths: [string, () => Promise<unknown>][] = [
  ["server/discover", () => discoverMcpTools(ctx, manifest())],
  ["tools/list", () => discoverMcpTools(ctx, manifest())],
  ["tools/call", () => callMcpTool(ctx, manifest(), call)],
  ["resources/list", () => listMcpResources(ctx, manifest())],
  ["resources/templates/list", () => listMcpResources(ctx, manifest())],
  ["resources/read", () => readMcpResource(ctx, manifest(), "issue://7")],
  ["prompts/list", () => listMcpPrompts(ctx, manifest())],
  ["prompts/get", () => getMcpPrompt(ctx, manifest(), "p", {})],
  ["tasks/get", () => callMcpTool(ctx, manifest(), call)],
  ["input_required", () => callMcpTool(ctx, manifest(), call)],
];

for (const sse of [false, true]) {
  describe(`an answer nested 20,000 deep${sse ? ", as an SSE stream" : ""}`, () => {
    for (const [path, take] of paths) {
      test(`${path}: refused as it comes, at once, before anything reads it`, async () => {
        deepIn = path;
        asSse = sse;
        seenCall = false;
        const started = performance.now();
        const refused = await take().then(
          (value) => ({ value }),
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(ConnectorError);
        expect(String((refused as Error).message)).toBe("its answer nests deeper than 100: refused before it was read");
        expect(performance.now() - started).toBeLessThan(3_000);
      }, 10_000);
    }
  });
}

test("outputSchema: refused as it comes too, and the answer its tool gave before it is here all the same, its shape unchecked", async () => {
  deepIn = "outputSchema";
  for (const sse of [false, true]) {
    asSse = sse;
    seenCall = false;
    forgetShapes("deep");
    const started = performance.now();
    expect(await callMcpTool(ctx, manifest(), call)).toMatchObject({ ok: true, body: "ok", structured: { shape: "unchecked", problem: "its tool's declared shape couldn't be read from the server", value: { n: 1 } } });
    expect(performance.now() - started).toBeLessThan(3_000);
  }
}, 10_000);

for (const [name, end] of [["CR", "\r"], ["CRLF", "\r\n"]] as const) {
  test(`as an SSE stream whose lines end in ${name}, a lone quote in a comment first: refused the same`, async () => {
    deepIn = "tools/call";
    asSse = true;
    lineEnd = end;
    seenCall = false;
    const refused = await callMcpTool(ctx, manifest(), call).catch((e: unknown) => e);
    lineEnd = "\n";
    expect(String((refused as Error).message)).toBe("its answer nests deeper than 100: refused before it was read");
  }, 10_000);
}

test("an answer within the bound is taken as before, as JSON and as a stream with each line end", async () => {
  deepIn = "";
  for (const [sse, end] of [[false, "\n"], [true, "\n"], [true, "\r"], [true, "\r\n"]] as const) {
    asSse = sse;
    lineEnd = end;
    expect(await callMcpTool(ctx, manifest(), call)).toMatchObject({ ok: true, body: "ok" });
  }
  lineEnd = "\n";
  asSse = false;
});
