import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyFingerprint, ceilingThreads, KERNEL, REFERENCE_SINGLE, type RouteName, routes, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { CATALOG } from "@invincible/models";
import { containerName, type DockerRunner, LABEL } from "@invincible/sandbox";
import { standInProgram } from "../../../bench/stand-in.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { sandboxCaps } from "./fabric-pair.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * An agent's own task's gates in rounds of their own (own-task gates, steps 2 and 3), through a real node with stand-ins
 * for Docker and the models alone, by the agent's own setting (Agent.rounds). Off, as every agent's until you set it, its
 * gates run in its VM. In shadow, they run there still, deciding, and in rounds beside them too, which only record what
 * came out. On, each run of them is in a VM of its own made beside the agent's, marked as a round's: never in hers, each
 * gate as a user of its own there, and the task is verified. (A Mac's host makes no rounds, and the node then gives none:
 * governed-host.test.ts, team-runtime.test.ts.)
 */

const root = mkdtempSync(join(tmpdir(), "invincible-own-rounds-"));
const home = new Home(join(root, "node"));
const port = freePort();
// (On an engine that mounts its volumes' subpaths, with layout 2 on, as a node that makes rounds is.)
const docker = fakeDocker({ engine: "27.3.1" });
/** Every `docker run` the node asked: a round's VM is one labelled as a gate's. */
const runs: string[][] = [];
const runner: DockerRunner = (args, timeoutMs) => {
  if (args[0] === "run") runs.push(args);
  return docker.runner(args, timeoutMs);
};
/** Which tasks have written their file: their gate passes after, and fails before. */
const written = new Set<string>();
/** Where the repository's task began, as its setup says it (team-runtime REPO_TASK_START). */
const BASE = "89abcdef0123456789abcdef0123456789abcdef";
docker.onExec = (_container, command) => {
  const text = command.join("\n");
  // (An agent's repository, as its setup, its checkpoints and its changes' read answer: it began on BASE, and changed a file.)
  if (text.includes("from_commit")) return { code: 0, stdout: `${BASE} fetched` };
  if (text.includes("--allow-empty")) return { code: 0, stdout: `0 ${"7".repeat(40)}` };
  const words = [...text.matchAll(/ '([^']*)'/g)].map((m) => m[1]!);
  // (What is kept of a repository's work, made in its round's VM: one file, and its patch checked to make its tree.)
  if (text.includes("not a keeping of its work")) return { code: 0, stdout: "1" };
  if (text.includes("not a check of its patch")) return { code: 0, stdout: `ok ${words.at(-3)}` };
  if (text.includes("changes.patch")) return { code: 0, stdout: "1" };
  // (A repository's worktree's tree, read by no profile as its gates begin: the tree the pipes' stand-in keeps in its store.)
  if (text.includes(".tree-index")) return { code: 0, stdout: "c".repeat(40) };
  // Its round's tree, kept in the round's VM's store (no repository: a folder's tree of its own), and each gate's copy of it.
  if (text.includes("not a store for its gates")) return { code: 0, stdout: words.at(-1) || "c".repeat(40) };
  if (text.includes("not a copy for its gates")) return { code: 0, stdout: `1 1 ${words.at(-3)}` };
  // (Its tree has no bun.lock, so there are no manifests to fill its install cache from.)
  if (text.includes("its bun.lock is too big to fill from")) return { code: 0, stdout: "" };
  const gate = /gate-([a-z]+)/.exec(text)?.[1];
  if (gate) return written.has(gate) ? { code: 0, stdout: "the file is there" } : { code: 1, stdout: "", stderr: "no such file" };
  const write = /write-([a-z]+)/.exec(text)?.[1];
  if (write) {
    written.add(write);
    return { code: 0, stdout: "written" };
  }
  return { code: 0, stdout: "" };
};

/**
 * The binary a host spawns a pipe's sides with (SandboxHost.pipe): a stand-in, so nothing reaches a real Docker. The
 * sending side (her folder's tar, in her VM) gives nothing; the receiving side (the round's store) prints its tree.
 * Anything else asked of it is refused and kept, and the test fails on it.
 */
const pipes = (() => {
  const at = mkdtempSync(join(tmpdir(), "own-rounds-pipes-"));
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
  return { binary, refused: () => (existsSync(refused) ? readFileSync(refused, "utf8") : ""), done: () => rmSync(at, { recursive: true, force: true }) };
})();

