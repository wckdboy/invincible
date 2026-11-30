import { readSync, writeSync } from "node:fs";

/*
 * A server that floods its stdout, as fast as it is read, with one kind of thing a line (mcp-stdio-flood.test.ts): what a
 * package's server may do to the node that reads it. It answers initialize first where the kind is said `answered:`, and
 * never stops on its own.
 */
const [kind, answered] = (process.argv[2] ?? "").startsWith("answered:") ? [process.argv[2]!.slice(9), true] : [process.argv[2] ?? "", false];
const json = (message: object) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
const LINE: Record<string, string> = {
  newline: "\n",
  "carriage return": "\r\n",
  spaces: `${" ".repeat(200)}\n`,
  notification: json({ method: "notifications/message", params: { level: "info", data: "x" } }),
  "list changed": json({ method: "notifications/tools/list_changed" }),
  progress: json({ method: "notifications/progress", params: { progressToken: 1, progress: 1 } }),
  ping: json({ id: 1, method: "ping" }),
  request: json({ id: 1, method: "sampling/createMessage", params: { messages: [], maxTokens: 1 } }),
  answer: json({ id: "nobody", result: {} }),
  error: json({ id: "nobody", error: { code: 1, message: "x" } }),
  "answer to a number": json({ id: 7, result: { tools: [] } }),
  large: json({ method: "notifications/message", params: { level: "info", data: "x ".repeat(100_000) } }),
  batch: `[${json({ method: "ping", id: 1 }).trim()}]\n`,
  junk: "not json at all\n",
  "no line's end": "x".repeat(64 * 1024),
};
const line = LINE[kind]!;
const chunk = Buffer.from(line.repeat(Math.max(1, Math.floor((64 * 1024) / line.length))));
if (answered) {
  const asked = Buffer.alloc(64 * 1024);
  const n = readSync(0, asked);
  const { id } = JSON.parse(asked.subarray(0, n).toString().split("\n")[0]!) as { id: unknown };
  writeSync(1, json({ id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "flood", version: "1" } } }));
}
for (;;) {
  try {
    writeSync(1, chunk);
  } catch (error) {
    // (Its reader is slow: again. It is gone: so is this.)
    if ((error as { code?: string }).code !== "EAGAIN") process.exit(0);
  }
}
