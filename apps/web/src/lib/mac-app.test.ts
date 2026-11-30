import { afterEach, describe, expect, test } from "bun:test";
import { b64u, fromB64u, utf8 } from "@invincible/core/bytes";
import { macApp, macForget, macRequest, macVoiceOver, nodeHost, nodeOrigin, registersServiceWorker } from "./mac-app.ts";

/*
 * The Mac app's bridge (Mac/WebShell.swift): the page there holds no key and asks the network for nothing; the app makes
 * each request it asks of its node, and hands the answer back (the Mac shell's fourth check of 28 November 2026, M1). In a
 * browser nothing of it is there, and nothing changes; anything that only looks like the app (half of it, a wrong
 * version) is no app.
 */

type Sent = { kind: string; id?: string; method?: string; path?: string; body?: string | null; stream?: boolean; sent?: boolean };

const bridge = (answer: (body: Sent) => unknown) => {
  const sent: Sent[] = [];
  return {
    sent,
    postMessage: async (body: Sent) => {
      sent.push(body);
      return answer(body);
    },
  };
};

const said = { v: 1 as const, device: "c_device", name: "Invincible app on Mac", node: "n_node", origin: "http://127.0.0.1:7777" };
type Host = Parameters<typeof macApp>[0] & Record<string, unknown>;
const appWith = (b: ReturnType<typeof bridge>, what: unknown = said): Host => ({ __invincibleMac: what, webkit: { messageHandlers: { invincibleMac: b } } });

describe("macApp", () => {
  test("is the app only with both what it said and its bridge", () => {
    const b = bridge(() => null);
    expect(macApp(appWith(b))).toEqual(said);
    expect(macApp({})).toBeNull();
    expect(macApp({ __invincibleMac: said })).toBeNull();
    expect(macApp({ webkit: { messageHandlers: { invincibleMac: b } } })).toBeNull();
  });

  test("anything that only looks like it is no app", () => {
    const b = bridge(() => null);
    for (const wrong of [{ ...said, v: 2 }, { ...said, device: "" }, { ...said, device: 7 }, { v: 1, device: "c_device" }, "c_device", null]) {
      expect(macApp(appWith(b, wrong))).toBeNull();
    }
  });

  test("a node it hasn't proved yet, or an address that isn't one, is left out", () => {
    const b = bridge(() => null);
    expect(macApp(appWith(b, { ...said, node: "" }))).toEqual({ v: 1, device: "c_device", name: "Invincible app on Mac", origin: "http://127.0.0.1:7777" });
    for (const origin of ["javascript:alert(1)", "http://127.0.0.1:7777/path", "ftp://x", "http://user@host", 7]) {
      expect(macApp(appWith(b, { ...said, origin }))?.origin).toBeUndefined();
    }
  });
});

describe("VoiceOver, as the app says it", () => {
  // What moves the keys by itself (ui/rest.ts) doesn't while VoiceOver is on, whose place it would move (the lead's word
  // of 28 November 2026): the app says whether it is on as the page starts, and each time it changes.
  test("as the page started, then as each change says; off in a browser, where nothing says", () => {
    const host = appWith(bridge(() => null), { ...said, voiceOver: true });
    expect(macApp(host)?.voiceOver).toBe(true);
    expect(macVoiceOver(host)).toBe(true);
    (host.__invincibleMacVoiceOver as (on: unknown) => void)(false);
    expect(macVoiceOver(host)).toBe(false);
    (host.__invincibleMacVoiceOver as (on: unknown) => void)(true);
    expect(macVoiceOver(host)).toBe(true);
    // (Anything but true is off.)
    (host.__invincibleMacVoiceOver as (on: unknown) => void)("yes");
    expect(macVoiceOver(host)).toBe(false);
    expect(macVoiceOver({})).toBe(false);
    expect(macApp(appWith(bridge(() => null)))?.voiceOver).toBeUndefined();
  });
});

describe("the node's address", () => {
  // In the Mac app the page's own address is the app's (invincible-app://app): an invite, a sign-in's return, a sentence
  // that names the node, name the node's.
  test("in the Mac app, as the app says it", () => {
    const host = appWith(bridge(() => null));
    expect(nodeOrigin(host)).toBe("http://127.0.0.1:7777");
    expect(nodeHost(host)).toBe("127.0.0.1:7777");
  });
});

