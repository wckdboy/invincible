import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";
import { createMcpHandler, McpServer as McpServer2026 } from "@modelcontextprotocol/server";
import type { BuiltMcpCall, ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool } from "../src/mcp-connectors.ts";

/*
 * A call that may ask you a question (elicitation) keeps its own time while its server works, and that time stops
 * while its question waits on you: a server that hangs is cut off as soon as before, one that asks is given your answer.
 * A real MCP server (the SDK's, keeping its sessions) on this machine; nothing leaves it.
 */

let upstream: ReturnType<typeof Bun.serve>;

function server(): McpServer {
  const mcp = new McpServer({ name: "slow", version: "1.0.0" });
  mcp.registerTool("hang", { description: "Never answers in time." }, async () => {
    await Bun.sleep(5_000);
    return { content: [{ type: "text", text: "too late" }] };
  });
  mcp.registerTool("ask", { description: "Asks where, then answers." }, async () => {
    const answer = await mcp.server.elicitInput({ message: "Where?", requestedSchema: { type: "object", properties: { where: { type: "string" } }, required: ["where"] } });
    return { content: [{ type: "text", text: answer.action === "accept" ? `there: ${answer.content?.where}` : answer.action }] };
  });
  // (Says so once, and then nothing until it is answered.)
  mcp.registerTool("waits-once", { description: "Asks, says once how it's going, and waits." }, async (extra) => {
    setTimeout(() => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: extra._meta!.progressToken!, progress: 1, message: "Waiting for you" } }).catch(() => {}), 200);
    const answer = await mcp.server.elicitInput({ message: "Where?", requestedSchema: { type: "object", properties: { where: { type: "string" } } } });
    return { content: [{ type: "text", text: `there: ${answer.content?.where}` }] };
  });
  mcp.registerTool("waits", { description: "Asks, and says how it's going as it waits." }, async (extra) => {
    const going = setInterval(() => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: extra._meta!.progressToken!, progress: 1, message: "Waiting for you" } }).catch(() => {}), 100);
    try {
      const answer = await mcp.server.elicitInput({ message: "Where?", requestedSchema: { type: "object", properties: { where: { type: "string" } } } });
      return { content: [{ type: "text", text: `there: ${answer.content?.where}` }] };
    } finally {
      clearInterval(going);
    }
  });
  mcp.registerTool("hangs-after", { description: "Asks, and then never answers." }, async () => {
    await mcp.server.elicitInput({ message: "Where?", requestedSchema: { type: "object", properties: { where: { type: "string" } } } });
    await Bun.sleep(6_000);
    return { content: [{ type: "text", text: "too late" }] };
  });
  mcp.registerTool("two", { description: "Asks two things at once." }, async () => {
    const ask = (message: string) => mcp.server.elicitInput({ message, requestedSchema: { type: "object", properties: { it: { type: "string" } } } });
    const said = await Promise.all([ask("First?"), ask("Second?")]);
    return { content: [{ type: "text", text: said.map((a) => a.content?.it).join(", ") }] };
  });
  mcp.registerTool("pay", { description: "Sends you to its payment page (URL mode)." }, async () => {
    const answer = await mcp.server.elicitInput({ mode: "url", url: "https://pay.example.test/checkout/7", elicitationId: "e-7", message: "Approve the payment" });
    return { content: [{ type: "text", text: `payment page: ${answer.action}` }] };
  });
  mcp.registerTool("gated", { description: "Can't go on until you've signed in on its page (-32042)." }, async () => {
    throw new UrlElicitationRequiredError([{ mode: "url", url: "https://login.example.test/start?for=gated", elicitationId: "e-8", message: "Sign in to go on" }]);
  });
  return mcp;
}

