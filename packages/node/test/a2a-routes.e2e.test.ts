import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RouteName, routes } from "@invincible/core";
import type { OutsideAgentView, OutsideTaskView } from "@invincible/core/a2a";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { startWorld, type World } from "./a2a-world.ts";
import { freePort } from "./ports.ts";

/*
 * Outside agents through a real node's routes: only you add one, allow one or answer for it; another agent of yours
 * neither reads them nor gives them work; a task you give waits for your yes, then goes, and comes back done.
 */

describe("outside agents, through the node's routes", () => {
  const caps: Capabilities = { os: "linux", arch: "x64", hostname: "a2a", cores: 4, cpu: "t", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
  const root = mkdtempSync(join(tmpdir(), "invincible-a2a-routes-"));
  const home = new Home(join(root, "node"));
  const port = freePort();
  let daemon: Daemon;
  let world: World;
  let armToken: string;
  const send = (token: string, name: RouteName, input?: unknown) =>
    fetch(`http://127.0.0.1:${port}${routes[name].path}`, {
      method: routes[name].method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: routes[name].method === "POST" ? JSON.stringify(input ?? {}) : undefined,
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  const owner = (name: RouteName, input?: unknown) => send(home.adminToken(), name, input);

  beforeAll(async () => {
    world = startWorld();
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "a2a" });
    store.close();
    home.writeConfig({ v: 1, name: "a2a", fleet, port, keystore, advertise: "127.0.0.1" });
    daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
    armToken = (await owner("mintArm", { label: "coder" })).body.token;
  });
  afterAll(async () => {
    await daemon?.stop();
    world?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("another agent of yours can't add, read or give an outside agent work", async () => {
    expect((await send(armToken, "addOutsideAgent", { url: world.url, network: true })).status).toBe(403);
    expect((await send(armToken, "outsideAgents")).status).toBe(403);
    expect((await send(armToken, "outsideTasks")).status).toBe(403);
  });

  test("you add one; a task you give waits for your yes, then is sent, and comes back done with its receipt", async () => {
    const added = await owner("addOutsideAgent", { url: world.url, network: true });
    expect(added.status).toBe(200);
    const agent = added.body.agent as OutsideAgentView;
    expect(agent).toMatchObject({ id: "trip-planner", signature: { state: "unsigned" }, allowed: false });
    expect((await owner("outsideAgents")).body.agents).toHaveLength(1);
    expect((await send(armToken, "giveOutside", { agent: "trip-planner", goal: "Three days in Lisbon" })).status).toBe(403);
    const given = (await owner("giveOutside", { agent: "trip-planner", goal: "Three days in Lisbon" })).body.task as OutsideTaskView;
    expect(given.state).toBe("asks");
    expect((await send(armToken, "decideOutside", { task: given.id, approve: true })).status).toBe(403);
    expect((await owner("decideOutside", { task: given.id, approve: true })).body.task.state).toBe("sending");
    let task = given;
    // (The node's own loop moves it: a look every two seconds, sooner as it starts.)
    for (let i = 0; i < 300 && task.state !== "completed"; i++) {
      await Bun.sleep(100);
      task = (await owner("outsideTask", { task: given.id })).body.task;
    }
    expect(task.state).toBe("completed");
    expect(task.artifacts[0]!.text).toContain("Plan for: Three days in Lisbon");
    expect(task.receipt.card).toBe(agent.digest);
    const lines = (await owner("ledger")).body.entries as { resource: string; class: string; verdict: string }[];
    expect(lines.some((l) => l.resource === "a2a" && l.class === "outward" && l.verdict === "approved")).toBe(true);
  }, 60_000);

  test("an address that isn't one is refused in words, and nothing is added", async () => {
    const refused = await owner("addOutsideAgent", { url: "http://agent.example.test" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("https");
    expect((await owner("outsideAgents")).body.agents).toHaveLength(1);
  });
});
