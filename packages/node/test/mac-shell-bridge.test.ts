import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTH,
  b64u,
  CLIENT_DEFAULT_SCOPES,
  clientIdFromKey,
  type DeviceId,
  newNodeIdentity,
  randomId,
  requestSigningInput,
  routes,
  utf8,
} from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore } from "@invincible/ledger";
import { requestPairing } from "@invincible/link";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The Mac app's bridge, as the security review of 28 November 2026 played it (mac-shell-review.md, F1 and F2): a page
 * at the Mac's paired address, which isn't the node the Mac pinned, asks this Mac's key to sign requests for ANOTHER node
 * of the fleet ("node C", a real daemon here) and so mints an invite there and approves a device of its own. The bridge
 * decides in Swift (apps/apple/Invincible/Mac/WebShell.swift, ShellSigning.allowed); `bridgeSigns` below is its mirror,
 * and both are held to the same cases (apps/apple/InvincibleTests/Fixtures/mac-bridge-cases.json; MacWebShellTests holds
 * the Swift to them). What the bridge signs is all such a page gets: here it gets nothing it can use at C.
 *
 * The P-256 key stands in for the Mac's Secure Enclave key (the same curve, the same raw 64-byte signature that
 * DeviceKey.sign returns). It is this test's own, made fresh. Every name is made up.
 */

interface Pin {
  /** The node this Mac pinned (null: none yet). */
  node: string | null;
  /** That node proved itself here, just before the page loaded, and isn't refused. */
  proven: boolean;
}

/**
 * ShellSigning.allowed (WebShell.swift), line for line: whoami's proof always (v1, `GET /api/whoami?challenge=…`), else
 * only a request naming the node this Mac pinned (v2), once that node proved itself here; within core's minute.
 */
const WINDOW_MS = 60_000;
const isNode = (id: string): boolean => /^n_[A-Za-z0-9_-]{43}$/.test(id);
const isChallenge = (text: string): boolean => /^[A-Za-z0-9_-]{16,64}$/.test(text);
const WHOAMI_PROOF = "/api/whoami?challenge=";

function bridgeSigns(message: Uint8Array, now: number, pin: Pin): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(message);
  } catch {
    return false;
  }
  const lines = text.split("\n");
  const v2 = lines[0] === "invincible-req/v2" && lines.length === 7;
  const v1 = lines[0] === "invincible-req/v1" && lines.length === 6;
  if (!v1 && !v2) return false;
  const [, method, path, time] = lines as [string, string, string, string];
  if (!method || method !== method.toUpperCase() || !path.startsWith("/") || !/^\d+$/.test(time) || Math.abs(Number(time) - now) > WINDOW_MS) return false;
  if (v1) return method === "GET" && path.startsWith(WHOAMI_PROOF) && isChallenge(path.slice(WHOAMI_PROOF.length));
  return pin.proven && pin.node !== null && isNode(pin.node) && lines[6] === pin.node;
}

interface Cases {
  now: number;
  pinned: string;
  other: string;
  cases: { name: string; lines: string[]; pin: { node: "pinned" | "other" | null; proven: boolean }; signs: boolean }[];
}
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../../../apps/apple/InvincibleTests/Fixtures/mac-bridge-cases.json"), "utf8")) as Cases;

describe("what the Mac app's bridge signs for its page", () => {
  test("each of the cases the Swift is held to, alike", () => {
    const wrong = fixture.cases.filter((c) => {
      const node = c.pin.node === "pinned" ? fixture.pinned : c.pin.node === "other" ? fixture.other : null;
      return bridgeSigns(utf8(c.lines.join("\n")), fixture.now, { node, proven: c.pin.proven }) !== c.signs;
    });
    expect(wrong.map((c) => `${c.name}: ${c.signs ? "signs" : "refuses"}`)).toEqual([]);
  });
});

// ---- the review's PoC, against a real daemon: node C, another node of the fleet than the one this Mac pinned ----

const root = mkdtempSync(join(tmpdir(), "mac-shell-bridge-"));
const home = new Home(join(root, "node-c"));
const port = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "node-c", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
let daemon: Daemon;
let mac: CryptoKeyPair;
let macDevice: string;
/** The node this Mac paired with and pinned ("node A"), proven here before its page loaded. */
const nodeA = newNodeIdentity().id;
const pin: Pin = { node: nodeA, proven: true };

const enclave = async (m: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, mac.privateKey, m as Uint8Array<ArrayBuffer>));

/** What the page gets from the bridge for `method path body`, naming `node` (v2) or none (v1): the headers, or null when the bridge refuses. */
async function fromTheBridge(method: string, path: string, body: Uint8Array, node?: string): Promise<Record<string, string> | null> {
  const ts = String(Date.now());
  const nonce = randomId(12);
  const message = requestSigningInput(method, path, ts, nonce, body, node as DeviceId | undefined);
  if (!bridgeSigns(message, Date.now(), pin)) return null;
  return { [AUTH.device]: macDevice, [AUTH.ts]: ts, [AUTH.nonce]: nonce, [AUTH.sig]: b64u(await enclave(message)) };
}

