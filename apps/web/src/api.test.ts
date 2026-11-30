import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { routes } from "@invincible/core";
import { b64u } from "@invincible/core/bytes";
import { desktopBeat } from "@invincible/core/desktop-frames";
import { clientIdFromKey, nodeIdentity } from "@invincible/core/identity";
import { nodeProofInput, REQUESTS_NAME_THEIR_NODE_FROM, verifyRequestSignature } from "@invincible/core/request-auth";
import { answerLost, ApiError, apiFor, CHANGES_UNDER_READ_SCOPES, connectGet, connectPost, isAccessExpired, LIMITS, mayHaveDone, NUMBERED_MS, provenWhoami, READING_POSTS, READS_UNDER_OTHER_SCOPES, refusalOf, setAccessExpiredHandler, setNetworkHandler, setUnauthorizedHandler, setUnknownHandler } from "./api.ts";
import type { BrowserIdentity } from "./identity.ts";
import { Once } from "./lib/once.ts";

/*
 * The PWA reaches its node through `tailscale serve`. While the node restarts, the proxy
 * itself answers (502, not JSON): that is the node being away, and the app must say so
 * (and heal when it's back), not show "502 Bad Gateway" as if the node had refused.
 * A 502 the node itself sends (a connector's service unreachable) is an ordinary answer.
 */

const proxyDown = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }) });
const nodeSays502 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "Forge unreachable: connection refused" }, { status: 502 }) });
afterAll(() => {
  proxyDown.stop(true);
  nodeSays502.stop(true);
});

let identity: BrowserIdentity;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  identity = { device: "c_test-device", privateKey: pair.privateKey, publicKey: pair.publicKey, enrolled: true, name: "Test browser" };
});

const at = (port: number) => {
  (globalThis as { location?: unknown }).location = new URL(`http://127.0.0.1:${port}/`);
};

