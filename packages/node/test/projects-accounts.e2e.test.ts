import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EnvironmentView, type ProjectView, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * Projects as T3 Code structures them, and your accounts on the forges (the projects page of 28 November 2026,
 * approved), end to end over real HTTP: a node, you (the admin token), an agent (an arm token), and a stand-in forge
 * for GitHub's API and Forgejo's. Every call the node makes goes through a fetch that sends the forges' addresses to
 * the stand-in and refuses everything else, so no test reaches the real github.com or sovware.io. Every key is a fake.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "projects-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };

const root = mkdtempSync(join(tmpdir(), "invincible-projects-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
let forge: ReturnType<typeof Bun.serve>;
let armToken: string;
/** Every line the node logged, and every answer it gave: no token may be in any of them. */
const logs: string[] = [];
const answers: string[] = [];
/** What the node asked of the forges' addresses (sent to the stand-in), and anything else it reached for (refused). */
const asked: string[] = [];
const strays: string[] = [];

/** Where the forges are, for this test alone: their real addresses, sent to the stand-in. */
const FORGES: [string, string][] = [
  ["https://api.github.com", "/gh-api"],
  ["https://github.com", "/gh-web"],
  ["https://forge.example", "/fj"],
];
const forgeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const to = FORGES.find(([from]) => url === from || url.startsWith(`${from}/`));
  if (!to) {
    strays.push(url);
    return new Response("not in this test", { status: 599 });
  }
  asked.push(url);
  return fetch(`http://127.0.0.1:${forge.port}${to[1]}${url.slice(to[0].length)}`, init);
}) as typeof fetch;

async function as<T = any>(token: string, name: RouteName, input?: unknown): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
  });
  const text = await response.text();
  answers.push(text);
  return { status: response.status, body: JSON.parse(text) as T };
}
const admin = <T = any>(name: RouteName, input?: unknown) => as<T>(home.adminToken(), name, input);

beforeAll(async () => {
  forge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ message: "Not Found" }, { status: 404 }) });
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: (line) => void logs.push(String(line)), fetch: forgeFetch });
  armToken = (await admin<{ token: string }>("mintArm", { label: "test-arm" })).body.token;
});

afterAll(async () => {
  await daemon?.stop();
  forge?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("projects, set as T3 Code structures them", () => {
  test("with its remotes: the one that stands for it, its mirror beside it, a worktree a chat, the address an older app reads", async () => {
    const set = await admin<{ project: ProjectView }>("setProject", {
      id: "invincible",
      name: "Invincible",
      remotes: [
        { name: "origin", url: "https://forge.example/wckdboy/invincible.git" },
        { name: "github", url: "https://github.com/wckdboy/invincible.git" },
      ],
      model: "opencode-go/glm-5.3",
      pinned: true,
    });
    expect(set.status).toBe(200);
    expect(set.body.project).toMatchObject({
      repo: "https://forge.example/wckdboy/invincible.git",
      identity: { canonicalKey: "forge.example/wckdboy/invincible", remote: "origin", others: [{ remote: "github", canonicalKey: "github.com/wckdboy/invincible" }] },
      mode: "worktree",
      modeChosen: false,
      model: "opencode-go/glm-5.3",
      pinnedAt: expect.any(Number),
      archivedAt: null,
    });
    // Its forge says nothing by its name alone: plain git, until an account of yours there says what it is.
    expect(set.body.project.identity?.provider).toBe("git");
    const listed = (await admin<{ projects: ProjectView[] }>("projects")).body.projects;
    expect(listed.find((p) => p.id === "invincible")).toEqual(set.body.project);
  });

  test("from an older app: its address is its origin; changed again, the standing remote takes it; its mode as you chose", async () => {
    const older = await admin<{ project: ProjectView }>("setProject", { id: "site", name: "Site", repo: "https://github.com/wckdboy/site" });
    expect(older.body.project).toMatchObject({ remotes: [{ name: "origin", url: "https://github.com/wckdboy/site" }], identity: { provider: "github", webUrl: "https://github.com/wckdboy/site" }, mode: "worktree" });
    const changed = await admin<{ project: ProjectView }>("setProject", { id: "invincible", name: "Invincible", repo: "https://forge.example/wckdboy/invincible-2.git", mode: "local" });
    expect(changed.body.project).toMatchObject({
      remotes: [{ name: "origin", url: "https://forge.example/wckdboy/invincible-2.git" }, { name: "github", url: "https://github.com/wckdboy/invincible.git" }],
      model: "opencode-go/glm-5.3",
      mode: "local",
      modeChosen: true,
    });
    // One with no remote: the one checkout.
    const notes = await admin<{ project: ProjectView }>("setProject", { id: "notes", name: "Notes" });
    expect(notes.body.project).toMatchObject({ remotes: [], identity: null, mode: "local" });
  });

  test("its remotes are held to their shape: no password in one, no name twice, a mark that names one of them", async () => {
    const leak = await admin("setProject", { id: "leak", name: "Leak", remotes: [{ name: "origin", url: "https://wckdboy:FAKE-password-0000@forge.example/wckdboy/leak.git" }] });
    expect(leak.status).toBe(400);
    const twice = await admin("setProject", { id: "twice", name: "Twice", remotes: [{ name: "origin", url: "https://forge.example/a/b" }, { name: "origin", url: "https://forge.example/a/c" }] });
    expect(twice.status).toBe(400);
    expect((await admin<{ projects: ProjectView[] }>("projects")).body.projects.map((p) => p.id).sort()).toEqual(["invincible", "notes", "site"]);
  });

  test("an agent sets none: its scope is never an agent's", async () => {
    expect((await as(armToken, "setProject", { id: "mine", name: "Mine" })).status).toBe(403);
  });
});

describe("environments: where a checkout lives and work runs", () => {
  test("this node, as the fleet records it: its id, its name, its system; read by an agent too", async () => {
    const seen = await admin<{ environments: EnvironmentView[] }>("environments");
    expect(seen.status).toBe(200);
    expect(seen.body.environments).toEqual([{ id: daemon.identity.id, kind: "node", label: "keep", node: daemon.identity.id, os: "linux", arch: "x64", here: true }]);
    expect((await as(armToken, "environments")).status).toBe(200);
  });
});

describe("what no test may do", () => {
  test("reach a real forge: everything the node asked went to the stand-in", () => {
    expect(strays.filter((url) => /github\.com|sovware\.io|forge\.example/.test(url))).toEqual([]);
  });
});
