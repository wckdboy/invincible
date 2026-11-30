import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { McpServer as McpServer2025 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { BuiltMcpCall, ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, type McpProgress, taskPace } from "../src/mcp-connectors.ts";

/*
 * Long tool calls: one that says how it's going (MCP's progress) keeps its time going and is shown so; one you stop is
 * stopped at its server; and one its server answers with a task (MCP 2026-07-28's tasks extension) is asked about at the
 * pace it sets until it ends, its questions asked of you, and outlives the wait for it. A real 2025 server (the 1.32
 * SDK's) and a 2026 one written out here, as the extension's spec has it (the SDK has no tasks of its own); nothing
 * leaves this machine.
 */

let upstream: ReturnType<typeof Bun.serve>;
const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
const heard: { method: string; name: string | null; at: number; params: Record<string, unknown> }[] = [];
let stoppedAt2025 = false;
/** What a 2025 server that keeps no session is asked. */
const statelessHeard: string[] = [];
/** Called once `forever` has begun at its server. */
let begun: () => void = () => {};

function legacy(): McpServer2025 {
  const server = new McpServer2025({ name: "builder", version: "1.0.0" });
  server.registerTool("build", { description: "Builds, saying how far it's got." }, async (extra) => {
    for (let step = 1; step <= 4; step++) {
      await Bun.sleep(900);
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken: extra._meta!.progressToken!, progress: step, total: 4, message: `Step ${step} of 4` } });
    }
    return { content: [{ type: "text", text: "built" }] };
  });
  server.registerTool("forever", { description: "Never ends." }, async (extra) => {
    await new Promise<void>((done) => (extra.signal.addEventListener("abort", () => ((stoppedAt2025 = true), done())), begun()));
    return { content: [{ type: "text", text: "stopped" }] };
  });
  return server;
}

/** A 2026 server whose `report` tool answers with a task: working, then a question for you, then done (or as `plan` says). */
const plan: { never?: boolean; fails?: boolean; garbled?: unknown; pace?: number } = {};
const tasks = new Map<string, { polls: number; answered: unknown; cancelled: boolean }>();
function modern(body: { id: number; method: string; params?: Record<string, unknown> }): Record<string, unknown> {
  const done = (result: Record<string, unknown>) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
  if (body.method === "server/discover") {
    return done({ supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "reports", version: "1.0.0" } }, ttlMs: 0, cacheScope: "private" });
  }
  if (body.method === "tools/call") {
    const taskId = `task-${tasks.size + 1}`;
    tasks.set(taskId, { polls: 0, answered: null, cancelled: false });
    return { jsonrpc: "2.0", id: body.id, result: { resultType: "task", taskId, status: "working", statusMessage: "Started", createdAt: "2026-11-30T10:00:00Z", lastUpdatedAt: "2026-11-30T10:00:00Z", ttlMs: 60_000, pollIntervalMs: plan.pace ?? 10 } };
  }
  const task = tasks.get(String(body.params?.taskId));
  if (!task) return { jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "no such task" } };
  const at = { taskId: String(body.params!.taskId), createdAt: "2026-11-30T10:00:00Z", lastUpdatedAt: "2026-11-30T10:00:01Z", ttlMs: 60_000, pollIntervalMs: plan.pace ?? 10 };
  if (body.method === "tasks/cancel") return (task.cancelled = true), done({});
  if (body.method === "tasks/update") return (task.answered = (body.params!.inputResponses as Record<string, unknown>).where), done({});
  task.polls++;
  if (plan.garbled !== undefined) return done({ ...at, status: "completed", result: plan.garbled });
  if (plan.fails) return done({ ...at, status: "failed", error: { code: -32603, message: "the printer is on fire" } });
  if (plan.never || task.cancelled) return done({ ...at, status: task.cancelled ? "cancelled" : "working", statusMessage: `Still going (${task.polls})` });
  if (!task.answered) return done({ ...at, status: "input_required", statusMessage: "Needs a place", inputRequests: { where: { method: "elicitation/create", params: { mode: "form", message: "Where to?", requestedSchema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] } } } } });
  return done({ ...at, status: "completed", result: { content: [{ type: "text", text: `report sent to ${(task.answered as { content?: { place?: string } }).content?.place}` }] } });
}

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/new") {
        const body = (await req.json()) as { id: number; method: string; params?: Record<string, unknown> };
        heard.push({ method: body.method, name: req.headers.get("mcp-name"), at: performance.now(), params: body.params ?? {} });
        if (body.id === undefined) return new Response(null, { status: 202 });
        return Response.json(modern(body));
      }
      if (path === "/stateless") {
        statelessHeard.push(((await req.clone().json().catch(() => ({}))) as { method?: string }).method ?? req.method);
        const each = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await legacy().connect(each);
        return each.handleRequest(req);
      }
      // (Keeping its sessions, as a 2025 server that can be told a call was stopped does: it hears it in the call's session.)
      const id = req.headers.get("mcp-session-id");
      let transport = id ? sessions.get(id) : undefined;
      if (!transport) {
        const made: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), onsessioninitialized: (sid) => void sessions.set(sid, made) });
        transport = made;
        await legacy().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });
});
afterAll(() => upstream?.stop(true));

