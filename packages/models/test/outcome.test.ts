import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { type BuiltMcpCall, buildRequest, ConnectorError, ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { callMcpTool, handedOver, neverLeft, OutcomeUnknown, sendConnectorRequest } from "../src/index.ts";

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

  test("didn't leave, though a connection was begun: none came to be, so its body was never handed over", async () => {
    // (TLS asked of one that never answers, that hangs up, that speaks plain HTTP: no word of the request left.)
    const plain = await serve((socket) => void socket.on("data", () => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")));
    for (const at of [ports.silent!, ports.closes!, plain]) {
      const { error } = await send(`https://127.0.0.1:${at}`);
      expect([at, error instanceof Error, error instanceof OutcomeUnknown]).toEqual([at, true, false]);
    }
    // (Called off there, it is unknown: a head may have gone that the body was about to follow, and whoever stops a call
    // is never told that it didn't leave by what had not been asked for yet.)
    const off = new AbortController();
    setTimeout(() => off.abort(), 100);
    expect((await send(`https://127.0.0.1:${ports.silent}`, "say", { signal: off.signal })).error).toMatchObject({ message: "it was called off before an answer came" });
    const before = new AbortController();
    before.abort();
    expect((await send(`https://127.0.0.1:${ports.silent}`, "say", { signal: before.signal })).error).toBeInstanceOf(OutcomeUnknown);
  });

  test("its body, once said never to have been taken, is never handed over after", async () => {
    const taken = handedOver("words");
    expect(await new Response(taken.body).text()).toBe("words");
    expect(taken.withheld()).toBe(false);
    const held = handedOver("words");
    expect([held.withheld(), held.withheld()]).toEqual([true, true]);
    expect(await new Response(held.body).text().catch((error: Error) => error.message)).toBe("it was never to be sent");
  });

  test("its body is on the wire as it was, its length said, however long it is", async () => {
    for (const size of [2, 5 * 1024 * 1024]) {
      const read: Buffer[] = [];
      const port = await serve((socket) =>
        socket.on("data", (data) => {
          read.push(Buffer.from(data));
          const all = Buffer.concat(read);
          const head = all.indexOf("\r\n\r\n");
          const length = Number(/content-length: (\d+)/i.exec(all.subarray(0, head).toString())?.[1]);
          if (head > 0 && all.length - head - 4 >= length) socket.end(http("201 Created", '{"id":7}'));
        }),
      );
      const manifest = forge(`http://127.0.0.1:${port}`);
      const body = JSON.stringify({ text: `é${"x".repeat(size)}` });
      const request = { ...buildRequest(manifest, "say", { text: "hi" }), body };
      expect(await sendConnectorRequest({ vault: vault(), timeoutMs: 10_000 }, manifest, request)).toMatchObject({ ok: true, status: 201 });
      const [head, sent] = Buffer.concat(read).toString().split("\r\n\r\n") as [string, string];
      expect([head.toLowerCase().includes(`content-length: ${Buffer.byteLength(body)}`), head.toLowerCase().includes("transfer-encoding"), sent === body]).toEqual([true, false, true]);
    }
  });

  test("what never left is told by what is sure: no such host, nobody there, a certificate not trusted; never a connection that broke", () => {
    const code = (c: unknown) => neverLeft(Object.assign(new TypeError("words"), { code: c }));
    for (const sure of ["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "FailedToOpenSocket", "EADDRNOTAVAIL", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_UNTRUSTED", "CERT_REJECTED", "CERT_SIGNATURE_FAILURE", "CERT_CHAIN_TOO_LONG", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "INVALID_CA", "INVALID_PURPOSE", "PATH_LENGTH_EXCEEDED", "HOSTNAME_MISMATCH", "ERR_TLS_CERT_ALTNAME_INVALID"]) expect([sure, code(sure)]).toEqual([sure, true]);
    // (EPROTO: Bun 1.4.4 gives it, and says that the handshake failed, after a service had read the request too. ETIMEDOUT:
    // a connection that came to be can end with it.)
    for (const unsure of ["ECONNRESET", "EPIPE", "EPROTO", "ETIMEDOUT", "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR", 23, 20, "", undefined]) expect([unsure, code(unsure)]).toEqual([unsure, false]);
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

  test("may have gone through, with the status that came: its answer broke off, or came packed", async () => {
    expect((await send("cut")).result).toMatchObject({ ok: false, status: 201, unknown: "it answered 201, and the answer broke off" });
    expect((await send("packed")).result).toMatchObject({ ok: false, status: 201, unknown: "it answered 201, and the answer couldn't be read" });
  });

  describe("is judged by its status alone, whatever the answer's type and whoever gave it", () => {
    /** What one that answers `status` is taken for, its answer JSON or a page. */
    const taken = async (status: number, headers = "") => {
      const kinds = new Set<string>();
      for (const type of ["application/json", "text/html"]) {
        const port = await answers(http(`${status} Words`, type.includes("json") ? '{"a":1}' : "<html>a</html>", `${type}${headers}`));
        const { result } = await send(`http://127.0.0.1:${port}`);
        kinds.add(result!.unknown !== undefined ? (result!.ok ? "unknown but ok" : `unknown: ${result!.unknown}`) : result!.ok ? "done" : "not done");
        expect([status, result!.status]).toEqual([status, status]);
      }
      return [...kinds].join(" / ");
    };

    for (const status of [200, 201, 202, 204, 207, 303]) test(`${status}: done`, async () => expect(await taken(status, status === 303 ? "\r\nlocation: /things/7" : "")).toBe("done"));
    for (const status of [307, 308, 400, 401, 403, 404, 405, 409, 410, 413, 422, 425, 429, 451, 501, 505]) test(`${status}: not done`, async () => expect(await taken(status, status < 400 ? "\r\nlocation: /elsewhere" : "")).toBe("not done"));
    for (const status of [300, 301, 302, 304, 408, 499, 500, 502, 503, 504, 506, 507, 508, 511, 520, 522, 524, 530, 599]) test(`${status}: nobody knows`, async () => expect(await taken(status, status < 400 && status !== 304 ? "\r\nlocation: /login" : "")).toBe(`unknown: it answered ${status}`));

    test("its own words are kept as it said them", async () => {
      const port = await answers(http("503 Service Unavailable", '{"error":"try later"}'));
      expect((await send(`http://127.0.0.1:${port}`)).result!.body).toBe('{"error":"try later"}');
    });

    test("a redirect's says where it points, and none is followed", async () => {
      const followed: string[] = [];
      const elsewhere = await serve((socket) => socket.once("data", (data) => void (followed.push(String(data).split("\r\n")[0]!), socket.end(http("200 OK", "{}")))));
      for (const [status, said] of [[303, "done: what came of it is at"], [302, "it points at"], [307, "not done: it points at"]] as const) {
        const port = await answers(`HTTP/1.1 ${status} Words\r\nlocation: http://127.0.0.1:${elsewhere}/things/7\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
        expect((await send(`http://127.0.0.1:${port}`)).result!.body).toBe(`[Forge answered ${status}, ${said} http://127.0.0.1:${elsewhere}/things/7, which isn't followed]`);
        const worded = await answers(`HTTP/1.1 ${status} Words\r\nlocation: /things/7\r\ncontent-length: 5\r\nconnection: close\r\n\r\nwords`);
        expect((await send(`http://127.0.0.1:${worded}`)).result!.body).toEndWith("/things/7, which isn't followed]\nwords");
        // (An answer of a read's is as it was.)
        expect((await send(`http://127.0.0.1:${port}`, "read")).result).toMatchObject({ ok: false, status, body: "" });
      }
      // (One of its own, whatever is in it; and none that can't be read as an address.)
      for (const [location, at] of [["/things/7?a=\u009bb", (port: number) => `[Forge answered 303, done: what came of it is at http://127.0.0.1:${port}/things/7?a=%C3%82%C2%9Bb, which isn't followed]`], ["http://[", () => ""]] as const) {
        const own = await answers(`HTTP/1.1 303 See Other\r\nlocation: ${location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
        expect((await send(`http://127.0.0.1:${own}`)).result).toMatchObject({ ok: true, body: at(own) });
      }
      expect(followed).toEqual([]);
    });
  });

  test("is known: what the service itself said, done or refused, though a refusal broke off or came packed", async () => {
    expect((await send("said")).result).toMatchObject({ ok: true, status: 201, body: '{"id":7}' });
    for (const [at, status] of [["cutRefusal", 422], ["packedRefusal", 403]] as const) {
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

describe("over a connection kept from a request before it (Bun sends a PUT or a DELETE again, by itself, when one closes)", () => {
  /** A service that keeps its connections: it answers what reads, and does what changes something, its answer lost. Its requests, as it read them. */
  const keeps = async () => {
    const read: string[] = [];
    let connections = 0;
    const port = await serve((socket) => {
      const nth = ++connections;
      socket.on("data", (data) => {
        const method = String(data).split(" ")[0]!;
        read.push(`${method} on ${nth}`);
        // (Sent again, it would be refused as done already, and the refusal would be all that was said of it.)
        if (method === "GET") return void socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\n{}`);
        if (read.filter((r) => !r.startsWith("GET")).length === 1) return void socket.destroy();
        socket.write(`HTTP/1.1 409 Conflict\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
      });
    });
    return { port, read };
  };
  const tool = (method: string, cls: string) => ({ description: method, method, path: "/thing", class: cls });

  for (const [method, cls] of [["PUT", "outward"], ["PUT", "modify"], ["DELETE", "delete"], ["PATCH", "modify"], ["POST", "create"]] as const) {
    test(`a ${method} (${cls}) goes once, on a connection of its own, and is unknown`, async () => {
      const { port, read } = await keeps();
      const manifest = ConnectorManifest.parse({ id: "forge", label: "Forge", origin: `http://127.0.0.1:${port}`, tools: { look: tool("GET", "read"), act: tool(method, cls) } });
      const ctx = { vault: vault(), timeoutMs: 2_000 };
      // (Twice, so that the first one's connection is there to be taken.)
      for (let i = 0; i < 2; i++) expect((await sendConnectorRequest(ctx, manifest, buildRequest(manifest, "look"))).ok).toBe(true);
      await Bun.sleep(20);
      expect(await sendConnectorRequest(ctx, manifest, buildRequest(manifest, "act")).catch((error: unknown) => error)).toBeInstanceOf(OutcomeUnknown);
      expect(read).toEqual(["GET on 1", "GET on 1", `${method} on 2`]);
    });
  }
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
            answer: (text, status = "200") => resolve(new Response(text, { status: Number(status), headers: { "content-type": text.startsWith("{") ? "application/json" : "text/html", ...(status.startsWith("3") ? { location: "/elsewhere" } : {}) } })),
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

  test("goes over a connection of its own, as any request that changes something; a read's are kept", async () => {
    // (Each request's connection, by the port it came from.)
    const from: (number | undefined)[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req, server) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: number; method: string };
        from.push(server.requestIP(req)?.port);
        if (body.id === undefined) return new Response(null, { status: 202 });
        if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } });
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "done" }] } });
      },
    });
    const manifest = { id: "srv", label: "Server", origin: `http://127.0.0.1:${server.port}`, mcp: { path: "/mcp" }, tools: {} } as unknown as ConnectorManifest;
    try {
      for (const [cls, own] of [["outward", true], ["read", false]] as const) {
        from.length = 0;
        for (let i = 0; i < 2; i++) expect((await callMcpTool({ vault: vault() }, manifest, call(cls))).body).toBe("done");
        expect([cls, from.length, new Set(from).size === from.length]).toEqual([cls, 8, own]);
      }
    } finally {
      server.stop(true);
    }
  });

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

  describe("an answer to it that is no result is judged by its status alone, whatever it says", () => {
    const answered = async (status: string, text: string) => ended(await mcp((_id, socket) => socket.answer(text, status)));
    /** A proxy's page that happens to hold the number or the word of a refusal: nothing of it decides. */
    const pages = ["<html>Ray 401 gateway timeout</html>", "<html>upstream said: forbidden</html>", "nginx: unauthorized upstream", '{"error":"403 Forbidden"}'];
    for (const status of ["301", "302", "303", "408", "500", "502", "503", "504", "524"])
      test(`${status}: nobody knows`, async () => {
        for (const page of pages) {
          const { error } = await answered(status, page);
          expect([page, error instanceof OutcomeUnknown, error?.message]).toEqual([page, true, `it answered ${status} and no result`]);
        }
      });
    for (const status of ["307", "308", "400", "404", "409", "422", "429", "501", "505"])
      test(`${status}: not done`, async () => {
        for (const page of pages) {
          const { error } = await answered(status, page);
          expect([page, error instanceof Error, error instanceof OutcomeUnknown, /valid key|isn't allowed/.test(error!.message)]).toEqual([page, true, false, false]);
        }
      });
    test("401 and 403: not done, and which of the two it was", async () => {
      for (const page of pages) {
        for (const [status, said] of [["401", "Server refused the request without a valid key (401)"], ["403", "Server refused: the key isn't allowed to do that (403)"]] as const) {
          const { error } = await answered(status, page);
          expect([page, error instanceof ConnectorError, error?.message]).toEqual([page, true, said]);
        }
      }
    });
    test("an answer of 200 that is no JSON-RPC, or that couldn't be read: nobody knows", async () => {
      for (const text of ["<html>401</html>", "{", '{"jsonrpc":"2.0"}']) expect([text, (await answered("200", text)).error ?? (await answered("200", text)).result?.unknown]).toEqual([text, expect.anything()]);
      const unread = (await answered("200", "{")).error;
      expect([unread instanceof OutcomeUnknown, unread?.message]).toEqual([true, "its answer was no result"]);
    });
  });

  test("a JSON-RPC error is its server's word, but that it failed inside (-32603, JSON-RPC's 500): nobody knows what it had done", async () => {
    const said = async (code: number, message: string) => (await ended(await mcp((id, socket) => socket.answer(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }))))).result;
    for (const code of [-32600, -32601, -32602, -32002, -32042]) expect([code, (await said(code, "no; 403 Forbidden"))?.unknown, (await said(code, "no; 403 Forbidden"))?.ok]).toEqual([code, undefined, false]);
    const inside = await said(-32603, "stored it; then telling you failed: 403 Forbidden");
    expect([inside?.ok, inside?.unknown]).toEqual([false, "it answered that it failed inside"]);
    expect(inside?.body).toContain("stored it; then telling you failed");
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
