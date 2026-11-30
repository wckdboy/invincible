import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ActionView, newNodeIdentity, OWNER_SCOPES, type RouteName, routes, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { signedFetch } from "@invincible/link";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { githubRepo, shipBranch, shipProblem, taskBranch } from "../src/run-cli.ts";
import { sameRepository, SHIPMENT_SCRIPT, type ShipDeps, shipToGitHub } from "@invincible/agents";
import { TeamStore } from "../src/team-store.ts";
import { freePort } from "./ports.ts";
import { spawned } from "../../../bench/spawned.ts";

/*
 * Shipping: a run's kept changes become a pull request. The shipper against a fake
 * GitHub; the gate end to end through a node (an agent asks, you approve, it ships
 * once, with the connector's key and nowhere else); and the script the sandbox runs,
 * on a real git repository.
 */

const enc = new TextEncoder();
const BASE = "a".repeat(40);
const REMOTE = "https://github.com/amiriteorg/shipyard.git";

function shipmentFiles(manifest: object, files: Record<string, string>): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = { "ship/manifest.json": enc.encode(JSON.stringify(manifest)) };
  for (const [path, text] of Object.entries(files)) out[`ship/files/${path}`] = enc.encode(text);
  out["changes.patch"] = enc.encode("diff --git …");
  return out;
}

const SHIPMENT = shipmentFiles(
  {
    v: 1,
    base: BASE,
    remote: REMOTE,
    files: [
      { path: "src/units.ts", mode: "100644" },
      { path: "bin/run", mode: "100755" },
      { path: "old.txt", deleted: true },
    ],
  },
  { "src/units.ts": "export const k = 1e3;\n", "bin/run": "#!/bin/sh\nbun src/units.ts\n" },
);

