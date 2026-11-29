import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routes, sha256B64u, verifyWebBundle } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The web app as a node serves it, signed (routes.webBundle; core's web-bundle.ts; the Mac shell's fourth check of 28
 * November 2026, M1): every file it serves, each as the type it is served as and the SHA-256 of the bytes it sends, signed
 * by the node's identity key, so the Mac app can take the page's code from it and from nothing else.
 */

const root = mkdtempSync(join(tmpdir(), "web-bundle-"));
const home = new Home(join(root, "node"));
const port = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "node", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
let daemon: Daemon;
/** When this node started (ms since 1970). */
let started = 0;
const at = (path: string) => `http://127.0.0.1:${port}${path}`;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "node" });
  store.close();
  home.writeConfig({ v: 1, name: "node", fleet, port, keystore, advertise: "127.0.0.1" });
  started = Date.now();
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, archiveIntervalMs: false, backups: false });
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

const bundleNow = async () => (await (await fetch(at(routes.webBundle.path), { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as unknown;

describe("the web app as a node serves it, signed", () => {
  test("asked by an enrolled device, never by anyone: it is a route of the API, its scope none", async () => {
    expect(routes.webBundle).toEqual({ method: "GET", path: "/api/web/bundle", scope: null, input: null });
    expect((await fetch(at(routes.webBundle.path))).status).toBe(401);
  });

  test("signed by this node's identity key, naming it", async () => {
    const bundle = verifyWebBundle(await bundleNow(), daemon.identity.id);
    expect(bundle).not.toBeNull();
    expect(bundle!.node).toBe(daemon.identity.id);
  });

  test("every file it serves, each the type it is served as and the SHA-256 of the bytes it sends, and nothing else", async () => {
    const bundle = verifyWebBundle(await bundleNow(), daemon.identity.id)!;
    const paths = Object.keys(bundle.files);
    for (const entry of ["/", "/index.html", "/app.js", "/boot.js", "/term.js", "/frame.html", "/favicon.svg"]) expect(paths).toContain(entry);
    expect(paths.some((path) => path.startsWith("/fonts/") && path.endsWith(".woff2"))).toBe(true);
    for (const [path, file] of Object.entries(bundle.files)) {
      const response = await fetch(at(path), { headers: { "accept-encoding": "identity" } });
      expect(response.status, path).toBe(200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect({ path, type: response.headers.get("content-type"), sha256: sha256B64u(bytes), size: bytes.length }).toEqual({ path, type: file.type, sha256: file.sha256, size: file.size });
    }
    // (A path it doesn't serve isn't in it.)
    expect((await fetch(at("/world.js"))).status).toBe(404);
    expect(paths).not.toContain("/world.js");
  });

  test("the same each time it is asked: signed once, as the app was bundled", async () => {
    expect(await bundleNow()).toEqual(await bundleNow());
  });

  // The sixth check's L4: kept in the home, each run's said later than the last whatever the clock says (one that ran
  // ahead once and was set back), so a device's floor never stays ahead of the node it came from.
  test("each run's said later than the last, whatever the clock says: kept in its home", () => {
    const kept = new Home(join(root, "kept"));
    mkdirSync(kept.dir, { recursive: true });
    expect(kept.nextWebBuilt(2_000)).toBe(2_000);
    expect(kept.nextWebBuilt(1_000)).toBe(2_001);
    expect(kept.nextWebBuilt(5_000)).toBe(5_000);
    expect(new Home(kept.dir).nextWebBuilt(4_000)).toBe(5_001);
  });

  // The fifth check's P2: a device keeps the newest it took from its node, and takes nothing built before it.
  test("when it was built, signed in it: in this run of the node, in milliseconds since 1970", async () => {
    const built = verifyWebBundle(await bundleNow(), daemon.identity.id)!.built;
    expect(Number.isSafeInteger(built)).toBe(true);
    expect(built!).toBeGreaterThanOrEqual(started);
    expect(built!).toBeLessThanOrEqual(Date.now());
  });
});
