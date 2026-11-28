import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { nodeChallenge, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * A node holds this machine's loopback at its ports, IPv6's as well as IPv4's (the Mac shell's re-review of 28 November
 * 2026, R1): `localhost` reaches [::1] first on a Mac, and a node that held only 127.0.0.1 left [::1] at its port to
 * whatever took it, which then answered for the node (a browser at http://localhost:P, a Mac paired there). Held exactly
 * at ::1, never at ::, whose dual-stack socket on macOS takes an IPv4 port 127.0.0.1 holds (Q-AMP's f14a90b).
 */

const v6 = Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address === "::1"));
const root = mkdtempSync(join(tmpdir(), "loopback-v6-"));
const home = new Home(join(root, "node"));
const port = freePort();
const proxyPort = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "node", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
let daemon: Daemon;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "node" });
  store.close();
  home.writeConfig({ v: 1, name: "node", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort, log: () => {} });
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!v6)("a node holds [::1] at its ports too", () => {
  test("[::1] at its ports answers as 127.0.0.1 does: the node itself, the same listener", async () => {
    const challenge = nodeChallenge();
    const ask = async (host: string, at: number) => {
      const response = await fetch(`http://${host}:${at}${routes.whoami.path}?challenge=${challenge}`, { headers: { authorization: `Bearer ${home.adminToken()}` } });
      return { status: response.status, body: (await response.json()) as { node?: string } };
    };
    for (const at of [port, proxyPort]) expect(await ask("[::1]", at)).toEqual(await ask("127.0.0.1", at));
    // (Its loopback listener takes the admin's token, from this machine alone; the proxied one never does.)
    expect((await ask("[::1]", port)).body.node).toBe(daemon.identity.id);
    expect((await ask("[::1]", proxyPort)).status).toBe(401);
  });

  test("nothing else takes [::1] at its ports while it runs", () => {
    for (const at of [port, proxyPort]) {
      let squatter: ReturnType<typeof Bun.serve> | null = null;
      try {
        squatter = Bun.serve({ hostname: "::1", port: at, fetch: () => new Response("not your node") });
      } catch {
        /* held: as it should be */
      }
      squatter?.stop(true);
      expect(squatter).toBeNull();
    }
  });
});
