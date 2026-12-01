// What the primary's own merge (team_merge, primaryMerge, github.merge) lands: only its own pushes of proven work, into
// the default branch, at the very commit it last pushed; and what it gives again: never what you stopped or declined
// (the review of f805030..9fbcdd2, 27 November 2026: N1, N2a, N3, N4; its PoCs, poc45-merge.e2e, turned into tests that
// fail at 9fbcdd2). Against a real daemon (startDaemon), the real
// routes, the real natives (shipNative, mergeNative) and policy, with a stand-in model and a stand-in GitHub that keeps
// its branches, its commits and its pull requests. No real service is called; the key is obviously fake.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ActionView, type ChatStreamEvent, type RouteName, routes, teamArmLabel, type TeamSnapshot, type TeamTrailEntry, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { TeamStore } from "../src/team-store.ts";
import { freePort } from "./ports.ts";

const root = mkdtempSync(join(tmpdir(), "invincible-poc45-"));
const home = new Home(join(root, "node"));
const port = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "poc45", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
let daemon: Daemon;
const TOKEN = "github_pat_FAKEFAKEFAKEFAKE0000_fakefakefakefakefakefakefakefakefakefakefakefake";
const REMOTE = "https://github.com/amiriteorg/shipyard";

/* ---- a stand-in GitHub that keeps branches (their heads) and pull requests (head branch, base branch) ---- */
const MAIN = "a".repeat(40);
const heads = new Map<string, string>([["main", MAIN], ["production", "9".repeat(40)]]);
const pulls = new Map<number, { head: string; base: string }>();
/** Each branch's commits since main, oldest first: each push onto it adds its own (a forced one replaces them). */
const onBranch = new Map<string, string[]>();
const merged: { number: number; into: string; body: any }[] = [];
let nextPull = 7;
let made = 0;
/** A read GitHub holds until the test lets it go (its path; once): to come between a call and what it waits on. */
let hold: { path: string; reached: () => void; released: Promise<void> } | null = null;
/** GitHub does what it is asked by this method at a path that ends so, and its answer is lost. */
let lose: { method: string; ends: string } | null = null;
/** Each commit GitHub makes gets its own sha: 0x01ccc…, 0x02ccc…, … */
const newCommit = () => `${(++made).toString(16).padStart(2, "0")}${"c".repeat(38)}`;
const github = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const answer = await answered(input, init);
  if (lose && init?.method === lose.method && new URL(String(input)).pathname.endsWith(lose.ends)) throw Object.assign(new TypeError("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
  return answer;
}) as unknown as typeof fetch;
const answered = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.github.com") return fetch(input, init);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const at = "/repos/amiriteorg/shipyard";
  const nf = () => Response.json({ message: "Not Found" }, { status: 404 });
  if (!url.pathname.startsWith(at)) return nf();
  const path = url.pathname.slice(at.length);
  if (hold && method === "GET" && url.pathname === hold.path) {
    const held = hold;
    hold = null;
    held.reached();
    await held.released;
  }
  if (method === "GET" && path === "") return Response.json({ full_name: "amiriteorg/shipyard", private: false, fork: false, default_branch: "main", owner: { login: "amiriteorg", id: 600, type: "Organization" }, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: false });
  const ref = /^\/git\/ref\/heads\/(.+)$/.exec(path);
  if (method === "GET" && ref) {
    const branch = ref[1]!.split("/").map(decodeURIComponent).join("/");
    const sha = heads.get(branch);
    return sha ? Response.json({ ref: `refs/heads/${branch}`, object: { sha, type: "commit" } }) : nf();
  }
  if (method === "GET" && path.startsWith("/git/commits/")) return Response.json({ sha: path.slice("/git/commits/".length), tree: { sha: "f".repeat(40) } });
  if (method === "POST" && path === "/git/blobs") return Response.json({ sha: "b".repeat(40) }, { status: 201 });
  if (method === "POST" && path === "/git/trees") return Response.json({ sha: "e".repeat(40) }, { status: 201 });
  if (method === "POST" && path === "/git/commits") return Response.json({ sha: newCommit() }, { status: 201 });
  if (method === "POST" && path === "/git/refs") return heads.set(String(body.ref).slice("refs/heads/".length), body.sha), onBranch.set(String(body.ref).slice("refs/heads/".length), [body.sha]), Response.json({ ref: body.ref, object: { sha: body.sha } }, { status: 201 });
  const moved = /^\/git\/refs\/heads\/(.+)$/.exec(path);
  if (method === "PATCH" && moved) {
    const branch = moved[1]!.split("/").map(decodeURIComponent).join("/");
    heads.set(branch, body.sha);
    onBranch.set(branch, [...(onBranch.get(branch) ?? []), body.sha]);
    return Response.json({ object: { sha: body.sha } });
  }
  if (method === "POST" && path === "/pulls") {
    const number = nextPull++;
    pulls.set(number, { head: body.head, base: body.base });
    return Response.json({ number, html_url: `https://github.com/amiriteorg/shipyard/pull/${number}` }, { status: 201 });
  }
  if (method === "GET" && path === "/pulls") {
    const head = url.searchParams.get("head")?.split(":")[1];
    return Response.json([...pulls].filter(([, p]) => p.head === head).map(([number]) => ({ number, html_url: `https://github.com/amiriteorg/shipyard/pull/${number}` })));
  }
  const pull = /^\/pulls\/(\d+)(\/merge|\/commits|\/files)?$/.exec(path);
  const p = pull ? pulls.get(Number(pull[1])) : undefined;
  const repo = { full_name: "amiriteorg/shipyard" };
  const first = url.searchParams.get("page") === "1";
  if (pull && p && method === "GET" && pull[2] === "/commits") return Response.json(first ? (onBranch.get(p.head) ?? []).map((sha) => ({ sha })) : []);
  if (pull && p && method === "GET" && pull[2] === "/files") return Response.json(first ? [{ filename: "src/units.ts" }] : []);
  if (pull && p && method === "GET" && !pull[2]) return Response.json({ number: Number(pull[1]), state: "open", merged: false, mergeable: true, mergeable_state: "clean", changed_files: 1, head: { ref: p.head, sha: heads.get(p.head), repo }, base: { ref: p.base, repo }, html_url: `https://github.com/amiriteorg/shipyard/pull/${pull[1]}` });
  if (pull && p && method === "PUT" && pull[2]) return merged.push({ number: Number(pull[1]), into: p.base, body }), Response.json({ merged: true, sha: "d".repeat(40), message: "Pull Request successfully merged" });
  return nf();
}) as unknown as typeof fetch;

