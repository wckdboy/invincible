import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RouteName, routes, type TeamSnapshot } from "@invincible/core";
import type { A2AServeStatus } from "@invincible/core/a2a";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { A2AApps, A2AAuthority, A2AGrant } from "../src/a2a/serve.ts";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { TeamStore } from "../src/team-store.ts";
import { freePort } from "./ports.ts";

/*
 * Your agents over A2A, through a real node: only you turn it on and choose whom it offers; it answers on the
 * listener the public origin reaches and nowhere else; it serves nothing until the node has connected apps and their
 * authorization server; and once they attach (a stand-in here, as auth-server.ts and apps.ts would), a caller's message
 * is a proposal to your agent, in its conversation with you, as the app that asked, until you approve it or it cancels.
 */

describe("the node's A2A server", () => {
  const caps: Capabilities = { os: "linux", arch: "x64", hostname: "serve", cores: 4, cpu: "t", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
  const root = mkdtempSync(join(tmpdir(), "invincible-a2a-serve-"));
  const home = new Home(join(root, "node"));
  const port = freePort();
  const proxyPort = freePort();
  const local = `http://127.0.0.1:${port}`;
  // (Its public origin, as Easy Connect keeps one: plain http on this machine, for the test.)
  const origin = `http://127.0.0.1:${proxyPort}`;
  let daemon: Daemon;
  let armToken: string;
  const send = (token: string, name: RouteName, input?: unknown) =>
    fetch(`${local}${routes[name].path}`, {
      method: routes[name].method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: routes[name].method === "POST" ? JSON.stringify(input ?? {}) : undefined,
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  const owner = (name: RouteName, input?: unknown) => send(home.adminToken(), name, input);
  const rpc = (token: string | null, method: string, params: unknown) =>
    fetch(`${origin}/a2a/rpc`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

  beforeAll(async () => {
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "serve" });
    store.close();
    home.writeConfig({ v: 1, name: "serve", fleet, port, keystore, advertise: "127.0.0.1", publicOrigin: origin } as Parameters<typeof home.writeConfig>[0]);
    daemon = await startDaemon(home, { capabilities: caps, proxyPort, log: () => {} });
    armToken = (await owner("mintArm", { label: "coder" })).body.token;
    expect((await owner("saveAgent", { id: "ada", name: "Ada", role: "engineer" })).status).toBe(200);
  });
  afterAll(async () => {
    await daemon?.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("only you see it, turn it on and choose which agents it offers; another agent of yours gets 403", async () => {
    // (As another agent of yours: its token, minted above.)
    const asAgent = (name: RouteName, input?: unknown) => send(armToken, name, input);
    expect((await asAgent("a2aServing")).status).toBe(403);
    expect((await asAgent("exposeToA2a", { agent: "ada", on: true })).status).toBe(403);
    expect((await asAgent("setA2aServing", { on: true })).status).toBe(403);
    expect((await owner("exposeToA2a", { agent: "nobody", on: true })).status).toBe(404);
  });

  test("it serves nothing until the node has an authorization server, and says so", async () => {
    expect((await owner("exposeToA2a", { agent: "ada", on: true })).status).toBe(200);
    const status = (await owner("setA2aServing", { on: true })).body as A2AServeStatus;
    expect(status).toMatchObject({ on: true, served: false, why: expect.stringContaining("connected apps"), exposed: [{ agent: "ada" }] });
    expect((await fetch(`${origin}/.well-known/agent-card.json`)).status).toBe(404);
    expect((await rpc("tok-good-1234", "ListTasks", {})).status).toBe(404);
  });

  test("with both attached, a caller's message is a proposal to your agent, in its conversation with you, as the app that asked; canceled, it is stopped", async () => {
    const app = `ag_${"A".repeat(22)}`;
    const grant: A2AGrant = { id: app, client: { id: "https://acme.example.test/c.json", name: "Acme" }, scopes: ["chat"], agents: ["ada"], principal: `app.${app}`, expiresAt: Date.now() + 3600_000 };
    const authority: A2AAuthority = {
      verify: (bearer, resource) => (bearer === "tok-good-1234" && resource === "/a2a" ? { ok: true, grant } : { ok: false, why: "the token is unknown" }),
      grant: (id) => (id === grant.id ? grant : null),
      alive: () => true,
      resourceMetadataUrl: (at, path) => `${at}/.well-known/oauth-protected-resource${path}`,
    };
    // (Its task store, opened beside the node's: apps.ts proposes through the node's own.)
    const store = new TeamStore(join(home.dir, "team.db"));
    const room = ((await owner("team")).body as TeamSnapshot).rooms.find((r) => r.direct && r.members.includes("ada")) ?? ((await owner("directAgent", { id: "ada" })).body.room as TeamSnapshot["rooms"][number]);
    const apps: A2AApps = {
      on: () => true,
      count: () => null,
      record: () => {},
      ask: (by, { agent, ...task }) => ({ ok: true, task: store.createTask({ room: room.id, assignee: agent, ...task }, { words: { of: "app", app: { id: by.id, name: by.client.name } } }) }),
    };
    daemon.a2aServer.attach({ authority: () => authority, apps: () => apps });
    expect(((await owner("a2aServing")).body as A2AServeStatus)).toMatchObject({ served: true, why: null, origin });
    const card = (await (await fetch(`${origin}/.well-known/agent-card.json`)).json()) as { skills: { id: string }[]; signatures: unknown[] };
    expect(card.skills.map((s) => s.id)).toEqual(["ada"]);
    expect(card.signatures).toHaveLength(1);
    // (Nothing of it on the listener that takes the admin token, nor for that token where it is served.)
    expect((await fetch(`${local}/.well-known/agent-card.json`)).status).toBe(404);
    expect((await fetch(`${local}/a2a/tasks`, { headers: { authorization: "Bearer tok-good-1234", "a2a-version": "1.0" } })).status).toBe(404);
    expect((await rpc(null, "ListTasks", {})).status).toBe(401);
    expect((await rpc(home.adminToken(), "ListTasks", {})).status).toBe(401);
    expect((await rpc(armToken, "ListTasks", {})).status).toBe(401);
    const sent = (await (await rpc("tok-good-1234", "SendMessage", { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "Fix the ISO date import" }] } })).json()) as any;
    expect(sent.result.task.status.state).toBe("TASK_STATE_SUBMITTED");
    const team = (await owner("team")).body as TeamSnapshot;
    const asked = team.tasks.find((t) => t.givenBy === `app:${app}`)!;
    expect(asked).toMatchObject({ assignee: "ada", budgetUsd: 1, status: "proposed" });
    expect(team.rooms.find((r) => r.id === asked.room)).toMatchObject({ direct: true, members: ["ada"] });
    expect(asked.goal).toContain("Fix the ISO date import");
    const entries = (await owner("ledger")).body.entries as { resource: string; target: string; verdict: string }[];
    expect(entries.find((e) => e.resource === "app")).toMatchObject({ target: `app.${app} ada`, verdict: "ask" });
    expect(((await (await rpc("tok-good-1234", "CancelTask", { id: sent.result.task.id })).json()) as any).result.status.state).toBe("TASK_STATE_CANCELED");
    expect(((await owner("team")).body as TeamSnapshot).tasks.find((t) => t.id === asked.id)!.status).toBe("stopped");
    store.close();
  });
});
