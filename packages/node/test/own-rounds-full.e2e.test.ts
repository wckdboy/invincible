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
 * An agent's own task's gates in shadow on a node with no room for a round beside its VM (own-task gates, step 3; the
 * review of own-gates-3's OG3-4, whose PoC this is). Its round's VM is as big as the agent's, and went through the node's
 * governor before its gates in its VM ran, so on a node that couldn't hold a second VM that big, each run of its gates
 * waited for a slot first (here 3 s; on a node 30 minutes), at the head of the queue. A shadow's round is made only if
 * there is room for it now: otherwise that run of its rounds is skipped, says why, and today's gates go on at once.
 * Through a real node with stand-ins for Docker and the models alone, as own-rounds.e2e.test.ts.
 */

const root = mkdtempSync(join(tmpdir(), "invincible-own-rounds-full-"));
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
  const at = mkdtempSync(join(tmpdir(), "own-rounds-full-pipes-"));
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
    // (No room for a round's VM as big as hers beside her VM: her VM holds the node's memory, as the review's did. And a
    // sandbox waits 3 s for a slot here, not 30 minutes.)
    capabilities: { ...sandboxCaps("own-rounds-full-test"), cores: 16, memoryGb: 16 },
    slotWaitMs: 3_000,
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
  const { workspace } = await api<{ workspace: { id: string } }>("provisionAgent", { id: "ada", desktop: false, memoryGb: 6 });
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

test("off, her task's gates run in her VM, and it is verified: the control, on a node with no room for a round beside it", async () => {
  const { done, rounds } = await ownTask("FULLOFF");
  expect(done).toMatchObject({ status: "done", verified: true, error: null });
  expect(rounds).toEqual([]);
}, 60_000);

test("in shadow, a run of her task's gates with no room for its round beside her VM skips its round at once, says why, and waits for no slot: today's gates decide, and it is verified (OG3-4)", async () => {
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "shadow" });
  try {
    const { done, rounds } = await ownTask("FULLSHADOW");
    expect(done).toMatchObject({ status: "done", verified: true, error: null });
    // No round's VM was made, and none waited: what it says is that there was no room now, never that no slot came free.
    expect(rounds).toEqual([]);
    expect(done.record).toMatchObject({ gatesIn: "vm", shadow: { before: [], after: [], same: false } });
    expect(done.record!.shadow!.why).toMatch(/^skipped: its gates' VM couldn't be made: no room for it now: /);
    expect(done.record!.shadow!.why).not.toContain("no slot came free");
  } finally {
    await api("saveAgent", { id: "ada", name: "Ada", role: "engineer", rounds: "off" });
  }
}, 60_000);