describe("macRequest", () => {
  /** The app, answering each request with this head and then these parts, as it hands them over. */
  const answering = (head: unknown, ...parts: unknown[]) => {
    const b = bridge((sent) => {
      if (sent.kind !== "request") return null;
      setTimeout(() => {
        for (const part of parts) (host.__invincibleMacStream as (id: string, part: unknown) => void)(sent.id!, part);
      });
      return head;
    });
    const host = appWith(b);
    return { b, host };
  };
  const chunk = (text: string) => ({ chunk: b64u(utf8(text)) });

  test("asks the app to make the request, and answers as fetch does: the node's status, its headers, its body", async () => {
    const { b, host } = answering({ status: 200, headers: { "content-type": "application/json", date: "Sat, 28 Nov 2026 15:00:00 GMT" } }, chunk('{"ok":'), chunk("true}"), { end: true });
    const response = await macRequest("POST", "/api/chat/new", utf8('{"a":1}'), undefined, host);
    expect(b.sent).toEqual([{ kind: "request", id: b.sent[0]!.id!, method: "POST", path: "/api/chat/new", body: b64u(utf8('{"a":1}')), stream: true, sent: true }]);
    expect(fromB64u(b.sent[0]!.body!)).toEqual(utf8('{"a":1}'));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("date")).toBe("Sat, 28 Nov 2026 15:00:00 GMT");
    expect(await response.json()).toEqual({ ok: true });
  });

  test("a node's refusal is its answer, as fetch has it: its status and its words", async () => {
    const { b, host } = answering({ status: 401, headers: { "content-type": "application/json" } }, chunk('{"error":"no"}'), { end: true });
    const response = await macRequest("GET", "/api/team", undefined, undefined, host);
    expect(b.sent[0]!.body).toBeNull();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "no" });
  });

  test("nothing answering fails as fetch fails, a TypeError; one called off, an AbortError", async () => {
    await expect(macRequest("GET", "/api/team", undefined, undefined, appWith(bridge(() => ({ network: "Can't reach 127.0.0.1" }))))).rejects.toThrow(TypeError);
    await expect(macRequest("GET", "/api/team", undefined, undefined, appWith(bridge(() => ({ aborted: true }))))).rejects.toThrow("aborted");
    const off = new AbortController();
    off.abort();
    const b = bridge(() => ({ status: 200 }));
    await expect(macRequest("GET", "/api/team", undefined, off.signal, appWith(b))).rejects.toThrow("aborted");
    expect(b.sent).toEqual([]);
    await expect(macRequest("GET", "/api/team", undefined, undefined, {})).rejects.toThrow("isn't in the Invincible app for Mac");
  });

  test("its head comes before its body, as a browser's does, so how long it took to begin is how long its head took", async () => {
    const { b, host } = answering({ status: 200, headers: { "content-type": "application/json" } });
    const response = await macRequest("POST", "/api/team/remove", utf8("{}"), undefined, host);
    expect(response.status).toBe(200);
    const hand = host.__invincibleMacStream as (id: string, part: unknown) => void;
    const body = response.text();
    for (const part of [chunk(" "), chunk(" "), chunk('{"ok":true}'), { end: true }]) {
      await Bun.sleep(5);
      hand(b.sent[0]!.id!, part);
    }
    expect(await body).toBe('  {"ok":true}');
  });

  test("it is told as its request leaves for its node, by an app that says so: one its node hasn't proved itself to hasn't left", async () => {
    let left = 0;
    const b = bridge((sent) => {
      if (sent.kind !== "request") return null;
      setTimeout(() => (host.__invincibleMacStream as (id: string, part: unknown) => void)(sent.id!, { sent: true }), 5);
      return new Promise((resolve) => setTimeout(() => resolve({ status: 200 }), 20));
    });
    const host = appWith(b, { ...said, sends: true });
    expect(macApp(host)?.sends).toBe(true);
    expect(macApp(appWith(b))?.sends).toBeUndefined();
    const asking = macRequest("GET", "/api/team", undefined, undefined, host, () => void (left += 1));
    expect(left).toBe(0);
    await asking;
    expect(left).toBe(1);
  });

  test("called off before its head, it fails at once, and the app is asked to stop it: nobody waits for the app's own patience", async () => {
    const off = new AbortController();
    const b = bridge((sent) => (sent.kind === "request" ? new Promise(() => {}) : null)); // (A dead link: the app waits on.)
    const asking = macRequest("POST", "/api/team/give", utf8("{}"), off.signal, appWith(b)).catch((e: Error) => e.name);
    await Bun.sleep(5);
    off.abort();
    expect(await Promise.race([asking, Bun.sleep(1_000).then(() => "still waiting")])).toBe("AbortError");
    expect(b.sent.at(-1)).toEqual({ kind: "cancel", id: b.sent[0]!.id! });
  });

  test("its body comes as the app hands each part over, then its end", async () => {
    const b = bridge(() => ({ status: 200, headers: { "content-type": "text/event-stream" } }));
    const host = appWith(b);
    const response = await macRequest("GET", "/api/live", undefined, new AbortController().signal, host);
    const id = b.sent[0]!.id!;
    const hand = host.__invincibleMacStream as (id: string, part: unknown) => void;
    hand(id, chunk("data: one\n\n"));
    hand("another-id", chunk("data: not this one\n\n"));
    hand(id, chunk("data: two\n\n"));
    hand(id, { end: true });
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
  });

  test("a body that ends badly errors, and one called off asks the app to stop it", async () => {
    const b = bridge(() => ({ status: 200 }));
    const host = appWith(b);
    const broken = await macRequest("GET", "/api/live", undefined, undefined, host);
    (host.__invincibleMacStream as (id: string, part: unknown) => void)(b.sent[0]!.id!, { error: "Can't reach 127.0.0.1" });
    await expect(broken.text()).rejects.toThrow("Can't reach");
    const off = new AbortController();
    const watched = await macRequest("POST", "/api/team/desktop/stream", utf8("{}"), off.signal, host);
    off.abort();
    await expect(watched.arrayBuffer()).rejects.toThrow("aborted");
    expect(b.sent.at(-1)).toEqual({ kind: "cancel", id: b.sent[1]!.id! });
    // One whose body ended is done with: calling it off later asks for nothing.
    const asked = b.sent.length;
    const later = new AbortController();
    const whole = await macRequest("GET", "/api/team", undefined, later.signal, host);
    (host.__invincibleMacStream as (id: string, part: unknown) => void)(b.sent.at(-1)!.id!, { end: true });
    await whole.text();
    later.abort();
    expect(b.sent.length).toBe(asked + 1);
  });
});