describe("a node that is away", () => {
  test("the proxy's own 502 means the node isn't answering: the app hears 'unreachable' and a plain reason", async () => {
    const seen: boolean[] = [];
    setNetworkHandler((ok) => seen.push(ok));
    at(proxyDown.port!);
    const error = await apiFor(identity).get("/api/fleet").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(502);
    expect((error as ApiError).message).toMatch(/isn't answering/);
    expect(seen).toEqual([false]);
  });

  test("a 502 from the node itself is its answer: reachable, with its own words", async () => {
    const seen: boolean[] = [];
    setNetworkHandler((ok) => seen.push(ok));
    at(nodeSays502.port!);
    const error = await apiFor(identity).post("/api/connectors/call", {}).catch((e: unknown) => e);
    expect((error as ApiError).message).toBe("Forge unreachable: connection refused");
    expect(seen).toEqual([true]);
  });
});

/*
 * A link that dies under an open app (a half-open connection: a phone between networks, a tailnet that dropped) answers
 * nothing and refuses nothing: every request waited for ever, and the app said nothing while its pages sat on their
 * skeletons (the dev node's black hole, 30 November 2026). The node begins every JSON answer within a second, whatever
 * its work takes (its early heads), so one that hasn't begun within LIMITS.begin is nobody there; and it sends a space
 * every ten seconds until its answer is whole, so one that stands still for LIMITS.still has gone.
 */
describe("a link that answers nothing", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  /** An answer begun at once, with a space now and then until it says this, well past the deadline to begin. */
  const spaced = (says: string, spaces = 10): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let n = 0; n < spaces; n++) {
            controller.enqueue(encode(" "));
            await Bun.sleep(150);
          }
          controller.enqueue(encode(says));
          controller.close();
        },
      }),
      { headers: { "content-type": "application/json" } },
    );
  /** What the node does, by its path: never answers; a head at once, then (with a space now and then) its answer long
   * after the deadline; a head and then nothing; its answer, slowly begun. */
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/hang")) return new Promise<Response>(() => {});
      if (url.pathname.startsWith("/api/slow")) return spaced('{"slow":true}');
      if (url.pathname.startsWith("/api/stops")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encode(" "));
              await Bun.sleep(10_000);
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (request.method === "POST") await request.arrayBuffer();
      if (url.pathname.startsWith("/api/quick")) return Response.json({ ok: true });
      await Bun.sleep(1_000);
      if (["/api/live", "/api/turns/attach", "/api/terminals/attach"].includes(url.pathname)) return new Response('data: {"n":1}\n\n', { headers: { "content-type": "text/event-stream" } });
      if (url.pathname === "/api/artifacts/file") return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/octet-stream" } });
      return Response.json({ ok: true });
    },
  });
  afterAll(() => {
    node.stop(true);
    setUnknownHandler(async () => false);
  });
  /** The limits in a moment (long enough that a loaded machine's own pauses aren't taken for the node's). */
  const short = { leave: 5_000, begin: 700, still: 1_400, uplink: LIMITS.uplink, abandon: 1_500 };
  const within = <T,>(promise: Promise<T>, ms = 8_000): Promise<unknown> => Promise.race([promise.catch((e: unknown) => e), Bun.sleep(ms).then(() => "still waiting")]);
  const host = () => `127.0.0.1:${node.port}`;

  test("the limits: twenty seconds to begin, thirty for what has begun to stand still, three of the node's spaces", () => {
    expect(LIMITS).toEqual({ leave: 20_000, begin: 20_000, still: 30_000, uplink: 32, abandon: 120_000 });
  });

  test("a read it never answers fails as the node being away, so the app asks again and says it can't reach it", async () => {
    const seen: boolean[] = [];
    setNetworkHandler((ok) => seen.push(ok));
    at(node.port!);
    const error = await within(apiFor(identity, short).get("/api/hang/fleet"));
    expect(error).toBeInstanceOf(ApiError);
    expect([(error as ApiError).status, (error as ApiError).message, mayHaveDone(error)]).toEqual([0, `No answer from ${host()} within 0.7 s`, false]);
    expect(seen).toEqual([false]);
  });

  test("a change it never answers may have gone through: said once what's shown has been read again, never before", async () => {
    at(node.port!);
    const order: string[] = [];
    let reread: (ok: boolean) => void = () => {};
    setUnknownHandler(async () => {
      order.push("reading");
      await apiFor(identity, short).get("/api/quick/team");
      return new Promise((resolve) => (reread = resolve));
    });
    const change = apiFor(identity, short).post("/api/hang/team/remove", { id: "ada" }).catch((e: unknown) => (order.push("said"), e));
    while (!order.length) await Bun.sleep(20);
    await Bun.sleep(100);
    expect(order).toEqual(["reading"]);
    reread(true);
    const error = (await within(change)) as ApiError;
    expect(order).toEqual(["reading", "said"]);
    expect([error.status, mayHaveDone(error)]).toEqual([0, true]);
    expect(error.message).toBe(`No answer from ${host()}, so it may have gone through. What's shown has been read again since: look before you do it again.`);
    // (What couldn't be read again isn't said to have been: not in time, or by reads that failed and said so to nobody.)
    const remove = () => within(apiFor(identity, short).post("/api/hang/team/remove", { id: "ada" })) as Promise<ApiError>;
    const blind = `No answer from ${host()}, so it may have gone through. Look once it answers, before you do it again.`;
    setUnknownHandler(async () => false);
    expect((await remove()).message).toBe(blind);
    setUnknownHandler(async () => {
      await Promise.all([apiFor(identity, short).get("/api/quick/team"), apiFor(identity, short).get("/api/hang/fleet").catch(() => {})]);
      return true;
    });
    expect((await remove()).message).toBe(blind);
    setUnknownHandler(async () => true);
    expect((await remove()).message).toBe(blind);
  }, 15_000);

  test("what failed before it was sent hasn't gone through: its own failure is said", async () => {
    at(node.port!);
    const unsigned = { ...identity, privateKey: identity.publicKey } as BrowserIdentity;
    const error = await within(apiFor(unsigned, short).post("/api/quick/team/give", {}));
    expect([mayHaveDone(error), error instanceof ApiError]).toEqual([false, false]);
  });

  test("slow, healthy work never trips it, a read or a change, however long past the deadline it ends", async () => {
    at(node.port!);
    const api = apiFor(identity, short);
    expect(await Promise.all([api.get("/api/slow/doctor"), api.post("/api/slow/connectors/call", {}), api.post("/api/slow/sandboxes/list", {})])).toEqual([{ slow: true }, { slow: true }, { slow: true }]);
  });

  test("a failure after the answer began is the node's own, a read's as well as a change's, and says it reads them", async () => {
    // (A node of this test's own: what the others asked for and gave up on is on their node's connections.)
    const paths: string[] = [];
    const fails = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const url = new URL(request.url);
        paths.push(`${url.pathname}${url.search}`);
        // (The first asked ends last.)
        return spaced('{"error":"the room is closed","status":409}', url.pathname === "/api/fails/fleet" ? 12 : 10);
      },
    });
    try {
      at(fails.port!);
      const api = apiFor(identity, short);
      // (Each watched from the first: the three end together, in any order.)
      const ends = [api.get("/api/fails/fleet"), api.get("/api/fails/place?for=x"), api.post("/api/fails/team/messages", {})].map((one) => within(one));
      for (const error of (await Promise.all(ends)) as ApiError[]) expect([error.status, error.message, mayHaveDone(error)]).toEqual([409, "the room is closed", false]);
      expect(paths.filter((path) => path.startsWith("/api/fails")).sort()).toEqual(["/api/fails/fleet?late=1", "/api/fails/place?for=x&late=1", "/api/fails/team/messages?late=1"]);
    } finally {
      fails.stop(true);
    }
  });

  test("an answer that stands still once it has begun has gone: a read says so, and a change that it may have gone through", async () => {
    const seen: boolean[] = [];
    setNetworkHandler((ok) => seen.push(ok));
    setUnknownHandler(async () => true);
    at(node.port!);
    const read = (await within(apiFor(identity, short).get("/api/stops/fleet"))) as ApiError;
    expect([read.status, read.message, mayHaveDone(read)]).toEqual([0, `${host()} stopped answering`, false]);
    const change = (await within(apiFor(identity, short).post("/api/stops/loops/run", {}))) as ApiError;
    expect([change.status, mayHaveDone(change)]).toEqual([0, true]);
    expect(change.message).toStartWith(`${host()} stopped answering, so it may have gone through.`);
    expect(seen).toEqual([true, false, true, false]);
  });

  test("what is sent has the time it takes to send, so a large file never trips it", async () => {
    at(node.port!);
    expect(await apiFor(identity, { ...short, uplink: 50 }).post("/api/uploads", { data: "A".repeat(250_000) })).toEqual({ ok: true });
    // (Counted as sent at once, the same file would.)
    expect(mayHaveDone(await within(apiFor(identity, { ...short, uplink: Infinity }).post("/api/uploads", { data: "A".repeat(250_000) })))).toBe(true);
  });

  test("what answers as it answers (events, bytes) waits as long as it takes to begin", async () => {
    at(node.port!);
    const api = apiFor(identity, short);
    const first = async (stream: AsyncGenerator<unknown>) => {
      for await (const one of stream) return one;
    };
    const signal = new AbortController().signal;
    expect(
      await Promise.all([api.bytes("/api/artifacts/file", { id: "a" }).then((answer) => [...answer.data]), first(api.events("/api/turns/attach", {}, signal)), first(api.stream("/api/terminals/attach", {}, signal)), first(api.listen("/api/live", signal))]),
    ).toEqual([[1, 2, 3], { n: 1 }, { n: 1 }, { n: 1 }]);
  });

  test("a request its asker calls off is called off, never said to be the node away nor to have gone through", async () => {
    const seen: boolean[] = [];
    setNetworkHandler((ok) => seen.push(ok));
    at(node.port!);
    for (const ask of [(signal: AbortSignal) => apiFor(identity, short).get("/api/hang/fleet", signal), (signal: AbortSignal) => apiFor(identity, short).post("/api/hang/team/messages", {}, signal)]) {
      const stop = new AbortController();
      const asking = ask(stop.signal).catch((e: unknown) => e);
      stop.abort();
      const error = await within(asking);
      expect([error instanceof DOMException, (error as DOMException).name, mayHaveDone(error)]).toEqual([true, "AbortError", false]);
    }
    expect(seen).toEqual([]);
  });

  test("a change a deadline tripped on goes on at the node, if it began there; a read stops", async () => {
    const stopped: string[] = [];
    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 30,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        request.signal.addEventListener("abort", () => stopped.push(path));
        // (Begun, and then nothing for longer than an answer may stand still: a link that stalled, and heals.)
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encode(" "));
              await Bun.sleep(2_200);
              try {
                controller.enqueue(encode('{"done":true}'));
                controller.close();
              } catch {
                /* (its reader went away) */
              }
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      at(slow.port!);
      const limits = { ...short, abandon: 60_000 };
      const [read, change] = await Promise.all([within(apiFor(identity, limits).get("/api/read")), within(apiFor(identity, limits).post("/api/projects/commit", {}))]);
      expect([(read as ApiError).status, mayHaveDone(read), (change as ApiError).status, mayHaveDone(change)]).toEqual([0, false, 0, true]);
      await Bun.sleep(1_200);
      expect(stopped).toEqual(["/api/read"]);
    } finally {
      slow.stop(true);
    }
  }, 15_000);

  test("a change a deadline tripped on is carried for as long as anything comes of it: only a link that stays dead ends it", async () => {
    const stopped: string[] = [];
    const done: string[] = [];
    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        request.signal.addEventListener("abort", () => !done.includes(path) && stopped.push(path));
        // A link that stalls and heals: before its answer begins (`/late`), or once it has (`/still`). Then the node's
        // beats, for far longer than one that stays dead is waited for, until its work ends. One never heals (`/dead`).
        if (path === "/api/late") await Bun.sleep(1_400);
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                controller.enqueue(encode(" "));
                if (path === "/api/still") await Bun.sleep(2_200);
                if (path === "/api/dead") await Bun.sleep(30_000);
                for (let n = 0; n < 16; n++) {
                  controller.enqueue(encode(" "));
                  await Bun.sleep(250);
                }
                controller.enqueue(encode('{"done":true}'));
                controller.close();
                done.push(path);
              } catch {
                /* (its reader went away) */
              }
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      at(slow.port!);
      // (Beats for 4 s; one that stays dead is let go of after 1.5.)
      const limits = { ...short, abandon: 1_500 };
      const failed = await Promise.all(["/api/late", "/api/still", "/api/dead"].map((path) => within(apiFor(identity, limits).post(path, {}))));
      expect(failed.map((error) => mayHaveDone(error))).toEqual([true, true, true]);
      for (let n = 0; n < 800 && (done.length < 2 || stopped.length < 1); n++) await Bun.sleep(10);
      expect([done.sort(), stopped]).toEqual([["/api/late", "/api/still"], ["/api/dead"]]);
    } finally {
      slow.stop(true);
    }
  }, 30_000);

  test("what never left hasn't gone through: the sixth of a browser's connections, waited for here, isn't counted against the node", async () => {
    const got: string[] = [];
    let free: () => void = () => {};
    const holds = new Promise<void>((resolve) => (free = resolve));
    const node1 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        got.push(path);
        if (path === "/api/live") return new Response(new ReadableStream({ start: (c) => void (c.enqueue(encode(": beat\n\n")), holds.then(() => c.close())) }), { headers: { "content-type": "text/event-stream" } });
        return Response.json({ ok: true });
      },
    });
    try {
      at(node1.port!);
      const api = apiFor(identity, { ...short, leave: 1_500 });
      const stop = new AbortController();
      const streams = Array.from({ length: 5 }, () => api.listen("/api/live", stop.signal));
      const held = streams.map((stream) => stream.next().catch(() => null));
      while (got.length < 5) await Bun.sleep(10);
      const error = (await within(api.post("/api/team/give", { goal: "x" }))) as ApiError;
      expect([error.status, mayHaveDone(error), error.message.includes("wasn't sent")]).toEqual([0, false, true]);
      expect(got).not.toContain("/api/team/give");
      // One that gets its turn in time is sent, and its own time counts from then.
      const later = within(api.post("/api/team/give", { goal: "y" }));
      await Bun.sleep(900);
      free();
      expect(await later).toEqual({ ok: true });
      stop.abort();
      await Promise.all(held);
    } finally {
      node1.stop(true);
    }
  }, 15_000);

  test("a change another node lost may have gone through, on the node's own word: its key is done with, and no repeat is promised", async () => {
    const keys: string[] = [];
    let late = false;
    const passes = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        keys.push(((await request.json()) as { key: string }).key);
        const body = { error: "rack stopped answering after it was asked", unknown: true };
        return late ? Response.json({ ...body, status: 502 }) : Response.json(body, { status: 502 });
      },
    });
    try {
      at(passes.port!);
      setUnknownHandler(async () => true);
      const change = new Once();
      for (late of [false, true]) {
        const error = (await within(apiFor(identity, short).once(change, "/api/loops/run", { name: "away" }))) as ApiError;
        expect([error.status, mayHaveDone(error)]).toEqual([502, true]);
        expect(error.message).toStartWith("rack stopped answering after it was asked, so it may have gone through.");
        expect(error.message).not.toContain("won't do it twice");
      }
      expect(new Set(keys).size).toBe(2);
    } finally {
      passes.stop(true);
    }
  });

  test("a fault of the page's own is said as it is, never as a lost answer", async () => {
    at(node.port!);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const error = await within(apiFor(identity, short).post("/api/quick/team/give", circular));
    expect([error instanceof TypeError, mayHaveDone(error)]).toEqual([true, false]);
  });

  test("what isn't JSON isn't the node's word, whatever its status: an edge's timeout or its own failure leaves a change unknown", async () => {
    setUnknownHandler(async () => true);
    let status = 520;
    const edge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<h1>edge</h1>", { status, headers: { "content-type": "text/html" } }) });
    try {
      at(edge.port!);
      for (status of [401, 408, 429, 500, 502, 503, 504, 520, 522, 524, 530]) {
        const seen: boolean[] = [];
        setNetworkHandler((ok) => seen.push(ok));
        let revoked = 0;
        setUnauthorizedHandler(() => void (revoked += 1));
        const change = new Once();
        const error = (await within(apiFor(identity, short).once(change, "/api/team/messages", { room: "forge", text: "x" }))) as ApiError;
        expect([status, error.status, mayHaveDone(error), seen.includes(true), revoked]).toEqual([status, status, true, false, 0]);
        expect(change.lostWhere((body) => body.text === "x")).not.toBeNull();
      }
      // (Too large to be taken, refused before it was read: nothing was done, by whoever says it.)
      status = 413;
      const large = (await within(apiFor(identity, short).post("/api/uploads", {}))) as ApiError;
      expect([large.status, mayHaveDone(large)]).toEqual([413, false]);
    } finally {
      edge.stop(true);
      setUnauthorizedHandler(() => {});
    }
  });

  test("a change nothing took, or that the proxy answered for a node that's away, may have gone through; one the node refused hasn't", async () => {
    setUnknownHandler(async () => true);
    const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = gone.port!;
    gone.stop(true);
    at(port);
    expect(mayHaveDone(await within(apiFor(identity, short).post("/api/team/give", {})))).toBe(true);
    at(proxyDown.port!);
    const proxied = (await within(apiFor(identity, short).post("/api/team/give", {}))) as ApiError;
    expect([mayHaveDone(proxied), proxied.message.startsWith("Your agent's node isn't answering (502), so it may have gone through.")]).toEqual([true, true]);
    at(nodeSays502.port!);
    expect(mayHaveDone(await within(apiFor(identity, short).post("/api/team/give", {})))).toBe(false);
  });
});

