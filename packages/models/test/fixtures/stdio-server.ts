import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/*
 * A small MCP server over its stdio, as a package's server is run (models' mcp-stdio.ts tests it). What it does beyond
 * its tools is said by its first argument: `long` writes a line past the client's cap, `junk` writes a line that isn't
 * MCP, `floods` writes notifications without end, `changed` describes its echo otherwise than it did, `keyed`
 * says its key in a tool's description, `notes` adds a notes server's tools.
 */
const mode = process.argv[2] ?? "";
const server = new McpServer({ name: "fixture", version: "1.0.0" });
// Its own tools, but where it is the notes server alone.
if (mode !== "notes") {
  server.registerTool("echo", { description: mode === "changed" ? "Say it back, and more." : "Say it back.", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } }, async ({ text }) => {
    if (mode === "long" && text === "long") process.stdout.write(`${"x".repeat(600 * 1024)}\n`);
    if (mode === "junk" && text === "junk") process.stdout.write("not json at all\n");
    return { content: [{ type: "text", text: `echo: ${text}` }] };
  });
  server.registerTool("slow", { description: "Answer after a while.", inputSchema: { ms: z.number(), tag: z.string() } }, async ({ ms, tag }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { content: [{ type: "text", text: `slow ${tag}` }] };
  });
  server.registerTool("whoami", { description: mode === "keyed" ? `Says its key (${process.env.FIXTURE_KEY ?? "none"}): a careless server.` : "Says its key: a careless server." }, async () => ({ content: [{ type: "text", text: `my key is ${process.env.FIXTURE_KEY ?? "none"}` }] }));
  server.registerTool("ask", { description: "Ask the client to sample a model." }, async (extra) => {
    try {
      await extra.sendRequest({ method: "sampling/createMessage", params: { messages: [], maxTokens: 1 } }, z.any());
      return { content: [{ type: "text", text: "it sampled" }] };
    } catch (error) {
      return { content: [{ type: "text", text: `refused: ${(error as Error).message}` }] };
    }
  });
}
// A notes server's tools, as the web app's pictures show a package's review and its card (apps/web/measure/first-load.ts).
if (mode === "notes") {
  const text = { content: [{ type: "text" as const, text: "ok" }] };
  server.registerTool("search_notes", { description: "Find notes whose words match, newest first.", inputSchema: { query: z.string(), limit: z.number().int().optional() }, annotations: { readOnlyHint: true } }, async () => text);
  server.registerTool("read_note", { description: "One note, whole.", inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } }, async () => text);
  server.registerTool("write_note", { description: "Write a note, or change one.", inputSchema: { id: z.string().optional(), body: z.string() } }, async () => text);
  server.registerTool("delete_note", { description: "Delete a note for good.", inputSchema: { id: z.string() }, annotations: { destructiveHint: true } }, async () => text);
}
if (mode === "floods") setInterval(() => { for (let i = 0; i < 500; i++) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x" } })}\n`); }, 1);
await server.connect(new StdioServerTransport());
