import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * A node whose port another holds doesn't start, and says which port: two processes, as two nodes are. (From 30 November
 * 2026 to 1 December both started, and shared what was asked of the port: 17b10e805. Two of one home then shared its
 * files too, the second taking the first's admin socket, which only a held port keeps from it: serveAdminSocket.)
 */

const root = mkdtempSync(join(tmpdir(), "held-port-"));
const port = freePort();
const proxyPort = freePort();
const homes = { its: new Home(join(root, "its")), another: new Home(join(root, "another")) };
const children: Bun.Subprocess[] = [];

function start(home: Home, proxied: number) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "held-port-node.ts"), home.dir, String(proxied)], {
    env: { ...process.env, INVINCIBLE_KEYSTORE: "file", INVINCIBLE_PORT: undefined, INVINCIBLE_PROXY_PORT: undefined },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return child;
}
/** One that doesn't start: what it said, and how it ended. One that does is told to end, so that this says so. */
async function refused(home: Home, proxied: number) {
  const child = start(home, proxied);
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  if (value) child.kill("SIGKILL");
  return { said: value ? new TextDecoder().decode(value).trim() : (await new Response(child.stderr).text()).trim(), code: await child.exited };
}
async function found(home: Home, at: number) {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "held" });
  store.close();
  home.writeConfig({ v: 1, name: "held", fleet, port: at, keystore, advertise: "127.0.0.1" });
}
/** What the node at its admin socket is, as its own machine asks it. */
const whoami = async () => {
  const answer = await fetch("http://localhost/api/whoami", { unix: homes.its.adminSocketPath, headers: { authorization: `Bearer ${homes.its.adminToken()}` } } as RequestInit);
  return [answer.status, ((await answer.json()) as { node?: string }).node];
};

beforeAll(async () => {
  await found(homes.its, port);
  const { value } = await start(homes.its, proxyPort).stdout.getReader().read();
  expect(new TextDecoder().decode(value).trim()).toBe("up");
}, 60_000);
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

describe("a node whose port another holds", () => {
  test("of its own home: doesn't start, says which port, and leaves the one that runs as it was, its admin socket too", async () => {
    const before = await whoami();
    const socket = statSync(homes.its.adminSocketPath).ino;
    expect(before).toEqual([200, expect.stringMatching(/^n_/)]);
    expect(await refused(homes.its, freePort())).toEqual({ said: `invincible: Failed to start server. Is port ${port} in use?`, code: 1 });
    expect([await whoami(), statSync(homes.its.adminSocketPath).ino]).toEqual([before, socket]);
  }, 60_000);

  test("of another home, its port or its proxied port: doesn't start either", async () => {
    await found(homes.another, proxyPort);
    expect(await refused(homes.another, freePort())).toEqual({ said: `invincible: Failed to start server. Is port ${proxyPort} in use?`, code: 1 });
    homes.another.writeConfig({ ...homes.another.readConfig(), port: freePort() });
    expect(await refused(homes.another, port)).toEqual({ said: `invincible: Failed to start server. Is port ${port} in use?`, code: 1 });
    for (const at of [port, proxyPort]) expect((await fetch(`http://127.0.0.1:${at}/api/whoami`)).status).toBe(401);
  }, 60_000);
});
