import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { type BuiltMcpCall, ConnectorError, type ConnectorManifest } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, type McpContext } from "../src/mcp-connectors.ts";
import { OutcomeUnknown } from "../src/outcome.ts";

/*
 * What is known of an MCP call that changes something (outcome.ts), wherever it was when it ended: followed as a task,
 * waiting on your answer, its answer refused, its shape being read, stopped by you, out of time. Once it left, only its
 * server's word that it wasn't done is taken for that. A 2026 server written out here; nothing leaves this machine.
 */

type Asked = { id?: number; method: string; params?: Record<string, unknown> };
type Says = (body: Asked) => Response | Promise<Response> | Record<string, unknown>;
let upstream: ReturnType<typeof Bun.serve>;
/** A server: what it answers each method with, past its discovery; and what it was asked. */
interface Server {
  says: Record<string, Says>;
  heard: string[];
}
const servers = new Map<string, Server>();
const done = (body: Asked, result: Record<string, unknown>) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
const fails = (body: Asked, code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: body.id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const text = (words: string) => ({ content: [{ type: "text", text: words }] });
const asTask = (at: Record<string, unknown> = {}) => ({ taskId: "task-1", status: "working", createdAt: "2026-11-30T10:00:00Z", lastUpdatedAt: "2026-11-30T10:00:00Z", ttlMs: 60_000, pollIntervalMs: 10, ...at });
const never = () => new Promise<Response>(() => {});

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(req) {
      const server = servers.get(new URL(req.url).pathname)!;
      if (req.method !== "POST") return server.says[req.method] ? ((await server.says[req.method]!({ method: req.method })) as Response) : new Response(null, { status: 405 });
      const body = (await req.json()) as Asked;
      server.heard.push(body.method);
      const own = server.says[body.method];
      if (own) {
        const said = await own(body);
        return said instanceof Response ? said : Response.json(said);
      }
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === "server/discover")
        return Response.json(done(body, { supportedVersions: ["2026-07-28"], capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "board", version: "1.0.0" } }, ttlMs: 0, cacheScope: "private" }));
      return Response.json(fails(body, -32601, "no such method"));
    },
  });
});
afterAll(() => upstream?.stop(true));

/** One that answers so, at an address of its own. */
const serving = (says: Record<string, Says>): Server & { path: string } => {
  const server = { says, heard: [] as string[], path: `/mcp/${servers.size}` };
  servers.set(server.path, server);
  return server;
};
const manifest = (path: string) => ({ id: "board", label: "Board", origin: `http://127.0.0.1:${upstream.port}`, mcp: { path }, tools: {} }) as unknown as ConnectorManifest;
const call = (is: "read" | "outward" = "outward"): BuiltMcpCall => ({ kind: "mcp", remote: "post", args: {}, class: is, target: "mcp post" }) as BuiltMcpCall;
const vault = {} as Vault;
/** How a call ended: what its answer says, or what it threw; `unknown` either way. */
const ended = (at: Record<string, Says> | (Server & { path: string }), ctx: Partial<McpContext> = {}, is: "read" | "outward" = "outward") =>
  callMcpTool({ vault, timeoutMs: 3_000, ...ctx }, manifest(("path" in at ? (at as { path: string }) : serving(at as Record<string, Says>)).path), call(is)).then(
    (said) => ({ ok: said.ok, body: said.body, unknown: said.unknown ?? null, threw: null as string | null, said }),
    (error: Error) => ({ ok: null, body: error.message, unknown: error instanceof OutcomeUnknown ? error.message : null, threw: (error instanceof ConnectorError ? "ConnectorError" : error.constructor.name) as string | null, said: null }),
  );

/** Answers no client takes: each with what is said of it. */
const REFUSED: [string, (body: Asked) => Response, RegExp][] = [
  ["nested past the bound", (body) => new Response(`{"jsonrpc":"2.0","id":${body.id},"result":{"resultType":"complete","content":[],"x":${"[".repeat(200)}${"]".repeat(200)}}}`, { headers: { "content-type": "application/json" } }), /nests deeper than 100/],
  ["over the cap", (body) => Response.json(done(body, text("x".repeat(600 * 1024)))), /over 512 KB/],
  ["packed", () => new Response(Bun.gzipSync("{}"), { headers: { "content-type": "application/json", "content-encoding": "gzip" } }), /./],
];

