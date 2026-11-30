import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { type BuiltMcpCall, buildRequest, ConnectorError, ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { callMcpTool, OutcomeUnknown, sendConnectorRequest } from "../src/index.ts";

/*
 * What is known of a request that changes something once its answer is lost: that it didn't leave (and only where that is
 * sure), that the service refused it, or that nobody knows. Real sockets on this machine, each failing in its own way;
 * Bun says the same of a connection that closed before the service read the request as after, so that can't be told apart.
 */

const open: Server[] = [];
const sockets = new Set<Socket>();
/** A server that does `on` with each connection, at its port. */
const serve = (on: (socket: Socket) => void): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      on(socket);
    });
    open.push(server);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });
/** A port nothing listens on. */
const nobody = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
/** One that answers each request with these bytes, then closes (or, `cut`, breaks the connection). */
const answers = (bytes: string, cut = false) =>
  serve((socket) =>
    socket.once("data", () => {
      socket.write(bytes);
      setTimeout(() => (cut ? socket.destroy() : socket.end()), 20);
    }),
  );
const http = (status: string, body: string, type = "application/json", length = body.length) => `HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${length}\r\nconnection: close\r\n\r\n${body}`;

let ports: Record<string, number>;
beforeAll(async () => {
  ports = {
    refused: await nobody(),
    closes: await serve((socket) => socket.once("data", () => socket.destroy())),
    silent: await serve((socket) => void socket.on("data", () => {})),
    cut: await answers(http("201 Created", '{"id":', "application/json", 400), true),
    cutRefusal: await answers(http("422 Unprocessable Entity", '{"why":', "application/json", 400), true),
    nonsense: await answers("nonsense\r\n\r\n"),
    packed: await answers(`HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-encoding: br\r\ncontent-length: 4\r\nconnection: close\r\n\r\nabcd`),
    packedRefusal: await answers(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-encoding: br\r\ncontent-length: 4\r\nconnection: close\r\n\r\nabcd`),
    badGateway: await answers(http("502 Bad Gateway", "<html>Bad gateway</html>", "text/html")),
    edgeTimeout: await answers(http("524 A Timeout Occurred", "<html>timeout</html>", "text/html")),
    ownError: await answers(http("503 Service Unavailable", '{"error":"try later"}')),
    failed: await answers(http("500 Internal Server Error", '{"error":"broken"}')),
    said: await answers(http("201 Created", '{"id":7}')),
  };
});
afterAll(() => {
  for (const socket of sockets) socket.destroy();
  for (const server of open) server.close();
});

const vault = () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  return new Vault(store, identity);
};
const forge = (origin: string) =>
  ConnectorManifest.parse({ id: "forge", label: "Forge", origin, tools: { say: { description: "say", method: "POST", path: "/say", params: { text: { type: "string", in: "body" } }, class: "outward" }, read: { description: "read", method: "GET", path: "/read", class: "read" } } });
/** What a call ended as: its result, or what it threw. */
const send = async (at: string, tool: "say" | "read" = "say", extra: { signal?: AbortSignal } = {}) => {
  const manifest = forge(at.includes("://") ? at : `http://127.0.0.1:${ports[at]}`);
  try {
    return { result: await sendConnectorRequest({ vault: vault(), timeoutMs: 600, ...extra }, manifest, buildRequest(manifest, tool, tool === "say" ? { text: "hi" } : {})) };
  } catch (error) {
    return { error: error as Error };
  }
};

describe("an HTTP request that changes something", () => {
  test("didn't leave, and only where that is sure: nothing listening, no such host", async () => {
    for (const at of ["refused", "https://no-such-host.invalid"]) {
      const { error } = await send(at);
      expect([at, error instanceof Error, error instanceof OutcomeUnknown]).toEqual([at, true, false]);
    }
  });

  test("may have gone through: the connection closed, no answer came in time, it was called off on its way", async () => {
    expect((await send("closes")).error).toMatchObject({ message: "the connection was lost before an answer came" });
    expect((await send("closes")).error).toBeInstanceOf(OutcomeUnknown);
    expect((await send("silent")).error).toMatchObject({ message: "no answer came in time" });
    expect((await send("silent")).error).toBeInstanceOf(OutcomeUnknown);
    expect((await send("nonsense")).error).toBeInstanceOf(OutcomeUnknown);
    const off = new AbortController();
    setTimeout(() => off.abort(), 100);
    expect((await send("silent", "say", { signal: off.signal })).error).toBeInstanceOf(OutcomeUnknown);
  });

  test("may have gone through, with the status that came: its answer broke off, or came packed, or a proxy spoke for it", async () => {
    expect((await send("cut")).result).toMatchObject({ ok: false, status: 201, unknown: "it answered 201, and the answer broke off" });
    expect((await send("packed")).result).toMatchObject({ ok: false, status: 201, unknown: "it answered 201, and the answer couldn't be read" });
    expect((await send("badGateway")).result).toMatchObject({ ok: false, status: 502, unknown: "a proxy before it answered 502" });
    expect((await send("edgeTimeout")).result).toMatchObject({ ok: false, status: 524, unknown: "a proxy before it answered 524" });
    expect((await send("badGateway")).result!.body).toStartWith("[Forge: a proxy before it answered 502, so it may have gone through: look before you send it again]");
  });

  test("is known: what the service itself said, done, refused or failed, though a refusal broke off or came packed", async () => {
    expect((await send("said")).result).toMatchObject({ ok: true, status: 201, body: '{"id":7}' });
    for (const [at, status] of [["ownError", 503], ["failed", 500], ["cutRefusal", 422], ["packedRefusal", 403]] as const) {
      const { result } = await send(at);
      expect([at, result?.ok, result?.status, result?.unknown]).toEqual([at, false, status, undefined]);
    }
  });

  test("a read is never unknown: it fails, as it did", async () => {
    for (const at of ["closes", "silent", "cut", "refused"]) {
      const { error, result } = await send(at, "read");
      expect([at, error instanceof OutcomeUnknown, result?.unknown]).toEqual([at, false, undefined]);
      expect(result).toBeUndefined();
    }
    expect((await send("badGateway", "read")).result).toMatchObject({ ok: false, status: 502 });
    expect((await send("badGateway", "read")).result!.unknown).toBeUndefined();
  });
});

describe("an MCP call that changes something", () => {
  /** A 2025 server written out here: what it does with tools/call is the test's. */
  const mcp = async (onCall: (id: number, socket: { answer(body: string, status?: string): void; destroy(): void }) => void) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: number; method: string };
        if (body.id === undefined) return new Response(null, { status: 202 });
        if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } });
        if (body.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no such method" } });
        return new Promise<Response>((resolve) => {
          onCall(body.id!, {
            answer: (text, status = "200") => resolve(new Response(text, { status: Number(status), headers: { "content-type": text.startsWith("{") ? "application/json" : "text/html" } })),
            destroy: () => void server.stop(true),
          });
        });
      },
    });
    return server;
  };
  const call = (cls: "read" | "outward"): BuiltMcpCall => ({ kind: "mcp", remote: "post", args: {}, class: cls, target: "mcp post" }) as BuiltMcpCall;
  const ended = async (server: ReturnType<typeof Bun.serve>, cls: "read" | "outward" = "outward", timeoutMs = 5_000) => {
    const manifest = { id: "srv", label: "Server", origin: `http://127.0.0.1:${server.port}`, mcp: { path: "/mcp" }, tools: {} } as unknown as ConnectorManifest;
    try {
      return { result: await callMcpTool({ vault: vault(), timeoutMs }, manifest, call(cls)) };
    } catch (error) {
      return { error: error as Error };
    } finally {
      server.stop(true);
    }
  };

  test("no answer in time, or its connection lost: it may have gone through; a read only failed", async () => {
    expect((await ended(await mcp(() => {}), "outward", 500)).result).toMatchObject({ ok: false, unknown: "no answer came in time" });
    const lost = await ended(await mcp((_id, socket) => socket.destroy()));
    expect([lost.error instanceof OutcomeUnknown, lost.error?.message]).toEqual([true, "the connection was lost before an answer came"]);
    expect((await ended(await mcp(() => {}), "read", 500)).result?.unknown).toBeUndefined();
    expect((await ended(await mcp((_id, socket) => socket.destroy()), "read")).error).not.toBeInstanceOf(OutcomeUnknown);
  });

  test("an answer that couldn't be taken, or that a proxy gave: it may have gone through", async () => {
    const big = await ended(await mcp((id, socket) => socket.answer(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "x".repeat(600 * 1024) }] } }))));
    expect([big.error instanceof OutcomeUnknown, big.error?.message]).toEqual([true, "its answer couldn't be read (the answer was over 512 KB)"]);
    const gateway = await ended(await mcp((_id, socket) => socket.answer("<html>Bad gateway</html>", "502")));
    expect([gateway.error instanceof OutcomeUnknown, gateway.error?.message]).toEqual([true, "it answered 502 and no result"]);
  });

  test("what the server itself said is known: its tool's error, its refusal, no key; and a server that isn't there was never asked", async () => {
    const tool = await ended(await mcp((id, socket) => socket.answer(JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "no such room" }] } }))));
    expect([tool.result?.ok, tool.result?.body, tool.result?.unknown]).toEqual([false, "no such room", undefined]);
    const refused = await ended(await mcp((id, socket) => socket.answer(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad arguments" } }))));
    expect([refused.result?.ok, refused.result?.unknown]).toEqual([false, undefined]);
    const keyless = await ended(await mcp((_id, socket) => socket.answer("unauthorized", "401")));
    expect([keyless.error instanceof ConnectorError, keyless.error instanceof OutcomeUnknown]).toEqual([true, false]);
    const gone = await mcp(() => {});
    gone.stop(true);
    expect((await ended(gone)).error).not.toBeInstanceOf(OutcomeUnknown);
    // (One lost before its tool was asked, while it was begun with, wasn't asked either.)
    const begun = await ended({ port: ports.closes, stop: () => {} } as unknown as ReturnType<typeof Bun.serve>);
    expect([begun.error instanceof Error, begun.error instanceof OutcomeUnknown]).toEqual([true, false]);
  });
});