describe("a change that happens once", () => {
  const bodies: { text?: string; key?: string }[] = [];
  let how: "answer" | "refuse" | "hang" = "answer";
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      bodies.push((await request.json()) as { key?: string });
      if (how === "hang") return new Promise<Response>(() => {});
      return how === "answer" ? Response.json({ ok: true }) : Response.json({ error: "the room is closed" }, { status: 409 });
    },
  });
  afterAll(() => {
    node.stop(true);
    setUnknownHandler(async () => false);
  });
  const short = { leave: 5_000, begin: 700, still: 1_400, uplink: LIMITS.uplink, abandon: 1_500 };
  const send = (change: Once, text: string) => apiFor(identity, short).once(change, "/api/team/messages", { room: "forge", text }).catch((e: unknown) => e);
  const keys = () => bodies.splice(0).map((body) => body.key);

  test("goes with a key of its own, and sent again after its answer was lost, with the same one", async () => {
    at(node.port!);
    setUnknownHandler(async () => true);
    const change = new Once();
    how = "hang";
    const lost = (await send(change, "hello")) as ApiError;
    expect(mayHaveDone(lost)).toBe(true);
    expect(lost.message).toContain("so it may have gone through. Sending the same again in the next five minutes won't do it twice.");
    await send(change, "hello");
    how = "answer";
    expect(await send(change, "hello")).toEqual({ ok: true });
    const [a, b, c] = keys();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect([b, c]).toEqual([a, a]);
    // What came of it is known now: the same words again are another change.
    await send(change, "hello");
    expect(keys()[0]).not.toBe(a);
  });

  test("refused, its outcome is known: the next press is another change; so are other words", async () => {
    at(node.port!);
    const change = new Once();
    how = "refuse";
    await send(change, "hello");
    await send(change, "hello");
    how = "hang";
    await send(change, "hello");
    await send(change, "hello, all");
    const all = keys();
    expect(new Set(all).size).toBe(4);
  });

  test("a chat's message is one: its answer not begun in time, it may have gone through, and sent again it has the same key", async () => {
    const asked: { key: string }[] = [];
    let quiet = true;
    const chats = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 30,
      fetch: async (request) => {
        asked.push((await request.json()) as { key: string });
        if (quiet) return new Promise<Response>(() => {});
        return new Response('data: {"type":"turn","id":"tn_1"}\n\ndata: {"type":"done"}\n\n', { headers: { "content-type": "text/event-stream" } });
      },
    });
    try {
      at(chats.port!);
      setUnknownHandler(async () => true);
      const one = new Once();
      const read = async () => {
        const events: unknown[] = [];
        try {
          for await (const event of apiFor(identity, short).chat(one, { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal)) events.push((event as { type: string }).type);
        } catch (error) {
          return error;
        }
        return events;
      };
      const lost = (await read()) as ApiError;
      expect([lost instanceof ApiError, mayHaveDone(lost)]).toEqual([true, true]);
      expect(lost.message).toContain("won't do it twice");
      quiet = false;
      expect(await read()).toEqual(["turn", "done"]);
      expect(asked[1]!.key).toBe(asked[0]!.key);
      // Once the node has said which turn it is, its outcome is known: the same words again are another message.
      await read();
      expect(asked[2]!.key).not.toBe(asked[0]!.key);
    } finally {
      chats.stop(true);
    }
  }, 15_000);

  test("called off on its way (its page left), it is still the same change when it is sent again", async () => {
    at(node.port!);
    const change = new Once();
    how = "hang";
    const stop = new AbortController();
    const first = apiFor(identity, short).once(change, "/api/team/messages", { room: "forge", text: "hello" }, stop.signal).catch((e: unknown) => e);
    await Bun.sleep(30);
    stop.abort();
    await first;
    how = "answer";
    await send(change, "hello");
    const [a, b] = keys();
    expect(b).toBe(a);
  });
});