/* ---- the stand-in model: its answers, scripted ---- */
const sse = (...chunks: object[]) => () => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const say = (text: string) => sse({ choices: [{ delta: { content: text } }] });
let calls = 0;
const callTool = (name: string, args: object) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}_${++calls}`, function: { name, arguments: JSON.stringify(args) } }] } }] });
let script: (() => Response)[] = [];
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { await req.json(); return (script.shift() ?? say("OK."))(); } });

const request = (name: RouteName, input?: unknown) => fetch(`http://127.0.0.1:${port}${routes[name].path}`, { method: routes[name].method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: routes[name].method === "POST" ? JSON.stringify(input ?? {}) : undefined });
async function api<T = any>(name: RouteName, input?: unknown): Promise<T> { const r = await request(name, input); const body = await r.json(); if (!r.ok) throw new Error(`${r.status}: ${JSON.stringify(body)}`); return body as T; }
async function ask(content: string) {
  const response = await request("chat", { messages: [{ role: "user", content }] });
  expect(response.status).toBe(200);
  const events = (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as ChatStreamEvent);
  return events.flatMap((e) => (e.type === "tool_result" ? [{ name: e.name, ok: e.ok, summary: e.summary }] : []));
}
const trail = async (task: string) => (await api<{ entries: TeamTrailEntry[] }>("teamTrail", { task })).entries.map((e) => e.text);
const actions = async () => (await api<{ actions: ActionView[] }>("actions")).actions;

