import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { ADMIN_SOCKET_LONGEST, type Daemon, serveAdminSocket, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The admin credential's own listener (daemon.ts serveAdminSocket; the Mac shell's sixth check, O1): a Unix socket in the
 * node's home, which this account alone can reach. The Mac app and both CLIs send the credential there, never over TCP to
 * whatever holds the node's port: another account on the Mac, waiting on the port in a restart's gap, collected it. A long
 * home is no exception, up to what a Mac's socket address holds (the seventh check, I2): each case below makes its
 * directories, so what it says is the path's doing, not a directory that isn't there.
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

/** A directory of its own under the test's root whose `admin.sock` path is at least `bytes` long, made (in parts no longer
 * than a name may be). */
function homeOf(bytes: number, letter: string): string {
  let dir = mkdtempSync(join(root, `${letter}-`));
  while (Buffer.byteLength(join(dir, "admin.sock")) < bytes) {
    const left = bytes - Buffer.byteLength(join(dir, "admin.sock")) - 1;
    dir = join(dir, letter.repeat(Math.max(1, Math.min(200, left))));
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("a long home", () => {
  test("gets its socket past sockaddr_un's 104 bytes, and the credential reaches the node over it", async () => {
    const path = join(homeOf(200, "l"), "admin.sock");
    expect(Buffer.byteLength(path)).toBeGreaterThan(104);
    const served = serveAdminSocket(path, (unix) => Bun.serve({ unix, fetch: (req) => Response.json({ kind: "admin", said: req.headers.get("authorization") }) }), () => {});
    try {
      expect(served.why).toBeNull();
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const answered = await fetch("http://localhost/api/whoami", { unix: path, headers: { authorization: "Bearer adm_test" } } as RequestInit);
      expect(await answered.json()).toEqual({ kind: "admin", said: "Bearer adm_test" });
    } finally {
      served.server?.stop(true);
    }
  });
});

describe("one that can't be made", () => {
  test("a home whose socket's path is longer than a Mac's socket address holds: refused by the node itself and said, and nothing listens", () => {
    const path = join(homeOf(ADMIN_SOCKET_LONGEST + 40, "m"), "admin.sock");
    expect(Buffer.byteLength(path)).toBeGreaterThan(ADMIN_SOCKET_LONGEST);
    const said: string[] = [];
    const served = serveAdminSocket(path, (unix) => Bun.serve({ unix, fetch: () => new Response() }), (line) => said.push(line));
    served.server?.stop(true);
    expect(served.server).toBeNull();
    expect(served.why).toContain(`longer than a Mac's socket address holds, ${ADMIN_SOCKET_LONGEST}`);
    expect(said.join("\n")).toContain("couldn't be made");
    expect(existsSync(path)).toBe(false);
  });

  test("one where something else is in the socket's place: said, and nothing listens", () => {
    const dir = homeOf(60, "o");
    const path = join(dir, "admin.sock");
    mkdirSync(path);
    const said: string[] = [];
    const served = serveAdminSocket(path, (unix) => Bun.serve({ unix, fetch: () => new Response() }), (line) => said.push(line));
    served.server?.stop(true);
    expect(served.server).toBeNull();
    expect(served.why).toBeTruthy();
    expect(said.join("\n")).toContain("couldn't be made");
    expect(statSync(path).isDirectory()).toBe(true);
  });
});