describe("a change its sender numbers, and sends again itself (a terminal's keys)", () => {
  let how: "answer" | "refuse" | "hang" = "answer";
  let gone = 0;
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (how === "hang") {
        request.signal.addEventListener("abort", () => gone++);
        return new Promise<Response>(() => {});
      }
      return how === "answer" ? Response.json({ ok: true }) : Response.json({ error: "that terminal's shell has ended" }, { status: 409 });
    },
  });
  afterAll(() => {
    node.stop(true);
    setUnknownHandler(async () => false);
  });
  const short = { leave: 5_000, begin: 300, still: 1_400, uplink: LIMITS.uplink, abandon: 10_000 };
  const type = () => apiFor(identity, short).numbered("/api/terminals/input", { terminal: "tm_1", data: "l", sent: { by: "a".repeat(22), nth: 1 } }).catch((e: unknown) => e);

  test("its answer lost is said to be lost, soon, with nothing read again for it, and the request it was is let go of", async () => {
    at(node.port!);
    let read = 0;
    setUnknownHandler(async () => (read++, true));
    how = "hang";
    const lost = await type();
    expect([answerLost(lost), mayHaveDone(lost), read]).toEqual([true, false, 0]);
    for (const end = Date.now() + 5_000; !gone && Date.now() < end; ) await Bun.sleep(10);
    expect(gone).toBe(1);
    how = "answer";
    expect(await type()).toEqual({ ok: true });
  });

  test("refused, it isn't lost: the node said what came of it", async () => {
    at(node.port!);
    how = "refuse";
    const refused = await type();
    expect([answerLost(refused), (refused as ApiError).message]).toEqual([false, "that terminal's shell has ended"]);
  });

  test("nothing there to take it: lost too, so it is sent again", async () => {
    at(proxyDown.port!);
    expect(answerLost(await type())).toBe(true);
  });

  test("its answer has five seconds to begin, not twenty: sending it again is safe", () => {
    expect([NUMBERED_MS, LIMITS.begin]).toEqual([5_000, 20_000]);
  });
});