describe("macForget", () => {
  test("asks the app, which asks you", async () => {
    const b = bridge(() => null);
    await macForget(appWith(b));
    expect(b.sent).toEqual([{ kind: "forget" }]);
  });
});

describe("the page, in the Mac app", () => {
  const g = globalThis as Record<string, unknown>;
  afterEach(() => {
    delete g.__invincibleMac;
    delete g.webkit;
  });

  test("is the app's device, enrolled, and signs nothing: what it asks of its node, the app asks", async () => {
    const b = bridge((sent) => {
      if (sent.kind !== "request") return null;
      const hand = g.__invincibleMacStream as (id: string, part: unknown) => void;
      setTimeout(() => (hand(sent.id!, { chunk: b64u(utf8('{"members":[]}')) }), hand(sent.id!, { end: true })));
      return { status: 200, headers: { "content-type": "application/json" } };
    });
    g.__invincibleMac = said;
    g.webkit = { messageHandlers: { invincibleMac: b } };
    const { loadIdentity, saveIdentity, signerFor } = await import("../identity.ts");
    const { apiFor } = await import("../api.ts");
    const identity = await loadIdentity();
    expect(identity).toEqual({ device: "c_device", name: "Invincible app on Mac", enrolled: true, mac: true, node: "n_node" });
    await expect(signerFor(identity!)(utf8("invincible-req/v2\nx"))).rejects.toThrow("signs each request itself");
    // (Saving it writes nothing: there is no store in a test, and it would throw if it were tried.)
    await saveIdentity(identity!);
    expect(await apiFor(identity!).get("/api/team")).toEqual({ members: [] });
    expect(b.sent.map(({ kind, method, path, stream }) => ({ kind, method, path, stream }))).toEqual([{ kind: "request", method: "GET", path: "/api/team?late=1", stream: true }]);
  });
});

describe("registersServiceWorker", () => {
  // In the Mac app the page registers no service worker (the re-review of 28 November 2026, R2): the app serves each of the
  // page's files itself, held to what the node signed, and a worker would serve them from what it kept instead.
  test("in a browser, yes; in the Mac app, no", () => {
    expect(registersServiceWorker({})).toBe(true);
    expect(registersServiceWorker(appWith(bridge(() => null)))).toBe(false);
  });
});
