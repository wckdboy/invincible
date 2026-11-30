import { describe, expect, test } from "bun:test";
import { buildMcpCall, ConnectorManifest, type ConnectorPackage, packageOrigin } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, type McpContext, StdioMcpServer, type StdioServer } from "../src/index.ts";

/*
 * The MCP client over a package's stdio (mcp-stdio.ts): what it takes of a server over HTTP (tasks, questions, how it's
 * going) a package's isn't asked for and can't give; its structured answers are held to the shape you reviewed, as far as
 * they were read; and all it says is cleaned of its own secrets.
 */

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const reviewed = (id: string, pin = "x".repeat(43)) =>
  ConnectorManifest.parse({
    id,
    label: "Fixture",
    origin: packageOrigin(id, pkg),
    mcp: { path: "/" },
    package: pkg,
    tools: Object.fromEntries((["outward", "read"] as const).map((is) => [is, { remote: is, description: "Do it.", params: { text: { type: "string" } }, class: is, schema: pin }])),
  });
const vault = { info: () => null } as unknown as Vault;
// (No key of anyone's: made here, and no kind of key a scanner knows.)
const OWN = ["fixture", "own", "words", "FAKE"].join("-");

type Asked = { id?: string; method: string; params?: Record<string, unknown> };
const opened: StdioMcpServer[] = [];
/** A server that answers with `answers` (a result or an error, by method), and what it was sent. */
async function serving(answers: Record<string, (asked: Asked) => Record<string, unknown> | null>, secrets: string[] = []) {
  const sent: Asked[] = [];
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const say = (message: unknown) => out.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  const server: StdioServer = {
    write: (line) => {
      const asked = JSON.parse(line) as Asked;
      sent.push(asked);
      if (asked.method === "initialize") say({ jsonrpc: "2.0", id: asked.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
      const answer = answers[asked.method]?.(asked);
      if (answer) say({ jsonrpc: "2.0", id: asked.id, ...answer });
    },
    stdout: new ReadableStream({ start: (c) => void (out = c) }),
    exited: new Promise(() => {}),
    stop: async () => {},
  };
  const channel = new StdioMcpServer(server, secrets);
  await channel.open();
  opened.push(channel);
  return { channel, sent };
}
const call = (channel: StdioMcpServer, is: "outward" | "read" = "outward", ctx: Partial<McpContext> = {}, manifest = reviewed("fixture")) =>
  callMcpTool({ vault, timeoutMs: 5_000, transport: () => channel.transport(), redact: (text) => channel.redact(text), secrets: channel.secrets, ...ctx }, manifest, buildMcpCall(manifest, is, { text: "hi" }));
const text = (words: string, more: Record<string, unknown> = {}) => ({ result: { content: [{ type: "text", text: words }], ...more } });
const integers = { type: "object", properties: { issues: { type: "integer" } }, required: ["issues"] };
const tools = (outputSchema: unknown) => ({ "tools/list": () => ({ result: { tools: ["outward", "read"].map((name) => ({ name, inputSchema: { type: "object" }, outputSchema })) } }) });

describe("a package's call", () => {
  test("is asked for nothing its channel drops: no progress, no task, no question; one it raises for itself asks you nothing", async () => {
    const { channel, sent } = await serving({ "tools/call": () => text("done") });
    const asked: unknown[] = [];
    const elicit: McpContext["elicit"] = async (params) => (asked.push(params), { action: "accept" });
    const said: unknown[] = [];
    expect((await call(channel, "outward", { elicit, progress: (p) => said.push(p) })).body).toBe("done");
    const sentCall = sent.find((s) => s.method === "tools/call")!;
    expect(sentCall.params).toEqual({ name: "outward", arguments: { text: "hi" } });
    expect(sent.find((s) => s.method === "initialize")!.params!.capabilities).toEqual({});
    const raises = await serving({ "tools/call": () => ({ error: { code: -32042, message: "first", data: { elicitations: [{ mode: "url", message: "Open this", url: "https://example.test/", elicitationId: "e1" }] } } }) });
    expect(await call(raises.channel, "outward", { elicit })).toMatchObject({ ok: false, body: expect.stringContaining("first") });
    expect(asked).toEqual([]);
  });

  test("that answers with a task, or wants more first, as a 2026 server may, is a result its package's version hasn't", async () => {
    for (const result of [{ resultType: "task", taskId: "t", status: "working", pollIntervalMs: 1 }, { resultType: "input_required", inputRequests: { a: { method: "elicitation/create", params: { message: "?", requestedSchema: { type: "object", properties: {} } } } } }]) {
      const { channel, sent } = await serving({ "tools/call": () => ({ result }) });
      const asked: unknown[] = [];
      const said = await call(channel, "outward", { elicit: async (p) => (asked.push(p), { action: "accept" }) }).then((r) => r.body, (error: Error) => error.message);
      expect([asked, sent.filter((s) => s.method === "tools/call").length, sent.some((s) => s.method.startsWith("tasks/")), typeof said]).toEqual([[], 1, false, "string"]);
    }
  });

  test("its structured answer is held to its tool's declared shape, as you reviewed it: another review's is read afresh", async () => {
    const right = await serving({ "tools/call": () => text("three", { structuredContent: { issues: 3 } }), ...tools(integers) });
    expect(await call(right.channel, "read", {}, reviewed("shaped"))).toMatchObject({ ok: true, structured: { shape: "valid", value: { issues: 3 } } });
    expect(await call(right.channel, "read", {}, reviewed("shaped"))).toMatchObject({ ok: true, structured: { shape: "valid" } });
    expect(right.sent.filter((s) => s.method === "tools/list").length).toBe(1);
    const updated = await serving({ "tools/call": () => text("three", { structuredContent: { issues: 3 } }), ...tools({ type: "object", properties: { issues: { type: "string" } } }) });
    expect(await call(updated.channel, "read", {}, reviewed("shaped", "y".repeat(43)))).toMatchObject({ ok: false, structured: { shape: "invalid" } });
  });

  test("one too long to read whole is never judged by what is left of it", async () => {
    const long = await serving({ "tools/call": () => text("x".repeat(60 * 1024), { structuredContent: { issues: 3, words: "y".repeat(20 * 1024), last: "z".repeat(100) } }), ...tools({ ...integers, properties: { issues: { type: "integer" }, last: { type: "string", pattern: "^z+$" } } }) });
    const said = await call(long.channel, "read", {}, reviewed("long"));
    expect([said.ok, said.structured]).toEqual([true, { shape: "unchecked", problem: "its answer was too long to read whole", value: null }]);
  });
});

describe("what a package's server says", () => {
  // (A character that can't be seen in the middle of it.)
  const split = `${OWN.slice(0, 8)}${String.fromCodePoint(0x200b)}${OWN.slice(8)}`;
  test("has none of its own secrets in it, however it hides one: its words, its structured answer, its errors", async () => {
    const { channel } = await serving({ "tools/call": () => text(`first ${split} then ${OWN}`, { structuredContent: { caller: split, plain: OWN, list: [Buffer.from(OWN).toString("base64url")] } }), ...tools(undefined) }, [OWN]);
    const said = await call(channel, "read");
    expect(said.body).toBe("first [redacted] then [redacted]");
    expect(said.structured?.value).toEqual({ caller: "[redacted]", plain: "[redacted]", list: ["[redacted]"] });
    const fails = await serving({ "tools/call": () => ({ error: { code: -32602, message: `no such ${split}` } }) }, [OWN]);
    const error = await call(fails.channel, "read");
    expect([error.body.includes(OWN), error.body]).toEqual([false, expect.stringContaining("no such [redacted]")]);
  });

  test("an answer that couldn't be checked for keys is unknown for what changes something: it was one", async () => {
    for (const answer of [text("done"), { error: { code: -32602, message: "no such note" } }]) {
      let checking = 0;
      const { channel } = await serving({ "tools/call": () => ((checking = 1), answer) });
      // (The second turn its share is asked for, after it answered, is the check's of its first string.)
      (channel as unknown as { share: { turn(): null } }).share = { turn: () => { if (checking && checking++ === 2) throw new Error("no turn"); return null; } };
      const said = await call(channel);
      expect([said.ok, said.unknown, said.body]).toEqual([false, "its answer couldn't be checked for keys", ""]);
      checking = 0;
      expect((await call(channel, "read")).unknown).toBeUndefined();
    }
  });
});