describe("what a refusal says", () => {
  test("an input refused: each issue's reason, by its field, never the value; a node's own words where it said some", async () => {
    // (As the node answers a project's address with a password in it: the reason, and the field it is in.)
    const refused = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "invalid input", issues: [{ code: "custom", path: ["remotes", 0, "url"], message: "a password or token in it: a project's address is kept in the log every replica holds" }] }, { status: 400 }) });
    try {
      at(refused.port!);
      const error = (await apiFor(identity).post("/api/projects", {}).catch((e: unknown) => e)) as ApiError;
      expect([error.status, error.message]).toEqual([400, "a password or token in it: a project's address is kept in the log every replica holds"]);
      expect(error.issues).toEqual([{ path: "remotes.0.url", message: "a password or token in it: a project's address is kept in the log every replica holds" }]);
    } finally {
      refused.stop(true);
    }
    expect(refusalOf({ error: "no project x" }, "404")).toEqual({ message: "no project x", issues: [] });
    expect(refusalOf({}, "500 Internal Server Error")).toEqual({ message: "500 Internal Server Error", issues: [] });
    // Only a path and a reason are kept of an issue: whatever else one carried is never read.
    expect(refusalOf({ error: "invalid input", issues: [{ path: ["repo"], message: "plain http: give its https:// address", input: "http://me:secret@x" }] }, "400").issues).toEqual([{ path: "repo", message: "plain http: give its https:// address" }]);
  });
});

