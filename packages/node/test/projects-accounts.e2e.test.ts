import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccountFacts, type AccountSignInView, clientIdFromKey, type EnvironmentView, type ForgeRepositoryView, type ProjectView, type RouteName, routes, signRequest, utf8 } from "@invincible/core";
import { requestPairing, waitForApproval } from "@invincible/link";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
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
/** Every event in the node's log, as it was written. */
const allEventsRaw = (): string[] => daemon.store.eventsSince({}, 100_000).events.map((event) => JSON.stringify(event));

/** Obviously fake tokens, each the only one its stand-in forge takes. */
const GH_TOKEN = "test-github-FAKE-0123456789abcdef";
const FJ_TOKEN = "test-forgejo-FAKE-0123456789abcdef";
/** GitHub's own sign-in: the App's client id, the device code, and the tokens it gives and renews (each a fake). */
const APP_ID = "Iv1.FAKE0000app00000";
const DEVICE_CODE = "test-device-FAKE-0123456789abcdef";
const APP_TOKENS = ["test-ghu-FAKE-first-0123456789", "test-ghu-FAKE-second-0123456789", "test-ghu-FAKE-third-0123456789"];
const RENEWALS = ["test-ghr-FAKE-first-0123456789", "test-ghr-FAKE-second-0123456789", "test-ghr-FAKE-third-0123456789"];
/** What GitHub's sign-in was asked: each poll, each renewal (with the renewal it was given). */
const signInAsks: URLSearchParams[] = [];
/** Its tokens run out at once (expires_in 1): the next use renews them. */
let polls = 0;
const repo = (full: string, at: string, hidden: boolean) => ({
  full_name: full,
  name: full.split("/")[1]!,
  owner: { login: full.split("/")[0]! },
  private: hidden,
  default_branch: "main",
  clone_url: `${at}/${full}.git`,
  html_url: `${at}/${full}`,
  description: hidden ? null : "Mirrored here",
});

/** The stand-in forge: GitHub's API (/gh-api) and its web (/gh-web), and a Forgejo (/fj), each taking its fake token alone. */
async function standIn(req: Request): Promise<Response> {
  const body = req.method === "POST" ? await req.text() : "";
  const url = new URL(req.url);
  const auth = req.headers.get("authorization");
  const github = auth === `Bearer ${GH_TOKEN}` || APP_TOKENS.some((token) => auth === `Bearer ${token}`);
  const forgejo = auth === `token ${FJ_TOKEN}`;
  if (url.pathname === "/gh-api/user") return github ? Response.json({ login: "wckdboy", id: 1 }, { headers: { "x-oauth-scopes": "repo, read:user" } }) : Response.json({ message: "Bad credentials" }, { status: 401 });
  if (url.pathname === "/gh-api/user/repos") return github ? Response.json([repo("wckdboy/invincible", "https://github.com", false)]) : Response.json({ message: "Bad credentials" }, { status: 401 });
  if (url.pathname === "/gh-web/login/device/code") {
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== APP_ID) return Response.json({ error: "incorrect_client_credentials" }, { status: 401 });
    return Response.json({ device_code: DEVICE_CODE, user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 1 });
  }
  if (url.pathname === "/gh-web/login/oauth/access_token") {
    const form = new URLSearchParams(body);
    signInAsks.push(form);
    if (form.get("client_id") !== APP_ID) return Response.json({ error: "incorrect_client_credentials" });
    if (form.get("grant_type") === "refresh_token") {
      if (form.get("refresh_token") !== RENEWALS[0]) return Response.json({ error: "bad_refresh_token" });
      return Response.json({ access_token: APP_TOKENS[1], token_type: "bearer", expires_in: 28_800, refresh_token: RENEWALS[1], refresh_token_expires_in: 15_811_200 });
    }
    if (form.get("device_code") !== DEVICE_CODE) return Response.json({ error: "incorrect_device_code" });
    // (Waiting for you at first; then you've entered the code.)
    if (++polls === 1) return Response.json({ error: "authorization_pending" });
    return Response.json({ access_token: APP_TOKENS[0], token_type: "bearer", expires_in: 1, refresh_token: RENEWALS[0], refresh_token_expires_in: 15_811_200 });
  }
  // A repository's pull request, by its number (one linked to a chat by its page).
  if (url.pathname === "/gh-api/repos/wckdboy/site/pulls/12") {
    if (!github) return Response.json({ message: "Bad credentials" }, { status: 401 });
    return Response.json({ number: 12, state: "open", merged: false, merged_at: null, html_url: "https://github.com/wckdboy/site/pull/12", title: "Sync resumes after a drop", head: { ref: "invincible/sitebranch00" } });
  }
  if (url.pathname === "/fj/api/v1/user") return forgejo ? Response.json({ login: "wckdboy", id: 7 }) : Response.json({ message: "token is required" }, { status: 401 });
  if (url.pathname === "/fj/api/v1/repos/search") {
    if (!forgejo) return Response.json({ message: "token is required" }, { status: 401 });
    const all = [repo("wckdboy/invincible", "https://forge.example", true), repo("wckdboy/site", "https://forge.example", false)];
    return Response.json({ ok: true, data: all.filter((one) => one.name.includes(url.searchParams.get("q") ?? "")) });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
}