const fence = "```";
/** The stand-in models: the engineer calls bash once to write its file, then says DONE; the reviewer passes. */
const models = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string; content: string }[] };
    const turns = body.messages.filter((m) => m.role !== "system");
    const tag = /TASK_([A-Z]+)/.exec(JSON.stringify(turns))?.[1]?.toLowerCase() ?? "unknown";
    const sse = (delta: unknown) => new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (body.model === "reviewer") return sse({ content: "PASS\nThe gate passed after the work, and its evidence shows the file written." });
    if (body.model === "engineer") {
      const command = `printf '%s' ${tag} > result-${tag}.txt # write-${tag}`;
      const worked = turns.some((m) => m.role === "assistant" || m.role === "tool");
      if (body.tools?.length && !worked) return sse({ tool_calls: [{ index: 0, id: "call_work", function: { name: "bash", arguments: JSON.stringify({ command }) } }] });
      return sse({ content: worked ? "DONE\nThe file is written." : `${fence}sh\n${command}\n${fence}` });
    }
    return sse({ content: "1. Write the file.\n2. Check it.\nDone when: the gate passes." });
  },
});

let daemon: Daemon | null = null;
const start = () =>
  startDaemon(home, {
    // (Room for its agents' two VMs and, beside one, a round's as big: on a node that can't hold them, a round waits for
    // room as any sandbox does.)
    capabilities: { ...sandboxCaps("own-rounds-test"), cores: 16, memoryGb: 32 },
    proxyPort: freePort(),
    log: () => {},
    docker: runner,
    dockerBinary: pipes.binary,
    measure: async (reason, body, limit) => {
      const threads = ceilingThreads(body, limit);
      return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
    },
    shutdownGraceMs: 100,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
  });

async function api<T = unknown>(name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as { error?: string };
  if (!response.ok || body.error) throw new Error(`${name}: ${response.status} ${body.error ?? "request failed"}`);
  return body as T;
}
async function until(condition: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return;
    await Bun.sleep(25);
  }
  throw new Error("timed out");
}

/** Her VM, made once. */
let hers = "";
beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const mind = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(mind, identity, { fleetName: "own", nodeName: "box" });
  mind.close();
  home.writeConfig({ v: 1, name: "box", fleet, port, keystore, advertise: "127.0.0.1", layout2: true });
  daemon = await start();
  await until(() => daemon!.store.lww(`calibration:${daemon!.identity.id}`) !== null);
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${models.port}/v1` });
  for (const role of ["planner", "engineer", "reviewer"]) await api("setRoster", { role, models: [`stand-in/${role}`] });
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer" });
  await api("saveTeamRoom", { id: "own-forge", name: "Own Forge", members: ["ada"] });
  const { workspace } = await api<{ workspace: { id: string } }>("provisionAgent", { id: "ada", desktop: false });
  hers = containerName(workspace.id);
});
afterAll(async () => {
  await daemon?.stop();
  models.stop(true);
  rmSync(root, { recursive: true, force: true });
  // (Nothing but a pipe's two sides reached the stand-in binary.)
  expect(pipes.refused()).toBe("");
  pipes.done();
});

/** A task of hers, given and followed to its end: where each of its gates ran, and the VMs made as its rounds. */
async function ownTask(tag: string) {
  const execsBefore = docker.execs.length;
  const runsBefore = runs.length;
  const { task } = await api<{ task: TeamTask }>("createTeamTask", { room: "own-forge", assignee: "ada", title: tag, goal: `TASK_${tag}: write the file and prove it`, gates: [`test -f result-${tag.toLowerCase()}.txt # gate-${tag.toLowerCase()}`] });
  const now = async () => (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id)!;
  await until(async () => !["queued", "running"].includes((await now()).status));
  const execs = docker.execs.slice(execsBefore);
  const options = docker.execOptions.slice(execsBefore);
  const as = (opts: string[]) => (opts.includes("--user") ? opts[opts.indexOf("--user") + 1]! : "");
  const gates = execs.map((e, i) => ({ ...e, as: as(options[i]!) })).filter((e) => e.cmd.join(" ").includes(`gate-${tag.toLowerCase()}`));
  const rounds = runs.slice(runsBefore).filter((args) => args.includes(`${LABEL}.gate=1`)).map((args) => args[args.indexOf("--name") + 1]!);
  return { done: await now(), gates, rounds };
}

test("off, as every agent's until you set it, an own task's gates run in its agent's VM", async () => {
  const { done, gates, rounds } = await ownTask("OFF");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
  expect(rounds).toEqual([]);
  expect(gates.length).toBeGreaterThan(0);
  expect(gates.every((g) => g.container === hers && g.as === "")).toBe(true);
  // (Its record as it was: nothing of where its gates ran.)
  expect(done.record && "gatesIn" in done.record).toBe(false);
}, 60_000);

/*
 * What an own task changed in its repository is kept on its VM's host, as an artifact. Where its node keeps none of it
 * (the store answers `{ artifact: null }`: here, as on any node whose host is given a stand-in for Docker, the host copies
 * nothing out), the task said "could not be kept: null is not an object…", a TypeError in the node's keep. It says
 * plainly that its node kept none, and nothing throws.
 */