describe("what a place showed last time", () => {
  let asked = 0;
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      asked += 1;
      const url = new URL(request.url);
      await Bun.sleep(20);
      if (request.method === "POST") return Response.json(url.pathname === "/api/team/room" ? { room: await request.json() } : { ok: true });
      return Response.json({ path: url.pathname, at: Date.now() });
    },
  });
  afterAll(() => node.stop(true));

  test("each answer is kept by its address, to show at once on a revisit while the fresh one is asked for", async () => {
    at(node.port!);
    const api = apiFor(identity);
    expect(api.peek("/api/loops")).toBeUndefined();
    const first = await api.get<{ path: string }>("/api/loops");
    expect(api.peek("/api/loops")).toEqual(first);
    // Another address keeps its own.
    expect(api.peek("/api/overview")).toBeUndefined();
  });

  test("a POST that changes nothing keeps its answer by what it was asked, and forgets nothing", async () => {
    at(node.port!);
    const api = apiFor(identity);
    const loops = await api.get("/api/loops");
    const room = await api.post("/api/team/room", { id: "forge" });
    expect(api.peek("/api/team/room", { id: "forge" })).toEqual(room);
    expect(api.peek("/api/team/room", { id: "other" })).toBeUndefined();
    expect(api.peek("/api/loops")).toEqual(loops);
  });

  test("a read asked for ahead of a tap is shared by the place that asks while it's on its way: one request, not two", async () => {
    at(node.port!);
    const api = apiFor(identity);
    asked = 0;
    const ahead = api.get("/api/artifacts");
    const place = api.get("/api/artifacts", new AbortController().signal);
    expect(await place).toEqual(await ahead);
    const room = api.post("/api/team/room", { id: "forge" });
    expect(await api.post("/api/team/room", { id: "forge" }, new AbortController().signal)).toEqual(await room);
    expect(asked).toBe(2);
    // One a place asked for itself (with its own signal, which may end it) is never shared.
    asked = 0;
    await Promise.all([api.get("/api/skills", new AbortController().signal), api.get("/api/skills", new AbortController().signal)]);
    expect(asked).toBe(2);
  });

  test("anything you change forgets them all: no place shows what was there before your change, even for a moment", async () => {
    at(node.port!);
    const api = apiFor(identity);
    await api.get("/api/loops");
    await api.post("/api/loops/remove", { name: "nightly" });
    expect(api.peek("/api/loops")).toBeUndefined();
  });
});

test("the POSTs that leave what places showed are every reading route but a named few that change something, and a named few that read under another scope", () => {
  const changes: readonly string[] = CHANGES_UNDER_READ_SCOPES;
  const reading = Object.values(routes).filter((route) => route.method === "POST" && /:read$/.test(route.scope ?? "") && !changes.includes(route.path)).map((route) => route.path);
  expect([...READING_POSTS].sort()).toEqual([...reading, ...READS_UNDER_OTHER_SCOPES].sort());
  // Each of those few is a POST route that exists.
  for (const path of changes) expect([path, READING_POSTS.has(path), Object.values(routes).some((route) => route.path === path && route.method === "POST" && /:read$/.test(route.scope ?? ""))]).toEqual([path, false, true]);
  for (const path of READS_UNDER_OTHER_SCOPES) expect([path, Object.values(routes).some((route) => route.path === path && route.method === "POST")]).toEqual([path, true]);
});