const manifest = (path: string) => ({ id: "reports", label: "Reports", origin: `http://127.0.0.1:${upstream.port}`, mcp: { path }, tools: {} }) as unknown as ConnectorManifest;
const call = (remote: string): BuiltMcpCall => ({ kind: "mcp", remote, args: {}, class: "read", target: `mcp ${remote}` }) as BuiltMcpCall;
const vault = {} as Vault;

describe("a long call", () => {
  test("that says how it's going: shown so, and its time starts again each time it does", async () => {
    const said: McpProgress[] = [];
    const result = await callMcpTool({ vault, timeoutMs: 2_500, progress: (p) => said.push(p) }, manifest("/old"), call("build"));
    expect(result).toMatchObject({ ok: true, body: "built" });
    expect(said).toEqual([1, 2, 3, 4].map((n) => ({ done: n, total: 4, message: `Step ${n} of 4` })));
    // (3.6 s of work on a 2.5 s clock: only its saying so kept it going.)
    expect(result.durationMs).toBeGreaterThan(2_500);
  }, 20_000);

  test("stopped by you: its server hears it, and the answer says so", async () => {
    const stop = new AbortController();
    begun = () => stop.abort(new Error("you stopped it"));
    const result = await callMcpTool({ vault, signal: stop.signal }, manifest("/old"), call("forever"));
    expect(result).toMatchObject({ ok: false, body: "Stopped by you before Reports answered." });
    const end = Date.now() + 10_000;
    while (!stoppedAt2025 && Date.now() < end) await Bun.sleep(20);
    expect(stoppedAt2025).toBe(true);
  }, 20_000);
});

describe("a long call at a server that keeps no session", () => {
  /** A network on which the notice that a call was stopped takes `ms` to leave. */
  const slow = (ms: number) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes("notifications/cancelled")) {
        await Bun.sleep(ms);
        init?.signal?.throwIfAborted();
      }
      return fetch(url, init);
    }) as typeof fetch;

  test("stopped by you, or out of time: its server hears it, however long the notice takes to leave", async () => {
    const stop = new AbortController();
    begun = () => stop.abort(new Error("you stopped it"));
    expect(await callMcpTool({ vault, signal: stop.signal, fetch: slow(300) }, manifest("/stateless"), call("forever"))).toMatchObject({ ok: false });
    expect(statelessHeard.filter((m) => m !== "GET")).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/call", "notifications/cancelled"]);
    begun = () => {};
    statelessHeard.length = 0;
    expect(await callMcpTool({ vault, timeoutMs: 1_000, fetch: slow(300) }, manifest("/stateless"), call("forever"))).toMatchObject({ ok: false });
    expect(statelessHeard.at(-1)).toBe("notifications/cancelled");
  }, 20_000);

  test("one whose notice never leaves is left to it: your Stop waits on no server", async () => {
    const stop = new AbortController();
    let at = 0;
    begun = () => ((at = performance.now()), stop.abort(new Error("you stopped it")));
    expect(await callMcpTool({ vault, signal: stop.signal, fetch: slow(60_000) }, manifest("/stateless"), call("forever"))).toMatchObject({ ok: false });
    expect(performance.now() - at).toBeLessThan(8_000);
  }, 20_000);
});

