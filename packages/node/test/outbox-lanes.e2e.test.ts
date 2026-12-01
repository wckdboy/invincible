import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionView, HlcClock, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Caller, ConnectorService } from "../src/connectors.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The outbox sends what you approved a connector at a time: one whose call takes long (an MCP server's task, up to half an
 * hour) holds back its own alone, in the order they were asked, and no other's; and a node that stops waits for it no
 * longer than for anything else, begins nothing more, and says of what it cut off that nobody knows.
 */

setDefaultTimeout(30_000);
const loop: Caller = { kind: "agent", by: "loop:x" };
const got: string[] = [];
/** What each of the slow service's requests waits for. */
let hold: Promise<void> | null = null;
let release: () => void = () => {};
const held = () => void (hold = new Promise((resolve) => (release = resolve)));
const service = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    got.push(`${path} ${((await req.json()) as { text: string }).text}`);
    if (path === "/slow" && hold) await hold;
    return Response.json({ done: true }, { status: 201 });
  },
});
afterAll(() => service.stop(true));
const manifest = (id: string) => ({ id, label: id, origin: `http://127.0.0.1:${service.port}`, tools: { post: { description: "Post publicly.", method: "POST", path: `/${id}`, params: { text: { type: "string", required: true } }, class: "outward" } } });
const until = async (what: string, check: () => boolean, ms = 8_000) => {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error(`not in time: ${what}`);
    await Bun.sleep(10);
  }
};

function world(local = new Database(":memory:")) {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => Date.now()));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  for (const id of ["slow", "quick"]) store.emit(identity, "connector.set", { id, manifest: manifest(id) });
  return acting(new ConnectorService({ store, vault: new Vault(store, identity), identity, local, ledger: () => {}, log: () => {} }));
}
function acting(connectors: ConnectorService) {
  const action = (id: string): ActionView => connectors.actions(10_000).find((a) => a.id === id)!;
  const approved = async (connector: string, text: string) => {
    const outcome = await connectors.call({ connector, tool: "post", args: { text } }, loop);
    if (outcome.status !== "asked") throw new Error(JSON.stringify(outcome));
    connectors.decide(outcome.action, true, null);
    return outcome.action;
  };
  return { connectors, action, approved };
}

describe("what you approved, sent", () => {
  test("one connector's long call holds back no other's: each has a lane of its own, its order kept", async () => {
    const w = world();
    got.length = 0;
    held();
    const first = await w.approved("slow", "one");
    await until("the slow one left", () => got.includes("/slow one"));
    const second = await w.approved("slow", "two");
    const third = await w.approved("slow", "three");
    const others = [await w.approved("quick", "a"), await w.approved("quick", "b")];
    await until("the other's are done", () => others.every((id) => w.action(id).state === "done"));
    expect([w.action(first).state, w.action(second).state, got]).toEqual(["approved", "approved", ["/slow one", "/quick a", "/quick b"]]);
    // (And what waits for one, as your tap on Ship does, waits for its own lane alone.)
    const tapped = await w.approved("quick", "c");
    expect((await Promise.race([w.connectors.drainFor(tapped), Bun.sleep(3_000).then(() => null)]))?.state).toBe("done");
    release();
    hold = null;
    // (The oldest asked first, in the one lane, whatever was approved as it went on.)
    await w.connectors.drain();
    expect([w.action(first).state, w.action(second).state, w.action(third).state, got.filter((g) => g.startsWith("/slow"))]).toEqual(["done", "done", "done", ["/slow one", "/slow two", "/slow three"]]);
  });

  test("a drain is over once each lane under way is; what was approved as one went on is sent by the next, once", async () => {
    const w = world();
    got.length = 0;
    held();
    const slow = await w.approved("slow", "one");
    await until("it left", () => got.includes("/slow one"));
    let over = false;
    const drained = w.connectors.drain().then(() => (over = true));
    const quick = await w.approved("quick", "a");
    await until("the other is done", () => w.action(quick).state === "done");
    expect(over).toBe(false);
    release();
    hold = null;
    await drained;
    for (let i = 0; i < 3; i++) await Promise.all([w.connectors.drain(), w.connectors.drain()]);
    expect([w.action(slow).state, got]).toEqual(["done", ["/slow one", "/quick a"]]);
  });
});

describe("a node's outbox as it stops", () => {
  test("what is being sent comes to its end, and nothing behind it, or approved from then on, is begun", async () => {
    const w = world();
    got.length = 0;
    held();
    const first = await w.approved("slow", "one");
    await until("it left", () => got.includes("/slow one"));
    const behind = [await w.approved("slow", "two"), await w.approved("slow", "three")];
    const closing = w.connectors.close();
    const late = await w.approved("quick", "a");
    expect((await w.connectors.drainFor(late))?.state).toBe("approved");
    release();
    hold = null;
    await closing;
    await w.connectors.drain();
    expect([w.action(first).state, behind.map((id) => w.action(id).state), w.action(late).state, got]).toEqual(["done", ["approved", "approved"], "approved", ["/slow one"]]);
  });
});

describe("a node that stops", () => {
  const caps: Capabilities = { os: "linux", arch: "x64", hostname: "lanes-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: {}, models: [] } as unknown as Capabilities;
  const root = mkdtempSync(join(tmpdir(), "inv-lanes-"));
  const home = new Home(join(root, "node"));
  let daemon: Daemon | undefined;
  beforeAll(async () => {
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
    store.close();
    home.writeConfig({ v: 1, name: "keep", fleet, port: freePort(), keystore, advertise: "127.0.0.1" });
  });
  afterAll(async () => {
    release();
    await daemon?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const start = () => startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 300, defaultHeartbeat: false, archiveIntervalMs: false, backups: false });

  test("waits for a long call no longer than for anything else, begins nothing behind it, and says what it cut off when it is back", async () => {
    daemon = await start();
    for (const id of ["slow", "quick"]) daemon.store.emit(daemon.identity, "connector.set", { id, manifest: manifest(id) });
    const w = acting(daemon.connectors);
    got.length = 0;
    held();
    const cut = await w.approved("slow", "cut");
    await until("it left", () => got.includes("/slow cut"));
    const behind = await w.approved("slow", "behind");
    const began = performance.now();
    await daemon.stop();
    expect(performance.now() - began).toBeLessThan(6_000);
    daemon = undefined;
    // (It comes to its end on its server, and no one behind it was begun.)
    release();
    hold = null;
    await Bun.sleep(300);
    expect(got).toEqual(["/slow cut"]);
    daemon = await start();
    const back = acting(daemon.connectors);
    await until("the one cut off is said", () => back.action(cut).state === "failed");
    await until("the one behind is sent", () => back.action(behind).state === "done");
    expect([back.action(cut).outcome, back.action(cut).receipt?.startsWith("outcome unknown: this node stopped while sending it"), got]).toEqual(["unknown", true, ["/slow cut", "/slow behind"]]);
  });
});