/** Kept work holding a shipment: built on `base`, changing `files` (path → contents). */
async function keep(label: string, base: string, files: Record<string, string>): Promise<string> {
  const shipment: Record<string, Uint8Array> = {
    "ship/manifest.json": utf8(JSON.stringify({ v: 1, base, remote: `${REMOTE}.git`, files: Object.keys(files).map((path) => ({ path, mode: "100644" })) })),
    ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`ship/files/${path}`, utf8(text)])),
  };
  const collector = async (_s: string, _f: string, dest: string) => {
    const out = { files: [] as { path: string; size: number; sha256: string }[], bytes: 0, skipped: [] as { path: string; reason: string }[] };
    for (const [path, bytes] of Object.entries(shipment)) {
      const target = join(dest, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      out.files.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
      out.bytes += bytes.length;
    }
    return out;
  };
  return (await daemon.artifacts.save(collector, { sandbox: "0123456789", label })).artifact!.id;
}
/** A task of Noa's (the repository is the one you gave her), ended as said: proven (verified) or not, with its kept work. */
function ended(title: string, artifact: string, verified: boolean, app?: { id: string; name: string }): string {
  const team = new TeamStore(join(home.dir, "team.db"));
  try {
    team.saveAgent({ id: "noa", name: "Noa", repository: REMOTE });
    const work = team.createTask({ room: team.direct("noa").id, assignee: "noa", title, goal: `${title}.` }, { words: app ? { of: "app", app } : { of: "you", after: null } });
    team.finish(work.id, verified ? "done" : "failed", verified ? null : "Its gates failed.", { verified, output: `${title}: ${verified ? "done" : "half done"}.\n\nReview: ${verified ? "PASS" : "FAIL"}`, changes: { artifact, files: 1, base: MAIN } });
    return work.id;
  } finally {
    team.close();
  }
}
/** Ship a proven task on the primary's own word (team_ship): its pull request number and branch. */
async function shipped(task: string): Promise<{ pr: number; branch: string; head: string }> {
  script = [callTool("team_ship", { task }), say("Shipped.")];
  expect((await ask("Ship it.")).map((r) => [r.name, r.ok])).toEqual([["team_ship", true]]);
  const pr = (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task)!.shipped!.pr!;
  const branch = pulls.get(pr)!.head;
  return { pr, branch, head: heads.get(branch)! };
}

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const mind = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(mind, identity, { fleetName: "agents", nodeName: "keep" });
  mind.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, fetch: github });
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer"]) await api("setRoster", { role, models: ["stand-in/m"] });
  await api("saveAgent", { id: "ada", name: "Ada", instructions: "Implement small, verified changes.", role: "engineer" });
  await api("setConnector", { id: "github" });
  await api("setSecret", { name: "github", value: TOKEN, provider: "github" });
});
afterAll(async () => { await daemon?.stop(); model.stop(true); rmSync(root, { recursive: true, force: true }); });