describe("a task (MCP 2026-07-28's tasks extension)", () => {
  test("asked about until it ends, no more than once a second, each ask naming it; its question asked of you; its result the call's", async () => {
    heard.length = 0;
    const said: McpProgress[] = [];
    const asked: unknown[] = [];
    const result = await callMcpTool(
      { vault, timeoutMs: 5_000, progress: (p) => said.push(p), elicit: async (params) => (asked.push(params), { action: "accept", content: { place: "the board" } }) },
      manifest("/new"),
      call("report"),
    );
    expect(result).toMatchObject({ ok: true, body: "report sent to the board" });
    const toolCall = heard.find((h) => h.method === "tools/call")!;
    expect((toolCall.params._meta as Record<string, { extensions?: Record<string, unknown> }>)["io.modelcontextprotocol/clientCapabilities"]?.extensions).toEqual({ "io.modelcontextprotocol/tasks": {} });
    const polls = heard.filter((h) => h.method === "tasks/get");
    expect(polls.length).toBe(2);
    expect(polls.every((p) => p.name === "task-1")).toBe(true);
    expect(polls[1]!.at - polls[0]!.at).toBeGreaterThanOrEqual(950);
    expect(heard.find((h) => h.method === "tasks/update")).toMatchObject({ name: "task-1", params: { taskId: "task-1", inputResponses: { where: { action: "accept", content: { place: "the board" } } } } });
    expect(asked).toEqual([{ mode: "form", message: "Where to?", requestedSchema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] } }]);
    expect(said.map((p) => p.message)).toEqual(["Started", "Needs a place", "Done"]);
  }, 30_000);

  test("one that fails says why; the pace follows the server within 1 to 30 s", async () => {
    plan.fails = true;
    try {
      expect(await callMcpTool({ vault }, manifest("/new"), call("report"))).toMatchObject({ ok: false, body: "Reports's task failed: the printer is on fire" });
    } finally {
      plan.fails = false;
    }
    expect([taskPace(10, 2000), taskPace(5000, 2000), taskPace(120_000, 2000), taskPace(undefined, 2000), taskPace(undefined, 29_000)]).toEqual([1000, 5000, 30_000, 3000, 30_000]);
  }, 30_000);

  test("the wait between asks is the node's own, never the server's silence: a pace longer than the call's clock doesn't cut it off", async () => {
    plan.pace = 2_500;
    try {
      expect(await callMcpTool({ vault, timeoutMs: 2_000, elicit: async () => ({ action: "accept", content: { place: "the board" } }) }, manifest("/new"), call("report"))).toMatchObject({ ok: true, body: "report sent to the board" });
    } finally {
      delete plan.pace;
    }
  }, 30_000);

  test("one that ends with no result a tool gives is said so, never read as one", async () => {
    try {
      for (const garbled of [{ content: "nope" }, { content: [{ type: 7 }] }, { content: [null] }, "done", null]) {
        plan.garbled = garbled;
        expect(await callMcpTool({ vault }, manifest("/new"), call("report"))).toMatchObject({ ok: false, body: "Reports's task ended with no result a tool gives" });
      }
    } finally {
      delete plan.garbled;
    }
  }, 30_000);

  test("past the longest it is waited for, it is left to go on at the server, and the answer says so", async () => {
    plan.never = true;
    heard.length = 0;
    try {
      const result = await callMcpTool({ vault, maxWaitMs: 3_000 }, manifest("/new"), call("report"));
      expect(result.ok).toBe(false);
      expect(result.body.replace(/task-\d+/, "task-N")).toBe("Reports is still working on it (its task task-N): Invincible stopped waiting after 3 seconds, and the task goes on at the server.");
      expect(heard.some((h) => h.method === "tasks/cancel")).toBe(false);
    } finally {
      plan.never = false;
    }
  }, 30_000);

  test("stopped by you: its server is asked to stop the task", async () => {
    plan.never = true;
    heard.length = 0;
    const stop = new AbortController();
    const asked = setInterval(() => heard.some((h) => h.method === "tasks/get") && stop.abort(new Error("you stopped it")), 20);
    try {
      const result = await callMcpTool({ vault, signal: stop.signal }, manifest("/new"), call("report"));
      expect(result).toMatchObject({ ok: false, body: "Stopped by you before Reports answered." });
      const cancel = heard.find((h) => h.method === "tasks/cancel");
      const taskId = String(cancel?.params.taskId);
      expect(taskId).toMatch(/^task-\d+$/);
      expect(cancel?.name).toBe(taskId);
    } finally {
      clearInterval(asked);
      plan.never = false;
    }
  }, 30_000);
});