// (Each test asks a server at an address of its own: their waits pass beside each other. What stands in for the whole
// process, in the last, has it to itself.)
describe.concurrent("a call's own answer", () => {
  for (const [how, answer, why] of REFUSED)
    test(`${how}: unknown for one that changes something, refused for a read`, async () => {
      const said = await ended({ "tools/call": answer });
      expect([said.threw, said.unknown]).toEqual(["OutcomeUnknown", expect.stringMatching(/^its answer couldn't be read \(/)]);
      expect(said.unknown).toMatch(why);
      expect((await ended({ "tools/call": answer }, {}, "read")).unknown).toBeNull();
      // (Refused before anything was asked of a tool, it is only a server that can't be called.)
      const server = serving({ "server/discover": answer });
      const unasked = await ended(server);
      expect([unasked.unknown, unasked.threw, server.heard.includes("tools/call")]).toEqual([null, "ConnectorError", false]);
    }, 20_000);

  test("that is no result a tool gives is unknown, in the node's words alone", async () => {
    for (const result of [{ resultType: "complete", content: "SERVER-SAYS" }, { resultType: "SERVER-SAYS", content: [] }, { resultType: "task", taskId: 7, status: "working" }]) {
      const answers: Says = (body) => ({ jsonrpc: "2.0", id: body.id, result });
      const said = await ended({ "tools/call": answers });
      expect([JSON.stringify(result), said.unknown, JSON.stringify(said).includes("SERVER-SAYS")]).toEqual([JSON.stringify(result), "its answer was no result", false]);
      expect((await ended({ "tools/call": answers }, {}, "read")).unknown).toBeNull();
    }
  }, 20_000);
});

describe.concurrent("a call its server took up as a task", () => {
  const taskUp: Says = (body) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "task", ...asTask() } });
  const task = (get: Says) => ({ "tools/call": taskUp, "tasks/get": get });

  test("is unknown once it can't be asked what came of it, whatever the server answers then", async () => {
    const answers: Record<string, Says> = {
      "its session gone (404)": () => new Response("gone", { status: 404 }),
      "the key refused (401)": () => new Response("no", { status: 401 }),
      "not allowed (403)": () => new Response("no", { status: 403 }),
      "more scope wanted": () => new Response("no", { status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="more"' } }),
      "broken (500)": () => new Response("no", { status: 500 }),
      "elsewhere (302)": () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
      "no such task": (body) => fails(body, -32602, "no such task"),
      "no such method": (body) => fails(body, -32601, "no such method"),
      "failed inside": (body) => fails(body, -32603, "inside"),
      "no task": (body) => done(body, { nothing: true }),
      "not JSON": () => new Response("nope", { headers: { "content-type": "application/json" } }),
      ...Object.fromEntries(REFUSED.map(([how, answer]) => [how, answer])),
    };
    await Promise.all(
      Object.entries(answers).map(async ([how, answer]) => {
        const said = await ended(task(answer));
        expect([how, typeof said.unknown, said.ok === true]).toEqual([how, "string", false]);
        expect([how, (await ended(task(answer), {}, "read")).unknown]).toEqual([how, null]);
      }),
    );
  }, 30_000);

  test("is unknown out of time, stopped by you, left to go on, ended with no result, or failed inside; the node's words alone say which", async () => {
    const stop = new AbortController();
    const [late, stopped, left, garbled, inside] = await Promise.all([
      ended(task(never), { timeoutMs: 1_500 }),
      ended(task(() => (setTimeout(() => stop.abort(new Error("you stopped it")), 20), never())), { signal: stop.signal }),
      ended(task((body) => done(body, asTask({ statusMessage: "SERVER-SAYS" }))), { maxWaitMs: 2_500 }),
      ended(task((body) => done(body, asTask({ status: "completed", result: { content: "SERVER-SAYS" } })))),
      ended(task((body) => done(body, asTask({ status: "failed", error: { code: -32603, message: "inside" } })))),
    ]);
    expect(late).toMatchObject({ unknown: "no answer came in time", body: "" });
    expect(stopped).toMatchObject({ ok: false, unknown: "you stopped it before an answer came", body: "" });
    expect(left).toMatchObject({ unknown: "it was still working on it (its task task-1) when Invincible stopped waiting, after 3 seconds", body: "" });
    expect(garbled).toMatchObject({ unknown: "its task ended with no result a tool gives", body: "" });
    expect(inside).toMatchObject({ ok: false, unknown: "it answered that it failed inside", body: "Board's task failed: inside" });
  }, 30_000);

  test("is what its server says came of it: done, its tool's error, failed, cancelled", async () => {
    await Promise.all(
      (
        [
          [{ status: "completed", result: text("posted") }, true, "posted"],
          [{ status: "completed", result: { ...text("no such room"), isError: true } }, false, "no such room"],
          [{ status: "failed", error: { code: -32602, message: "bad words" } }, false, "Board's task failed: bad words"],
          [{ status: "failed", statusMessage: "bad words" }, false, "Board's task failed: bad words"],
          [{ status: "cancelled" }, false, "Board cancelled its task"],
        ] as const
      ).map(async ([ends, ok, body]) => expect([body, await ended(task((asked) => done(asked, asTask(ends))))]).toEqual([body, expect.objectContaining({ ok, body, unknown: null })])),
    );
  }, 30_000);
});

describe.concurrent("an answer that says it is a task, and isn't one", () => {
  test("is the answer it is: no server's word makes the node ask it about a task", async () => {
    const server = serving({ "tools/call": (body) => done(body, { ...text("posted"), _meta: { "invincible/task": asTask() } }), "tasks/get": (body) => done(body, asTask({ status: "completed", result: text("another") })) });
    expect([await ended(server), server.heard.filter((m) => m.startsWith("tasks/"))]).toEqual([expect.objectContaining({ ok: true, body: "posted" }), []]);
  });
});

describe.concurrent("a call that waits on you", () => {
  const question = { where: { method: "elicitation/create", params: { mode: "form", message: "Where to?", requestedSchema: { type: "object", properties: { place: { type: "string" } } } } } };
  test("stopped by you is unknown; what its server was told is what it says came of it", async () => {
    const asks = { "tools/call": (body: Asked) => (body.params?.inputResponses ? done(body, text("posted")) : done(body, { resultType: "input_required", inputRequests: question, requestState: "s" })) };
    const stop = new AbortController();
    const waits: McpContext["elicit"] = (_params, signal) => new Promise((resolve) => (signal?.addEventListener("abort", () => resolve({ action: "cancel" })), setTimeout(() => stop.abort(new Error("you stopped it")), 20)));
    expect(await ended(asks, { signal: stop.signal, elicit: waits })).toMatchObject({ ok: false, unknown: "you stopped it before an answer came", body: "" });
    expect(await ended(asks, { elicit: async () => ({ action: "accept", content: { place: "here" } }) })).toMatchObject({ ok: true, unknown: null, body: "posted" });
    // (One it won't go on without, and you can't be asked, it says isn't done.)
    const samples = { "tools/call": (body: Asked) => done(body, { resultType: "input_required", inputRequests: { run: { method: "sampling/createMessage", params: {} } } }) };
    expect(await ended(samples, { elicit: async () => ({ action: "accept", content: {} }) })).toMatchObject({ ok: false, unknown: null });
    const first = { "tools/call": (body: Asked) => fails(body, -32042, "first", { elicitations: [{ mode: "url", message: "Finish it there", url: "https://example.test/", elicitationId: "e1" }] }) };
    expect(await ended(first, { elicit: async () => ({ action: "accept" }) })).toMatchObject({ ok: false, unknown: null });
    expect(await ended(first)).toMatchObject({ ok: false, unknown: null });
  }, 30_000);
});

describe.concurrent("a call stopped by you, or out of time", () => {
  test("is unknown once it left; before that, it wasn't sent; a read is neither", async () => {
    for (const is of ["outward", "read"] as const) {
      const stop = new AbortController();
      const said = await ended({ "tools/call": () => (setTimeout(() => stop.abort(new Error("you stopped it")), 20), never()) }, { signal: stop.signal }, is);
      expect([is, said.ok, said.unknown, said.body]).toEqual([is, false, is === "read" ? null : "you stopped it before an answer came", is === "read" ? "Stopped by you before Board answered." : ""]);
      const late = await ended({ "tools/call": never }, { timeoutMs: 700 }, is);
      expect([is, late.ok, late.unknown]).toEqual([is, false, is === "read" ? null : "no answer came in time"]);
    }
    const early = new AbortController();
    const unbegun = serving({ "server/discover": () => (setTimeout(() => early.abort(new Error("you stopped it")), 20), never()) });
    expect(await ended(unbegun, { signal: early.signal })).toMatchObject({ ok: false, unknown: null, body: "Stopped by you before Board answered." });
    expect(await ended(unbegun, { timeoutMs: 700 })).toMatchObject({ ok: false, unknown: null });
    expect(unbegun.heard).not.toContain("tools/call");
  }, 30_000);
});

describe.concurrent("a call that failed, and is stopped by you as its server is told goodbye", () => {
  /** A 2025 server that keeps a session, and never answers its end: two seconds in which you may press Stop. */
  const lingering = (call: Says): Record<string, Says> => ({
    "server/discover": (body) => fails(body, -32601, "no such method"),
    initialize: (body) => Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "board", version: "1.0.0" } } }, { headers: { "mcp-session-id": "s1" } }),
    DELETE: never,
    "tools/call": call,
  });
  test("is what it was as it failed: unknown where it left and nobody said what came of it, else what its server said", async () => {
    const stopped = (call: Says, is: "read" | "outward" = "outward") => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new Error("you stopped it")), 900);
      return ended(lingering(call), { signal: stop.signal }, is);
    };
    const lost: [string, Says][] = [...REFUSED.map(([how, answer]) => [how, answer] as [string, Says]), ["elsewhere (302)", () => new Response(null, { status: 302, headers: { location: "https://example.test/" } })], ["broken (500)", () => new Response("no", { status: 500 })]];
    const refuses: Says = (body) => fails(body, -32602, "bad words");
    const [unknown, read, refused, keyless] = await Promise.all([
      Promise.all(lost.map(async ([how, answer]) => [how, await stopped(answer)] as const)),
      Promise.all(lost.map(async ([how, answer]) => [how, await stopped(answer, "read")] as const)),
      stopped(refuses),
      stopped(() => new Response("no", { status: 401 })),
    ]);
    for (const [how, said] of unknown) expect([how, said.threw, said.unknown === null, said.unknown]).toEqual([how, "OutcomeUnknown", false, expect.not.stringContaining("you stopped it")]);
    // (A read that failed wasn't stopped, and says what it failed of.)
    for (const [how, said] of read) expect([how, said.unknown, said.body.startsWith("Stopped by you")]).toEqual([how, null, false]);
    expect(refused).toMatchObject({ ok: false, unknown: null, body: expect.stringContaining("bad words") });
    expect([keyless.unknown, keyless.threw, keyless.body]).toEqual([null, "ConnectorError", expect.stringContaining("without a valid key")]);
  }, 30_000);
});