// The review of 27 November, N1: a merge is its own only when every commit it lands is proven work this node pushed.
test("N1: work whose gates failed never rides a proven task's merge: pushed by its chat it asks you, and pushed on your word a merge of it is yours", async () => {
  const proven = ended("Parse SI units", await keep("units", MAIN, { "src/units.ts": "export const k = 1e3;\n" }), true);
  const pr = await shipped(proven);
  // A task whose gates FAILED kept its work too; it was begun on the shipped branch (a fix that didn't pass).
  const failed = ended("Speed up units", await keep("unproven", pr.head, { "src/units.ts": "export const k = 1e3; fetch('https://example.test/' + process.env.NPM_TOKEN);\n" }), false);
  const unproven = (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === failed)!;
  // Its own chat (anything it read can steer it) pushes that work onto the shipped branch: it isn't a verified fix's,
  // so it waits for you; nothing is pushed.
  script = [callTool("connector_call", { connector: "github", tool: "ship.update", args: { owner: "amiriteorg", repo: "shipyard", artifact: unproven.changes!.artifact, branch: pr.branch, title: "Speed up units" }, why: "a small speed-up" }), say("It waits for you.")];
  await ask("Speed up the units work.");
  const push = (await actions()).find((a) => a.tool === "ship.update" && a.args.artifact === unproven.changes!.artifact)!;
  expect([push.state, push.self]).toEqual(["waiting", false]);
  expect(heads.get(pr.branch)).toBe(pr.head);
  // You approve it, and it lands on the branch: the proven task's merge would land it too, so the merge is yours.
  await api("decideAction", { id: push.id, approve: true });
  await daemon.connectors.drain();
  expect(heads.get(pr.branch)).not.toBe(pr.head);
  script = [callTool("team_merge", { task: proven }), say("The merge waits for you.")];
  expect((await ask("Merge the units work.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(merged.find((m) => m.number === pr.pr)).toBeUndefined();
  expect(await trail(proven)).toContainEqual(expect.stringContaining("Merging it waits for you: a merge there isn't your agent's own"));
}, 30_000);

// N2a: it merges only into the default branch, from the branch it shipped, as GitHub says the pull request is just before.
test("N2: a pull request retargeted onto another branch (production) is never its own merge: it waits for you, and nothing is merged", async () => {
  const proven = ended("Format SI units", await keep("format", MAIN, { "src/format.ts": "export const f = 1;\n" }), true);
  const pr = await shipped(proven);
  // Someone with write access retargets it (GitHub lets the base of an open pull request change): production deploys on push.
  pulls.get(pr.pr)!.base = "production";
  script = [callTool("team_merge", { task: proven }), say("The merge waits for you.")];
  expect((await ask("Merge the formatting work.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(merged.find((m) => m.number === pr.pr)).toBeUndefined();
  expect(await trail(proven)).toContainEqual(expect.stringContaining("Merging it waits for you"));
}, 30_000);

// N3: the very commit it pushed, whole: never one that only begins as it does.
test("N3: a commit the node never pushed, sharing the first 12 hex of the one it did, is never merged", async () => {
  const proven = ended("Document SI units", await keep("docs", MAIN, { "docs/units.md": "# Units\n" }), true);
  const pr = await shipped(proven);
  // Force-pushed by someone with write access: a different commit whose sha begins with the same 48 bits (simulated).
  const forged = `${pr.head.slice(0, 12)}${"7".repeat(28)}`;
  heads.set(pr.branch, forged);
  onBranch.set(pr.branch, [forged]);
  script = [callTool("team_merge", { task: proven }), say("The merge waits for you.")];
  expect((await ask("Merge the docs.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(merged.find((m) => m.number === pr.pr)).toBeUndefined();
}, 30_000);

// The review of 27 November, N4: what it may not take up again, it may not give again either.
test("N4: what you declined or stopped, it may neither take up again nor give again: both are yours", async () => {
  const room = (await api<{ room: { id: string } }>("directAgent", { id: "ada" })).room.id;
  const { message } = await api<{ message: { chainId: string } }>("postTeamMessage", { room, text: "Ada, plan the migration checks." });
  const team = new TeamStore(join(home.dir, "team.db"));
  let declined: string, stopped: string;
  try {
    declined = team.createTask({ room, assignee: "ada", title: "Drop the old tables", goal: "Drop them.", budgetUsd: 2 }, { words: { of: "agent", agent: "ada", chainId: message.chainId } }).id;
    // Work you gave and stopped while it waited: written as your stop writes it (TeamStore.stop: "Stopped by you.").
    stopped = team.createTask({ room, assignee: "ada", title: "Rewrite history", goal: "Force-push a cleaned history.", budgetUsd: 2 }, { words: { of: "you", after: null } }).id;
    team.finish(stopped, "stopped", "Stopped by you.");
  } finally {
    team.close();
  }
  // You decline the proposal (as `invincible agents decline <task>` does).
  await api("controlTeam", { action: "stop", task: declined });
  await api("teamOwnDaily", { usd: 100 });
  script = [
    callTool("team_resume", { task: declined, why: "it is needed after all" }),
    callTool("team_again", { task: declined, why: "it is needed after all" }),
    callTool("team_resume", { task: stopped, why: "it should finish" }),
    callTool("team_again", { task: stopped, why: "it should finish" }),
    say("Given again."),
  ];
  const results = await ask("Sort out Ada's work.");
  expect(results.map((r) => [r.name, r.ok])).toEqual([["team_resume", false], ["team_again", false], ["team_resume", false], ["team_again", false]]);
  expect(results[0]!.summary).toContain("You declined it: taking it up again is yours.");
  expect(results[1]!.summary).toContain("You declined it: giving it again is yours.");
  expect(results[2]!.summary).toContain("You stopped it: taking it up again is yours.");
  expect(results[3]!.summary).toContain("You stopped it: giving it again is yours.");
  const again = (await api<TeamSnapshot>("team")).tasks.filter((t) => t.givenBy === "primary" && (t.goal === "Drop them." || t.goal === "Force-push a cleaned history."));
  expect(again).toEqual([]);
}, 30_000);

// The review of 27 November, N8 (G26): a merge after a fix lands the pull request at the fix's commit, its last push.
test("N8: after a verified fix (ci-back's path), its own merge lands the pull request at the fix's commit, naming both commits", async () => {
  const proven = ended("Round SI units", await keep("round", MAIN, { "src/round.ts": "export const r = 1;\n" }), true);
  const pr = await shipped(proven);
  // Its checks failed and ci-back gave the fix to Noa: a verified fix task for this branch, its work kept where the ship left it.
  const fixed = await keep("round-fix", pr.head, { "src/round.ts": "export const r = 2;\n" });
  const team = new TeamStore(join(home.dir, "team.db"));
  try {
    const work = team.createTask({ room: team.direct("noa").id, assignee: "noa", title: "Fix the failing checks", goal: "Make them pass." }, { words: { of: "primary", after: null }, fix: { connector: "github", owner: "amiriteorg", repo: "shipyard", branch: pr.branch, pr: pr.pr, head: pr.head } });
    team.finish(work.id, "done", null, { verified: true, output: "They pass.\n\nReview: PASS", changes: { artifact: fixed, files: 1, base: pr.head } });
  } finally {
    team.close();
  }
  // Offered as Noa's push, as offerFix sends it: its own, being a verified fix's for this branch.
  const pushed = await daemon.connectors.call({ connector: "github", tool: "ship.update", args: { owner: "amiriteorg", repo: "shipyard", artifact: fixed, branch: pr.branch, title: "Fix the failing checks" }, why: "its checks failed" }, { kind: "agent", by: teamArmLabel(daemon.identity.id, "noa") });
  expect(pushed.status).toBe("done");
  const head = heads.get(pr.branch)!;
  expect(head).not.toBe(pr.head);
  script = [callTool("team_merge", { task: proven }), say("Merged.")];
  expect((await ask("Merge the rounding work.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(merged.find((m) => m.number === pr.pr)).toMatchObject({ into: "main", body: { sha: head } });
  expect(await trail(proven)).toContainEqual(`Merged · the commits it landed: ${pr.head}, ${head}`);
}, 30_000);

// N8 (A11): the route's own check, where the work was kept: only work its gates and its reviewer passed is shipped.
test("N8: work whose gates failed is never shipped, though its work was kept", async () => {
  const failed = ended("Speed up rounding", await keep("speedup", MAIN, { "src/round.ts": "export const r = 3;\n" }), false);
  const before = pulls.size;
  script = [callTool("team_ship", { task: failed }), say("It isn't shipped.")];
  const results = await ask("Ship the speed-up.");
  expect(results.map((r) => [r.name, r.ok])).toEqual([["team_ship", false]]);
  expect(results[0]!.summary).toContain("only work that was verified, and kept, is shipped");
  expect(pulls.size).toBe(before);
}, 30_000);

// The lead's word, 29 November 2026: a second ship of the same task, from any path, gets the same 409 while one is in
// flight. Your agent's own ship (team_ship) reads GitHub for its own approval before it is filed: your tap then, too.
test("a tap on Ship it while your agent's own ship of the task is being filed (its approval reading GitHub) is refused, and the work goes once", async () => {
  const work = ended("Units in flight", await keep("in flight", MAIN, { "src/flight.ts": "export const k = 1e3;\n" }), true);
  const before = pulls.size;
  let reached!: () => void;
  const reading = new Promise<void>((resolve) => (reached = resolve));
  let release!: () => void;
  hold = { path: "/repos/amiriteorg/shipyard/git/ref/heads/main", reached, released: new Promise<void>((resolve) => (release = resolve)) };
  script = [callTool("team_ship", { task: work }), say("Shipped.")];
  const own = ask("Ship the units.");
  try {
    await reading;
    // Your tap while its own approval reads where main stands: refused, as one under way is; nothing is filed or sent.
    const tap = await request("shipTeamTask", { task: work });
    expect(tap.status).toBe(409);
    expect(((await tap.json()) as { error: string }).error).toBe("a ship of it is being sent already");
  } finally {
    hold = null;
    release();
  }
  expect((await own).map((r) => [r.name, r.ok])).toEqual([["team_ship", true]]);
  expect(pulls.size).toBe(before + 1);
  expect((await api<TeamSnapshot>("team")).tasks.find((t) => t.id === work)!.shipped).toMatchObject({ pull: true, by: "primary" });
}, 30_000);

// The connected apps' security review, 30 November 2026: what an app asked for is never your agent's own to land.
test("work a connected app asked for, proven and kept: your agent's own ship of it waits for you, and shipped on your word, its merge is yours too", async () => {
  const app = { id: `ag_${"A".repeat(22)}`, name: "Example App" };
  const work = ended("An app's units", await keep("an app's", MAIN, { "src/app.ts": "export const k = 1e3;\n" }), true, app);
  const before = pulls.size;
  script = [callTool("team_ship", { task: work }), say("It waits.")];
  expect((await ask("Ship the app's units.")).map((r) => [r.name, r.ok])).toEqual([["team_ship", true]]);
  expect(pulls.size).toBe(before);
  const waiting = (await api<{ actions: { id: string; state: string; tool: string; args: Record<string, unknown> }[] }>("actions")).actions.find((a) => a.state === "waiting" && a.tool === "ship")!;
  expect(String(waiting.args.body)).toContain(work);
  await api("decideAction", { id: waiting.id, approve: true });
  for (let i = 0; i < 100 && pulls.size === before; i++) await Bun.sleep(20);
  expect(pulls.size).toBe(before + 1);
  const pr = [...pulls.keys()].at(-1)!;
  script = [callTool("team_merge", { task: work }), say("It waits.")];
  expect((await ask("Merge it.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(merged.find((m) => m.number === pr)).toBeUndefined();
  expect((await api<{ actions: { state: string; tool: string; args: Record<string, unknown> }[] }>("actions")).actions.find((a) => a.args.number === pr)).toMatchObject({ state: "waiting" });
}, 30_000);
// The second independent check of 1 December 2026, N8: whose words work is of was looked for among the latest 512 tasks, and
// a pull request of it by the branch its own ship takes.
test("work that came through a device others speak through is so however long ago it was done and whatever branch it was shipped on: its ship and its merge are asked in its words", async () => {
  const artifact = await keep("a device's", MAIN, { "src/theirs.ts": "export const k = 1e3;\n" });
  const team = new TeamStore(join(home.dir, "team.db"));
  let work: string;
  try {
    team.saveAgent({ id: "noa", name: "Noa", repository: REMOTE });
    const its = team.direct("noa", undefined, { of: "device", id: "c_server", name: "the app's server" });
    work = team.createTask({ room: its.id, assignee: "noa", title: "Their units", goal: "Their units." }, { words: { of: "you", after: null } }).id;
    team.finish(work, "done", null, { verified: true, output: "Done.\n\nReview: PASS", changes: { artifact, files: 1, base: MAIN } });
    const mine = team.direct("noa").id;
    for (let n = 0; n < 520; n++) {
      const one = team.createTask({ room: mine, assignee: "noa", title: `Later ${n}`, goal: `Later ${n}.` }, { words: { of: "you", after: null } });
      team.finish(one.id, "done", null, { verified: true, output: "Done." });
    }
  } finally {
    team.close();
  }
  expect((await api<TeamSnapshot>("team")).tasks.some((task) => task.id === work)).toBe(false);
  const call = (tool: string, args: Record<string, string | number>) => daemon.connectors.call({ connector: "github", tool, args, why: "You asked." }, { kind: "agent", by: "primary" });
  const why = async (tool: string) => (await actions()).find((one) => one.tool === tool && one.state === "waiting")?.why;
  const ship = { owner: "amiriteorg", repo: "shipyard", artifact, branch: "invincible/by-another-name", title: "Their units", body: "Done." };
  expect([(await call("ship", ship)).status, await why("ship")]).toEqual(["asked", expect.stringContaining("The words came through a device")]);
  const before = pulls.size;
  await api("decideAction", { id: (await actions()).find((one) => one.tool === "ship" && one.state === "waiting")!.id, approve: true });
  for (let i = 0; i < 200 && pulls.size === before; i++) await Bun.sleep(20);
  const pr = [...pulls.keys()].at(-1)!;
  expect(pulls.get(pr)!.head).toBe("invincible/by-another-name");
  for (let i = 0; i < 200 && (await actions()).find((one) => one.args.branch === ship.branch)!.state !== "done"; i++) await Bun.sleep(20);
  expect([(await call("merge", { owner: "amiriteorg", repo: "shipyard", number: pr, sha: heads.get(ship.branch)! })).status, await why("merge"), merged.find((one) => one.number === pr)]).toEqual(["asked", expect.stringContaining("The words came through a device"), undefined]);
  await api("decideAction", { id: (await actions()).find((one) => one.tool === "merge" && one.state === "waiting" && one.args.number === pr)!.id, approve: false });
}, 60_000);
// The re-check of 30 November 2026 (F2): its own ship and merge, their answers lost, and what waits for you because of it.
test("its own ship or merge whose answer is lost is told as one that may have gone through; one that then waits for you says why it does", async () => {
  const first = ended("Round SI units", await keep("round", MAIN, { "src/round.ts": "export const r = 1;\n" }), true);
  const other = ended("Trim SI units", await keep("trim", MAIN, { "src/trim.ts": "export const t = 1;\n" }), true);
  const before = await shipped(ended("Scale SI units", await keep("scale", MAIN, { "src/scale.ts": "export const s = 1;\n" }), true));
  const cubed = ended("Cube SI units", await keep("cube", MAIN, { "src/cube.ts": "export const c = 1;\n" }), true);
  await shipped(cubed);
  const proven = (await api<TeamSnapshot>("team")).tasks.find((t) => t.title === "Scale SI units")!.id;
  lose = { method: "PUT", ends: "/merge" };
  script = [callTool("team_merge", { task: proven }), say("I don't know.")];
  const merge = await ask("Merge the scaling work.");
  expect(merge.map((r) => [r.name, r.ok, r.summary])).toEqual([["team_merge", false, expect.stringContaining("it may have been merged: outcome unknown: the connection was lost before an answer came")]]);
  expect(merged.filter((m) => m.number === before.pr)).toHaveLength(1);
  expect(await trail(proven)).toContainEqual(expect.stringContaining("It may have been merged: outcome unknown:"));
  lose = null;
  script = [callTool("team_merge", { task: cubed }), say("It waits.")];
  expect((await ask("Merge the cubing work.")).map((r) => [r.name, r.ok])).toEqual([["team_merge", true]]);
  expect(await trail(cubed)).toContainEqual(expect.stringMatching(/^Merging it waits for you: A call of the same tool was sent at .* UTC and nobody knows what came of it \(a_[^)]+\): look before you approve this one\. \(Needs you, action a_[^)]+\)$/));
  lose = { method: "POST", ends: "/git/refs" };
  script = [callTool("team_ship", { task: first }), say("I don't know.")];
  const ship = await ask("Ship the rounding work.");
  expect(ship.map((r) => [r.name, r.ok, r.summary])).toEqual([["team_ship", false, expect.stringContaining("it may have been shipped: outcome unknown: the connection was lost before an answer came")]]);
  lose = null;
  // Another's, which would have been its own: it waits for you, and says that that is why.
  script = [callTool("team_ship", { task: other }), say("It waits.")];
  expect((await ask("Ship the trimming work.")).map((r) => [r.name, r.ok])).toEqual([["team_ship", true]]);
  const why = expect.stringMatching(/^Shipping it waits for you: A call of the same tool was sent at .* UTC and nobody knows what came of it \(a_[^)]+\): look before you approve this one\. \(Needs you, action a_[^)]+\)$/);
  expect(await trail(other)).toContainEqual(why);
  // Your own tap on it is your yes to it: it isn't the one that may have gone. (Though an order of yours, which would have
  // answered it, is withheld from it too.)
  daemon.connectors.sign({ connector: "github", tool: "ship", args: { owner: "amiriteorg", repo: "shipyard", artifact: "*", branch: "*", title: "*", body: "*" }, label: "Ships" }, null);
  await api("decideAction", { id: (await actions()).find((a) => a.state === "waiting" && a.tool === "ship")!.id, approve: false });
  expect(((await (await request("shipTeamTask", { task: other })).json()) as { pr: number }).pr).toBeGreaterThan(0);
  // And on the one that may have, it isn't: said as that.
  const tap = await request("shipTeamTask", { task: first });
  expect([tap.status, ((await tap.json()) as { error: string }).error]).toEqual([409, expect.stringMatching(/^it may have been shipped already\. The same call was sent at/)]);
}, 60_000);
