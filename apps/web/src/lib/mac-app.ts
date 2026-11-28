import { b64u, fromB64u } from "@invincible/core/bytes";

/*
 * The Mac app around this page, when there is one (apps/apple's Mac/WebShell.swift; the lead's decision of 28 November
 * 2026: the Mac app is this web app in a thin native shell). There the page holds no key of its own: the device is the
 * Mac app's, its key made in this Mac's Secure Enclave, and the page asks the app to sign each request with it. The app
 * says who the device is before the page's first script runs (`window.__invincibleMac`), and answers on its bridge
 * (`window.webkit.messageHandlers.invincibleMac`, which only this page's own frame may use). In a browser there is
 * neither, and nothing here changes anything.
 */

/** What the Mac app says of the device it is, before the page runs. */
export interface MacApp {
  v: 1;
  /** The device's id (its public key's), as the node enrolled it. */
  device: string;
  /** What the device is called in the fleet. */
  name: string;
  /** The node it paired with, as that node proved itself (its id): what each request names. Absent: none proved yet. */
  node?: string;
}

interface Bridge {
  postMessage(body: unknown): Promise<unknown>;
}

type Host = { __invincibleMac?: unknown; webkit?: { messageHandlers?: { invincibleMac?: Bridge } } };

const host = (): Host => globalThis as unknown as Host;

/** The Mac app this page runs in, or null: a browser, or anything that only looks like the app. */
export function macApp(from: Host = host()): MacApp | null {
  const said = from.__invincibleMac as Partial<MacApp> | undefined;
  const bridge = from.webkit?.messageHandlers?.invincibleMac;
  if (!said || typeof said !== "object" || said.v !== 1 || !bridge || typeof bridge.postMessage !== "function") return null;
  if (typeof said.device !== "string" || !said.device || typeof said.name !== "string") return null;
  return { v: 1, device: said.device, name: said.name, ...(typeof said.node === "string" && said.node ? { node: said.node } : {}) };
}

function bridgeOf(from: Host): Bridge {
  const bridge = from.webkit?.messageHandlers?.invincibleMac;
  if (!bridge) throw new Error("This page isn't in the Invincible app for Mac");
  return bridge;
}

/** This Mac's key's signature of `message` (ECDSA P-256, SHA-256, 64 raw bytes), made by the app in its Secure Enclave. */
export async function macSign(message: Uint8Array, from: Host = host()): Promise<Uint8Array> {
  const answer = await bridgeOf(from).postMessage({ kind: "sign", message: b64u(message) });
  if (typeof answer !== "string") throw new Error("This Mac's key didn't sign");
  const signature = fromB64u(answer);
  if (signature.length !== 64) throw new Error("This Mac's key gave a signature of the wrong length");
  return signature;
}

/** Asks the app to forget this device (its key and its pairing): the app asks you first, then starts over. */
export async function macForget(from: Host = host()): Promise<void> {
  await bridgeOf(from).postMessage({ kind: "forget" });
}

/**
 * Whether `host` (location.hostname) is one of Tailscale's own addresses (100.64.0.0/10, fd7a:115c:a1e0::/48), where
 * WireGuard keeps the path: the one place but this Mac where the Mac app opens its node's page over plain HTTP, so the
 * page runs outside a secure context there, its signing the app's (WebShell.swift ShellAddress; the security review of 28
 * November 2026, F3). Anywhere else over plain HTTP, the page is the insecure one, as in a browser.
 */
export function onTailnet(host: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((n) => n <= 255) && parts[0] === 100 && (parts[1]! & 0xc0) === 64;
  }
  // Its first three groups written out (none of them elided by ::): fd7a, 115c, a1e0.
  const groups = host.replace(/^\[|\]$/g, "").toLowerCase().split(":");
  return groups.length >= 3 && groups.slice(0, 3).every((group) => /^[0-9a-f]{1,4}$/.test(group)) && groups.slice(0, 3).map((group) => parseInt(group, 16)).join() === [0xfd7a, 0x115c, 0xa1e0].join();
}

/**
 * Whether the page registers its service worker: in a browser, yes; in the Mac app, never (the re-review of 28 November
 * 2026, R2). There each page is let in only right after its node proved itself, and a service worker would serve the
 * node's pages, scripts and all, from what it kept, past that proof.
 */
export function registersServiceWorker(from: Host = host()): boolean {
  return macApp(from) === null;
}
