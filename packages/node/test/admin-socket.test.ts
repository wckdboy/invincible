import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, serveAdminSocket, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The admin credential's own listener (daemon.ts serveAdminSocket; the Mac shell's sixth check, O1): a Unix socket in the
 * node's home, which this account alone can reach. The Mac app sends the credential there, never over TCP to whatever
 * holds the node's port: another account on the Mac, waiting on the port in a restart's gap, collected it.
 */

const root = mkdtempSync(join(tmpdir(), "admin-sock-"));
const home = new Home(join(root, "node"));
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "node", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
let daemon: Daemon | null = null;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "node" });
  store.close();
  home.writeConfig({ v: 1, name: "node", fleet, port: freePort(), keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, archiveIntervalMs: false, backups: false });
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

const ask = (path: string, token?: string) => fetch(`http://localhost${path}`, { unix: home.adminSocketPath, headers: token ? { authorization: `Bearer ${token}` } : {} } as RequestInit);

describe("the admin credential's own listener", () => {
  test("a Unix socket in the node's home, which this account alone can reach", () => {
    const made = statSync(home.adminSocketPath);
    expect(made.isSocket()).toBe(true);
    expect(made.mode & 0o777).toBe(0o600);
  });

  test("takes the admin credential, as the loopback listener does, and refuses what comes without it", async () => {
    const answered = await ask("/api/whoami", home.adminToken());
    expect(answered.status).toBe(200);
    expect(((await answered.json()) as { kind?: string }).kind).toBe("admin");
    expect((await ask("/api/team")).status).toBe(401);
    expect((await ask("/api/team", "adm_not-this-nodes")).status).toBe(401);
  });

  test("gone once the node stops", async () => {
    await daemon?.stop();
    daemon = null;
    expect(existsSync(home.adminSocketPath)).toBe(false);
  });
});

describe("one that can't be made", () => {
  test("is said, and nothing listens: a home whose path is too long for a socket's", () => {
    const said: string[] = [];
    const long = join(root, "x".repeat(120), "admin.sock");
    expect(serveAdminSocket(long, (unix) => Bun.serve({ unix, fetch: () => new Response() }), (line) => said.push(line))).toBeNull();
    expect(said.join("\n")).toContain("couldn't be made");
  });
});