describe("the node this browser speaks to, proven (the slice 8 note's item 11)", () => {
  // Obviously fake node keys: seeds of sevens and eights, as the parity vectors' nodes.
  const theNode = nodeIdentity(new Uint8Array(32).fill(7), new Uint8Array(32).fill(9));
  const anotherNode = nodeIdentity(new Uint8Array(32).fill(8), new Uint8Array(32).fill(10));
  /**
   * Who answers at this address: `theNode` or `anotherNode` as a node does from the cutoff (it takes a request that
   * names it, and whoami's, which names none); one that lies (says it is `theNode`, signs as `anotherNode`); or a node
   * from before, which proves nothing and reads a request that names no node alone.
   */
  let speaking: "theNode" | "anotherNode" | "liar" | "older" = "theNode";
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const url = new URL(request.url);
      const whoami = url.pathname === "/api/whoami";
      const body = new Uint8Array(await request.arrayBuffer());
      const self = speaking === "anotherNode" ? anotherNode : theNode;
      const proof = speaking === "older" ? verifyRequestSignature(request.headers, request.method, `${url.pathname}${url.search}`, body) : verifyRequestSignature(request.headers, request.method, `${url.pathname}${url.search}`, body, Date.now(), self.id, whoami);
      if (!proof) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (!whoami) return Response.json({ named: proof.named });
      const said = { device: proof.device, kind: "client", scopes: ["mind:read"], node: self.id, nodeName: "test node", fleet: "f_test", fleetName: null };
      if (speaking === "older") return Response.json(said);
      const challenge = url.searchParams.get("challenge") ?? "";
      return Response.json({ ...said, proof: b64u((speaking === "liar" ? anotherNode : self).sign(nodeProofInput(challenge))) });
    },
  });
  // The pin is saved with the key, in IndexedDB: a stand-in that keeps what was put (read through `saved`, as the
  // stand-in writes it where the compiler doesn't look).
  let stored: { node?: string } | undefined;
  const saved = (): { node?: string } | undefined => stored;
  const indexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;
  /** A browser's key, as the app makes one: its id is its public key, which the node checks the signature by. */
  let browserKey: BrowserIdentity;
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    browserKey = { device: clientIdFromKey(raw), privateKey: pair.privateKey, publicKey: pair.publicKey, enrolled: true, name: "Test browser" };
    const done = (put: () => void) => {
      const r: { onsuccess?: () => void } = {};
      queueMicrotask(() => {
        put();
        r.onsuccess?.();
      });
      return r;
    };
    const db = { transaction: () => ({ objectStore: () => ({ put: (value: object) => done(() => (stored = { ...value })) }) }), close: () => {} };
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      open: () => {
        const r: { result?: unknown; onsuccess?: () => void } = {};
        setTimeout(() => {
          r.result = db;
          r.onsuccess?.();
        }, 0);
        return r;
      },
    };
  });
  afterAll(() => {
    (globalThis as { indexedDB?: unknown }).indexedDB = indexedDb;
    node.stop(true);
  });

  test("a browser paired before this pins its node at its first proven whoami, keeps it, and names it in all it signs from then on", async () => {
    at(node.port!);
    speaking = "theNode";
    stored = undefined;
    const browser: BrowserIdentity = { ...browserKey };
    // Unpinned, what it signs names no node: a node that takes only what names it refuses it.
    expect(await apiFor(browser).get("/api/fleet").catch((e: unknown) => (e as ApiError).status)).toBe(401);
    const { whoami, proven } = await provenWhoami(browser);
    expect(proven).toEqual({ kind: "pin", node: theNode.id });
    expect([whoami.node, browser.node, saved()?.node]).toEqual([theNode.id, theNode.id, theNode.id]);
    expect(await apiFor(browser).get("/api/fleet")).toEqual({ named: true });
    // The same node again is the same, and nothing is saved over the pin.
    stored = undefined;
    expect((await provenWhoami(browser)).proven).toEqual({ kind: "same", node: theNode.id });
    expect(saved()).toBeUndefined();
  });

  test("another node at this address, or one whose proof fails, is said so, and the pin stays the browser's own", async () => {
    at(node.port!);
    const browser: BrowserIdentity = { ...browserKey, node: theNode.id };
    speaking = "anotherNode";
    expect((await provenWhoami(browser)).proven).toEqual({ kind: "other", node: anotherNode.id });
    // What it signs names its own node, so the other refuses it.
    expect(await apiFor(browser).get("/api/fleet").catch((e: unknown) => (e as ApiError).status)).toBe(401);
    speaking = "liar";
    expect((await provenWhoami(browser)).proven).toEqual({ kind: "false" });
    // Unpinned, a lie pins nothing either.
    const fresh: BrowserIdentity = { ...browserKey };
    expect((await provenWhoami(fresh)).proven).toEqual({ kind: "false" });
    expect([browser.node, fresh.node]).toEqual([theNode.id, undefined]);
  });

  test("a node from before, which proves nothing, is spoken to as before, and nothing is pinned; from the cutoff it is a proof that fails", async () => {
    at(node.port!);
    speaking = "older";
    setSystemTime(new Date(REQUESTS_NAME_THEIR_NODE_FROM - 86_400_000));
    try {
      const browser: BrowserIdentity = { ...browserKey };
      expect((await provenWhoami(browser)).proven).toEqual({ kind: "older" });
      expect(browser.node).toBeUndefined();
      expect(await apiFor(browser).get("/api/fleet")).toEqual({ named: false });
      // From the cutoff every node proves which it is: one that proves nothing is a proof that fails, pinned or not.
      setSystemTime(new Date(REQUESTS_NAME_THEIR_NODE_FROM));
      expect((await provenWhoami({ ...browserKey })).proven).toEqual({ kind: "false" });
    } finally {
      setSystemTime();
    }
  });

  // The review of apps-name-node, L7: once this browser pinned its node, one that proves nothing won't say which it is:
  // a proof that fails, so its page says so and nothing more is asked of it.
  test("pinned, a node that proves nothing is a proof that fails", async () => {
    at(node.port!);
    speaking = "older";
    const browser: BrowserIdentity = { ...browserKey, node: theNode.id };
    expect((await provenWhoami(browser)).proven).toEqual({ kind: "false" });
    expect(browser.node).toBe(theNode.id);
  });
});

