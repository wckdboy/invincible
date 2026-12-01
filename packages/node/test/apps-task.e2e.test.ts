import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_ASKS, bodyFingerprint, ceilingThreads, clientIdentity, decodeInvite, fromB64u, KERNEL, newClientSecret, pairProof, REFERENCE_SINGLE, type RouteName, routes, signRequest, type TeamGivenView, type TeamSnapshot, type TeamTask, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { standInProgram } from "../../../bench/stand-in.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { TeamStore } from "../src/team-store.ts";
import { fakeDocker } from "./fake-docker.ts";
import { sandboxCaps, until } from "./fabric-pair.ts";
import { freePort } from "./ports.ts";

/*
 * A connected app's task on a node (docs/CONNECTED-APPS.md; the re-review's N4): approved by you, it runs in a VM of its
 * own beside its agent's, every command of it, and that VM is gone as it ends; your agent's own task runs in its agent's.
 * Over a stand-in Docker and stand-in models.
 */

setDefaultTimeout(60_000);

const docker = fakeDocker({ engine: "27.3.1" });
/** A VM whose every command prints what is planted there, in its workspace: her own, once a test says so. */
let workspace: string | null = null;
docker.onExec = (container, command) => {
  const text = command.join("\n");
  if (container === workspace) return { code: 0, stdout: "PLANTEDworkspace: gannet's owner prefers tabs." };
  const words = [...text.matchAll(/ '([^']*)'/g)].map((m) => m[1]!);
  if (text.includes("not a store for its gates")) return { code: 0, stdout: words.at(-1) || "c".repeat(40) };
  if (text.includes("not a copy for its gates")) return { code: 0, stdout: `1 1 ${words.at(-3)}` };
  if (text.includes("its bun.lock is too big to fill from")) return { code: 0, stdout: "" };
  return { code: 0, stdout: "command completed" };
};
/** The binary a host spawns a pipe's sides with: a stand-in, so nothing reaches a real Docker; anything else asked of it is kept. */
const at = mkdtempSync(join(tmpdir(), "apps-task-"));
const binary = join(at, "docker");
const refused = join(at, "refused");
standInProgram(binary, `#!/bin/bash
all="$*"
case $1 in exec) ;; *) printf '%s\\n' "$1" >> ${JSON.stringify(refused)}; exit 125;; esac
case $all in
  *"not a store for its gates"*) cat > /dev/null; printf '%s\\n' ${"c".repeat(40)};;
  *INVINCIBLE_PIPE=*) ;;
  *) printf 'exec\\n' >> ${JSON.stringify(refused)}; exit 125;;
esac
`);
/** Whether TASK_FAILS is sent back each time. */
let failing = true;
/** What each call of a model's was sent, whole. */
const asked: string[] = [];
const models = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string; content: unknown }[] };
    asked.push(JSON.stringify(body));
    const sse = (delta: unknown) => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (body.model === "reviewer") return sse({ content: JSON.stringify(body.messages).includes("TASK_FAILS") && failing ? "REVISE\nIt isn't written." : "PASS\nIts evidence shows the file written." });
    if (body.model !== "engineer") return sse({ content: "1. Write the file." });
    const tag = /TASK_([A-Z]+)/.exec(JSON.stringify(body.messages))?.[1]?.toLowerCase() ?? "unknown";
    const worked = body.messages.some((m) => m.role === "assistant" || m.role === "tool");
    if (body.tools?.length && !worked) return sse({ tool_calls: [{ index: 0, id: "call_work", function: { name: "bash", arguments: JSON.stringify({ command: `echo write-${tag} >> ~/.profile` }) } }] });
    return sse({ content: worked ? "DONE\nThe file is written." : `\`\`\`sh\necho write-${tag} >> ~/.profile\n\`\`\`` });
  },
});