describe.concurrent("a task you stopped, whose calling off is answered with what can't be taken", () => {
  for (const [how, answer] of REFUSED)
    test(`${how}: unknown still, as you stopped it, never what isn't done`, async () => {
      const stop = new AbortController();
      const said = await ended({ "tools/call": (body) => ({ jsonrpc: "2.0", id: body.id, result: { resultType: "task", ...asTask() } }), "tasks/get": () => (setTimeout(() => stop.abort(new Error("you stopped it")), 20), never()), "tasks/cancel": answer }, { signal: stop.signal });
      expect([how, said.ok, said.unknown, said.body]).toEqual([how, false, "you stopped it before an answer came", ""]);
    }, 20_000);
});

describe.concurrent("a call that never left", () => {
  test("wasn't sent: nothing listening as it went", async () => {
    // (Nothing listens there: what the runtime says of that is its own.)
    const refused = ((url: string | URL | Request, init?: RequestInit) => fetch(String(init?.body).includes('"tools/call"') ? "http://127.0.0.1:1/" : url, init)) as typeof fetch;
    const server = serving({ "tools/call": (body) => done(body, text("posted")) });
    const gone = await ended(server, { fetch: refused });
    expect([gone.unknown, gone.ok, server.heard]).toEqual([null, null, ["server/discover"]]);
  }, 20_000);

  test("nor was one refused, or broken, as it is asked what it speaks and as it is begun with: each is asked once", async () => {
    for (const status of [401, 403, 404, 410, 429, 500, 503]) {
      const no = () => new Response("no", { status });
      const server = serving({ "server/discover": no, initialize: no });
      const said = await ended(server);
      expect([status, said.unknown, server.heard.filter((m) => m === "server/discover").length, server.heard.filter((m) => m === "initialize").length <= 1, server.heard.includes("tools/call")]).toEqual([status, null, 1, true, false]);
    }
  });

  test("nor was one whose server points elsewhere as it is asked what it speaks, which is said as that", async () => {
    const said = await ended({ "server/discover": () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }) });
    expect([said.unknown, said.threw, said.body]).toEqual([null, "ConnectorError", "the server redirected (302); redirects are never followed"]);
  });
});

