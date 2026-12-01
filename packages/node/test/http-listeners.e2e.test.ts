import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { NetConnectOpts } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, hasV6Loopback, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";
import { hosted, NO_ADDRESS, raw } from "./raw-http.ts";

/*
 * What a node's listeners answer to what they can't serve (the final review of A2A's server, M3, 30 November 2026): a
 * request with no address to read (a Host that is none, or none at all under HTTP/1.0) threw where its failure was
 * written too, and Bun answered its development error page, source lines and the node's absolute paths, to anyone who
 * could connect. Each of a node's listeners is asked here, over its own socket: 127.0.0.1's and [::1]'s loopback and
 * proxied ports, the tailnet's, the admin socket and the sandbox gateway's. inv connect's own is connect-cli.test.ts's.
 */

const root = mkdtempSync(join(tmpdir(), "http-listeners-"));
const home = new Home(join(root, "node"));
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "node", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: true, vm: { kvm: true, tools: ["kata"] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true, vm: true } };
const said: string[] = [];
const listeners: [string, NetConnectOpts][] = [];
let daemon: Daemon | null = null;

/** An address reached from this machine alone that no other listener of a node's holds: the tailnet's here. Linux answers
 * at all of 127/8 (so CI always asks it); a Mac only where its loopback was given one more, else its tailnet isn't asked. */
const other =
  process.platform === "linux" ? "127.0.0.2" : (Object.values(networkInterfaces()).flat().find((i) => i?.internal && i.family === "IPv4" && i.address !== "127.0.0.1")?.address ?? null);

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "node" });
  store.close();
  const [port, proxyPort, gatewayPort] = [freePort(), freePort(), freePort()];
  home.writeConfig({ v: 1, name: "node", fleet, port, keystore, advertise: other ?? "127.0.0.1" });
  daemon = await startDaemon(home, {
    capabilities: caps,
    proxyPort,
    log: (line) => void said.push(line),
    loopIntervalMs: 60_000,
    archiveIntervalMs: false,
    backups: false,
    docker: fakeDocker().runner,
    sandboxGateway: { hostname: "127.0.0.1", port: gatewayPort },
  });
  listeners.push(
    ["loopback", { host: "127.0.0.1", port }],
    ["proxied", { host: "127.0.0.1", port: proxyPort }],
    ...(hasV6Loopback() ? ([["loopback, [::1]", { host: "::1", port }], ["proxied, [::1]", { host: "::1", port: proxyPort }]] as [string, NetConnectOpts][]) : []),
    ...(other ? ([["tailnet", { host: other, port }]] as [string, NetConnectOpts][]) : []),
    ["admin socket", { path: home.adminSocketPath }],
    ["sandbox gateway", { host: "127.0.0.1", port: gatewayPort }],
  );
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("a node's listeners", () => {
  test("every one of them is asked here, and answers what it can serve as before", async () => {
    expect(listeners).toHaveLength(4 + (hasV6Loopback() ? 2 : 0) + (other ? 1 : 0));
    if (process.platform === "linux") expect(listeners.map(([name]) => name)).toContain("tailnet");
    for (const [name, at] of listeners) {
      const answer = await raw(at, hosted("127.0.0.1", "GET /nowhere"));
      expect([name, answer.status, answer.body]).toEqual([name, 404, JSON.stringify({ error: "not found" })]);
    }
  });

  test("a request no address can be read from is a 400, and nothing more, on each", async () => {
    const before = said.length;
    for (const [name, at] of listeners) {
      for (const [what, bytes] of NO_ADDRESS) {
        const answer = await raw(at, bytes);
        expect([name, what, answer.status, answer.body]).toEqual([name, what, 400, JSON.stringify({ error: "bad request" })]);
        expect(answer.head).toMatch(/content-type: application\/json/i);
      }
    }
    // (Nothing of it is the node's trouble, so nothing of it fills its log.)
    expect(said.slice(before)).toEqual([]);
  }, 30_000);
});