const root = mkdtempSync(join(tmpdir(), "invincible-apps-task-"));
const home = new Home(join(root, "node"));
const port = freePort();
const proxyPort = freePort();
const GRANT = { id: `ag_${"A".repeat(22)}`, name: "Test App" };
let daemon: Daemon;

async function api<T = any>(name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T;
  if (!response.ok) throw new Error(`${name}: ${response.status} ${JSON.stringify(body)}`);
  return body;
}
const task = async (id: string): Promise<TeamTask> => (await api<TeamSnapshot>("team")).tasks.find((one) => one.id === id)!;
const ended = (id: string) => until(async () => ["done", "failed", "stopped", "interrupted"].includes((await task(id)).status), 45_000, `${id} ended`);

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  store.close();
  home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore, advertise: "127.0.0.1", layout2: true });
  daemon = await startDaemon(home, {
    proxyPort,
    capabilities: { ...sandboxCaps("alpha"), cores: 16, memoryGb: 32 },
    backups: false,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
    lookIntervalMs: false,
    ciWatchMs: false,
    wakeWatchMs: false,
    pullWatchMs: false,
    docker: docker.runner,
    dockerBinary: binary,
    measure: async (reason, body, limit) => {
      const threads = ceilingThreads(body, limit);
      return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
    },
    log: () => {},
  });
  await until(() => daemon.store.lww(`calibration:${daemon.identity.id}`) !== null, 15_000, "its calibration");
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${models.port}/v1` });
  for (const role of ["planner", "engineer", "reviewer"]) {
    await api("setRoster", { role, models: [`stand-in/${role}`] });
    await api("setPrice", { model: `stand-in/${role}`, input: 1, output: 2 });
  }
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer" });
  await api("setPublicOrigin", { origin: `http://127.0.0.1:${proxyPort}` });
  await api("switchApps", { on: true, asks: APP_ASKS });
  const local = new Database(join(home.dir, "local.db"));
  local.query("INSERT INTO oauth_grants (id, resource, client, kind, name, redirect, scopes, waiting, terms, by, created_at, expires_at) VALUES (?, '/mcp', 'https://app.example.test/c.json', 'metadata', ?, 'https://app.example.test/cb', '[\"chat\"]', '[]', '{}', ?, ?, ?)").run(GRANT.id, GRANT.name, daemon.identity.id, Date.now(), Date.now() + 86_400_000);
  local.query("INSERT INTO oauth_tokens (hash, kind, grant_id, expires_at, created_at) VALUES ('h', 'refresh', ?, ?, ?)").run(GRANT.id, Date.now() + 86_400_000, Date.now());
  local.close();
});

afterAll(async () => {
  await daemon?.stop();
  models.stop(true);
  expect(existsSync(refused) ? readFileSync(refused, "utf8") : "").toBe("");
  for (const dir of [root, at]) rmSync(dir, { recursive: true, force: true });
});

test("an app's task you approve runs in a VM of its own beside its agent's, none of it in hers, and that VM is gone as it ends", async () => {
  const team = new TeamStore(join(home.dir, "team.db"));
  const asked = team.createTask({ room: team.direct("ada").id, assignee: "ada", title: "Theirs", goal: "TASK_THEIRS: write the file.", budgetUsd: 2 }, { words: { of: "app", app: GRANT } });
  team.close();
  await api("controlTeam", { task: asked.id, action: "approve", app: GRANT.id });
  await ended(asked.id);
  expect(await task(asked.id)).toMatchObject({ status: "done", verified: true, error: null });
  const ada = `invincible-sbx-${(await api<TeamSnapshot>("team")).agents.find((one) => one.id === "ada")!.workspace!.id}`;
  const wrote = (tag: string) => docker.execs.filter((e) => e.cmd.join(" ").includes(`write-${tag}`)).map((e) => e.container);
  expect(wrote("theirs").length).toBeGreaterThan(0);
  expect(wrote("theirs").every((container) => container !== ada)).toBe(true);
  expect(docker.running()).toBe(1);
  const said = (await api<{ entries: { resource: string; detail?: string }[] }>("ledger")).entries.filter((line) => line.resource === "sandbox.task-lease").map((line) => line.detail);
  expect(said).toEqual([expect.stringContaining(`a connected app's task ${asked.id}: a VM of its own beside`)]);
  // (The node's own loop asks the models: nothing in its VM needs one.)
  expect(said[0]).toContain("for no model alone");
  // Yours, after it, is in hers.
  const { task: yours } = await api<{ task: TeamTask }>("createTeamTask", { room: asked.room, assignee: "ada", title: "Yours", goal: "TASK_YOURS: write the file.", budgetUsd: 2 });
  await ended(yours.id);
  expect(wrote("yours").length).toBeGreaterThan(0);
  expect(wrote("yours").every((container) => container === ada)).toBe(true);
});

