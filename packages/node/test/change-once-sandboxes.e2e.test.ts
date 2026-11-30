import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyFingerprint, ceilingThreads, type ExecResult, KERNEL, newChangeKey, REFERENCE_SINGLE, type RouteName, routes, type SandboxView } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * What you ask of a sandbox, sent again after its answer was lost, happens once (core's change-key.ts): one made, a
 * command run in one. Over real HTTP; Docker is a stand-in, so what it was asked is counted.
 */

// (A node of its own over real HTTP: what a busy machine takes is no failure.)
setDefaultTimeout(60_000);
const root = mkdtempSync(join(tmpdir(), "invincible-once-sandboxes-"));
const home = new Home(join(root, "node"));
const port = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "once-sandboxes", cores: 8, cpu: "test", memoryGb: 16, hasBattery: false, gpu: [], docker: true, vm: { kvm: false, tools: [] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true } };
const docker = fakeDocker();
/** How many sandboxes Docker was asked for, and what holds the one being made. */
let runs = 0;
let making: Promise<void> | null = null;
let daemon: Daemon;

function ask(name: RouteName, input: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${routes[name].path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify(input), ...(signal ? { signal } : {}) });
}
async function ok<T = any>(name: RouteName, input: unknown): Promise<T> {
  const response = await ask(name, input);
  const body = (await response.json()) as { error?: string };
  if (!response.ok || body.error) throw new Error(`${name}: ${response.status} ${JSON.stringify(body)}`);
  return body as T;
}
/** Waits for what a test is about, however slow the machine is (the test's own limit ends one that never comes). */
async function until(check: () => boolean, ms = 55_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("not in time");
    await Bun.sleep(10);
  }
}
/** Asked, and its answer lost: the page's link died under it. */
async function lost(name: RouteName, input: unknown, begun: () => boolean): Promise<void> {
  const gone = new AbortController();
  const asked = ask(name, input, gone.signal).then(() => "answered", (e: Error) => e.name);
  await until(begun);
  gone.abort();
  expect(await asked).toBe("AbortError");
}
const kept = (): string => {
  const db = new Database(home.localPath, { readonly: true });
  const rows = JSON.stringify(db.query("SELECT * FROM change_keys").all());
  db.close();
  return rows;
};

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, {
    capabilities: caps,
    proxyPort: freePort(),
    log: () => {},
    docker: async (args, ...rest) => {
      if (args[0] === "run" && !args.includes("--rm")) {
        runs++;
        await making;
      }
      return docker.runner(args, ...rest);
    },
    measure: async (reason, body, limit) => {
      const threads = ceilingThreads(body, limit);
      return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
    },
    shutdownGraceMs: 100,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
  });
  // Its sandbox slots follow from what it measured of itself.
  await until(() => daemon.store.lww(`calibration:${daemon.identity.id}`) !== null);
}, 60_000);
afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("what is asked of a sandbox, sent again with its key", () => {
  test("a sandbox is made once: it goes on when its caller went away, and the repeat is answered with it as it stands", async () => {
    let made: () => void = () => {};
    making = new Promise((resolve) => (made = resolve));
    const make = { network: "isolated", run: "once", key: newChangeKey() };
    await lost("createSandbox", make, () => runs > 0);
    // (Its answer begins while the first is still being made, so the node has it and waits.)
    const asked = await ask("createSandbox", make);
    expect([runs, docker.running()]).toEqual([1, 0]);
    made();
    making = null;
    const again = (await asked.json()) as { sandbox: SandboxView };
    expect([runs, docker.running()]).toEqual([1, 1]);
    // Once it is made: the same one, said to be a repeat.
    const repeat = await ok<{ sandbox: SandboxView; repeated: { at: number } }>("createSandbox", make);
    expect(repeat).toEqual({ sandbox: expect.objectContaining({ id: again.sandbox.id, name: again.sandbox.name, status: again.sandbox.status }), repeated: { at: expect.any(Number) } });
    expect(runs).toBe(1);
    // Destroyed since, it is told of as it was made, and no other is.
    await ok("destroySandbox", { id: again.sandbox.id });
    expect((await ok<{ sandbox: SandboxView }>("createSandbox", make)).sandbox).toMatchObject({ id: again.sandbox.id, status: "gone" });
    expect([runs, docker.running()]).toEqual([1, 0]);
  });

  test("a command runs once: joined while it runs, and its repeat says how it ended and how much it printed, which is kept nowhere", async () => {
    const { sandbox } = await ok<{ sandbox: SandboxView }>("createSandbox", { network: "isolated" });
    const PRINTED = "a line only its asker reads";
    let let_go: () => void = () => {};
    const held = new Promise<void>((resolve) => (let_go = resolve));
    docker.onExec = async (_container, cmd) => {
      if (!cmd.includes("publish")) return { code: 0, stdout: "" };
      await held;
      return { code: 3, stdout: PRINTED, stderr: "and why" };
    };
    const ran = () => docker.execs.filter((e) => e.cmd.includes("publish")).length;
    const run = { id: sandbox.id, cmd: ["publish", "--once"], timeoutSec: 60, key: newChangeKey() };
    await lost("execSandbox", run, () => ran() === 1);
    // Sent again while it runs: the same run, all of what it printed.
    const again = await ask("execSandbox", run);
    expect(ran()).toBe(1);
    let_go();
    expect(await again.json()).toMatchObject({ exitCode: 3, stdout: PRINTED, stderr: "and why" });
    // And once it ended: how it ended, and how much it printed. What it printed is kept nowhere.
    expect(await ok<ExecResult>("execSandbox", run)).toEqual({ exitCode: 3, stdout: "", stderr: "", durationMs: expect.any(Number), truncated: false, withheld: PRINTED.length + "and why".length, repeated: { at: expect.any(Number) } } as never);
    expect(ran()).toBe(1);
    expect([kept().includes(PRINTED), kept().includes("and why"), kept().includes("publish")]).toEqual([false, false, false]);
    // Another key is another run, on purpose; the same key for another command is refused, and nothing runs.
    await ok("execSandbox", { ...run, key: newChangeKey() });
    expect(ran()).toBe(2);
    expect((await ask("execSandbox", { ...run, cmd: ["publish", "--twice"] })).status).toBe(409);
    expect(ran()).toBe(2);
  });
});