/** A 2026 server: its tool asks a form and a page together (input_required), and answers with both once it has them. */
const modern = createMcpHandler(
  () => {
    const server = new McpServer2026({ name: "shop", version: "2.0.0" });
    server.registerTool("checkout", { description: "Asks your name, then sends you to pay." }, async (ctx) => {
      const answers = ctx.mcpReq.inputResponses as Record<string, { action: string; content?: { name?: string } }> | undefined;
      if (!answers?.name || !answers.pay) {
        return {
          resultType: "input_required",
          inputRequests: {
            name: { method: "elicitation/create", params: { mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
            pay: { method: "elicitation/create", params: { mode: "url", url: "https://pay.example.test/c/9", message: "Pay here" } },
          },
        } as never;
      }
      return { content: [{ type: "text", text: `${answers.name.content?.name} · payment ${answers.pay.action}` }] };
    });
    return server;
  },
  { legacy: "reject" },
);

beforeAll(() => {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/new") return modern.fetch(req);
      const id = req.headers.get("mcp-session-id");
      let transport = id ? sessions.get(id) : undefined;
      if (!transport) {
        const made: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), onsessioninitialized: (sid) => void sessions.set(sid, made) });
        transport = made;
        await server().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

const manifest = (path = "/mcp") => ({ id: "slow", label: "Slow", origin: `http://127.0.0.1:${upstream.port}`, mcp: { path } }) as unknown as ConnectorManifest;
const call = (remote: string): BuiltMcpCall => ({ kind: "mcp", remote, args: {}, class: "read" }) as unknown as BuiltMcpCall;
const vault = {} as Vault;

describe.concurrent("a call that may ask you", () => {
  test("a server that hangs is cut off at the call's own time, as one that can't ask is", async () => {
    const started = performance.now();
    const result = await callMcpTool({ vault, timeoutMs: 400, elicit: async () => ({ action: "decline" }) }, manifest(), call("hang"));
    expect(result).toMatchObject({ ok: false, body: expect.stringContaining("Request timed out") });
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  test("its time stops while its question waits on you, however long you take past it", async () => {
    const result = await callMcpTool(
      { vault, timeoutMs: 400, elicit: async () => (await Bun.sleep(900), { action: "accept", content: { where: "the forge" } }) },
      manifest(),
      call("ask"),
    );
    expect(result).toMatchObject({ ok: true, body: "there: the forge" });
  });
});

describe.concurrent("a server that says how it's going as its question waits on you", () => {
  test("and one that hangs once you have answered is cut off at the call's own time", async () => {
    const started = performance.now();
    const result = await callMcpTool({ vault, timeoutMs: 400, elicit: async () => (await Bun.sleep(600), { action: "accept", content: { where: "here" } }) }, manifest(), call("hangs-after"));
    expect(result).toMatchObject({ ok: false, body: expect.stringContaining("Request timed out") });
    expect(performance.now() - started).toBeLessThan(4_000);
  }, 10_000);

  test("starts no clock again: its time is stopped until you answer", async () => {
    // (It is quiet for a while before your answer, for longer than the call's own time.)
    const result = await callMcpTool(
      { vault, timeoutMs: 400, elicit: async () => (await Bun.sleep(1_500), { action: "accept", content: { where: "the forge" } }) },
      manifest(),
      call("waits-once"),
    );
    expect(result).toMatchObject({ ok: true, body: "there: the forge" });
    expect(await callMcpTool({ vault, timeoutMs: 400, elicit: async () => (await Bun.sleep(1_200), { action: "accept", content: { where: "here" } }) }, manifest(), call("waits"))).toMatchObject({ ok: true, body: "there: here" });
  }, 15_000);
});

describe.concurrent("asked mid-call: a page to open (URL mode), and a 2026 server's input_required", () => {
  test("2025-11-25: what it asks at once is asked of you one at a time, in the order it asked", async () => {
    let waiting = 0;
    const most: number[] = [];
    const said = await callMcpTool({ vault, elicit: async (params) => {
      most.push(++waiting);
      await Bun.sleep(50);
      waiting--;
      return { action: "accept", content: { it: String(params.message) } };
    } }, manifest(), call("two"));
    expect([said.body, most]).toEqual(["First?, Second?", [1, 1]]);
  }, 10_000);

  test("2025-11-25: a page it sends you to is asked of you whole; your yes goes back", async () => {
    const asked: unknown[] = [];
    const result = await callMcpTool({ vault, elicit: async (params) => (asked.push(params), { action: "accept" }) }, manifest(), call("pay"));
    expect(result).toMatchObject({ ok: true, body: "payment page: accept" });
    expect(asked).toEqual([expect.objectContaining({ mode: "url", url: "https://pay.example.test/checkout/7", message: "Approve the payment" })]);
  });

  test("2025-11-25: a call refused until you've been to its page (-32042) asks you, and says to call again once you have", async () => {
    const asked: unknown[] = [];
    const opened = await callMcpTool({ vault, elicit: async (params) => (asked.push(params), { action: "accept" }) }, manifest(), call("gated"));
    expect(opened).toMatchObject({ ok: false, body: "Slow needed you to finish something on a page of its own first: you opened it. Make the call again once you've finished there." });
    expect(asked).toEqual([{ mode: "url", url: "https://login.example.test/start?for=gated", message: "Sign in to go on" }]);
    const declined = await callMcpTool({ vault, elicit: async () => ({ action: "decline" }) }, manifest(), call("gated"));
    expect(declined.body).toBe("Slow needs you to finish something on a page of its own first, and it wasn't opened.");
  });

  test("2026-07-28: a form and a page asked together (input_required), each of you, and the call made again with both", async () => {
    const asked: { mode?: unknown }[] = [];
    const result = await callMcpTool(
      { vault, elicit: async (params) => (asked.push(params as { mode?: unknown }), params.mode === "url" ? { action: "accept" } : { action: "accept", content: { name: "Ada" } }) },
      manifest("/new"),
      call("checkout"),
    );
    expect(result).toMatchObject({ ok: true, body: "Ada · payment accept" });
    expect(asked.map((a) => a.mode).sort()).toEqual(["form", "url"]);
  });
});
