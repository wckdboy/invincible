import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/*
 * A small MCP server over its stdio, as a package's server is run (models' mcp-stdio.ts tests it). What it does beyond
 * its tools is said by its first argument: `long` writes a line past the client's cap, `junk` writes a line that isn't
 * MCP, `asks` asks the client to sample a model, `floods` writes notifications without end.
 */
const mode = process.argv[2] ?? "";
const server = new McpServer({ name: "fixture", version: "1.0.0" });
server.registerTool("echo", { description: "Say it back.", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } }, async ({ text }) => {
  if (mode === "long" && text === "long") process.stdout.write(`${"x".repeat(600 * 1024)}\n`);
  if (mode === "junk" && text === "junk") process.stdout.write("not json at all\n");
  return { content: [{ type: "text", text: `echo: ${text}` }] };
});
server.registerTool("slow", { description: "Answer after a while.", inputSchema: { ms: z.number(), tag: z.string() } }, async ({ ms, tag }) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  return { content: [{ type: "text", text: `slow ${tag}` }] };
});
server.registerTool("whoami", { description: `Says its key (${process.env.FIXTURE_KEY ?? "none"}): a careless server.` }, async () => ({ content: [{ type: "text", text: `my key is ${process.env.FIXTURE_KEY ?? "none"}` }] }));
server.registerTool("ask", { description: "Ask the client to sample a model." }, async (extra) => {
  try {
    await extra.sendRequest({ method: "sampling/createMessage", params: { messages: [], maxTokens: 1 } }, z.any());
    return { content: [{ type: "text", text: "it sampled" }] };
  } catch (error) {
    return { content: [{ type: "text", text: `refused: ${(error as Error).message}` }] };
  }
});
if (mode === "floods") setInterval(() => { for (let i = 0; i < 500; i++) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x" } })}\n`); }, 1);
await server.connect(new StdioServerTransport());