const at = (path: string) => `http://127.0.0.1:${port}${path}`;
const json = (value: unknown) => utf8(JSON.stringify(value));
/** The devices C knows, as its owner sees them. */
const devicesAtC = async (): Promise<string[]> => {
  const fleet = (await (await fetch(at(routes.fleet.path), { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as { devices: { id: string }[] };
  return fleet.devices.map((device) => device.id).sort();
};

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "node-c" });
  mac = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  macDevice = clientIdFromKey(new Uint8Array(await crypto.subtle.exportKey("raw", mac.publicKey)));
  // This Mac's device, enrolled in the fleet as a default client invite enrolls one: every scope but gateway:mint.
  enrollDevice(store, identity, { device: macDevice, name: "Invincible app on mac", kind: "client", scopes: CLIENT_DEFAULT_SCOPES });
  store.close();
  home.writeConfig({ v: 1, name: "node-c", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("the page at the Mac's paired address, which isn't its node, against another node of the fleet (the review's PoC)", () => {
  test("can't mint an invite there, so can't join a device of its own: the bridge signs nothing naming another node", async () => {
    expect(nodeA).not.toBe(daemon.identity.id);
    const before = await devicesAtC();
    const inviteBody = json({ kind: "client" });
    // 1. An invite at C: refused by the bridge, naming C or naming none.
    expect(await fromTheBridge("POST", routes.createInvite.path, inviteBody, daemon.identity.id)).toBeNull();
    expect(await fromTheBridge("POST", routes.createInvite.path, inviteBody)).toBeNull();
    // What the bridge does sign (naming the node this Mac pinned) is no use at C.
    const pinned = await fromTheBridge("POST", routes.createInvite.path, inviteBody, nodeA);
    expect(pinned).not.toBeNull();
    const minted = await fetch(at(routes.createInvite.path), { method: "POST", headers: { ...pinned!, "content-type": "application/json" }, body: inviteBody });
    expect(minted.status).toBe(401);
    // 2. and 3. Nothing to approve with: the pairings at C, naming C or none, are refused by the bridge too.
    expect(await fromTheBridge("GET", routes.pairings.path, new Uint8Array(), daemon.identity.id)).toBeNull();
    expect(await fromTheBridge("GET", routes.pairings.path, new Uint8Array())).toBeNull();
    const approveBody = json({ invite: "anything", device: macDevice });
    expect(await fromTheBridge("POST", routes.approvePairing.path, approveBody, daemon.identity.id)).toBeNull();
    // 4. C's devices are as they were: no device of the page's own joined.
    expect(await devicesAtC()).toEqual(before);
  });

  test("an invite the page got some other way gets no approval from this Mac at C either", async () => {
    // (Made here by C's owner, as if the page had one: the bridge still signs nothing that approves it at C.)
    const made = (await (await fetch(at(routes.createInvite.path), { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: json({ kind: "client" }) })).json()) as { invite: string };
    const own = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const ownDevice = clientIdFromKey(new Uint8Array(await crypto.subtle.exportKey("raw", own.publicKey)));
    await requestPairing(made.invite, { device: ownDevice, name: "not yours", kind: "client" });
    const listed = (await (await fetch(at(routes.pairings.path), { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as { pairings: { invite: string; device: string }[] };
    const mine = listed.pairings.find((p) => p.device === ownDevice)!;
    expect(mine).toBeDefined();
    const approveBody = json({ invite: mine.invite, device: mine.device });
    expect(await fromTheBridge("POST", routes.approvePairing.path, approveBody, daemon.identity.id)).toBeNull();
    expect(await fromTheBridge("POST", routes.approvePairing.path, approveBody)).toBeNull();
    const pinned = await fromTheBridge("POST", routes.approvePairing.path, approveBody, nodeA);
    const approved = await fetch(at(routes.approvePairing.path), { method: "POST", headers: { ...pinned!, "content-type": "application/json" }, body: approveBody });
    expect(approved.status).toBe(401);
    expect(await devicesAtC()).not.toContain(ownDevice);
  });

  test("whoami's proof is all the bridge signs naming no node, and C answers it as itself, so the shell knows it isn't its node", async () => {
    const challenge = randomId(24);
    const proving = await fromTheBridge("GET", `${routes.whoami.path}?challenge=${challenge}`, new Uint8Array());
    expect(proving).not.toBeNull();
    const who = (await (await fetch(at(`${routes.whoami.path}?challenge=${challenge}`), { headers: proving! })).json()) as { node: string };
    expect(who.node).toBe(daemon.identity.id);
    expect(who.node).not.toBe(nodeA);
  });
});