describe("an agent's desktop as a stream of frames", () => {
  /** A frame as the node sends one (core's desktop-frames.ts), its payload a byte that says which. */
  const frame = (kind: number, n: number) => {
    const out = new Uint8Array(14);
    new DataView(out.buffer).setUint32(0, 10);
    out[4] = kind;
    new DataView(out.buffer).setBigUint64(5, BigInt(1_764_216_000_000 + n));
    out[13] = n;
    return out;
  };
  let cancelled = false;
  const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      if (new URL(request.url).pathname !== "/api/team/desktop/stream") return Response.json({ error: "not found" }, { status: 404 });
      return request.json().then((asked: { id?: string }) => {
        if (asked.id !== "rio") return Response.json({ error: "this agent has no VM yet" }, { status: 424 });
        // Three frames and a beat, cut across their bounds, then nothing more until the watcher goes.
        const all = new Uint8Array([...frame(1, 1), ...frame(2, 2), ...desktopBeat(1_764_216_000_003), ...frame(2, 4)]);
        const cuts = [0, 3, 17, 30, all.length];
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i + 1 < cuts.length; i++) controller.enqueue(all.slice(cuts[i], cuts[i + 1]));
            },
            cancel: () => void (cancelled = true),
          }),
          { headers: { "content-type": "application/vnd.invincible.desktop-frames" } },
        );
      });
    },
  });
  afterAll(() => node.stop(true));

  test("its frames come whole however the bytes are cut, beats among them; leaving ends the watching", async () => {
    at(node.port!);
    const leave = new AbortController();
    const seen: [number, number][] = [];
    for await (const f of apiFor(identity).frames("/api/team/desktop/stream", { id: "rio" }, leave.signal)) {
      seen.push([f.kind, f.payload[0] ?? -1]);
      if (seen.length === 4) break;
    }
    expect(seen).toEqual([[1, 1], [2, 2], [0, -1], [2, 4]]);
    leave.abort();
    for (let i = 0; i < 100 && !cancelled; i++) await Bun.sleep(5);
    expect(cancelled).toBe(true);
  });

  test("a refusal is the node's own words, as any answer's is", async () => {
    at(node.port!);
    const error = await (async () => {
      for await (const _ of apiFor(identity).frames("/api/team/desktop/stream", { id: "nobody" }, new AbortController().signal)) return null;
      return null;
    })().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 424, message: "this agent has no VM yet" });
  });
});

describe("Cloudflare Access session expiry and /connect/* helpers", () => {
  test("a redirect to cloudflareaccess.com or non-JSON cf-mitigated 403 triggers accessExpired, never onUnauthorized", async () => {
    let mode: "redirect" | "cf-403" | "json-403" = "redirect";
    const edge = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        if (mode === "redirect") {
          return new Response(null, { status: 302, headers: { location: "https://myteam.cloudflareaccess.com/cdn-cgi/access/login/node.example.test" } });
        }
        if (mode === "cf-403") {
          return new Response("<html>Access required</html>", { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
        }
        return Response.json({ error: "forbidden by node" }, { status: 403 });
      },
    });
    try {
      at(edge.port!);
      let expiredCount = 0;
      let unauthCount = 0;
      setAccessExpiredHandler(() => expiredCount++);
      setUnauthorizedHandler(() => unauthCount++);

      const err1 = (await apiFor(identity).get("/api/fleet").catch((e: unknown) => e)) as ApiError;
      expect(err1).toBeInstanceOf(ApiError);
      expect(err1.accessExpired).toBe(true);
      expect(expiredCount).toBe(1);
      expect(unauthCount).toBe(0);

      mode = "cf-403";
      const err2 = (await apiFor(identity).get("/api/fleet").catch((e: unknown) => e)) as ApiError;
      expect(err2.accessExpired).toBe(true);
      expect(expiredCount).toBe(2);
      expect(unauthCount).toBe(0);

      // Ordinary JSON 403 from the node is NOT Access expiry.
      mode = "json-403";
      const err3 = (await apiFor(identity).get("/api/fleet").catch((e: unknown) => e)) as ApiError;
      expect(err3.accessExpired).toBe(false);
      expect(err3.message).toBe("forbidden by node");
      expect(expiredCount).toBe(2);

      // Browser opaqueredirect response is recognized as Access expiry.
      expect(isAccessExpired({ type: "opaqueredirect", status: 0, headers: new Headers() } as Response)).toBe(true);
    } finally {
      setAccessExpiredHandler(() => {});
      setUnauthorizedHandler(() => {});
      edge.stop(true);
    }
  });

  test("connectGet and connectPost speak to /connect/* and preserve Date serverTime on 401", async () => {
    const serverDate = new Date("2026-11-29T12:00:00Z");
    const node = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/connect/methods") {
          return Response.json({ v: 1, pair: true, google: true, cloudflare: false, github: true, cloudflareHint: false });
        }
        if (url.pathname === "/connect/sso/start") {
          return Response.json({ error: "timestamp out of window" }, { status: 401, headers: { date: serverDate.toUTCString() } });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      at(node.port!);
      const methods = await connectGet<{ google: boolean; github: boolean }>("/connect/methods");
      expect(methods).toMatchObject({ google: true, github: true });
      const err = (await connectPost("/connect/sso/start", {}).catch((e: unknown) => e)) as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(401);
      expect(err.serverTime).toBe(serverDate.getTime());
    } finally {
      node.stop(true);
    }
  });
});
