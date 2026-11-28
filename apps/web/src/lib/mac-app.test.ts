import { afterEach, describe, expect, test } from "bun:test";
import { b64u, fromB64u, utf8 } from "@invincible/core/bytes";
import { macApp, macForget, macSign, onTailnet, registersServiceWorker } from "./mac-app.ts";

/*
 * The Mac app's bridge (Mac/WebShell.swift): the page there holds no key, the app signs for it. In a browser nothing of
 * it is there, and nothing changes; anything that only looks like the app (half of it, a wrong version) is no app.
 */

type Sent = { kind: string; message?: string };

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

const said = { v: 1 as const, device: "c_device", name: "Invincible app on Mac", node: "n_node" };

describe("macApp", () => {
  test("is the app only with both what it said and its bridge", () => {
    const b = bridge(() => null);
    expect(macApp({ __invincibleMac: said, webkit: { messageHandlers: { invincibleMac: b } } })).toEqual(said);
    expect(macApp({})).toBeNull();
    expect(macApp({ __invincibleMac: said })).toBeNull();
    expect(macApp({ webkit: { messageHandlers: { invincibleMac: b } } })).toBeNull();
  });

  test("anything that only looks like it is no app", () => {
    const handlers = { invincibleMac: bridge(() => null) };
    for (const wrong of [{ ...said, v: 2 }, { ...said, device: "" }, { ...said, device: 7 }, { v: 1, device: "c_device" }, "c_device", null]) {
      expect(macApp({ __invincibleMac: wrong, webkit: { messageHandlers: handlers } })).toBeNull();
    }
  });

  test("a node it hasn't proved yet is left out", () => {
    const handlers = { invincibleMac: bridge(() => null) };
    expect(macApp({ __invincibleMac: { ...said, node: "" }, webkit: { messageHandlers: handlers } })).toEqual({ v: 1, device: "c_device", name: "Invincible app on Mac" });
  });
});

describe("macSign", () => {
  test("asks the app to sign the message, and gives back its 64 bytes", async () => {
    const signature = new Uint8Array(64).map((_, i) => i);
    const b = bridge(() => b64u(signature));
    const message = utf8("invincible-req/v2\nGET\n/api/whoami\n1\nnonce\nhash\nn_node");
    expect(await macSign(message, { webkit: { messageHandlers: { invincibleMac: b } } })).toEqual(signature);
    expect(b.sent).toEqual([{ kind: "sign", message: b64u(message) }]);
    expect(fromB64u(b.sent[0]!.message!)).toEqual(message);
  });

  test("a refusal, or anything but a signature, signs nothing", async () => {
    const message = utf8("x");
    for (const answer of [null, 7, b64u(new Uint8Array(63))]) {
      const b = bridge(() => answer);
      await expect(macSign(message, { webkit: { messageHandlers: { invincibleMac: b } } })).rejects.toThrow();
    }
    await expect(macSign(message, {})).rejects.toThrow("isn't in the Invincible app for Mac");
  });
});

describe("macForget", () => {
  test("asks the app, which asks you", async () => {
    const b = bridge(() => null);
    await macForget({ webkit: { messageHandlers: { invincibleMac: b } } });
    expect(b.sent).toEqual([{ kind: "forget" }]);
  });
});

describe("the identity, in the Mac app", () => {
  const g = globalThis as Record<string, unknown>;
  afterEach(() => {
    delete g.__invincibleMac;
    delete g.webkit;
  });

  test("is the app's device, enrolled, and signs through the app", async () => {
    const signature = new Uint8Array(64).fill(9);
    const b = bridge(() => b64u(signature));
    g.__invincibleMac = said;
    g.webkit = { messageHandlers: { invincibleMac: b } };
    const { loadIdentity, saveIdentity, signerFor } = await import("../identity.ts");
    const identity = await loadIdentity();
    expect(identity).toEqual({ device: "c_device", name: "Invincible app on Mac", enrolled: true, mac: true, node: "n_node" });
    expect(await signerFor(identity!)(utf8("invincible-req/v2\nx"))).toEqual(signature);
    // (Saving it writes nothing: there is no store in a test, and it would throw if it were tried.)
    await saveIdentity(identity!);
    expect(b.sent.map((m) => m.kind)).toEqual(["sign"]);
  });
});

describe("onTailnet", () => {
  // The Mac app opens its node's page over plain HTTP only on this Mac or at Tailscale's own addresses, where WireGuard
  // keeps the path (WebShell.swift ShellAddress; the security review of 28 November 2026, F3): there alone the page runs
  // outside a secure context, its signing the app's. Anywhere else it is the insecure page, as in a browser.
  test("Tailscale's own addresses, and nothing else", () => {
    for (const host of ["100.64.0.1", "100.100.12.34", "100.127.255.254", "[fd7a:115c:a1e0::1]", "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240"]) expect(onTailnet(host)).toBe(true);
    for (const host of ["100.63.255.255", "100.128.0.1", "192.168.1.20", "10.0.0.5", "mac-mini.local", "ultra.tail1234.ts.net", "[fd7a:115c:a1e1::1]", "fe80::1", "", "100.64.0.1.example.test", "1000.64.0.1"]) expect(onTailnet(host)).toBe(false);
  });
});

describe("registersServiceWorker", () => {
  // In the Mac app the page registers no service worker (the re-review of 28 November 2026, R2): one would serve the
  // node's pages, scripts and all, from what it kept, past the proof the app asks before each page.
  test("in a browser, yes; in the Mac app, no", () => {
    expect(registersServiceWorker({})).toBe(true);
    expect(registersServiceWorker({ __invincibleMac: said, webkit: { messageHandlers: { invincibleMac: bridge(() => null) } } })).toBe(false);
  });
});