function fakeGitHub(options: { branchExists?: boolean; prFails?: boolean; heads?: Record<string, string>; moveFails?: boolean; prWithoutAddress?: boolean; prNumberOnly?: boolean } = {}) {
  const calls: { method: string; path: string; body?: any }[] = [];
  let blobs = 0;
  // Where each branch stands: a new one where it was made, one moved where it was moved to.
  const heads: Record<string, string> = { ...options.heads };
  const github: ShipDeps["github"] = async (method, path, body) => {
    calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    if (method === "GET" && path.includes("/git/ref/heads/")) {
      const branch = decodeURIComponent(path.split("/git/ref/heads/")[1]!);
      const at = heads[branch];
      return at ? { status: 200, json: { ref: `refs/heads/${branch}`, object: { sha: at, type: "commit" } } } : { status: options.branchExists ? 200 : 404, json: {} };
    }
    if (method === "PATCH" && path.includes("/git/refs/heads/")) {
      if (options.moveFails) return { status: 422, json: { message: "Update is not a fast forward" } };
      heads[decodeURIComponent(path.split("/git/refs/heads/")[1]!)] = (body as { sha: string }).sha;
      return { status: 200, json: {} };
    }
    if (method === "GET" && path.split("?")[0]!.endsWith("/pulls")) return { status: 200, json: [{ number: 7, html_url: "https://github.com/amiriteorg/shipyard/pull/7" }] };
    if (method === "GET" && path === "/repos/amiriteorg/shipyard") return { status: 200, json: { full_name: "amiriteorg/shipyard", private: false, fork: false, default_branch: "main", owner: { login: "amiriteorg", id: 600, type: "Organization" } } };
    // Whose the key is (a person's account, by its id), a private repository of it, an organization's, and two threads:
    // one opened under your account, one by someone else.
    if (method === "GET" && path === "/user") return { status: 200, json: { login: "lin-example", id: 501, type: "User" } };
    if (method === "GET" && path === "/repos/lin-example/notes") return { status: 200, json: { full_name: "lin-example/notes", private: true, fork: false, default_branch: "main", owner: { login: "lin-example", id: 501, type: "User" } } };
    if (method === "GET" && path === "/repos/amiriteorg/docs") return { status: 200, json: { full_name: "amiriteorg/docs", private: true, fork: false, default_branch: "main", owner: { login: "amiriteorg", id: 600, type: "Organization" } } };
    if (method === "GET" && path === "/repos/lin-example/notes/issues/4") return { status: 200, json: { number: 4, user: { id: 501 } } };
    if (method === "GET" && path === "/repos/lin-example/notes/issues/5") return { status: 200, json: { number: 5, user: { id: 777 } } };
    if (method === "POST" && path.endsWith("/issues")) return { status: 201, json: { number: 4, html_url: "https://github.com/lin-example/notes/issues/4" } };
    if (method === "POST" && path.endsWith("/comments")) return { status: 201, json: { id: 1 } };
    // Any commit the repository has (where main stood, a commit the node pushed): its tree.
    if (method === "GET" && /^\/repos\/amiriteorg\/shipyard\/git\/commits\/[0-9a-f]{40}$/.test(path)) return { status: 200, json: { tree: { sha: "f".repeat(40) } } };
    if (path.endsWith("/git/blobs")) return { status: 201, json: { sha: String(++blobs).padStart(40, "b") } };
    if (path.endsWith("/git/trees")) return { status: 201, json: { sha: "e".repeat(40) } };
    if (path.endsWith("/git/commits")) return { status: 201, json: { sha: "c".repeat(40) } };
    if (path.endsWith("/git/refs")) {
      const made = body as { ref: string; sha: string };
      heads[made.ref.replace(/^refs\/heads\//, "")] = made.sha;
      return { status: 201, json: {} };
    }
    if (path.endsWith("/pulls"))
      return options.prFails
        ? { status: 422, json: { message: "Validation Failed", errors: [{ message: "No commits between main and invincible/units" }] } }
        : options.prWithoutAddress
          ? { status: 201, json: {} }
          : options.prNumberOnly
            ? { status: 201, json: { number: 9 } }
            : { status: 201, json: { number: 7, html_url: "https://github.com/amiriteorg/shipyard/pull/7" } };
    return { status: 404, json: {} };
  };
  return { calls, github, posts: () => calls.filter((c) => c.method === "POST") };
}

const kept = (files: Record<string, Uint8Array>): ShipDeps["artifact"] => (id) =>
  id === "art_AAAAAAAAAAAAAAAAAAAAAA"
    ? { files: Object.entries(files).map(([path, bytes]) => ({ path, size: bytes.length })), read: (path) => files[path]! }
    : null;

const ARGS = { owner: "amiriteorg", repo: "shipyard", artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", branch: "invincible/units", title: "Parse SI units", body: "40 tests pass." };

describe("shipping to GitHub", () => {
  test("blobs, one tree on the starting commit (deletions included), one commit, a new branch, the pull request", async () => {
    const gh = fakeGitHub();
    const result = await shipToGitHub({ github: gh.github, artifact: kept(SHIPMENT) }, ARGS);
    expect(result).toMatchObject({ ok: true, status: 201, url: "https://github.com/amiriteorg/shipyard/pull/7" });
    expect(result.receipt).toContain("pull request #7");
    expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /repos/amiriteorg/shipyard/git/ref/heads/invincible/units",
      "GET /repos/amiriteorg/shipyard",
      `GET /repos/amiriteorg/shipyard/git/commits/${BASE}`,
      "POST /repos/amiriteorg/shipyard/git/blobs",
      "POST /repos/amiriteorg/shipyard/git/blobs",
      "POST /repos/amiriteorg/shipyard/git/trees",
      "POST /repos/amiriteorg/shipyard/git/commits",
      "POST /repos/amiriteorg/shipyard/git/refs",
      "POST /repos/amiriteorg/shipyard/pulls",
    ]);
    const [blob] = gh.posts();
    expect(Buffer.from(blob!.body.content, "base64").toString()).toBe("export const k = 1e3;\n");
    const tree = gh.posts().find((c) => c.path.endsWith("/git/trees"))!.body;
    expect(tree.base_tree).toBe("f".repeat(40));
    expect(tree.tree).toEqual([
      { path: "src/units.ts", mode: "100644", type: "blob", sha: "1".padStart(40, "b") },
      { path: "bin/run", mode: "100755", type: "blob", sha: "2".padStart(40, "b") },
      { path: "old.txt", mode: "100644", type: "blob", sha: null },
    ]);
    expect(gh.posts().find((c) => c.path.endsWith("/git/commits"))!.body).toEqual({ message: "Parse SI units\n\n40 tests pass.", tree: "e".repeat(40), parents: [BASE] });
    expect(gh.posts().find((c) => c.path.endsWith("/git/refs"))!.body).toEqual({ ref: "refs/heads/invincible/units", sha: "c".repeat(40) });
    expect(gh.posts().at(-1)!.body).toEqual({ title: "Parse SI units", head: "invincible/units", base: "main", body: "40 tests pass." });
  });

  test("an existing branch is never touched", async () => {
    const gh = fakeGitHub({ branchExists: true });
    expect(await shipToGitHub({ github: gh.github, artifact: kept(SHIPMENT) }, ARGS)).toMatchObject({ ok: false, status: 409 });
    expect(gh.posts()).toEqual([]);
  });

  test("work done on another repository, a file it doesn't hold, or an unsafe path: nothing is sent", async () => {
    for (const files of [
      shipmentFiles({ v: 1, base: BASE, remote: "https://github.com/someone/else", files: [{ path: "a.ts" }] }, { "a.ts": "x" }),
      shipmentFiles({ v: 1, base: BASE, remote: REMOTE, files: [{ path: "a.ts" }] }, {}),
      shipmentFiles({ v: 1, base: BASE, remote: REMOTE, files: [{ path: "../etc/passwd" }] }, { "../etc/passwd": "x" }),
      shipmentFiles({ v: 1, base: BASE, remote: REMOTE, files: [{ path: ".git/config" }] }, { ".git/config": "x" }),
    ]) {
      const gh = fakeGitHub();
      const result = await shipToGitHub({ github: gh.github, artifact: kept(files) }, ARGS);
      expect(result).toMatchObject({ ok: false, status: 422 });
      expect(gh.calls).toEqual([]);
    }
    expect((await shipToGitHub({ github: fakeGitHub().github, artifact: () => null }, ARGS)).status).toBe(404);
  });

  test("a pull request GitHub refuses says what was done and what wasn't", async () => {
    const result = await shipToGitHub({ github: fakeGitHub({ prFails: true }).github, artifact: kept(SHIPMENT) }, ARGS);
    expect(result.ok).toBe(false);
    expect(result.receipt).toContain("committed 3 files on invincible/units");
    expect(result.receipt).toContain("No commits between main and invincible/units");
  });

  const UPDATE = { owner: "amiriteorg", repo: "shipyard", artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", branch: "invincible/units", title: "Fix the failing checks", body: "Made by @noa." };

  test("a fix goes on top of the branch it began on: one commit on where the branch stands, the branch moved forward (never forced), the pull request on it named", async () => {
    const gh = fakeGitHub({ heads: { "invincible/units": BASE } });
    const result = await shipToGitHub({ github: gh.github, artifact: kept(SHIPMENT) }, UPDATE, true);
    expect(result).toMatchObject({ ok: true, status: 200, url: "https://github.com/amiriteorg/shipyard/pull/7" });
    expect(result.receipt).toBe(`3 files pushed onto invincible/units, commit ${"c".repeat(40)}: pull request #7 updated, https://github.com/amiriteorg/shipyard/pull/7`);
    expect(gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /repos/amiriteorg/shipyard/git/ref/heads/invincible/units",
      `GET /repos/amiriteorg/shipyard/git/commits/${BASE}`,
      "POST /repos/amiriteorg/shipyard/git/blobs",
      "POST /repos/amiriteorg/shipyard/git/blobs",
      "POST /repos/amiriteorg/shipyard/git/trees",
      "POST /repos/amiriteorg/shipyard/git/commits",
      "PATCH /repos/amiriteorg/shipyard/git/refs/heads/invincible/units",
      "GET /repos/amiriteorg/shipyard/pulls?head=amiriteorg:invincible%2Funits&state=open&per_page=1",
    ]);
    expect(gh.posts().find((c) => c.path.endsWith("/git/commits"))!.body).toEqual({ message: "Fix the failing checks\n\nMade by @noa.", tree: "e".repeat(40), parents: [BASE] });
    expect(gh.calls.find((c) => c.method === "PATCH")!.body).toEqual({ sha: "c".repeat(40), force: false });
  });

  test("a branch that moved since the fix began, or that isn't there, is never pushed onto", async () => {
    const moved = fakeGitHub({ heads: { "invincible/units": "d".repeat(40) } });
    const result = await shipToGitHub({ github: moved.github, artifact: kept(SHIPMENT) }, UPDATE, true);
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(result.receipt).toBe(`invincible/units has moved since the work began (from ${BASE.slice(0, 12)} to ${"d".repeat(12)}): nothing was pushed`);
    expect(moved.calls.filter((c) => c.method !== "GET")).toEqual([]);
    const gone = fakeGitHub();
    expect(await shipToGitHub({ github: gone.github, artifact: kept(SHIPMENT) }, UPDATE, true)).toMatchObject({ ok: false, status: 404 });
    expect(gone.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("a move GitHub refuses (it wasn't forward) says what was committed, and that the branch stayed where it was", async () => {
    const result = await shipToGitHub({ github: fakeGitHub({ heads: { "invincible/units": BASE }, moveFails: true }).github, artifact: kept(SHIPMENT) }, UPDATE, true);
    expect(result.ok).toBe(false);
    expect(result.receipt).toBe(`committed 3 files (${"c".repeat(12)}), but invincible/units wasn't moved onto it: Update is not a fast forward`);
  });

  test("a file that fails its check stops the shipment", async () => {
    const result = await shipToGitHub(
      {
        github: fakeGitHub().github,
        artifact: () => ({ files: Object.entries(SHIPMENT).map(([path, b]) => ({ path, size: b.length })), read: (path) => {
          if (path === "ship/files/bin/run") throw new Error("ship/files/bin/run isn't what was kept (its SHA-256 differs)");
          return SHIPMENT[path]!;
        } }),
      },
      ARGS,
    );
    expect(result).toMatchObject({ ok: false, status: 500 });
    expect(result.receipt).toContain("SHA-256 differs");
  });

  test("repositories and branch names", () => {
    expect(sameRepository("https://github.com/AmiriteOrg/Shipyard.git", "amiriteorg", "shipyard")).toBe(true);
    expect(sameRepository("git@github.com:amiriteorg/shipyard.git", "amiriteorg", "shipyard")).toBe(true);
    expect(sameRepository("https://github.com/amiriteorg/shipyard-evil", "amiriteorg", "shipyard")).toBe(false);
    expect(sameRepository("https://gitlab.com/amiriteorg/shipyard", "amiriteorg", "shipyard")).toBe(false);
    expect(githubRepo("https://github.com/amiriteorg/invincible.git")).toEqual({ owner: "amiriteorg", repo: "invincible" });
    expect(githubRepo("https://example.com/a/b")).toBeNull();
    expect(shipBranch("Parse SI units, with tests!", "q-mwafrqc4")).toBe("invincible/parse-si-units-with-tests-mwafrqc4");
    // A task's id ends in any of its characters, and one in 2048 ends in q- and six more: the end-to-end ship below expects
    // all eight, and a task drawn to end so (task-yevoq-eekvzv) had its branch filed as "…-eekvzv" (28 November 2026).
    expect(taskBranch("Parse SI units", "task-yevoq-eekvzv")).toBe("invincible/parse-si-units-q-eekvzv");
    expect(taskBranch("Parse SI units", "task-wxyzq2-ab_cd")).toBe("invincible/parse-si-units-q2-ab_cd");
  });
});

// Each test here starts its processes one after another, so its time is the machine's to give: the shipment script's
// held git reads the repository's configuration before each of its commands (held-git.ts), 13 gits a run, so "told where
// the work began" starts 38 processes (10 gits of its own, two runs of the script) and "every change" 21. Alone they
// took 0.35 s and 0.21 s; beside 96 loops starting git and python3, 4.1 to 5.0 s and up to 3.3 s, and beside 144 the
// first hit bun's 5 s default every time (27 November 2026; it had in a full run beside other suites too). SHIP_MS, a
// second for each process the first starts (the busiest such test measured took 0.43 s a process: team-steps.test), is
// how long a busy machine may take, never what a test checks.
const SHIP_MS = 40_000;

// (Whether this host has python3 and git, asked once as the file loads, before the tests below are registered.)
const have = async (cmd: string[]) => {
  try {
    return (await spawned(cmd)).exitCode === 0;
  } catch {
    return false;
  }
};
const python = await have(["python3", "--version"]) && await have(["git", "--version"]);

describe("a run's ship that couldn't be filed, or may have gone", () => {
  test("says which", () => {
    expect(shipProblem("outcome unknown: no answer came in time. Don't send it again: it may have gone through, and your owner is told.")).toBe("the pull request may have been opened: no answer came in time. Don't send it again: it may have gone through, and your owner is told.");
    expect(shipProblem("GitHub unreachable: timed out")).toBe("couldn't file the pull request: GitHub unreachable: timed out");
  });
});

describe("the shipment the sandbox leaves", () => {

  test.skipIf(!python)("every change since the clone: new, changed, executable and deleted files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-ship-"));
    try {
      const repo = join(dir, "repo");
      const git = async (...a: string[]) => await spawned(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
      mkdirSync(repo);
      await git("init", "-q");
      await git("config", "core.autocrlf", "false");
      writeFileSync(join(repo, "keep.txt"), "same\n");
      writeFileSync(join(repo, "old.txt"), "going\n");
      writeFileSync(join(repo, "calc.py"), "a - b\n");
      await git("add", "-A");
      await git("commit", "-qm", "init");
      await git("remote", "add", "origin", REMOTE);
      const base = (await git("rev-parse", "HEAD")).stdout.toString().trim();
      writeFileSync(join(repo, "calc.py"), "a + b\n");
      rmSync(join(repo, "old.txt"));
      mkdirSync(join(repo, "bin"));
      writeFileSync(join(repo, "bin", "run"), "#!/bin/sh\n", { mode: 0o755 });
      const out = join(dir, "out", "ship");
      const run = await spawned(["python3", "-c", SHIPMENT_SCRIPT, repo, out]);
      expect({ exit: run.exitCode, stderr: run.exitCode ? run.stderr.toString() : "" }).toEqual({ exit: 0, stderr: "" });
      expect(run.stdout.toString().trim()).toBe("3");
      const manifest = JSON.parse(require("node:fs").readFileSync(join(out, "manifest.json"), "utf8"));
      expect(manifest).toMatchObject({ v: 1, base, remote: REMOTE });
      expect(manifest.files).toEqual(
        expect.arrayContaining([
          { path: "calc.py", mode: "100644" },
          { path: "old.txt", deleted: true },
          { path: "bin/run", mode: process.platform === "win32" ? "100644" : "100755" },
        ]),
      );
      expect(require("node:fs").readFileSync(join(out, "files", "calc.py"), "utf8")).toBe("a + b\n");
      // The repository is as the agent left it (nothing staged).
      expect((await git("diff", "--cached", "--name-only")).stdout.toString()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, SHIP_MS);

  test.skipIf(!python)("told where the work began, it ships what was committed since as well as what wasn't: an agent in its own worktree may commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-ship-"));
    try {
      const repo = join(dir, "repo");
      const git = async (...a: string[]) => await spawned(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
      mkdirSync(repo);
      await git("init", "-q");
      await git("config", "core.autocrlf", "false");
      writeFileSync(join(repo, "calc.py"), "a - b\n");
      await git("add", "-A");
      await git("commit", "-qm", "init");
      await git("remote", "add", "origin", REMOTE);
      const base = (await git("rev-parse", "HEAD")).stdout.toString().trim();
      // The engineer fixed one file and committed it, then wrote another and did not.
      writeFileSync(join(repo, "calc.py"), "a + b\n");
      await git("commit", "-qam", "fix the sum");
      const tip = (await git("rev-parse", "HEAD")).stdout.toString().trim();
      writeFileSync(join(repo, "notes.md"), "why\n");
      const read = (out: string) => JSON.parse(require("node:fs").readFileSync(join(out, "manifest.json"), "utf8"));
      // From its own HEAD the script sees only what was not committed, and names the engineer's commit as the start:
      // a commit GitHub has never seen.
      const alone = join(dir, "alone", "ship");
      expect((await spawned(["python3", "-c", SHIPMENT_SCRIPT, repo, alone])).stdout.toString().trim()).toBe("1");
      expect(read(alone).base).toBe(tip);
      // Told the commit the work began from, it ships everything since, from that commit.
      const out = join(dir, "out", "ship");
      const run = await spawned(["python3", "-c", SHIPMENT_SCRIPT, repo, out, base]);
      expect({ exit: run.exitCode, stderr: run.exitCode ? run.stderr.toString() : "" }).toEqual({ exit: 0, stderr: "" });
      expect(run.stdout.toString().trim()).toBe("2");
      expect(read(out)).toMatchObject({ v: 1, base, remote: REMOTE });
      expect(read(out).files.map((f: { path: string }) => f.path).sort()).toEqual(["calc.py", "notes.md"]);
      expect(require("node:fs").readFileSync(join(out, "files", "calc.py"), "utf8")).toBe("a + b\n");
      // The worktree is as the engineer left it: its commit, and nothing staged.
      expect((await git("rev-parse", "HEAD")).stdout.toString().trim()).toBe(tip);
      expect((await git("diff", "--cached", "--name-only")).stdout.toString()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, SHIP_MS);
});

describe("the gate, end to end", () => {
  const caps: Capabilities = { os: "linux", arch: "x64", hostname: "ship", cores: 4, cpu: "t", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
  const root = mkdtempSync(join(tmpdir(), "invincible-shipgate-"));
  const home = new Home(join(root, "node"));
  const port = freePort();
  const TOKEN = "github_pat_FAKEFAKEFAKEFAKE0000_fakefakefakefakefakefakefakefakefakefakefakefake";
  const seen: { method: string; url: string; auth: string | null }[] = [];
  /** One GitHub request kept waiting, its path this, until its test lets it go: a send that is under way meanwhile. */
  let hold: { path: string; reached: () => void; released: Promise<void> } | null = null;
  /** GitHub does what it is asked at this path, and its answer is lost. */
  let lose: string | null = null;
  // Your default branch stands where the shipments began, and so does the pull request's branch a fix begins on.
  const ghOptions: NonNullable<Parameters<typeof fakeGitHub>[0]> = { heads: { main: BASE, "invincible/fixing": BASE } };
  const gh = fakeGitHub(ghOptions);
  let daemon: Daemon;
  let start: () => Promise<Daemon>;
  /** A phone of yours beside the terminal: a client device enrolled with your scopes, its requests signed with its key. */
  const phone = newNodeIdentity();
  const asPhone = (name: RouteName, input: unknown) =>
    signedFetch(phone, { id: daemon.identity.id, endpoint: `http://127.0.0.1:${port}` }, routes[name].path, input).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  let armToken: string;
  let artifact: string;
  const send = (token: string, name: RouteName, input?: unknown) =>
    fetch(`http://127.0.0.1:${port}${routes[name].path}`, {
      method: routes[name].method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: routes[name].method === "POST" ? JSON.stringify(input ?? {}) : undefined,
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  beforeAll(async () => {
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
    store.close();
    home.writeConfig({ v: 1, name: "ultra", fleet, port, keystore, advertise: "127.0.0.1" });
    // GitHub, as the node's fetch sees it.
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ method: init?.method ?? "GET", url: url.toString(), auth: new Headers(init?.headers).get("authorization") });
      if (url.origin !== "https://api.github.com") return new Response("{}", { status: 404 });
      if (hold && url.pathname === hold.path) {
        hold.reached();
        await hold.released;
      }
      const answer = await gh.github((init?.method ?? "GET") as "GET" | "POST" | "PATCH", url.pathname, init?.body ? JSON.parse(String(init.body)) : undefined);
      if (init?.method === "POST" && lose !== null && url.pathname.endsWith(lose)) throw Object.assign(new TypeError("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
      return Response.json(answer.json, { status: answer.status });
    }) as typeof fetch;
    start = () => startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, fetch: fakeFetch });
    daemon = await start();
    daemon.store.emit(daemon.identity, "device.enrolled", { device: phone.id, name: "phone", kind: "client", role: "client", scopes: OWNER_SCOPES });
    armToken = (await send(home.adminToken(), "mintArm", { label: "coder" })).body.token;
    expect((await send(home.adminToken(), "setConnector", { id: "github" })).status).toBe(200);
    expect((await send(home.adminToken(), "setSecret", { name: "github", value: TOKEN, provider: "github" })).status).toBe(200);
    const collector = async (_s: string, _f: string, dest: string) => {
      const out = { files: [] as { path: string; size: number; sha256: string }[], bytes: 0, skipped: [] as { path: string; reason: string }[] };
      for (const [path, bytes] of Object.entries(SHIPMENT)) {
        const target = join(dest, ...path.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
        out.files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        out.bytes += bytes.length;
      }
      return out;
    };
    artifact = (await daemon.artifacts.save(collector, { sandbox: "0123456789", label: "units" })).artifact!.id;
  });
  afterAll(async () => {
    await daemon?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  /** Kept work holding a shipment of these files, built on `base`. */
  const keep = async (label: string, files: { path: string; mode?: string; deleted?: boolean }[], base = BASE) => {
    const contents = Object.fromEntries(files.filter((f) => !f.deleted).map((f) => [f.path, `// ${f.path}\n`]));
    const all = shipmentFiles({ v: 1, base, remote: REMOTE, files: files.map((f) => (f.deleted ? f : { mode: "100644", ...f })) }, contents);
    const collector = async (_s: string, _f: string, dest: string) => {
      const out = { files: [] as { path: string; size: number; sha256: string }[], bytes: 0, skipped: [] as { path: string; reason: string }[] };
      for (const [path, bytes] of Object.entries(all)) {
        const target = join(dest, ...path.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
        out.files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        out.bytes += bytes.length;
      }
      return out;
    };
    return (await daemon.artifacts.save(collector, { sandbox: "0123456789", label })).artifact!.id;
  };

  test("an agent's shipment waits for you; approved, it ships once, with the key and only to GitHub", async () => {
    const args = { ...ARGS, artifact };
    const asked = await send(armToken, "callConnector", { connector: "github", tool: "ship", args, why: "40 tests pass" });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ status: "asked", class: "outward" });
    expect(seen).toEqual([]); // nothing left before you answered
    // Arms can't answer; you can.
    expect((await send(armToken, "decideAction", { id: asked.body.action, approve: true })).status).toBe(403);
    const decided = await send(home.adminToken(), "decideAction", { id: asked.body.action, approve: true });
    expect(decided.status).toBe(200);
    const actions = (await send(home.adminToken(), "actions")).body.actions as ActionView[];
    const action = actions.find((a) => a.id === asked.body.action)!;
    expect(action.state).toBe("done");
    expect(action.receipt).toContain("pull request #7");
    expect(seen.every((s) => s.url.startsWith("https://api.github.com/") && s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(seen.filter((s) => s.method === "POST" && s.url.endsWith("/pulls"))).toHaveLength(1);
    // Approving again sends nothing more.
    const before = seen.length;
    await send(home.adminToken(), "decideAction", { id: asked.body.action, approve: true });
    expect(seen.length).toBe(before);
  });

  test("you can ask to be asked: your own call, filed for approval", async () => {
    const filed = await send(home.adminToken(), "callConnector", { connector: "github", tool: "ship", args: { ...ARGS, artifact, branch: "invincible/second" }, ask: {} });
    expect(filed.body).toMatchObject({ status: "asked" });
  });

  test("a branch the catalog's pattern doesn't allow is refused before anything is filed", async () => {
    const bad = await send(armToken, "callConnector", { connector: "github", tool: "ship", args: { ...ARGS, artifact, branch: "main" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/branch doesn't match/);
  });

  test("an agent's verified work ships from an app in one tap: filed as the agent's ship and answered by you, so it is followed after; said on the task; once", async () => {
    // The node's team, as an agent's run leaves it: a verified task whose work is kept here.
    const team = new TeamStore(join(home.dir, "team.db"));
    let id: string;
    try {
      team.saveAgent({ id: "noa", name: "Noa", repository: "https://github.com/amiriteorg/shipyard" });
      const work = team.createTask({ room: team.direct("noa").id, assignee: "noa", title: "Parse SI units", goal: "Parse them." }, { words: { of: "you", after: null } });
      team.finish(work.id, "done", null, { verified: true, output: "Units parse, kilo to giga.\n\nReview: PASS", changes: { artifact, files: 3, base: BASE } });
      id = work.id;
    } finally {
      team.close();
    }
    const before = seen.length;
    const shipped = await send(home.adminToken(), "shipTeamTask", { task: id, title: "Parse SI units" });
    expect(shipped.status).toBe(200);
    expect(shipped.body).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/7", pr: 7 });
    expect(seen.slice(before).filter((s) => s.method === "POST" && s.url.endsWith("/pulls"))).toHaveLength(1);
    // In the outbox as the agent's, answered by you: what the CI watcher follows.
    const actions = (await send(home.adminToken(), "actions")).body.actions as ActionView[];
    const filed = actions.find((a) => a.tool === "ship" && a.state === "done" && a.by.endsWith(".noa"));
    // Your tap is your approval, recorded as yours, though the repository is one you gave an agent.
    expect(filed?.self).toBe(false);
    expect(filed?.args).toMatchObject({ owner: "amiriteorg", repo: "shipyard", artifact, title: "Parse SI units", branch: `invincible/parse-si-units-${id.slice(-8)}` });
    expect(String(filed?.args.body)).toStartWith("Units parse, kilo to giga.");
    // Said on the task, and not offered again.
    const task = ((await send(home.adminToken(), "team")).body as TeamSnapshot).tasks.find((t) => t.id === id);
    expect(task?.shipped).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/7", pr: 7, pull: true, by: "you" });
    expect((await send(home.adminToken(), "shipTeamTask", { task: id })).status).toBe(409);
    // Yours alone: an agent may not.
    expect((await send(armToken, "shipTeamTask", { task: id })).status).toBe(403);
  });

  // The lead's word (29 November 2026): a second Ship of the same task is refused by the node itself, not only hidden by
  // the apps. The task keeps a shipped mark (when, by whom, with or without a pull request) of any ship that went, and
  // a ship while one of the same work waits in Needs you is refused too; a refused ship marks nothing.
  /** A verified task of Noa's whose work is kept as `art`: what Ship it ships. */
  const verified = (title: string, art: string): string => {
    const team = new TeamStore(join(home.dir, "team.db"));
    try {
      team.saveAgent({ id: "noa", name: "Noa", repository: "https://github.com/amiriteorg/shipyard" });
      const work = team.createTask({ room: team.direct("noa").id, assignee: "noa", title, goal: `${title}.` }, { words: { of: "you", after: null } });
      team.finish(work.id, "done", null, { verified: true, output: `${title}: done.\n\nReview: PASS`, changes: { artifact: art, files: 1, base: BASE } });
      return work.id;
    } finally {
      team.close();
    }
  };
  const taskOf = async (id: string): Promise<TeamTask> => ((await send(home.adminToken(), "team")).body as TeamSnapshot).tasks.find((t) => t.id === id)!;
  const pulls = () => seen.filter((s) => s.method === "POST" && s.url.endsWith("/pulls")).length;

  test("a ship whose receipt names no pull request is marked all the same; a second, from another device of yours, is refused, and nothing goes twice", async () => {
    const work = verified("Units in the docs", await keep("docs units", [{ path: "docs/units.md" }]));
    ghOptions.prWithoutAddress = true;
    try {
      const before = pulls();
      const first = await send(home.adminToken(), "shipTeamTask", { task: work });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ url: null, pr: null });
      // Marked: when, by you, no pull request named, its branch for its address (an app reads it as one).
      const task = await taskOf(work);
      expect(task.shipped).toMatchObject({ url: `https://github.com/amiriteorg/shipyard/tree/${taskBranch("Units in the docs", work)}`, pr: null, pull: false, by: "you" });
      expect(task.shipped?.at).toBeGreaterThan(0);
      expect(task.shipped?.receipt).toContain(taskBranch("Units in the docs", work));
      // A second, from your phone: refused, saying what went.
      const second = await asPhone("shipTeamTask", { task: work });
      expect(second.status).toBe(409);
      expect(second.body.error).toContain("sent already");
      expect(pulls()).toBe(before + 1);
    } finally {
      ghOptions.prWithoutAddress = false;
    }
  });

  test("so is a second from the same app after the node restarts: the mark is kept with the task", async () => {
    const work = verified("Units after a restart", await keep("restart units", [{ path: "src/restart.ts" }]));
    ghOptions.prWithoutAddress = true;
    try {
      const shipped = await asPhone("shipTeamTask", { task: work });
      expect(shipped.status).toBe(200);
      expect((await taskOf(work)).shipped).toMatchObject({ pull: false, by: "you", device: phone.id });
      await daemon.stop();
      daemon = await start();
      const before = pulls();
      const again = await asPhone("shipTeamTask", { task: work });
      expect(again.status).toBe(409);
      expect(again.body.error).toContain("sent already");
      expect(pulls()).toBe(before);
    } finally {
      ghOptions.prWithoutAddress = false;
    }
  });

  test("a receipt that names its pull request's number alone: what you're told and the mark name the same pull request", async () => {
    const work = verified("Units by number", await keep("numbered units", [{ path: "src/numbered.ts" }]));
    ghOptions.prNumberOnly = true;
    try {
      const shipped = await send(home.adminToken(), "shipTeamTask", { task: work });
      expect(shipped.status).toBe(200);
      expect(shipped.body).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/9", pr: 9 });
      expect((await taskOf(work)).shipped).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/9", pr: 9, pull: true });
    } finally {
      ghOptions.prNumberOnly = false;
    }
  });

  test("a ship while one of the same work waits in Needs you is refused; approved, that one marks the task as it goes", async () => {
    const work = verified("Units that wait", await keep("waiting units", [{ path: "src/waiting.ts" }]));
    const art = (await taskOf(work)).changes!.artifact;
    const asked = await send(armToken, "callConnector", { connector: "github", tool: "ship", args: { ...ARGS, artifact: art, branch: taskBranch("Units that wait", work) }, why: "its gates passed" });
    expect(asked.body).toMatchObject({ status: "asked" });
    const before = pulls();
    const mine = await send(home.adminToken(), "shipTeamTask", { task: work });
    expect(mine.status).toBe(409);
    expect(mine.body.error).toContain(asked.body.action);
    expect(pulls()).toBe(before);
    // Approved in Needs you: it goes once, and the task is marked as it went.
    expect((await send(home.adminToken(), "decideAction", { id: asked.body.action, approve: true })).status).toBe(200);
    expect(pulls()).toBe(before + 1);
    expect((await taskOf(work)).shipped).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/7", pr: 7, pull: true });
    expect((await send(home.adminToken(), "shipTeamTask", { task: work })).status).toBe(409);
  });

  test("a ship whose answer was lost: your tap says it may have been shipped, a second tap shows that again and sends nothing until your yes in Needs you", async () => {
    const work = verified("Units that were lost", await keep("lost units", [{ path: "src/lost.ts" }]));
    lose = "/git/refs";
    try {
      const first = await send(home.adminToken(), "shipTeamTask", { task: work });
      expect([first.status, first.body.error]).toEqual([502, expect.stringMatching(/^it may have been shipped: outcome unknown: the connection was lost before an answer came \(POST \/repos\/amiriteorg\/shipyard\/git\/refs\).*Look on GitHub before you ship it again$/)]);
    } finally {
      lose = null;
    }
    const lostOne = ((await send(home.adminToken(), "actions")).body.actions as ActionView[]).find((a) => a.outcome === "unknown")!;
    const before = [pulls(), seen.length];
    for (const tap of [() => send(home.adminToken(), "shipTeamTask", { task: work, title: "Another title for it" }), () => asPhone("shipTeamTask", { task: work })]) {
      const again = await tap();
      expect(again.status).toBe(409);
      expect(again.body.error).toMatch(/^it may have been shipped already\. The same call was sent at .* UTC and nobody knows what came of it \(a_[^)]+\): look before you approve it\. Look on GitHub: it goes again once you approve it in Needs you \(action a_[^)]+\)$|^a ship of it waits for your word in Needs you already/);
    }
    expect([pulls(), seen.length]).toEqual(before);
    const waiting = ((await send(home.adminToken(), "actions")).body.actions as ActionView[]).filter((a) => a.state === "waiting" && a.tool === "ship" && a.args.title === "Another title for it");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.why).toContain(`(${lostOne.id})`);
    expect((await taskOf(work)).shipped ?? null).toBeNull();
    // Declined: your next tap shows it again (a no says nothing of what became of the first). Approved there, it goes.
    expect((await send(home.adminToken(), "decideAction", { id: waiting[0]!.id, approve: false })).status).toBe(200);
    const last = await send(home.adminToken(), "shipTeamTask", { task: work, title: "Another title for it" });
    expect([last.status, last.body.error]).toEqual([409, expect.stringMatching(/^it may have been shipped already\./)]);
    expect(pulls()).toBe(before[0]!);
    const asked = ((await send(home.adminToken(), "actions")).body.actions as ActionView[]).find((a) => a.state === "waiting" && a.tool === "ship" && a.args.title === "Another title for it")!;
    expect((await send(home.adminToken(), "decideAction", { id: asked.id, approve: true })).status).toBe(200);
    expect(pulls()).toBe(before[0]! + 1);
    expect((await taskOf(work)).shipped).toMatchObject({ pr: 7, by: "you" });
  });

  test("a ship whose files never came to be on a branch isn't one that may have been shipped: its tap says so, and the next ships it", async () => {
    const work = verified("Units half sent", await keep("half units", [{ path: "src/half.ts" }]));
    for (const path of ["/git/blobs", "/git/trees", "/git/commits"]) {
      lose = path;
      try {
        const tap = await send(home.adminToken(), "shipTeamTask", { task: work });
        expect([path, tap.status, tap.body.error]).toEqual([path, 502, expect.stringMatching(/^not shipped: 500 nothing more was shipped: the connection was lost before an answer came/)]);
      } finally {
        lose = null;
      }
    }
    expect((await send(home.adminToken(), "shipTeamTask", { task: work })).body.pr).toBe(7);
  });

  // The lead's word, 29 November 2026: from any path, a second ship of the same task gets the same 409 while one is in
  // flight. An agent's own call, its own to approve, reads GitHub before it is filed: your tap then is refused.
  test("an agent's own ship of a task, while its approval reads GitHub, refuses your tap; once it went, so is its own second", async () => {
    const work = verified("Units in flight", await keep("flight units", [{ path: "src/flight.ts" }]));
    const args = { ...ARGS, artifact: (await taskOf(work)).changes!.artifact, branch: taskBranch("Units in flight", work) };
    const noa = { kind: "agent" as const, by: "team.0123456789.noa" };
    const before = pulls();
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    hold = { path: "/repos/amiriteorg/shipyard/git/ref/heads/main", reached, released: new Promise<void>((resolve) => (release = resolve)) };
    const own = daemon.connectors.call({ connector: "github", tool: "ship", args, why: "its gates and its reviewer passed" }, noa);
    try {
      await reading;
      hold = null;
      const tap = await send(home.adminToken(), "shipTeamTask", { task: work });
      expect(tap.status).toBe(409);
      expect(tap.body.error).toContain("a ship of it is being sent already");
    } finally {
      hold = null;
      release();
    }
    expect(await own).toMatchObject({ status: "done", own: expect.any(String) });
    expect(pulls()).toBe(before + 1);
    expect((await taskOf(work)).shipped).toMatchObject({ pull: true, by: "primary" });
    // Its second, by its own call: refused as yours is, saying what went; nothing more is sent.
    await expect(daemon.connectors.call({ connector: "github", tool: "ship", args, why: "again" }, noa)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("it was sent already") });
    expect(pulls()).toBe(before + 1);
  });

  test("an agent's own ship of a task while a ship of it waits for your word in Needs you is refused, though it is its own to approve", async () => {
    const work = verified("Units that wait twice", await keep("twice units", [{ path: "src/twice.ts" }]));
    const args = { ...ARGS, artifact: (await taskOf(work)).changes!.artifact, branch: taskBranch("Units that wait twice", work) };
    const asked = await send(armToken, "callConnector", { connector: "github", tool: "ship", args, why: "its gates passed" });
    expect(asked.body).toMatchObject({ status: "asked" });
    const before = pulls();
    const own = daemon.connectors.call({ connector: "github", tool: "ship", args, why: "its gates and its reviewer passed" }, { kind: "agent", by: "team.0123456789.noa" });
    await expect(own).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`waits for your word in Needs you already (action ${asked.body.action})`) });
    expect(pulls()).toBe(before);
  });

  test("a mark kept before 29 November 2026 (its address and number alone) is read as it was kept, and a ship is refused by it", async () => {
    const work = verified("Units shipped long ago", await keep("old units", [{ path: "src/old.ts" }]));
    const team = new TeamStore(join(home.dir, "team.db"));
    try {
      team.markShipped(work, { url: "https://github.com/amiriteorg/shipyard/pull/3", pr: 3 });
    } finally {
      team.close();
    }
    expect((await taskOf(work)).shipped).toEqual({ url: "https://github.com/amiriteorg/shipyard/pull/3", pr: 3 });
    const again = await send(home.adminToken(), "shipTeamTask", { task: work });
    expect(again.status).toBe(409);
    expect(again.body.error).toContain("https://github.com/amiriteorg/shipyard/pull/3");
  });

  test("your tap while another approval is being sent waits for its own ship to be sent, and answers with it: never \"not sent yet\" for one that goes out after", async () => {
    // An agent's other ship, approved by you and being sent: GitHub holds it at its branch's check until this test lets it go.
    let reached!: () => void;
    const underWay = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    hold = { path: "/repos/amiriteorg/shipyard/git/ref/heads/invincible/held", reached, released: new Promise<void>((resolve) => (release = resolve)) };
    try {
      const other = await send(armToken, "callConnector", { connector: "github", tool: "ship", args: { ...ARGS, artifact, branch: "invincible/held" }, why: "40 tests pass" });
      expect(other.body).toMatchObject({ status: "asked" });
      expect((await send(home.adminToken(), "decideAction", { id: other.body.action, approve: true })).status).toBe(200);
      await underWay;
      // Your tap, on an agent's verified work, while that send is under way.
      const team = new TeamStore(join(home.dir, "team.db"));
      let id: string;
      try {
        const work = team.createTask({ room: team.direct("noa").id, assignee: "noa", title: "Parse SI prefixes", goal: "Parse them." }, { words: { of: "you", after: null } });
        team.finish(work.id, "done", null, { verified: true, output: "Prefixes parse, milli to tera.\n\nReview: PASS", changes: { artifact, files: 3, base: BASE } });
        id = work.id;
      } finally {
        team.close();
      }
      const before = seen.length;
      const tapped = send(home.adminToken(), "shipTeamTask", { task: id, title: "Parse SI prefixes" });
      // Its ship is filed and approved, and waits behind the send under way; then that one goes on.
      const actions = async () => (await send(home.adminToken(), "actions")).body.actions as ActionView[];
      const yours = async () => (await actions()).find((a) => a.tool === "ship" && a.args.title === "Parse SI prefixes");
      for (const end = Date.now() + 10_000; (await yours())?.state !== "approved"; await Bun.sleep(5)) {
        if (Date.now() > end) throw new Error("your tap's ship was never filed and approved");
      }
      release();
      const shipped = await tapped;
      expect(shipped.status).toBe(200);
      expect(shipped.body).toMatchObject({ url: "https://github.com/amiriteorg/shipyard/pull/7", pr: 7 });
      expect((await yours())?.state).toBe("done");
      expect((await actions()).find((a) => a.id === other.body.action)?.state).toBe("done");
      // Each was sent once: the other's pull request, then yours.
      expect(seen.slice(before).filter((s) => s.method === "POST" && s.url.endsWith("/pulls"))).toHaveLength(2);
    } finally {
      hold = null;
      release();
    }
  });

  test("a fix onto its pull request's branch goes through the same gate: it waits for you; approved, the branch moves forward once and no new pull request opens", async () => {
    const fix = { owner: "amiriteorg", repo: "shipyard", artifact, branch: "invincible/fixing", title: "Fix the failing checks" };
    const asked = await send(armToken, "callConnector", { connector: "github", tool: "ship.update", args: fix, why: "its checks failed" });
    expect(asked.body).toMatchObject({ status: "asked", class: "outward", target: "PATCH /repos/amiriteorg/shipyard/git/refs/heads/invincible%2Ffixing (ship.update)" });
    const before = seen.length;
    expect((await send(home.adminToken(), "decideAction", { id: asked.body.action, approve: true })).status).toBe(200);
    const action = ((await send(home.adminToken(), "actions")).body.actions as ActionView[]).find((a) => a.id === asked.body.action)!;
    expect(action.state).toBe("done");
    expect(action.receipt).toBe(`200 3 files pushed onto invincible/fixing, commit ${"c".repeat(40)}: pull request #7 updated, https://github.com/amiriteorg/shipyard/pull/7`);
    const sent = seen.slice(before);
    expect(sent.filter((s) => s.method === "PATCH").map((s) => s.url)).toEqual(["https://api.github.com/repos/amiriteorg/shipyard/git/refs/heads/invincible/fixing"]);
    expect(sent.some((s) => s.method === "POST" && (s.url.endsWith("/pulls") || s.url.endsWith("/git/refs")))).toBe(false);
    expect(sent.every((s) => s.url.startsWith("https://api.github.com/") && s.auth === `Bearer ${TOKEN}`)).toBe(true);
    // Never onto a branch that isn't the primary's own.
    const main = await send(armToken, "callConnector", { connector: "github", tool: "ship.update", args: { ...fix, branch: "main" } });
    expect(main.status).toBe(400);
    expect(main.body.error).toMatch(/branch doesn't match/);
  });

  // Your word, 23 November 2026: it approves its own decisions and its agents'; what is monetary, legal or destructive
  // still asks you (policy.ts ownApproval).
  test("its agents' work in the repository you gave them is its to approve: sent at once, and said to be its", async () => {
    const team = new TeamStore(join(home.dir, "team.db"));
    try {
      team.saveAgent({ id: "liv", name: "Liv", repository: "https://github.com/amiriteorg/shipyard" });
    } finally {
      team.close();
    }
    const agent = { kind: "agent" as const, by: "team.0123456789.liv" };
    const actions = async () => (await send(home.adminToken(), "actions")).body.actions as ActionView[];
    const why = "a pull request of the work on a new branch invincible/its-own, built on main as it stands, in amiriteorg/shipyard, a repository you gave an agent";
    let before = seen.length;
    const shipped = await daemon.connectors.call({ connector: "github", tool: "ship", args: { ...ARGS, artifact, branch: "invincible/its-own" }, why: "its gates and its reviewer passed" }, agent);
    expect(shipped.status).toBe("done");
    expect(shipped.status === "done" && shipped.own).toBe(why);
    expect(seen.slice(before).filter((s) => s.method === "POST" && s.url.endsWith("/pulls"))).toHaveLength(1);
    // Where main stands was asked of GitHub just before, with the key: the shipment is built on it.
    expect(seen.slice(before, before + 2).map((s) => `${s.method} ${s.url}`)).toEqual(["GET https://api.github.com/repos/amiriteorg/shipyard", "GET https://api.github.com/repos/amiriteorg/shipyard/git/ref/heads/main"]);
    const filed = (await actions()).find((a) => a.id === (shipped.status === "done" ? shipped.action : ""))!;
    expect([filed.state, filed.self, filed.note]).toEqual(["done", true, `Your agent approved it itself: ${why}`]);
    // A fix pushed onto a branch it shipped (invincible/fixing, by your approval, earlier), from the commit it last pushed
    // there, likewise: a verified fix task's kept work for that branch, as ci-back gives it (the review of 27 November, N1).
    const fixed = await keep("fix", [{ path: "src/units.ts" }], "c".repeat(40));
    const fixing = new TeamStore(join(home.dir, "team.db"));
    try {
      const work = fixing.createTask({ room: fixing.direct("liv").id, assignee: "liv", title: "Fix the failing checks", goal: "Make them pass." }, { words: { of: "primary", after: null }, fix: { connector: "github", owner: "amiriteorg", repo: "shipyard", branch: "invincible/fixing", pr: 7, head: "c".repeat(40) } });
      fixing.finish(work.id, "done", null, { verified: true, output: "They pass.\n\nReview: PASS", changes: { artifact: fixed, files: 1, base: "c".repeat(40) } });
    } finally {
      fixing.close();
    }
    before = seen.length;
    const pushed = await daemon.connectors.call({ connector: "github", tool: "ship.update", args: { owner: "amiriteorg", repo: "shipyard", artifact: fixed, branch: "invincible/fixing", title: "Fix the failing checks" }, why: "its checks failed" }, agent);
    expect(pushed.status === "done" && pushed.own).toBe("a fix pushed onto invincible/fixing, a branch it shipped, from where it last pushed it, in amiriteorg/shipyard, a repository you gave an agent");
    expect(seen.slice(before).filter((s) => s.method === "PATCH")).toHaveLength(1);
    // A fix that began on another commit than the one it last pushed there waits for you; and so does kept work that is no
    // verified fix task's for that branch, whatever it is built on (N1).
    expect((await daemon.connectors.call({ connector: "github", tool: "ship.update", args: { owner: "amiriteorg", repo: "shipyard", artifact, branch: "invincible/fixing", title: "Fix" } }, agent)).status).toBe("asked");
    const unproven = await keep("unproven fix", [{ path: "src/units.ts" }], "c".repeat(40));
    expect((await daemon.connectors.call({ connector: "github", tool: "ship.update", args: { owner: "amiriteorg", repo: "shipyard", artifact: unproven, branch: "invincible/fixing", title: "Speed it up" } }, agent)).status).toBe("asked");
    // Its own tools in chat: a pull request from the branch it shipped, into main.
    const opened = await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "invincible/its-own", base: "main", title: "Parse SI units" } }, { kind: "agent", by: "arm:primary" });
    expect(opened.status === "done" && opened.own).toBe("a pull request from invincible/its-own, a branch it shipped, into main, in amiriteorg/shipyard, a repository you gave an agent");
    // Its agent's own call, from its VM (arm:team.…: a name no token you mint can take, and none older authenticates as):
    // the same rule, its to approve from a branch it shipped; from one it didn't, it waits for you.
    before = seen.length;
    const agents = await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "invincible/its-own", base: "main", title: "Units in the docs" } }, { kind: "agent", by: "arm:team.0123456789.liv" });
    expect(agents.status === "done" && agents.own).toStartWith("a pull request from invincible/its-own, a branch it shipped");
    expect(seen.slice(before).filter((s) => s.method === "POST" && s.url.endsWith("/pulls"))).toHaveLength(1);
    expect((await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "invincible/liv-own", base: "main", title: "Units in the docs" } }, { kind: "agent", by: "arm:team.0123456789.liv" })).status).toBe("asked");
  });

  // Your word, 27 November 2026, as the review of 27 November drew it: in a private repository of yours its own threads
  // are its to speak in; anyone else's thread, an organization's place, and its agents' and loops' calls are yours.
  test("in a private repository of yours the primary itself speaks on its own threads: GitHub is asked first whose the key is, the repository and the thread; anyone else's thread, an organization's repository and its agents' calls wait for you", async () => {
    const before = seen.length;
    const primary = { kind: "agent" as const, by: "arm:primary" };
    const issue = await daemon.connectors.call({ connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: "Units in the docs" } }, primary);
    expect(issue.status === "done" && issue.own).toBe("an issue in lin-example/notes, a private repository of yours");
    const comment = await daemon.connectors.call({ connector: "github", tool: "issue.comment", args: { owner: "lin-example", repo: "notes", number: 4, body: "Done in #5." } }, primary);
    expect(comment.status === "done" && comment.own).toBe("a comment on its own thread #4 in lin-example/notes, a private repository of yours");
    const filed = ((await send(home.adminToken(), "actions")).body.actions as ActionView[]).find((a) => a.id === (issue.status === "done" ? issue.action : ""))!;
    expect([filed.state, filed.self, filed.note]).toEqual(["done", true, "Your agent approved it itself: an issue in lin-example/notes, a private repository of yours"]);
    // Asked of GitHub, with the key, before each was filed; then what it sent.
    expect(seen.slice(before).map((s) => `${s.method} ${s.url} ${s.auth === `Bearer ${TOKEN}`}`)).toEqual([
      "GET https://api.github.com/user true",
      "GET https://api.github.com/repos/lin-example/notes true",
      // Whether its workflows run on issues, or on comments (none here): its words would drive them. Read once, for
      // the issue, and kept for the comment (the re-review of 27 November, A3).
      "GET https://api.github.com/repos/lin-example/notes/contents/.github/workflows?ref=main true",
      "POST https://api.github.com/repos/lin-example/notes/issues true",
      "GET https://api.github.com/repos/lin-example/notes true",
      "GET https://api.github.com/repos/lin-example/notes/issues/4 true",
      "POST https://api.github.com/repos/lin-example/notes/issues/4/comments true",
    ]);
    // Someone else's thread, an organization's repository, its agents' own calls from their VMs: they wait, nothing is sent.
    const after = seen.length;
    expect((await daemon.connectors.call({ connector: "github", tool: "issue.comment", args: { owner: "lin-example", repo: "notes", number: 5, body: "Thanks." } }, primary)).status).toBe("asked");
    expect((await daemon.connectors.call({ connector: "github", tool: "issue.create", args: { owner: "amiriteorg", repo: "docs", title: "Units" } }, primary)).status).toBe("asked");
    expect((await daemon.connectors.call({ connector: "github", tool: "issue.comment", args: { owner: "lin-example", repo: "notes", number: 4, body: "Me too." } }, { kind: "agent", by: "arm:team.0123456789.liv" })).status).toBe("asked");
    // A tool you run with a token of its own isn't its anywhere.
    expect((await daemon.connectors.call({ connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: "Units" } }, { kind: "agent", by: "arm:coder" })).status).toBe("asked");
    expect(seen.slice(after).filter((s) => s.method !== "GET")).toEqual([]);
  });

  test("a shipment that changes what the repository's CI runs, or isn't built on your default branch's head, waits for you, in a repository you gave an agent too: it would run with the repository's secrets", async () => {
    // (The repository is one you gave an agent: its work that changes no CI, on main as it stands, is its own to ship there.)
    const team = new TeamStore(join(home.dir, "team.db"));
    try {
      team.saveAgent({ id: "liv", name: "Liv", repository: "https://github.com/amiriteorg/shipyard" });
    } finally {
      team.close();
    }
    const liv = { kind: "agent" as const, by: "team.0123456789.liv" };
    const clean = await daemon.connectors.call({ connector: "github", tool: "ship", args: { ...ARGS, artifact, branch: "invincible/no-ci" }, why: "its gates and its reviewer passed" }, liv);
    expect(clean.status).toBe("done");
    const yours = {
      // A workflow, added or changed.
      "invincible/with-ci": await keep("units-ci", [{ path: "src/units.ts" }, { path: ".github/workflows/ci.yml" }]),
      // The workflows' folder itself, deleted (everything in it goes).
      "invincible/no-workflows": await keep("units-no-ci", [{ path: "src/units.ts" }, { path: ".github/workflows", deleted: true }]),
      // A local action at the root (uses: ./), which a workflow runs with the inputs it passes, secrets too.
      "invincible/action": await keep("units-action", [{ path: "action.yml" }]),
      // Built on a contributor's pull request's head (GitHub keeps it as refs/pull/7/head): the branch would carry their
      // workflows, though the shipment lists one source file.
      "invincible/on-theirs": await keep("units-theirs", [{ path: "src/units.ts" }], "7".repeat(40)),
    };
    const before = seen.length;
    for (const [branch, work] of Object.entries(yours)) {
      const shipped = await daemon.connectors.call({ connector: "github", tool: "ship", args: { ...ARGS, artifact: work, branch }, why: "its gates and its reviewer passed" }, liv);
      expect([branch, shipped.status]).toEqual([branch, "asked"]);
    }
    // Nothing went out: GitHub was asked only where main stands, for the one built elsewhere.
    expect(seen.slice(before).filter((s) => s.method !== "GET")).toEqual([]);
    expect(seen.slice(before).map((s) => s.url)).toEqual(["https://api.github.com/repos/amiriteorg/shipyard", "https://api.github.com/repos/amiriteorg/shipyard/git/ref/heads/main"]);
  });

  test("what isn't its still waits for you: another repository, a tool you run with a token of its own, your own tap", async () => {
    const before = seen.length;
    const elsewhere = await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "oven-sh", repo: "bun", head: "invincible/x", base: "main", title: "A fix" } }, { kind: "agent", by: "arm:primary" });
    expect(elsewhere.status).toBe("asked");
    const tool = await send(armToken, "callConnector", { connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "invincible/x", base: "main", title: "A fix" } });
    expect(tool.body.status).toBe("asked");
    const tapped = await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "invincible/y", base: "main", title: "Another" } }, { kind: "agent", by: "team.0123456789.liv", yours: true });
    expect(tapped.status).toBe("asked");
    // Its agents' own calls past the rule wait for you too: another repository, a branch that isn't its.
    const own = { kind: "agent" as const, by: "arm:team.0123456789.liv" };
    expect((await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "oven-sh", repo: "bun", head: "invincible/x", base: "main", title: "A fix" } }, own)).status).toBe("asked");
    expect((await daemon.connectors.call({ connector: "github", tool: "pr.create", args: { owner: "amiriteorg", repo: "shipyard", head: "feat/x", base: "main", title: "A fix" } }, own)).status).toBe("asked");
    expect(seen.length).toBe(before);
  });
});
