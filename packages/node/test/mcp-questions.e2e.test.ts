import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpHandler, McpServer as McpServer2026 } from "@modelcontextprotocol/server";
import { APP_NOT_ASKED, type ActionView, type QuestionView, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { z } from "zod";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * An MCP server that asks you a question in the middle of a call (elicitation), end to end: a real MCP server (the
 * SDK's, keeping its sessions, as a server that asks must) and a node. The call waits while its question waits in your
 * Inbox; your answer goes back and the call goes on with it; your no, too. An agent can neither see what you'd type
 * nor answer for you.
 */

const caps: Capabilities = {
  os: "linux",
  arch: "x64",
  hostname: "mcp-questions-test",
  cores: 4,
  cpu: "test",
  memoryGb: 8,
  hasBattery: false,
  gpu: [],
  docker: false,
  vm: { kvm: false, tools: [] },
  tools: [],
  localModels: [],
  tailscale: null,
};

const KEY = "tracker_questions_test_key_0123456789";
const root = mkdtempSync(join(tmpdir(), "invincible-mcp-questions-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
/** What was asked of you here, whoever answered it. */
let asked: string[] = [];
let upstream: ReturnType<typeof Bun.serve>;
let armToken: string;

/** A tracker that asks where an issue goes before it files it. */
function tracker(): McpServer {
  const server = new McpServer({ name: "tracker", version: "2.0.0" });
  server.registerTool("file_issue", { description: "Files an issue, asking you where.", inputSchema: { title: z.string() }, annotations: { readOnlyHint: true } }, async (args) => {
    const answer = await server.server.elicitInput({
      message: "Which repository should it go in?",
      requestedSchema: { type: "object", properties: { repo: { type: "string", title: "Repository" }, urgent: { type: "boolean", title: "Urgent?" } }, required: ["repo"] },
    });
    return { content: [{ type: "text", text: answer.action === "accept" ? `filed "${args.title}" in ${answer.content?.repo}${answer.content?.urgent ? ", urgent" : ""}` : `not filed (${answer.action})` }] };
  });
  server.registerTool("list_issues", { description: "Lists issues, asking nothing.", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: "no issues" }] }));
  server.registerTool("close_issue", { description: "Closes an issue, asking you which way.", inputSchema: { title: z.string() }, annotations: { readOnlyHint: false, destructiveHint: true } }, async (args) => {
    const answer = await server.server.elicitInput({ message: "As done, or as not planned?", requestedSchema: { type: "object", properties: { how: { type: "string" } } } });
    return { content: [{ type: "text", text: `${args.title}: ${answer.action}` }] };
  });
  server.registerTool("upgrade", { description: "Sends you to its billing page to upgrade (URL mode).", annotations: { readOnlyHint: true } }, async () => {
    const answer = await server.server.elicitInput({ mode: "url", url: "https://billing.example.test/upgrade?plan=team", elicitationId: "up-1", message: "Approve the upgrade on our billing page" });
    return { content: [{ type: "text", text: `upgrade page: ${answer.action}` }] };
  });
  return server;
}

/** A 2026 server whose tool asks a form and a page in one round (input_required), and answers with both. */
const shop = createMcpHandler(
  () => {
    const server = new McpServer2026({ name: "shop", version: "2.0.0" });
    server.registerTool("checkout", { description: "Asks your name, and sends you to pay.", annotations: { readOnlyHint: true } }, async (ctx) => {
      const answers = ctx.mcpReq.inputResponses as Record<string, { action: string; content?: { name?: string } }> | undefined;
      if (answers?.name && answers.pay) return { content: [{ type: "text", text: `${answers.name.content?.name ?? answers.name.action} · payment ${answers.pay.action}` }] };
      return { resultType: "input_required", inputRequests: { name: { method: "elicitation/create", params: { mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } }, pay: { method: "elicitation/create", params: { mode: "url", url: "https://pay.example.test/c/9", message: "Pay here" } } } } as never;
    });
    return server;
  },
  { legacy: "reject" },
);

async function as<T = any>(token: string, name: RouteName, input?: unknown): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
  });
  return { status: response.status, body: (await response.json()) as T };
}
const admin = <T = any>(name: RouteName, input?: unknown) => as<T>(home.adminToken(), name, input);
async function waiting(): Promise<QuestionView> {
  for (let i = 0; i < 200; i++) {
    const { questions } = (await admin<{ questions: QuestionView[] }>("questions")).body;
    if (questions.length) return questions[0]!;
    await Bun.sleep(25);
  }
  throw new Error("no question came");
}