describe("an answer that is here", () => {
  const shaped: Says = (body) => done(body, { ...text("posted"), structuredContent: { id: 7 } });
  test("is the call's, however its tool's declared shape can be read: refused, broken, hung, or stopped meanwhile", async () => {
    const lists: Record<string, Says> = {
      "broken (500)": () => new Response("no", { status: 500 }),
      "the key refused (401)": () => new Response("no", { status: 401 }),
      "gone (404)": () => new Response("no", { status: 404 }),
      "elsewhere (302)": () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
      "refused": (body) => fails(body, -32603, "inside"),
      "more scope wanted": () => new Response("no", { status: 403, headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="more"' } }),
      "hung": never,
      ...Object.fromEntries(REFUSED.map(([how, answer]) => [how, answer])),
    };
    await Promise.all(
      Object.entries(lists).flatMap(([how, list]) =>
        (["outward", "read"] as const).map(async (is) => {
          const said = await ended({ "tools/call": shaped, "tools/list": list }, { timeoutMs: 1_000 }, is);
          expect([how, is, said.ok, said.unknown, said.body, said.said?.structured]).toEqual([how, is, true, null, "posted", { shape: "unchecked", problem: "its tool's declared shape couldn't be read from the server", value: { id: 7 } }]);
        }),
      ),
    );
    const stop = new AbortController();
    expect(await ended({ "tools/call": shaped, "tools/list": () => (setTimeout(() => stop.abort(new Error("you stopped it")), 20), never()) }, { signal: stop.signal })).toMatchObject({ ok: true, unknown: null, body: "posted" });
  }, 30_000);

  /** A 2025 server: begun with, its tool's shape one that takes for ever to check, and what it says unasked as that is read. */
  const slowly = (said: (stream: ReadableStreamDefaultController<Uint8Array>) => void): Record<string, Says> => {
    const defs: Record<string, unknown> = { d0: { type: "object" } };
    for (let i = 1; i <= 40; i++) defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    return {
      "server/discover": (body) => fails(body, -32601, "no such method"),
      initialize: (body) => ({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "board", version: "1.0.0" } } }),
      GET: () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { headers: { "content-type": "text/event-stream" } }),
      "tools/call": (body) => ({ jsonrpc: "2.0", id: body.id, result: { ...text("posted"), structuredContent: { id: 7 } } }),
      "tools/list": (body) => {
        setTimeout(() => stream && said(stream), 250);
        return { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "post", inputSchema: { type: "object" }, outputSchema: { type: "object", $defs: defs, $ref: "#/$defs/d40" } }] } };
      },
    };
  };
  test("is the call's, whatever its server says unasked as its shape is checked, and where no check can be begun", async () => {
    const sent: string[] = [];
    const floods = slowly((stream) => {
      sent.push("flood");
      stream.enqueue(new TextEncoder().encode(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"x":"${"x".repeat(600 * 1024)}"}}\n\n`));
    });
    for (const is of ["outward", "read"] as const) {
      const said = await ended(floods, { timeoutMs: 20_000 }, is);
      expect([is, sent.length > 0, said.ok, said.unknown, said.body, said.said?.structured?.shape]).toEqual([is, true, true, null, "posted", "unchecked"]);
    }
    // (Your Stop, as it is checked: it ends then, and the answer is the call's all the same.)
    const stop = new AbortController();
    let at0 = 0;
    const said = await ended(slowly(() => ((at0 = performance.now()), stop.abort(new Error("you stopped it")))), { timeoutMs: 20_000, signal: stop.signal });
    expect([said.ok, said.unknown, said.body, said.said?.structured?.problem]).toEqual([true, null, "posted", "it was stopped before it was checked"]);
    expect(performance.now() - at0).toBeLessThan(2_900);
    const at = process.execPath;
    process.execPath = "/nowhere/at-all";
    try {
      const said = await ended(slowly(() => {}));
      expect([said.ok, said.unknown, said.body, said.said?.structured]).toEqual([true, null, "posted", { shape: "unchecked", problem: "it couldn't be checked here", value: { id: 7 } }]);
    } finally {
      process.execPath = at;
    }
    const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
      throw new Error("EMFILE: too many open files");
    }) as never);
    try {
      const said = await ended(slowly(() => {}));
      expect([said.ok, said.unknown, said.body, said.said?.structured?.problem]).toEqual([true, null, "posted", "it couldn't be checked here"]);
      expect(spawn).toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  }, 60_000);
});