test("an own task's changes that its node keeps no artifact of are said plainly, and nothing throws", async () => {
  await api("setConnector", { id: "github", manifest: CATALOG.github!.manifest });
  await api("saveAgent", { id: "noa", name: "Noa", role: "engineer", repository: "https://github.com/you/project" });
  await api("saveTeamRoom", { id: "own-repo", name: "Own Repository", members: ["noa"] });
  await api("provisionAgent", { id: "noa", desktop: false });
  const { task } = await api<{ task: TeamTask }>("createTeamTask", { room: "own-repo", assignee: "noa", title: "KEPT", goal: "TASK_KEPT: write the file and prove it", gates: ["test -f result-kept.txt # gate-kept"] });
  const now = async () => (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id)!;
  await until(async () => !["queued", "running"].includes((await now()).status));
  const done = await now();
  expect(done.output).toContain(`Changes: 1 file, in /work/out/tasks/${task.id} in the agent's VM, but its node kept no artifact of them: there is nothing to ship`);
  expect(done.output).not.toContain("could not be kept");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
}, 60_000);

test("in shadow, an own task's gates run in its agent's VM, which decides, and in VMs of their own beside it too, each gate as a user of its own there: what came out is kept with its record (own-task gates, step 3)", async () => {
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "shadow" });
  const { done, gates, rounds } = await ownTask("SHADOW");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
  // (A round before its work, and one for its submission, beside its gates in her VM.)
  expect(rounds.length).toBeGreaterThanOrEqual(2);
  const hersRan = gates.filter((g) => g.container === hers);
  const beside = gates.filter((g) => rounds.includes(g.container));
  expect(hersRan.length).toBeGreaterThan(0);
  expect(hersRan.every((g) => g.as === "")).toBe(true);
  expect(beside.length).toBe(hersRan.length);
  expect(beside.every((g) => /^610\d\d:610\d\d$/.test(g.as))).toBe(true);
  // Its record: its gates ran in its VM, and beside them its rounds came out as they did, at a price.
  expect(done.record).toMatchObject({ gatesIn: "vm", proof: { before: [1], after: [0] }, shadow: { before: [1], after: [0], same: true } });
  expect(done.record!.shadow!.seconds).toBeGreaterThanOrEqual(0);
  // Its rounds' VMs are gone with it.
  for (const name of rounds) expect((await runner(["inspect", name], 10_000)).code).not.toBe(0);
}, 60_000);

/*
 * Own-task gates, step 3, on real VMs: what is kept of an own task with rounds is made in its last round's VM, and the
 * node kept it through its saveArtifact route, which refuses every VM of the node's own ("that is another node's task's
 * VM, the node's own: no route reaches into it"): nothing of it was ever kept. The node collects it from that round
 * itself, as the agent's VM's work, and no route reaches into a round's VM, as before.
 */
test("on, what is kept of an own task in its repository is made in its round's VM and collected from there by the node itself, never refused as a VM no route reaches (own-task gates, step 3)", async () => {
  await api("saveAgent", { id: "noa", name: "Noa", role: "engineer", rounds: "on" });
  const { task } = await api<{ task: TeamTask }>("createTeamTask", { room: "own-repo", assignee: "noa", title: "KEPT ON", goal: "TASK_KEPTON: write the file and prove it", gates: ["test -f result-kepton.txt # gate-kepton"] });
  const now = async () => (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id)!;
  await until(async () => !["queued", "running"].includes((await now()).status));
  const done = await now();
  // (Its node's host is given a stand-in for Docker, which copies nothing out: kept from its round, it holds no artifact.)
  expect(done.output).toContain("Changes: 1 file, made in its round's VM from the tree its gates judged, but its node kept no artifact of them: there is nothing to ship");
  expect(done.output).not.toContain("could not be kept");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
  await api("saveAgent", { id: "noa", name: "Noa", role: "engineer", rounds: "off" });
}, 60_000);

test("on, each run of an own task's gates is in a VM of its own beside its agent's, each gate as a user of its own there, never in hers, and it is verified", async () => {
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "on" });
  const { done, gates, rounds } = await ownTask("ON");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
  // (A round before its work, and one for its submission.)
  expect(rounds.length).toBeGreaterThanOrEqual(2);
  expect(gates.length).toBeGreaterThan(0);
  expect(gates.filter((g) => g.container === hers)).toEqual([]);
  expect(gates.every((g) => rounds.includes(g.container))).toBe(true);
  expect(gates.every((g) => /^610\d\d:610\d\d$/.test(g.as))).toBe(true);
  // Its record says where its gates ran.
  expect(done.record).toMatchObject({ gatesIn: "rounds" });
  // Its rounds' VMs are gone with it.
  const left = runs.filter((args) => args.includes(`${LABEL}.gate=1`)).map((args) => args[args.indexOf("--name") + 1]!);
  expect(docker.execs.length).toBeGreaterThan(0);
  for (const name of left) expect((await runner(["inspect", name], 10_000)).code).not.toBe(0);
}, 60_000);