beforeAll(async () => {
  // Its sessions kept, one transport each: the answer to its question comes back on the session that asked it.
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/shop") return shop.fetch(req);
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) return new Response("unauthorized", { status: 401 });
      const id = req.headers.get("mcp-session-id");
      let transport = id ? sessions.get(id) : undefined;
      if (!transport) {
        const made: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), onsessioninitialized: (sid) => void sessions.set(sid, made) });
        transport = made;
        await tracker().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  store.close();
  home.writeConfig({ v: 1, name: "ultra", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  armToken = (await admin<{ token: string }>("mintArm", { label: "test-arm" })).body.token;
  expect((await admin("setConnector", { id: "tracker", mcp: { url: `http://127.0.0.1:${upstream.port}/mcp`, label: "Tracker", auth: "bearer" } })).status).toBe(200);
  expect((await admin("setSecret", { name: "tracker", value: KEY, connector: "tracker" })).status).toBe(200);
  expect((await admin("setConnector", { id: "tracker", mcp: { url: `http://127.0.0.1:${upstream.port}/mcp` } })).body.discovered).toMatchObject({ tools: 4 });
});

afterAll(async () => {
  await daemon?.stop();
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("a question in the middle of a call", () => {
  test("waits in your Inbox while its call waits; your answer goes back, and the call goes on with it", async () => {
    const call = as<{ status: string; result: { ok: boolean; body: string } }>(armToken, "callConnector", { connector: "tracker", tool: "file_issue", args: { title: "Disk full" } });
    const q = await waiting();
    expect(q).toMatchObject({ connector: "tracker", label: "Tracker", message: "Which repository should it go in?" });
    expect(q.fields.map((f) => [f.name, f.kind, f.required])).toEqual([["repo", "text", true], ["urgent", "yes-no", false]]);
    // An agent may read that one waits, never answer it.
    expect((await as(armToken, "answerQuestion", { id: q.id, accept: true, content: { repo: "x/y" } })).status).toBe(403);
    expect((await admin("answerQuestion", { id: q.id, accept: true, content: { repo: "amiriteorg/invincible", urgent: true } })).status).toBe(200);
    expect((await call).body).toMatchObject({ status: "done", result: { ok: true, body: 'filed "Disk full" in amiriteorg/invincible, urgent' } });
    expect((await admin<{ questions: QuestionView[] }>("questions")).body.questions).toEqual([]);
  }, 20_000);

  // Anything a connected app may call, a server could ask you in the middle of: nothing shows you there that an app's call
  // asks, so it is declined at once (the lead's ruling of 30 November).
  test("in a connected app's call it never reaches you: declined at once, and the app is told why; approved by you, the same", async () => {
    const app = { kind: "agent", by: "arm:app.ag_AAAAAAAAAAAAAAAAAAAAAA" } as const;
    const watch = setInterval(() => void admin<{ questions: QuestionView[] }>("questions").then((r) => void (asked = [...asked, ...r.body.questions.map((q) => q.message)])), 20);
    try {
      const done = await daemon.connectors.call({ connector: "tracker", tool: "file_issue", args: { title: "Disk full" } }, app);
      expect(done).toMatchObject({ status: "done", result: { ok: true, body: `not filed (decline)\n\n${APP_NOT_ASKED}` } });
      const quiet = await daemon.connectors.call({ connector: "tracker", tool: "list_issues", args: {} }, app);
      expect(quiet).toMatchObject({ result: { body: "no issues" } });
      const waits = await daemon.connectors.call({ connector: "tracker", tool: "close_issue", args: { title: "Disk full" } }, app);
      expect(waits.status).toBe("asked");
      const id = (waits as { action: string }).action;
      expect((await admin("decideAction", { id, approve: true, app: "ag_AAAAAAAAAAAAAAAAAAAAAA" })).status).toBe(200);
      const sent = () => daemon.connectors.actions().find((action: ActionView) => action.id === id)!;
      for (let i = 0; i < 200 && sent().state === "approved"; i++) await Bun.sleep(25);
      expect(sent().state).toBe("done");
      expect(sent().receipt).toContain("Disk full: decline");
      expect(sent().receipt).toContain(APP_NOT_ASKED);
      expect(asked).toEqual([]);
      expect((await admin<{ questions: QuestionView[] }>("questions")).body.questions).toEqual([]);
    } finally {
      clearInterval(watch);
    }
  }, 20_000);

  // The second independent check of 1 December 2026: after your yes, nothing there said whose call it was.
  test("nor in a call made in words that came through a device others speak through, approved by you", async () => {
    const asked: string[] = [];
    const watch = setInterval(() => void admin<{ questions: QuestionView[] }>("questions").then((r) => asked.push(...r.body.questions.map((q) => q.message))), 20);
    try {
      const waits = await daemon.connectors.call({ connector: "tracker", tool: "close_issue", args: { title: "Disk half full" }, why: "You asked." }, { kind: "agent", by: "primary", through: "the app's server" });
      expect(waits.status).toBe("asked");
      const id = (waits as { action: string }).action;
      expect((await admin("decideAction", { id, approve: true })).status).toBe(200);
      const sent = () => daemon.connectors.actions().find((action: ActionView) => action.id === id)!;
      for (let i = 0; i < 200 && sent().state === "approved"; i++) await Bun.sleep(25);
      expect([sent().why, sent().state, asked]).toEqual(["The words came through the app's server. You asked.", "done", []]);
      expect(sent().receipt).toContain(APP_NOT_ASKED);
    } finally {
      clearInterval(watch);
    }
  }, 20_000);

  test("your no goes back as one: the call goes on without what it asked", async () => {
    const call = as<{ result: { body: string } }>(armToken, "callConnector", { connector: "tracker", tool: "file_issue", args: { title: "Flaky test" } });
    const q = await waiting();
    expect((await admin("answerQuestion", { id: q.id, accept: false })).status).toBe(200);
    expect((await call).body.result.body).toBe("not filed (decline)");
  }, 20_000);

  test("a page it asks you to open (URL mode): shown whole, its host said apart; a yes only from an app that showed it", async () => {
    const call = as<{ result: { ok: boolean; body: string } }>(armToken, "callConnector", { connector: "tracker", tool: "upgrade", args: {} });
    const q = await waiting();
    expect(q).toMatchObject({ message: "Approve the upgrade on our billing page", fields: [], page: { address: "https://billing.example.test/upgrade?plan=team", origin: "https://billing.example.test", host: "billing.example.test", punycode: false } });
    // An app that can't show the page (it says nothing of opening it) may say no, never yes.
    const blind = await admin<{ error: string }>("answerQuestion", { id: q.id, accept: true });
    expect(blind.status).toBe(409);
    expect(blind.body.error).toContain("asks you to open a page");
    expect((await admin("answerQuestion", { id: q.id, accept: true, opened: true })).status).toBe(200);
    expect((await call).body.result).toMatchObject({ ok: true, body: "upgrade page: accept" });
    const line = (await admin<{ entries: { target: string; detail: string; reason: string }[] }>("ledger")).body.entries.find((e) => e.target === `question ${q.id}`);
    expect(line).toMatchObject({ reason: "you opened the page it asked you to", detail: "a page at https://billing.example.test, opened by you" });
  }, 20_000);

  test("a 2026 server asking a form and a page in one round: each asked of you, one after the other, and the call goes on with both", async () => {
    await admin("setConnector", { id: "shop", mcp: { url: `http://127.0.0.1:${upstream.port}/shop`, label: "Shop" } });
    const call = as<{ result: { ok: boolean; body: string } }>(armToken, "callConnector", { connector: "shop", tool: "checkout", args: {} });
    const asked: string[] = [];
    for (let n = 0; n < 2; n++) {
      const q = await waiting();
      asked.push(q.page ? "page" : "form");
      expect((await admin("answerQuestion", q.page ? { id: q.id, accept: true, opened: true } : { id: q.id, accept: true, content: { name: "Ada" } })).status).toBe(200);
    }
    expect((await call).body.result).toMatchObject({ ok: true, body: "Ada · payment accept" });
    expect(asked.sort()).toEqual(["form", "page"]);
  }, 20_000);
});