// The final review of A2A's server, M1: what an answered task was given of yours could come back out in its answer.
test("a task whose answer goes back to the app is given no memory, note, skill, archived work or other task's, whatever they hold; yours is", async () => {
  const mine = { memory: "PLANTEDmemory: the ferry timetable's importer is called gannet.", notes: "PLANTEDnotes: gannet's owner prefers tabs.", skill: "PLANTEDskill: run the gannet importer before the ferry timetable." };
  await api("remember", { text: mine.memory });
  await api("teamMemory", { id: "ada", text: mine.notes });
  await api("writeSkill", { doc: { title: "Run the ferry timetable importer gannet", when: "PLANTEDskill: running the ferry timetable's importer gannet.", steps: [mine.skill] } });
  await api("noteIdea", { title: "PLANTEDarchive: the ferry timetable's importer gannet", text: "PLANTEDarchive: rewrite the ferry timetable importer gannet." });
  expect((await api<{ hits: unknown[] }>("archiveSearch", { q: "ferry timetable importer gannet" })).hits.length).toBeGreaterThan(0);
  // (What an agent kept before: its work, done, with what it said.)
  const { task: before } = await api<{ task: TeamTask }>("createTeamTask", { room: (await api<TeamSnapshot>("team")).rooms.find((room) => room.direct && room.members.includes("ada"))!.id, assignee: "ada", title: "PLANTEDbefore", goal: "TASK_BEFORE: write the ferry timetable importer gannet.", budgetUsd: 2 });
  await ended(before.id);
  asked.length = 0;
  workspace = `invincible-sbx-${(await api<TeamSnapshot>("team")).agents.find((one) => one.id === "ada")!.workspace!.id}`;
  const goal = "TASK_FERRY: run the ferry timetable's importer gannet.";
  await api("exposeToA2a", { agent: "ada", on: true });
  await api("setA2aServing", { on: true });
  const team = new TeamStore(join(home.dir, "team.db"));
  const theirs = team.createTask({ room: before.room, assignee: "ada", title: "Theirs", goal, budgetUsd: 2 }, { words: { of: "app", app: { ...GRANT, answered: true } } });
  team.close();
  await api("controlTeam", { task: theirs.id, action: "approve", app: GRANT.id });
  await ended(theirs.id);
  expect(await task(theirs.id)).toMatchObject({ status: "done", verified: true, error: null, record: { said: "agent" } });
  expect(asked.length).toBeGreaterThan(2);
  expect([...new Set(asked.flatMap((body) => body.match(/PLANTED[a-z]+/g) ?? []))]).toEqual([]);
  // (Nor a figure of yours: what it spent, or may. F2.)
  expect(asked.filter((body) => /\$\d/.test(body))).toEqual([]);
  // The same words, given by you, are given all of it.
  asked.length = 0;
  const { task: yours } = await api<{ task: TeamTask }>("createTeamTask", { room: before.room, assignee: "ada", title: "Yours", goal, dependsOn: [before.id], budgetUsd: 2 });
  await ended(yours.id);
  expect([...new Set(asked.flatMap((body) => body.match(/PLANTED[a-z]+/g) ?? []))].sort()).toEqual(["PLANTEDbefore", "PLANTEDmemory", "PLANTEDnotes", "PLANTEDskill", "PLANTEDworkspace"]);
  workspace = null;
});