beforeAll(async () => {
  forge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: standIn });
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: (line) => void logs.push(String(line)), fetch: forgeFetch, pullWatchMs: false });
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

  test("an address with a password or token in it is refused for what it is, and never said back, in an answer or a line", async () => {
    // (The lead's ruling of 29 November 2026: every new write holds to it, and the log never takes a credential.)
    const SAID = "FAKE-test-token-0001";
    const why = (path: (string | number)[]) => ({ status: 400, body: { error: "invalid input", issues: [expect.objectContaining({ path, message: expect.stringContaining("password or token") })] } });
    expect(await admin("setProject", { id: "leaky", name: "Leaky", repo: `https://wckdboy:${SAID}@forge.example/wckdboy/leaky.git` })).toMatchObject(why(["repo"]));
    expect(await admin("setProject", { id: "leaky", name: "Leaky", remotes: [{ name: "origin", url: `wckdboy:${SAID}@forge.example:wckdboy/leaky.git` }] })).toMatchObject(why(["remotes", 0, "url"]));
    // (Plain http with one in it is refused for both, and still not said back.)
    const http = await admin("setProject", { id: "leaky", name: "Leaky", repo: `http://wckdboy:${SAID}@forge.example/wckdboy/leaky.git` });
    expect(http.status).toBe(400);
    expect(JSON.stringify(http.body)).toContain("password or token");
    expect(answers.filter((text) => text.includes(SAID))).toEqual([]);
    expect(logs.filter((line) => line.includes(SAID))).toEqual([]);
    expect(allEventsRaw().filter((raw) => raw.includes(SAID))).toEqual([]);
  });

  test("one an older app or node wrote before: kept in the log as it was, shown without its secret, never used, and the doctor says so", async () => {
    const SAID = "FAKE-test-token-0002";
    // (As an older node wrote them: its event took any https address. Replayed, each is as it was.)
    daemon.store.emit(daemon.identity, "project.set", { id: "wiki", name: "Wiki", instructions: "", repo: `https://wckdboy:${SAID}@forge.example/wckdboy/wiki.git` });
    daemon.store.emit(daemon.identity, "project.set", { id: "docs", name: "Docs", instructions: "", repo: "https://forge.example/wckdboy/docs?ref=main" });
    try {
      const { body } = await admin<{ projects: ProjectView[] }>("projects");
      expect(body.projects.find((project) => project.id === "wiki")).toMatchObject({ repo: "https://…@forge.example/wckdboy/wiki.git", remotes: [], identity: null });
      expect(body.projects.find((project) => project.id === "docs")).toMatchObject({ repo: "https://forge.example/wckdboy/docs?ref=main", remotes: [], identity: null });
      // Never a remote: nothing clones either, and they're said to be no remote's.
      expect(await admin("projectClone", { id: "wiki" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("no remote") } });
      expect(await admin("projectClone", { id: "docs" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("no remote") } });
      // The doctor tells you a secret sits in the log, by its project's name alone.
      const run = await daemon.doctor({ quick: true });
      expect(run.report.checks.find((check) => check.id === "mind.addresses")).toMatchObject({ state: "broken", line: expect.stringContaining("Wiki") });
      expect(run.diagnoses.find((one) => one.id === "mind.addresses")?.finding).toMatchObject({ severity: "alert", title: "A secret sits in the log" });
      expect(JSON.stringify(run)).not.toContain(SAID);
      expect(answers.filter((text) => text.includes(SAID))).toEqual([]);
      expect(logs.filter((line) => line.includes(SAID))).toEqual([]);
    } finally {
      for (const id of ["wiki", "docs"]) await admin("removeProject", { id });
    }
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

describe("your accounts on the forges: yours alone, metadata only, the token sealed and sent to its forge alone", () => {
  let forgejo: AccountFacts;

  test("none at first; a Forgejo's added with a token you made there: checked there, whose it is, then kept", async () => {
    expect((await admin("accounts")).body).toEqual({ accounts: [], unknown: [], githubApp: false });
    const added = await admin<{ account: AccountFacts }>("addAccount", { kind: "forgejo", url: "https://forge.example/", token: FJ_TOKEN });
    expect(added.status).toBe(200);
    forgejo = added.body.account;
    expect(forgejo).toEqual({ id: expect.stringMatching(/^ac_[A-Za-z0-9_-]{22}$/), kind: "forgejo", url: "https://forge.example", host: "forge.example", login: "wckdboy", scopes: [], via: "token", addedAt: expect.any(Number) });
    expect(asked).toContain("https://forge.example/api/v1/user");
    // Its token is in the vault, under the account's name, sent to its forge's address alone.
    const secrets = (await admin<{ secrets: { name: string; origin?: string | null }[] }>("secrets")).body.secrets;
    expect(secrets.find((secret) => secret.name === `account:${forgejo.id}`)).toMatchObject({ origin: "https://forge.example" });
  });

  test("its forge is a forge now: a project's remote there says Forgejo, and links its page", async () => {
    const listed = (await admin<{ projects: ProjectView[] }>("projects")).body.projects.find((p) => p.id === "invincible")!;
    expect(listed.identity).toMatchObject({ provider: "forgejo", webUrl: "https://forge.example/wckdboy/invincible-2" });
  });

  test("a token its forge refuses is no account, and says so; nor an address that isn't https; an agent adds none", async () => {
    const refused = await admin<{ error: string }>("addAccount", { kind: "forgejo", url: "https://forge.example", token: "test-forgejo-FAKE-wrong-00000000" });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("Forgejo refused the token");
    expect((await admin("addAccount", { kind: "forgejo", url: "http://forge.example", token: FJ_TOKEN })).status).toBe(400);
    expect((await as(armToken, "addAccount", { kind: "forgejo", url: "https://forge.example", token: FJ_TOKEN })).status).toBe(403);
    expect((await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts).toHaveLength(1);
  });

  test("GitHub's, with a fine-grained or classic token: its login, and what it may do as GitHub says it", async () => {
    const added = await admin<{ account: AccountFacts }>("addAccount", { kind: "github", token: GH_TOKEN });
    expect(added.body.account).toMatchObject({ kind: "github", url: "https://github.com", host: "github.com", login: "wckdboy", scopes: ["repo", "read:user"], via: "token" });
    expect(asked).toContain("https://api.github.com/user");
    expect((await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.map((a) => a.kind)).toEqual(["forgejo", "github"]);
  });

  test("listed to you alone: an agent reads none of them, not their logins, hosts or scopes (the lead's call, 29 November 2026)", async () => {
    const tried = await as<{ error: string }>(armToken, "accounts");
    expect(tried.status).toBe(403);
    expect(JSON.stringify(tried.body)).not.toContain("wckdboy");
  });

  test("its repositories, to add one as a project, read with your token: yours alone, an agent's scope never holds it", async () => {
    const fj = await admin<{ repositories: ForgeRepositoryView[]; more: boolean }>("accountRepositories", { id: forgejo.id, query: "invin" });
    expect(fj.body).toEqual({
      repositories: [{ fullName: "wckdboy/invincible", owner: "wckdboy", name: "invincible", private: true, defaultBranch: "main", cloneUrl: "https://forge.example/wckdboy/invincible.git", webUrl: "https://forge.example/wckdboy/invincible", description: null }],
      more: false,
    });
    const github = (await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.find((a) => a.kind === "github")!;
    const gh = await admin<{ repositories: ForgeRepositoryView[] }>("accountRepositories", { id: github.id });
    expect(gh.body.repositories.map((r) => r.fullName)).toEqual(["wckdboy/invincible"]);
    expect((await as(armToken, "accountRepositories", { id: forgejo.id })).status).toBe(403);
    expect((await admin("accountRepositories", { id: `ac_${"N".repeat(22)}` })).status).toBe(404);
  });

  test("taken away: its record gone, its token out of the vault; an agent takes none away", async () => {
    expect((await as(armToken, "removeAccount", { id: forgejo.id })).status).toBe(403);
    expect((await admin("removeAccount", { id: forgejo.id })).status).toBe(200);
    expect((await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.map((a) => a.kind)).toEqual(["github"]);
    const secrets = (await admin<{ secrets: { name: string }[] }>("secrets")).body.secrets.map((secret) => secret.name);
    expect(secrets).not.toContain(`account:${forgejo.id}`);
  });

  test("GitHub's own sign-in, before its App is given: what it needs and that a token works meanwhile, said, not an error", async () => {
    const asked = await admin<AccountSignInView>("accountSignIn", { kind: "github" });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ id: null, state: "needs-app" });
    expect(asked.body.why).toContain("client id");
    expect(asked.body.why).toContain("token");
    expect((await as(armToken, "accountSignIn", { kind: "github" })).status).toBe(403);
    expect((await as(armToken, "setAccountApp", { kind: "github", clientId: APP_ID })).status).toBe(403);
  });

  test("with its App's client id: a code to enter on GitHub's page, waited for, then the account, signed in by GitHub itself", async () => {
    expect((await admin("setAccountApp", { kind: "github", clientId: APP_ID })).body).toEqual({ githubApp: true });
    expect((await admin("accounts")).body.githubApp).toBe(true);
    const started = await admin<AccountSignInView>("accountSignIn", { kind: "github" });
    // (Its id read before it's matched: Bun's toMatchObject writes its matchers into what it was given.)
    const id = started.body.id;
    expect(started.body).toMatchObject({ id: expect.stringMatching(/^si_[A-Za-z0-9_-]{22}$/), state: "waiting", code: "WDJB-MJHT", page: "https://github.com/login/device", expiresAt: expect.any(Number) });
    let now: AccountSignInView = { id, state: "waiting" };
    for (let i = 0; i < 50 && now.state === "waiting"; i++) {
      await Bun.sleep(200);
      now = (await admin<AccountSignInView>("accountSignInState", { id })).body;
    }
    expect(now).toMatchObject({ state: "added", account: { kind: "github", login: "wckdboy", via: "app" } });
    // (Its record replaced the token's for the same login: one GitHub account.)
    expect((await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.filter((a) => a.kind === "github")).toHaveLength(1);
    expect((await admin("accountSignInState", { id: "si_" + "N".repeat(22) })).status).toBe(404);
  });

  test("its token runs out in hours: the next use renews it with GitHub, and keeps the new pair, the old one spent", async () => {
    await Bun.sleep(1100);
    const github = (await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.find((a) => a.kind === "github")!;
    const listed = await admin<{ repositories: ForgeRepositoryView[] }>("accountRepositories", { id: github.id });
    expect(listed.status).toBe(200);
    expect(signInAsks.filter((form) => form.get("grant_type") === "refresh_token").map((form) => form.get("refresh_token"))).toEqual([RENEWALS[0]!]);
    // Renewed once: the next use has what it needs.
    expect((await admin("accountRepositories", { id: github.id })).status).toBe(200);
    expect(signInAsks.filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  test("two nodes renewing at once: the one GitHub refuses waits for the other's pair to reach it, and uses it (F8)", async () => {
    // (The security review of 29 November 2026, F8. GitHub's renewal is spent by its first use: the other node's pair is
    // written here as sync brings one, its token and its renewal one record.)
    const github = (await admin<{ accounts: AccountFacts[] }>("accounts")).body.accounts.find((a) => a.kind === "github")!;
    const vault = new Vault(daemon.store, daemon.identity);
    const pair = (access: string, refresh: string, expiresAt: number) => JSON.stringify({ access, refresh, expiresAt, refreshExpiresAt: Date.now() + 1e9 });
    // Its token about to run out, its renewal one the other node has just spent: GitHub refuses it.
    vault.set(`account-renew:${github.id}`, pair(APP_TOKENS[1]!, RENEWALS[1]!, Date.now()), { label: "GitHub · wckdboy (its renewal)", origin: "https://github.com" });
    const asking = admin("accountRepositories", { id: github.id });
    await Bun.sleep(400);
    // The other node's pair arrives.
    vault.set(`account-renew:${github.id}`, pair(APP_TOKENS[2]!, RENEWALS[2]!, Date.now() + 8 * 3_600_000), { label: "GitHub · wckdboy (its renewal)", origin: "https://github.com" });
    expect((await asking).status).toBe(200);
    expect(signInAsks.filter((form) => form.get("grant_type") === "refresh_token").map((form) => form.get("refresh_token"))).toEqual([RENEWALS[0]!, RENEWALS[1]!]);
    // (Its next use takes that pair's token, renewing nothing.)
    expect((await admin("accountRepositories", { id: github.id })).status).toBe(200);
    expect(signInAsks.filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(2);
  });

  test("no answer the node gave, and no line it logged, carries a token", () => {
    expect(answers.length).toBeGreaterThan(10);
    for (const token of [GH_TOKEN, FJ_TOKEN, DEVICE_CODE, ...APP_TOKENS, ...RENEWALS]) {
      expect(answers.filter((text) => text.includes(token))).toEqual([]);
      expect(logs.filter((line) => line.includes(token))).toEqual([]);
    }
  });
});

describe("a chat's pull requests, linked by their page", () => {
  test("read on its forge through your account there, kept beside the chat for every device; unlinked by your word", async () => {
    const chat = daemon.chats.create({ title: "Sync resumes", project: "site", role: "planner" });
    const linked = await admin<{ pulls: { number: number; state: string; source: string }[] }>("chatPullRequests", { chat: chat.id, url: "https://github.com/wckdboy/site/pull/12/files" });
    expect(linked).toMatchObject({ status: 200, body: { pulls: [{ number: 12, state: "open", url: "https://github.com/wckdboy/site/pull/12", title: "Sync resumes after a drop", source: "linked" }] } });
    expect(daemon.chats.summary(chat.id)?.pulls).toMatchObject([{ number: 12, source: "linked" }]);
    expect(await admin("chatPullRequests", { chat: chat.id, url: "https://github.com/wckdboy/site/pull/12", remove: true })).toMatchObject({ status: 200, body: { pulls: [] } });
    expect(daemon.chats.summary(chat.id)?.pulls).toEqual([]);
  });

  test("refused, saying why: a page with a token in it (never said back), one on no forge of yours, one your account can't see; an agent never links", async () => {
    const chat = daemon.chats.create({ title: "Refused", project: "site", role: "planner" });
    const token = await admin<{ error: string }>("chatPullRequests", { chat: chat.id, url: `https://wckdboy:${GH_TOKEN}@github.com/wckdboy/site/pull/12` });
    expect(token).toMatchObject({ status: 400, body: { error: expect.stringContaining("never kept") } });
    expect(JSON.stringify(token.body)).not.toContain(GH_TOKEN);
    expect(logs.filter((line) => line.includes(GH_TOKEN))).toEqual([]);
    expect(await admin("chatPullRequests", { chat: chat.id, url: "https://elsewhere.example/wckdboy/site/pull/12" })).toMatchObject({ status: 400 });
    expect(await admin("chatPullRequests", { chat: chat.id, url: "https://github.com/wckdboy/site/pull/99" })).toMatchObject({ status: 404 });
    expect(await admin("chatPullRequests", { chat: `cv_${"0".repeat(22)}`, url: "https://github.com/wckdboy/site/pull/12" })).toMatchObject({ status: 404 });
    // (Its scope is never an agent's, and it reads your repositories through your token: yours alone.)
    expect((await as(armToken, "chatPullRequests", { chat: chat.id, url: "https://github.com/wckdboy/site/pull/12" })).status).toBe(403);
    expect(daemon.chats.summary(chat.id)?.pulls).toEqual([]);
  });

  test("a page outside the chat's project's remotes is read without your account (the lead's call, F9 for links): one only your account sees is refused", async () => {
    // (wckdboy/site is the "site" project's remote, set by you: a chat in no project still reads it with no token, and
    // the stand-in shows its pull request to your token alone.)
    const chat = daemon.chats.create({ title: "Elsewhere", project: null, role: "planner" });
    const refused = await admin<{ error: string }>("chatPullRequests", { chat: chat.id, url: "https://github.com/wckdboy/site/pull/12" });
    expect(refused).toMatchObject({ status: 404, body: { error: "GitHub shows no pull request #12 in wckdboy/site to a read without your account: one is read through it only where its repository is a remote of the chat's project, set from a device that can use your accounts" } });
    expect(daemon.chats.summary(chat.id)?.pulls ?? []).toEqual([]);
  });
});

describe("a remote set by a device that may not use your accounts is cloned without them (the lead's call, 29 November 2026, F9)", () => {
  test("a phone with brain:write and chat but not vault:write: its remote is no account's; set again by you, it is; pointed elsewhere by it, no more", async () => {
    const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const device = clientIdFromKey(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
    const { invite } = (await admin<{ invite: string }>("createInvite", { kind: "client", scopes: ["mind:read", "brain:write", "chat"] })).body;
    const join = await requestPairing(invite, { device, name: "phone", kind: "client" });
    const { pairings } = (await admin<{ pairings: { invite: string; device: string }[] }>("pairings")).body;
    await admin("approvePairing", { invite: pairings.find((one) => one.device === device)!.invite, device });
    await waitForApproval(join, { intervalMs: 50 });
    const phone = async (name: RouteName, input: unknown): Promise<{ status: number; body: { project: ProjectView } }> => {
      const route = routes[name];
      const bytes = utf8(JSON.stringify(input));
      const headers = await signRequest(device, async (m) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, m)), route.method, route.path, bytes, Date.now(), daemon.identity.id);
      const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { ...headers, "content-type": "application/json" }, body: bytes });
      return { status: response.status, body: (await response.json()) as { project: ProjectView } };
    };
    // (Your GitHub account is on its forge: the one this file added.)
    const remotes = [{ name: "origin", url: "https://github.com/wckdboy/phoned.git" }];
    const set = await phone("setProject", { id: "phoned", name: "Phoned", remotes });
    expect(set.status).toBe(200);
    expect(set.body.project).toMatchObject({ withAccount: [], cloneWithoutAccount: true });
    try {
      // You, saving it again as it is: its remote yours.
      expect((await admin<{ project: ProjectView }>("setProject", { id: "phoned", name: "Phoned" })).body.project).toMatchObject({ withAccount: ["origin"], cloneWithoutAccount: false });
      // Renamed by the phone, its remote as it was: still yours.
      expect((await phone("setProject", { id: "phoned", name: "Phoned again" })).body.project).toMatchObject({ withAccount: ["origin"] });
      // Pointed elsewhere by the phone: no account's again.
      const moved = await phone("setProject", { id: "phoned", name: "Phoned", remotes: [{ name: "origin", url: "https://github.com/wckdboy/private.git" }] });
      expect(moved.body.project).toMatchObject({ withAccount: [], cloneWithoutAccount: true });
    } finally {
      await admin("removeProject", { id: "phoned" });
    }
  });
});