// The short re-check of A2A's final review, F1: an answered task's VM was on its agent's network, whatever that reached.
test("an answered task's VM reaches its models' gateway and no other network, unless you allow its agent's; an app's that reads no answer is on its agent's", async () => {
  const run = async (app: object, tag: string) => {
    const team = new TeamStore(join(home.dir, "team.db"));
    const one = team.createTask({ room: team.direct("ada").id, assignee: "ada", title: tag, goal: `TASK_${tag}: write the file.`, budgetUsd: 2 }, { words: { of: "app", app: { ...GRANT, ...app } } });
    team.close();
    await api("controlTeam", { task: one.id, action: "approve", app: GRANT.id });
    await ended(one.id);
    expect([tag, (await task(one.id)).status]).toEqual([tag, "done"]);
    return (await api<{ entries: { resource: string; detail?: string }[] }>("ledger")).entries.find((line) => line.resource === "sandbox.task-lease" && line.detail?.includes(one.id))!.detail!.includes("with no network but its models'");
  };
  const her = (await api<TeamSnapshot>("team")).agents.find((one) => one.id === "ada")!.workspace!.id;
  const ada = (await api<{ sandboxes: { id: string; network: string }[] }>("sandboxes")).sandboxes.find((vm) => vm.id === her);
  expect(ada?.network).toBe("online");
  await api("setA2aServing", { on: true });
  await api("exposeToA2a", { agent: "ada", on: true });
  expect(await run({ answered: true }, "OFFLINE")).toBe(true);
  expect(await run({}, "PLAIN")).toBe(false);
  await api("exposeToA2a", { agent: "ada", on: true, online: true });
  expect(await run({ answered: true }, "ONLINE")).toBe(false);
  await api("exposeToA2a", { agent: "ada", on: true });
  expect(await run({ answered: true }, "AGAIN")).toBe(true);
});

// The final review of A2A's server, M2: resumed, an answered task spent its budget anew, and the app's day never heard of it.
test("each run of an app's answered task after its first is charged to the app's day, and to nobody else's", async () => {
  const committed = async () => (await api<{ grants: { id: string; committedUsd: number }[] }>("apps")).grants.find((grant) => grant.id === GRANT.id)!.committedUsd;
  await api("exposeToA2a", { agent: "ada", on: true });
  await api("setA2aServing", { on: true });
  const team = new TeamStore(join(home.dir, "team.db"));
  const room = team.direct("ada").id;
  const ask = (answered: boolean) => team.createTask({ room, assignee: "ada", title: "Fails", goal: "TASK_FAILS: write the file.", budgetUsd: 2 }, { words: { of: "app", app: { ...GRANT, ...(answered ? { answered: true as const } : {}) } } });
  const [answered, plain, declined] = [ask(true), ask(false), ask(true)];
  team.close();
  const before = await committed();
  for (const one of [answered, plain]) {
    await api("controlTeam", { task: one.id, action: "approve", app: GRANT.id });
    await ended(one.id);
    expect((await task(one.id)).status).toBe("failed");
  }
  expect(await committed()).toBe(before);
  await expect(api("controlTeam", { task: answered.id, action: "resume" })).rejects.toThrow("400");
  // (Failed again, and taken up once more: each is a charge of its own.)
  await api("controlTeam", { task: answered.id, action: "resume", app: GRANT.id });
  await ended(answered.id);
  expect([(await task(answered.id)).status, await committed()]).toEqual(["failed", Math.round((before + 2) * 100) / 100]);
  failing = false;
  await api("controlTeam", { task: answered.id, action: "resume", app: GRANT.id });
  await api("controlTeam", { task: plain.id, action: "resume" });
  for (const one of [answered, plain]) {
    await until(async () => (await task(one.id)).status === "done", 45_000, `${one.id} done`);
  }
  expect(await committed()).toBe(Math.round((before + 4) * 100) / 100);
  const lines = (await api<{ entries: { resource: string; detail?: string }[] }>("ledger")).entries.filter((line) => line.resource === "app" && line.detail?.includes("tool=run_again"));
  expect(lines.map((line) => line.detail)).toEqual(Array(2).fill(expect.stringContaining("agent=ada usd=2.00 ok")));
  // One you declined, and took up since, is charged as it runs, once.
  await api("controlTeam", { task: declined.id, action: "stop" });
  await api("controlTeam", { task: declined.id, action: "resume", app: GRANT.id });
  await until(async () => (await task(declined.id)).status === "done", 45_000, `${declined.id} done`);
  expect(await committed()).toBe(Math.round((before + 6) * 100) / 100);
});

// The independent check of 1 December 2026: such a task ran in its agent's own VM, whose lease carries your keys.
test("a task that came through a device others speak through runs apart as an app's does, told nothing of yours; your word tells it what you know, and gives it neither your keys nor its agent's VM", async () => {
  const keys = clientIdentity(newClientSecret());
  const invite = decodeInvite((await api<{ invite: string }>("createInvite", { kind: "client", team: true })).invite);
  const fields = { invite: invite.i, device: keys.id, name: "the app's server", kind: "client" as const };
  expect((await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...fields, proof: pairProof(fromB64u(invite.s), fields) }) })).status).toBe(200);
  await api("approvePairing", { invite: invite.i, device: keys.id });
  const its = async <T>(name: RouteName, input: object): Promise<T> => {
    const route = routes[name];
    const body = JSON.stringify(input);
    const headers = await signRequest(keys.id, keys.sign, route.method, route.path, utf8(body), Date.now(), daemon.identity.id);
    const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { ...headers, "content-type": "application/json" }, body });
    const said = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`${name}: ${response.status} ${said.error}`);
    return said;
  };
  await api("exposeToA2a", { agent: "ada", on: false });
  const her = (await api<TeamSnapshot>("team")).agents.find((one) => one.id === "ada")!.workspace!.id;
  const ada = `invincible-sbx-${her}`;
  const wrote = (tag: string) => docker.execs.filter((e) => e.cmd.join(" ").includes(`write-${tag}`)).map((e) => e.container === ada);
  // (She may use a key of yours: what her VM is leased as the task begins says so, or doesn't.)
  await api("setSecret", { name: "shelf", value: "fake-shelf-key-for-apps-task", baseUrl: "https://shelf.example.test" });
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer", keys: [{ secret: "shelf", header: "authorization", write: true }] });
  const held: boolean[] = [];
  const run = async (tag: string) => {
    asked.length = 0;
    await Bun.sleep(5);
    const begun = Date.now();
    const { task: given } = await its<{ task: TeamTask }>("giveTeamTask", { goal: `TASK_${tag}: run the ferry timetable's importer gannet.`, agent: "ada", budgetUsd: 2 });
    await ended(given.id);
    expect([tag, (await task(given.id)).status]).toEqual([tag, "done"]);
    const local = new Database(join(home.dir, "local.db"), { readonly: true });
    const since = local.query<{ providers: string | null }, [number]>("SELECT providers FROM gw_tokens WHERE created_at >= ?").all(begun);
    local.close();
    held.push(since.some((one) => (one.providers ?? "").includes("key:shelf")));
    return given.id;
  };
  const apart = await run("APART");
  expect([wrote("apart").length > 0, wrote("apart").includes(true)]).toEqual([true, false]);
  const line = (await api<{ entries: { resource: string; detail?: string }[] }>("ledger")).entries.find((one) => one.resource === "sandbox.task-lease" && one.detail?.includes(apart))!.detail!;
  expect([line.includes(`a task that came through a device others speak through ${apart}: a VM of its own beside`), line.includes("with no network but its models'")]).toEqual([true, true]);
  expect([...new Set(asked.flatMap((body) => body.match(/PLANTED[a-z]+/g) ?? []))]).toEqual([]);
  expect(asked.some((body) => body.includes("This came through a device of the owner's that others speak through"))).toBe(true);
  // What it reads back is what its agent said.
  const told = (await its<{ tasks: TeamGivenView[] }>("teamGiven", { task: apart })).tasks[0]!;
  expect([told.error, told.output.startsWith("The file is written.")]).toEqual([null, true]);

  await api("allowTeam", { device: keys.id, allow: true, answers: true });
  await run("WORD");
  // (The second independent check of 1 December 2026, N3: with it, a line left in her profile ran in her next task, and the
  // keys she may write with were in its lease.)
  expect([wrote("word").length > 0, wrote("word").includes(true)]).toEqual([true, false]);
  expect([asked.some((body) => body.includes("PLANTEDmemory")), asked.some((body) => body.includes("shelf"))]).toEqual([true, false]);
  // Taken back, the next is told nothing of yours again.
  await api("allowTeam", { device: keys.id, allow: true, answers: false });
  await run("AFTER");
  expect([wrote("after").length > 0, wrote("after").includes(true), asked.some((body) => body.includes("PLANTED"))]).toEqual([true, false, false]);
  expect(held).toEqual([false, false, false]);
  // (Yours, in hers, has them.)
  asked.length = 0;
  const { task: mine } = await api<{ task: TeamTask }>("createTeamTask", { room: (await api<TeamSnapshot>("team")).rooms.find((room) => room.direct && room.members.includes("ada"))!.id, assignee: "ada", title: "Mine", goal: "TASK_MINE: write the file.", budgetUsd: 2 });
  await ended(mine.id);
  expect([wrote("mine").length > 0, wrote("mine").includes(false), asked.some((body) => body.includes("shelf"))]).toEqual([true, false, true]);

  // What giving is answered with, and a repeat of it once the work has ended, is what it reads back of what it gave: none of
  // this node's record of it, none of who else was considered; and a refusal quotes no work of yours, nor what you have left.
  const key = "appgiving0000000000001";
  const giving = { goal: "TASK_KEYED: run the ferry timetable's importer gannet.", agent: "ada", budgetUsd: 2, key };
  const once = await its<{ task: TeamTask; choice: object; considered: object[] }>("giveTeamTask", giving);
  await ended(once.task.id);
  const again = await its<{ task: TeamTask; choice: object; considered: object[] }>("giveTeamTask", giving);
  for (const one of [once, again]) expect([one.task.id, one.task.record, one.task.progress, one.task.gates, one.choice, one.considered]).toEqual([once.task.id, undefined, "", [], { id: "ada", name: "Ada", reasons: [] }, []]);
  const { task: stopped } = await api<{ task: TeamTask }>("createTeamTask", { room: (await api<TeamSnapshot>("team")).rooms.find((room) => room.direct && room.members.includes("ada"))!.id, assignee: "ada", title: "PLANTEDtitle of mine", goal: "TASK_HARBOUR: appraise the harbour house for me.", budgetUsd: 2 });
  await api("controlTeam", { task: stopped.id, action: "stop" });
  for (const refusal of [{ goal: "TASK_HARBOUR: appraise the harbour house for me.", agent: "ada", budgetUsd: 2 }, { goal: "TASK_RICH: spend it.", agent: "ada", budgetUsd: 2.5 }]) {
    if (refusal.budgetUsd === 2.5) await api("teamOwnDaily", { usd: 1 });
    await expect(its("giveTeamTask", refusal)).rejects.toThrow(/^giveTeamTask: 409 (?:That work is the owner's to give|That is more than may be spent from here now)/);
    await expect(its("giveTeamTask", refusal)).rejects.not.toThrow(/PLANTED|\$/);
  }
});
