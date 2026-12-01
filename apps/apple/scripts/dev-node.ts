#!/usr/bin/env bun
import { spawned } from "../../../bench/spawned.ts";
/*
 * A throwaway node to run the Apple app against, started as apps/web/measure/first-load.ts starts one: a temp home, the
 * file keystore, startDaemon with a proxyPort (the app comes in as a phone does behind `tailscale serve`), a stand-in
 * Docker and stand-in models. Nothing leaves this machine, and ~/.invincible is never touched.
 *
 * It adds agents named by their jobs, in every state the app shows (Builder running a task, Researcher thinking, Writer's
 * task verified, Coder's failed, Reviewer paused, Operator with a desktop in its VM to watch and take over, which
 * proposes a task for your approval), has an agent ask your approval for an outward call, has the primary ask for a key,
 * and has a rule of yours tell you of a command it ran. Then it makes a client invite and prints its link: paste it into
 * the app. The stand-in streams the primary's answer a word at a time; asked to show
 * something, its answer holds everything an answer can (headings, a list, a table, code, a chart, figures, steps, a page,
 * choices). Asked to hand work over, it gives an agent a task that stays at its first command; asked to look again, it
 * sets itself a look a minute ahead: both are under way above that chat's message box, and the look comes back as its own.
 *
 * Pairing waits for you as a node does: the app's request is printed with its code, and approved only once you write
 * that code into <dir>/approve (`echo 482913 > <dir>/approve`), having compared it with the app's. With --auto-approve
 * the first device that asks is let in without a code (the app's UI tests pair that way: a throwaway node on loopback).
 *
 * With --heavy it holds what a busy fleet does, to use the app hard: ten agents, a hundred more tasks (proven, reviewed
 * but not proven, failed, queued), long chats with the primary, and more approvals waiting.
 *
 * With --desktop-frames <file> Operator's desktop is live, as apps/web/measure/first-load.ts's Rio's is: a recording of a
 * desktop's stream (core's desktop-frames.ts) replayed as its VM's encoder while it is watched, and deskd's two sessions
 * stood in for, yours keeping your take-over as deskd does (bench/desktop/glass-stand-in.ts). A look asked for as a
 * picture is its blank tab's. Without it, Operator's screen is a picture every two seconds, as a node's VM without a
 * stream shows it.
 *
 * The app comes in through a front of the dev node's own (never a node's): every /api request it sends is counted, and
 * under /__dev/ it answers the UI tests (apps/apple/InvincibleUITests):
 *   GET  /__dev/invite             the invite link
 *   GET  /__dev/lag?since=ms       its own event loop since then: { now, late: [{ at, ms }] (each tick over 1 s late),
 *                                  minutes: [{ at, worst }], current } (lag.log in <dir> says the same, with times)
 *   GET  /__dev/requests?since=ms  the app's requests since then: { now, requests: [{ at, method, path, status, ms }],
 *                                  waiting: [{ at, method, path }] } (waiting: what a dead link holds at the front now)
 *   POST /__dev/blackhole?on=1|0   a dead link while on: nothing goes through either way, as a half-open connection
 *   POST /__dev/name?name=<n>      your agent named so from now on in what the app reads (whoami's primaryName), and the
 *                                  app's streams ended, as the node taking the name ends them: { name }
 *   POST /__dev/lose?path=<p>      the next answer of the node's at that path lost on its way back: the node did what it was
 *                                  asked, and the app never hears: { path }
 *   POST /__dev/slow?route=<r>&ms=<n>  the next answer of the node's at that route (core's name for it, one that takes no
 *                                  input) is that long in its work, begun as the node begins any: { route, ms }
 *   POST /__dev/handed?on=1|0      in what the app reads, the fixture's proposal handed over beyond your grant by a node
 *                                  of yours called laptop, and the working task under it: { on }
 *   POST /__dev/poke               something that needs you, at once (a device asking to join): { label, at }
 *   POST /__dev/say?agent=<id>     your words in that agent's own room, written on the node as from another device of
 *                                  yours (the agent answers after): { room, at }
 *   POST /__dev/loop               a loop drafted for you, woken by a webhook (adding it says the webhook's secret, this
 *                                  once): { draft }
 *   POST /__dev/agents?count=N     agents added, named by their jobs, until the fleet has N (up to twenty), for a form
 *                                  or a list that shows them all (Android's New room with twelve, its list scrolled with
 *                                  twenty): { count, rooms } (rooms: those of more than one agent, each a row of the list)
 *   GET  /__dev/tasks              the fixture's tasks by what they show: { working, failed, proven, shipped } (proven:
 *                                  --heavy's; shipped: the one its chat gave, proven and shipped as a pull request)
 *   POST /__dev/repository?on=1|0  --heavy's Designer, whose task the chat gave, with a repository or without, so what
 *                                  that task changed is read (its files, their diff): { on }
 *   POST /__dev/give               a task your agent gives from a chat of its own, held at its first command until it is
 *                                  stopped: { chat, task }
 *   GET  /__dev/approvals          the approvals held for you (the release bot's outward posts), oldest first: { ids }
 *   GET  /__dev/model              when a stand-in model last sent the last word of an answer: { lastWordAt } (ms)
 *   GET  /__dev/chats              --heavy's kept chats with the primary: { long: [ids], shown, given } (long: its three
 *                                  of twenty-five exchanges; shown: the one that shows what an answer can hold; given:
 *                                  the one where it gave two tasks, one proven and shipped, the other reviewed), for a
 *                                  runner to open by its link
 *   POST /__dev/demo               a task to step through, for the Live Activity's pictures: held at its start and at its
 *                                  review until /__dev/demo/until lets it go; it ends proven: { task }
 *   POST /__dev/demo/fail          a task whose second gate fails at the end, however often it's worked, held at its
 *                                  start until /__dev/demo/until lets it go: { task }
 *   POST /__dev/demo/until?task=<id>&state=running|review|done|failed
 *                                  a demo let go step by step until it is there (review: its reviewer held, reading it),
 *                                  answered once it is: { status, held }; 504 after four minutes
 *   POST /__dev/sso/ask?name=<n>   a device of its own signs in with GitHub as a phone does (its start and finish signed,
 *                                  the node's page confirmed), so its ask for what a sign-in never grants waits in Needs
 *                                  you: { name, device, sas }
 *   GET  /__dev/sso/asks           the Easy Connect asks waiting: { asks: [{ name, device, sas, via, scopes }] }
 *   POST /__dev/sso/tidy           every Easy Connect ask waiting rejected and every sign-in's alert dismissed, so the
 *                                  tests after a sign-in find the fleet as they would have: { rejected, dismissed }
 *
 * Easy Connect is on with GitHub, through a stand-in of GitHub's own on loopback (its authorize page, its token and its
 * user, as packages/node/test/sso.test.ts mocks them): it signs you in at once as the one user the node's list names
 * (id 583231), and the node's own confirmation page follows, as it would after GitHub's. The node's public address is
 * the front's.
 *
 *   bun apps/apple/scripts/dev-node.ts [--dir <dir>] [--heavy] [--auto-approve] [--desktop-frames <file>]
 *   (SIGINT or SIGTERM stops it, deleting its home)
 *
 * <dir> (default: a new temp directory, printed) receives invite.txt, front.txt (the front's address), and pairing.txt
 * while a request waits. The node's home is made inside it too, so a run that is killed outright leaves its home there,
 * not in the system's temp folder.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../../../packages/core/src/index.ts";
import { foundFleet, LedgerStore } from "../../../packages/ledger/src/index.ts";
import { startDaemon } from "../../../packages/node/src/daemon.ts";
import { Home } from "../../../packages/node/src/home.ts";
import { CHANGES_SCRIPT, LIST_SCRIPT, READ_SCRIPT } from "../../../packages/node/src/workspace-look.ts";
import { fakeDocker } from "../../../packages/node/test/fake-docker.ts";
import { offeredIn, ownWords } from "../../../packages/node/test/offered.ts";
import { freePort } from "../../../packages/node/test/ports.ts";
import { spawnFrames, spawnSession } from "../../../bench/desktop/glass-stand-in.ts";
import { keptAlive } from "./kept-alive.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const heavy = process.argv.includes("--heavy");
const autoApprove = process.argv.includes("--auto-approve");
// The node's key goes to a file in the temp home, never to the OS keychain.
process.env.INVINCIBLE_KEYSTORE = "file";
const chosen = flag("dir");
if (chosen) mkdirSync(chosen, { recursive: true });
const tmp = mkdtempSync(join(chosen ?? tmpdir(), "invincible-apple-node-"));
const dir = chosen ?? join(tmp, "out");
mkdirSync(dir, { recursive: true });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (line: string) => console.log(`[dev-node] ${line}`);

let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
const servers: { stop(force?: boolean): unknown }[] = [];
const held: (() => void)[] = [];
let stopping = false;
async function tidy(): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const release of held.splice(0)) release();
  for (const server of servers) server.stop(true);
  await daemon?.stop().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void tidy().finally(() => process.exit(0)));

// ---------- the node ----------
const home = new Home(join(tmp, "home"));
const port = freePort();
const { identity, keystore } = await home.createIdentity("file");
if (keystore !== "file") throw new Error(`the node's key went to the ${keystore} keystore, not a file`);
const mind = new LedgerStore(home.ledgerPath);
const fleet = foundFleet(mind, identity, { fleetName: "homelab", nodeName: "keep" });
mind.close();
home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
// (A busy fleet keeps ten agents' VMs: each holds its share of the memory while it is kept.)
const caps = { os: "linux", arch: "x64", hostname: "keep", cores: heavy ? 64 : 16, cpu: "stand-in", memoryGb: heavy ? 192 : 32, hasBattery: false, gpu: [], docker: true, vm: { kvm: true, tools: ["kata"] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true, vm: true } };
// Builder's task stays at its first command, so one agent is always at work; Researcher's answer never comes, so one is always
// thinking. Coder's gate can't run in its VM.
const docker = fakeDocker();
const hold = new Promise<void>((release) => held.push(release));
let builderAtWork = false;
// Operator's VM has a desktop: its screen is a browser on a blank tab until you open an address, then a page.
const SCREENS = ["screen-blank.jpg", "screen-page.jpg"].map((file) => readFileSync(join(import.meta.dir, "fixtures", file)).toString("base64"));
let screen = 0;
// (--desktop-frames: Operator's desktop live, from a recording; its sessions stood in for, its picture the blank tab's.)
const desktopFrames = flag("desktop-frames");
const liveDesktop = desktopFrames
  ? { spawnFrames: spawnFrames(readFileSync(desktopFrames)), spawnSession: (args: string[]) => spawnSession(args, () => ({ data: SCREENS[0]!, width: 1280, height: 800 })) }
  : {};
// An agent's workspace to look into (its /work), made here: a small repository, and a task's worktree with its change in
// it. The workspace's own scripts (packages/node/src/workspace-look.ts) run on it for real, /work read as this folder.
const work = join(tmp, "work");
const sh = async (cwd: string, ...args: string[]) => await spawned(args, { cwd, stdout: "ignore", stderr: "ignore" });
mkdirSync(join(work, "repo", "src"), { recursive: true });
writeFileSync(join(work, "repo", "README.md"), "# Sync\n\nKeeps every node's log the same, **whichever order** events arrive in.\n\n- Resumes after a dropped connection\n- Verified by `bun test packages/link`\n");
writeFileSync(join(work, "repo", "src", "sync.ts"), "// Pulls what a peer has that we don't.\nexport async function pull(peer: string, since: number): Promise<number> {\n  const retries = 1;\n  return retries;\n}\n");
writeFileSync(join(work, "repo", "package.json"), JSON.stringify({ name: "sync", version: "0.4.0", scripts: { test: "bun test" } }, null, 2) + "\n");
const git = ["git", "-c", "user.name=Builder", "-c", "user.email=builder@example.invalid", "-c", "commit.gpgsign=false"];
await sh(join(work, "repo"), "git", "init", "-q", "-b", "main");
await sh(join(work, "repo"), ...git, "add", ".");
await sh(join(work, "repo"), ...git, "commit", "-q", "-m", "Start");
mkdirSync(join(work, "tasks"), { recursive: true });
await sh(join(work, "repo"), ...git, "worktree", "add", "-q", "--detach", join(work, "tasks", "task"), "HEAD");
const startedAt = (await spawned(["git", "-C", join(work, "repo"), "rev-parse", "HEAD"])).stdout.toString().trim();
mkdirSync(join(work, ".agent", "base"), { recursive: true });
writeFileSync(join(work, ".agent", "base", "task"), `${startedAt} fetched`);
writeFileSync(join(work, "tasks", "task", "src", "sync.ts"), "// Pulls what a peer has that we don't, and picks up where a dropped connection left off.\nexport async function pull(peer: string, since: number): Promise<number> {\n  const retries = 3;\n  const resumeFrom = since;\n  return retries + resumeFrom;\n}\n");
writeFileSync(join(work, "tasks", "task", "src", "resume.test.ts"), 'import { expect, test } from "bun:test";\nimport { pull } from "./sync.ts";\n\ntest("a dropped pull resumes", async () => {\n  expect(await pull("peer", 4)).toBe(7);\n});\n');
const atWork = (path: string) => (path.startsWith("/work/tasks/") ? join(work, "tasks", "task") : path.startsWith("/work/.agent/base/") ? join(work, ".agent", "base", "task") : path.startsWith("/work") ? work + path.slice(5) : path);

docker.onExec = async (_container: string, command: string[]) => {
  if (command[0] === "python3" && command[1] === "-c" && [LIST_SCRIPT, READ_SCRIPT, CHANGES_SCRIPT].includes(command[2]!)) {
    const ran = await spawned(["python3", "-c", command[2]!, ...command.slice(3).map(atWork)], { stdout: "pipe", stderr: "pipe" });
    return { code: ran.exitCode ?? 137, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
  }
  // What a task changed (the node's own script, which reads only a real VM's /work): the stand-in worktree's, by git here.
  if (command[0] === "python3" && command.includes(CHANGES_SCRIPT)) {
    const look = async (...args: string[]) => (await spawned(["git", "-C", join(work, "tasks", "task"), ...args], { stdout: "pipe", stderr: "ignore" })).stdout.toString();
    await look("add", "--intent-to-add", ".");
    const answer = { base: startedAt, head: startedAt, numstat: await look("diff", "--numstat", "--no-renames", "HEAD"), names: await look("diff", "--name-status", "--no-renames", "HEAD"), untracked: [], diff: await look("diff", "--no-color", "--no-renames", "HEAD"), cut: false };
    return { code: 0, stdout: JSON.stringify(answer) };
  }
  const text = command.join("\n");
  if (command[0] === "desktop" && command[1] === "open") screen = 1;
  if (text.includes("base64 -w0")) return { code: 0, stdout: SCREENS[screen]! };
  if (text.includes("write-sync")) {
    builderAtWork = true;
    await hold;
  }
  if (text.includes("gate-fail")) return { code: 1, stdout: "", stderr: "error: connect ECONNREFUSED 127.0.0.1:5432" };
  // The demo's second gate fails whatever is done (the Live Activity's "Failed · gate 2").
  if (text.includes("gate-demo-fail")) return { code: 1, stdout: "", stderr: "1 fail: the type of `pull` doesn't match" };
  // A task whose gate fails until its work is done (--heavy's proven ones): before the work it shows what is missing.
  const wrote = /write-prove-([a-z0-9]+)/.exec(text)?.[1];
  if (wrote) proven.add(wrote);
  const proves = /gate-prove-([a-z0-9]+)/.exec(text)?.[1];
  if (proves) return proven.has(proves) ? { code: 0, stdout: "4 pass, 0 fail" } : { code: 1, stdout: "", stderr: "1 fail: expected the change, and it isn't there yet" };
  return { code: 0, stdout: text.includes("gate-") ? "required gate passed" : "command completed" };
};
/** The proven tasks whose work has been done (their gates pass from then on). */
const proven = new Set<string>();
/** The stepped demos' held steps (each one's first call, and its review), oldest first, until /__dev/demo/until lets them
 * go: by demo, so asking ahead of a step never loses it. */
const demoHeld: { demo: string; at: "start" | "review"; go: () => void }[] = [];
/** Each demo task's own key (its goal says it), by the task's id. */
const demoOf = new Map<string, string>();

// ---------- stand-in models ----------
const PRIMARY = "Good evening. This is a stand-in model on a throwaway node, so the words are canned, but they stream to you as a real model's would: a word at a time, into this bubble, until the answer is done.";
// Asked to show something, it answers with everything an answer can hold: what the app draws beyond plain words.
const SHOWN = [
  "## What I found",
  "",
  "Three things stand out, and **one needs you**:",
  "",
  "1. The *release* is on track.",
  "2. CI on `main` is green: https://github.com/wckdboy/invincible/actions.",
  "3. ~~Friday~~ Monday is the new date.",
  "   - It moved for the review.",
  "",
  "> The gate held: nothing ships unreviewed.",
  "",
  "| Check | Result | Time |",
  "|:--|:--:|--:|",
  "| Unit tests | passed | 41 s |",
  "| Review | passed | 2 min |",
  "",
  "```ts",
  "const ok = await verify(change);",
  "if (!ok) throw new Error(\"held\");",
  "```",
  "",
  "```chart",
  JSON.stringify({ type: "line", title: "Tokens a task", unit: "k", labels: ["Mon", "Tue", "Wed", "Thu", "Fri"], series: [{ name: "Before", values: [442, 430, 451, 438, 440] }, { name: "After", values: [258, 250, 262, 249, 255] }] }),
  "```",
  "",
  "```stats",
  JSON.stringify([{ label: "Read from a cache", value: "73%", delta: 71, note: "since Monday", good: "up" }, { label: "Cost a task", value: 0.54, unit: "$", delta: -0.51, good: "down" }]),
  "```",
  "",
  "```steps",
  JSON.stringify([{ text: "Read the failing test", state: "done" }, { text: "Fix the parser", state: "doing" }, { text: "Ship it", state: "todo" }]),
  "```",
  "",
  "```artifact",
  "<!doctype html><title>Release board</title><style>body{font:16px system-ui;margin:16px;color:#222}h1{font-size:20px}button{font:inherit;padding:8px 14px}</style><h1>Release board</h1><p id=state>3 of 4 checks are green.</p><button onclick=\"document.getElementById('state').textContent='Its script ran.'\">Run its script</button>",
  "```",
  "",
  "Shall I go ahead?",
  "",
  "```choices",
  JSON.stringify(["Ship it", "Hold until Monday"]),
  "```",
].join("\n");
/** What a long chat of --heavy's is answered with, each time: a few paragraphs, as a real answer runs. */
const SEEDED = [
  "Here is where that stands. The sync engine now resumes after a dropped connection, and the test that drops it passes on every node.",
  "",
  "Two things are left: the importer's day-first dates, which Writer has in hand, and the migration that needs a fresh database, which Coder is checking.",
  "",
  "- The release notes are drafted from the merged pull requests.",
  "- Nothing has been sent outward without your approval.",
  "",
  "I'll say when the last gate passes.",
].join("\n");
/** A stand-in engineer's call to its bash tool, streamed as an OpenAI-compatible tool call. */
const bashCall = (command: string): Response =>
  new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_stand_in", function: { name: "bash", arguments: JSON.stringify({ command }) } }] } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });

/** When a stand-in last sent the last word of an answer (GET /__dev/model): a performance runner times the words' way from
 * the model to the screen by it. */
let modelLastWordAt = 0;
const stream = (text: string, delayMs: number): Response => {
  const encoder = new TextEncoder();
  const words = text.split(/(?<= )/);
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const [n, word] of words.entries()) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: word } }] })}\n\n`));
          if (n === words.length - 1) modelLastWordAt = Date.now();
          if (delayMs) await sleep(delayMs);
        }
        // What a provider says the call came to, as OpenAI's API ends a stream: so the usage meter has numbers.
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42_000, completion_tokens: 1_800 } })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
/** A tool call, streamed as an OpenAI-compatible model streams one. */
const toolCall = (name: string, args: unknown, id = "call_dev_1"): Response =>
  new Response(
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  // Every answer kept alive while it waits (kept-alive.ts): one held on purpose (an agent thinking, a stepped demo's
  // step) sends its headers at once and a comment every 30 s, so the node's fetch never ends it, and the fleet stays as
  // it is for as long as a suite runs.
  fetch: (request) => keptAlive(async () => {
    const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string; content: unknown }[] };
    const turns = body.messages.filter((message) => message.role !== "system");
    if (JSON.stringify(turns).includes("Take your time")) await hold;
    const goal = JSON.stringify(turns[0] ?? "");
    // A stepped demo waits at its start (its first call) and at its review, each until /__dev/demo/until lets it go.
    const demo = /TASK_DEMO_STEPS (demo-\d+)/.exec(goal)?.[1];
    const demoAt = demo ? (body.model === "reviewer" ? "review" : turns.some((message) => message.role === "assistant") ? null : "start") : null;
    if (demo && demoAt) await new Promise<void>((go) => demoHeld.push({ demo, at: demoAt, go }));
    if (goal.includes("TASK_")) {
      let text = "1. Make the change.\n2. Run the required gate.\nDone when: the gate and independent review pass.";
      const proves = /TASK_PROVE_([a-z0-9]+)/.exec(goal)?.[1];
      const write = proves ? `write-prove-${proves}` : goal.includes("TASK_KEEP") ? "write-keep" : "write-sync";
      // Whoever works it: an engineer, or an agent offered its tools on its own role's models (Writer works on the planner's).
      if (body.model === "engineer" || (body.model !== "reviewer" && !!body.tools?.length)) {
        if (goal.includes("TASK_FAIL")) text = "GIVE UP\nThe gate needs a Postgres this VM does not have: `bun test db/` exits 1 before any work, with ECONNREFUSED on 127.0.0.1:5432.";
        // Done once its work has run: a task that proves itself, once its write did (a steer that came before the write
        // started leaves it unrun, and the work is asked again), any other once it has answered at all.
        // (The tasks your agent gives in --heavy's chat end on words of their own: a result with a headline.)
        else if (proves ? proven.has(proves) : turns.some((message) => message.role === "assistant")) text = goal.includes("TASK_GIVEN_RESTORE") ? `DONE\n${GIVEN_SAYS.restore}` : goal.includes("TASK_GIVEN_CHECK") ? `DONE\n${GIVEN_SAYS.check}` : "DONE\nVerified.";
        // Offered its own tools (an agent on the roster's models: run.ts tools), it calls bash, as a real one does.
        else if (body.tools?.length) return bashCall(`printf done > result.txt # ${write}`);
        else text = `\`\`\`sh\nprintf done > result.txt # ${write}\n\`\`\``;
      } else if (body.model === "reviewer") text = "PASS\nThe required gate passed and execution evidence supports the result.";
      return stream(text, 0);
    }
    // An agent in a conversation answers you, by name, and lets its fellows' words pass ([SILENT]). Asked to propose
    // something, it proposes a task with its tool, then says so.
    const [, agent, handle] = /You are (\w+) \(([a-z][a-z0-9-]*)\)/.exec(JSON.stringify(body.messages ?? "")) ?? [];
    if (agent && /\bpropose\b/i.test(JSON.stringify(turns.at(-1) ?? "")) && !turns.some((message) => message.role === "tool")) {
      return toolCall("delegate_task", { assignee: handle, title: "Draft the 0.4 release notes", goal: "TASK_KEEP: draft the release notes from the merged pull requests, as notes.md.", gates: ["test -f notes.md # gate-keep"] });
    }
    if (agent && turns.some((message) => message.role === "tool")) return stream("I've written it up as a task: approve it and I'll start.", 0);
    if (agent) {
      const last = [...JSON.stringify(turns.at(-1) ?? "").matchAll(/\\"speaker\\":\\"([a-z-]+)\\"/g)].at(-1)?.[1];
      return stream(last === "owner" ? (AGENT_SAYS[agent] ?? "Understood. I will take the part that is mine and say when it is done.") : "[SILENT]", 0);
    }
    // The primary itself answers with its tools at hand.
    // (Your words alone: what the node puts with a message is told apart, as a model is to.)
    const newest = turns.filter((message) => message.role === "user").at(-1)?.content;
    const asked = JSON.stringify(typeof newest === "string" ? ownWords(newest) : (newest ?? ""));
    // Asked to hand work over, it gives it to an agent, who stays at its first command: a task under way above the
    // message box, with its Stop. Asked to look again, it sets itself a look a minute ahead: there too, with its Cancel.
    // Each done, it says what its tools said; and a look of its that comes is answered with what it found.
    // (Offered whole, or among those it finds: a chat's call carries few of its tools.)
    const offered = new Set(offeredIn(body as Parameters<typeof offeredIn>[0]));
    // A long chat of --heavy's, written at once.
    if (asked.includes("SEED")) return stream(SEEDED, 0);
    // --heavy's chat where it gives two tasks at once (team_give twice), then says who has them: the card of what it gave.
    if (asked.includes(GIVE_TWO) && offered.has("team_give")) {
      if (turns.at(-1)?.role === "tool") return stream("Two of the agents have it: one restores the workspace, the other checks the missing-file case. I'll say when each is proven.", 0);
      const give = (index: number, title: string, goal: string, gate: string) => ({ index, id: `call_give_${index}`, type: "function", function: { name: "team_give", arguments: JSON.stringify({ title, goal, gates: [gate] }) } });
      const calls = [give(0, "Check the missing-file case", "TASK_KEEP TASK_GIVEN_CHECK: replay the missing-file case and check its fallback.", "test -f result.txt # gate-given"), give(1, "Restore the last workspace", "TASK_PROVE_given1 TASK_GIVEN_RESTORE: reopen the last workspace at startup, with a regression test.", "bun test workspace # gate-prove-given1")];
      return new Response([{ choices: [{ delta: { tool_calls: calls } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    }
    if (asked.includes("A look you set yourself")) return stream("I looked again, as I said I would: the importer check is still at its first command. Nothing needs you yet.", 30);
    const plan: [string, unknown][] = [];
    if (/\b(hand|give)\b/i.test(asked) && offered.has("team_give")) {
      // (Its part, where /__dev/give asks for one: work you stopped isn't given again that day.)
      const part = /\(part (\d+)\)/.exec(asked)?.[0] ?? "";
      plan.push(["team_give", { title: `Check the importer's dates ${part}`.trim(), goal: `TASK_HOLD: check that the importer reads ISO 8601 dates, with a test. ${part}`.trim(), gates: ["bun test importer # gate-hold"] }]);
    }
    if (/\blook again\b/i.test(asked) && offered.has("look_later")) plan.push(["look_later", { note: "Is the importer check still going?", in: "1m" }]);
    if (plan.length) {
      const since = turns.slice(turns.findLastIndex((message) => message.role === "user") + 1);
      const said = since.filter((message) => message.role === "tool").map((message) => String(message.content).split("\n")[0]);
      const next = plan[said.length];
      return next ? toolCall(next[0], next[1], `call_dev_${said.length + 1}`) : stream(said.join(" "), 30);
    }
    if (Array.isArray(body.tools) && body.tools.length) return stream(/\bshow\b/i.test(asked) ? SHOWN : PRIMARY, /\bshow\b/i.test(asked) ? 15 : 70);
    return stream("Understood. I will take the part that is mine and say when it is done.", 0);
  }),
});
servers.push(model);
// Where the agent's outward call would go, were it approved.
const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });
servers.push(upstream);

// What --heavy's chat asks your agent, which then gives two tasks at once.
const GIVE_TWO = "restore the last workspace and check the missing-file case";
// What the tasks --heavy's chat gives say of their work as they end: a headline, a line of detail, and more.
const GIVEN_SAYS = {
  restore: "The workspace now reopens at startup, from the last one you had open. If its folder has moved, it starts empty and says why. A regression test covers both, and it failed before the change.",
  check: "The missing-file case falls back to an empty canvas, as it should. Replayed with the file moved, renamed and deleted: each opened cleanly.",
};

// What each agent says to you in a room, in the stand-in's voice.
const AGENT_SAYS: Record<string, string> = {
  Writer: "I'll take the release notes: I can draft them from the merged pull requests and hand you a list to check.",
  Coder: "I'll check that every migration in 0.4 runs on a fresh database before the notes go out.",
};

// An agent's terminal is a stand-in shell, never one on this machine: it echoes what you type, and answers the vendors'
// sign-ins as they do (an address to open, then a code to paste), so the app's terminal can be tried end to end.
const standInShell = (_argv: string[], _size: { cols: number; rows: number }, onData: (bytes: Uint8Array) => void) => {
  const say = (text: string) => onData(new TextEncoder().encode(text));
  let line = "";
  let waitingForCode = false;
  let done!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (done = resolve));
  const prompt = () => say("\x1b[32moperator@vm\x1b[0m:\x1b[34m/work\x1b[0m$ ");
  setTimeout(() => { say("A stand-in shell on the dev node (nothing here runs).\r\n"); prompt(); }, 50);
  return {
    write(data: string) {
      for (const ch of data) {
        if (ch === "\r") {
          say("\r\n");
          const typed = line.trim();
          line = "";
          if (waitingForCode) {
            waitingForCode = false;
            say(typed ? "Login successful. Claude Code is signed in to your subscription, in this VM.\r\n" : "No code given.\r\n");
          } else if (typed === "claude auth login") {
            say("Browser didn't open? Use the url below to sign in:\r\n\r\n\x1b[36mhttps://claude.ai/oauth/authorize?code=true&client_id=dev-node-stand-in&state=fake\x1b[39m\r\n\r\nPaste code here if prompted > ");
            waitingForCode = true;
            continue;
          } else if (typed === "exit") {
            done(0);
            return;
          } else if (typed) say(`stand-in: ${typed}\r\n`);
          prompt();
        } else if (ch === "\x7f") {
          if (line) { line = line.slice(0, -1); say("\b \b"); }
        } else if (ch >= " ") {
          line += ch;
          say(ch);
        }
      }
    },
    resize() {},
    kill() { done(130); },
    exited,
  };
};

// ---------- a stand-in GitHub, for Easy Connect ----------
// Its authorize page sends you straight back with a code (PKCE's challenge kept), its token endpoint takes that code with
// its verifier and the node's client secret, and its user is the one the node's list names. Nothing here is GitHub's.
const GITHUB_SECRET = "stand-in-client-secret";
const GITHUB_USER = { id: 583231, login: "owner", type: "User" };
const githubCodes = new Map<string, string>();
const githubTokens = new Set<string>();
const standInGithub = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/login/oauth/authorize") {
      const back = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("code_challenge");
      if (!back || !state || !challenge || url.searchParams.get("code_challenge_method") !== "S256") return new Response("bad request", { status: 400 });
      const code = core.b64u(crypto.getRandomValues(new Uint8Array(16)));
      githubCodes.set(code, challenge);
      return Response.redirect(`${back}?code=${code}&state=${encodeURIComponent(state)}`, 302);
    }
    if (url.pathname === "/login/oauth/access_token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      const challenge = githubCodes.get(form.get("code") ?? "");
      githubCodes.delete(form.get("code") ?? "");
      if (!challenge || core.sha256B64u(form.get("code_verifier") ?? "") !== challenge || form.get("client_secret") !== GITHUB_SECRET) {
        return Response.json({ error: "bad_verification_code" }, { status: 401 });
      }
      const token = core.b64u(crypto.getRandomValues(new Uint8Array(16)));
      githubTokens.add(token);
      return Response.json({ access_token: token, token_type: "bearer" });
    }
    if (url.pathname === "/user") {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (!githubTokens.delete(token)) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(GITHUB_USER);
    }
    return new Response("not found", { status: 404 });
  },
});
servers.push(standInGithub);
const github = `http://127.0.0.1:${standInGithub.port}`;

// ---------- start ----------
const proxyPort = freePort();
/** The routes whose next answer is long in its work (POST /__dev/slow), each for how many ms. */
const slow = new Map<string, number>();
const started = await startDaemon(home, {
  ...liveDesktop,
  routeWork: (name) => {
    const ms = slow.get(name);
    if (ms === undefined) return undefined;
    slow.delete(name);
    return Bun.sleep(ms).then(() => admin(name));
  },
  ssoEndpoints: { githubAuthorize: `${github}/login/oauth/authorize`, githubToken: `${github}/login/oauth/access_token`, githubApi: github },
  capabilities: caps,
  proxyPort,
  log: () => {},
  docker: docker.runner,
  spawnTerminal: standInShell,
  measure: async (reason, body, limit) => {
    const threads = core.ceilingThreads(body, limit);
    return { at: Date.now(), tookMs: 1, reason, body: core.bodyFingerprint(body, limit), cpu: { single: core.REFERENCE_SINGLE, multi: core.REFERENCE_SINGLE * threads, threads, kernel: core.KERNEL } };
  },
  loopIntervalMs: 3_600_000,
  defaultHeartbeat: false,
  archiveIntervalMs: false,
  shutdownGraceMs: 100,
});
daemon = started;
const routes = core.routes as Record<string, { method: string; path: string }>;
const call = async (token: string, name: string, input?: unknown): Promise<any> => {
  const route = routes[name]!;
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(`${name}: ${response.status} ${JSON.stringify(answer)}`);
  return answer;
};
const admin = (name: string, input?: unknown) => call(home.adminToken(), name, input);
const until = async (what: string, probe: () => unknown | Promise<unknown>, timeoutMs = 45_000): Promise<void> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await probe()) return;
    await sleep(100);
  }
  throw new Error(`waited ${timeoutMs / 1000} s for ${what}`);
};

await until("the node's calibration", () => started.store.lww(`calibration:${started.identity.id}`) !== null);
await admin("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
for (const role of ["planner", "engineer", "reviewer", "swift"]) await admin("setRoster", { role, models: [`stand-in/${role}`] });
// A price for the stand-in, and a day's budget, so the usage meter shows a spend against something.
await admin("setPrice", { model: "stand-in/*", input: 3, output: 15 });
await admin("setUsageBudget", { usd: 1, per: "day" });

// ---------- the agents ----------
const agents = [
  { id: "builder", name: "Builder", role: "engineer", instructions: "Builds the sync engine and keeps its tests green." },
  { id: "writer", name: "Writer", role: "planner", instructions: "Writes the release notes and the docs, from what was merged." },
  { id: "researcher", name: "Researcher", role: "planner", instructions: "Researches the questions the others park." },
  { id: "coder", name: "Coder", role: "engineer", instructions: "Keeps the database layer and its migrations honest." },
  { id: "reviewer", name: "Reviewer", role: "reviewer", instructions: "Reviews what the others ship, independently.", enabled: false },
  { id: "operator", name: "Operator", role: "engineer", instructions: "Works the web through a browser: signs in, downloads, checks pages." },
];
for (const agent of agents) await admin("saveAgent", agent);
await admin("provisionAgent", { id: "operator", desktop: true });
await admin("setComputeLimit", { node: started.identity.id, cores: caps.cores, memoryGb: caps.memoryGb, sandboxes: heavy ? 12 : 6 });
const ended = (id: string) => async () => !["queued", "running"].includes((await admin("team")).tasks.find((t: { id: string }) => t.id === id)?.status ?? "queued");
const own: Record<string, string> = {};
for (const id of ["builder", "writer", "researcher", "coder"]) own[id] = (await admin("directAgent", { id })).room.id;
const syncing = (await admin("createTeamTask", { room: own.builder, assignee: "builder", title: "Sync survives a dropped connection", goal: "TASK_SYNC: make sync resume after a dropped connection, with a test that drops it.", dependsOn: [], gates: ["test -f result.txt # gate-sync"] })).task;
await until("Builder's task to start", () => builderAtWork);
const kept = (await admin("createTeamTask", { room: own.writer, assignee: "writer", title: "The importer reads ISO dates", goal: "TASK_KEEP: make the importer read ISO 8601 dates as well as the day-first form, with tests.", dependsOn: [], gates: ["bun test importer # gate-keep"] })).task;
await until("Writer's task to end", ended(kept.id));
// A room of several: Writer and Coder, answering you there (named: what names no agent is the primary's to answer). Before
// Coder's task, so its failure is the latest of its work, and its row says so.
const studio = (await admin("saveTeamRoom", { name: "Release room", members: ["writer", "coder"], turnBudget: 6 })).room;
await admin("postTeamMessage", { room: studio.id, text: "@writer @coder Who takes the release notes for 0.4?" });
await until("the room's replies", async () => (await admin("teamRoom", { id: studio.id })).messages.length >= 3);
const failing = (await admin("createTeamTask", { room: own.coder, assignee: "coder", title: "Migrations run on a fresh database", goal: "TASK_FAIL: make every migration run on a fresh database, with a test.", dependsOn: [], gates: ["bun test db/ # gate-fail"] })).task;
await until("Coder's task to end", ended(failing.id));
await admin("postTeamMessage", { room: own.researcher, text: "Take your time: what do other agents do about context rot?" });
// Operator proposes work, so one agent waits for your approval.
own.operator = (await admin("directAgent", { id: "operator" })).room.id;
await admin("postTeamMessage", { room: own.operator, text: "Could you propose what the release needs from you?" });
await until("Operator's proposal", async () => (await admin("team")).tasks.some((t: { assignee: string; status: string }) => t.assignee === "operator" && t.status === "proposed"));
await until("Researcher to start thinking", async () => (await admin("team")).deliveries.some((d: { status: string; agent: string }) => d.agent === "researcher" && d.status === "running"));

// ---------- what needs you ----------
// A fact about you the primary noticed (an agent's memory, so only proposed), waiting in the Inbox for you to keep.
{
  const noticer = (await admin("mintArm", { label: "dev-noticer" })) as { token: string };
  await call(noticer.token, "remember", { text: "Writes in British English.", tags: ["about-you"] });
}
// An agent asks for your approval for an outward call (a connector's post), and the primary asks for a key.
const forge = { id: "forge", label: "Forge", origin: `http://127.0.0.1:${upstream.port}`, auth: { secret: "forge", scheme: "bearer" }, tools: { post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } } };
await admin("setConnector", { id: "forge", manifest: forge });
await admin("setSecret", { name: "forge", value: "fake-forge-key-for-tests-only", provider: "forge" });
const { token: bot } = await admin("mintArm", { label: "release-bot", scopes: ["connect"] });
/** The approvals held for you, oldest first (GET /__dev/approvals). */
const heldApprovals: string[] = [];
const asked = await call(bot, "callConnector", { connector: "forge", tool: "post", args: { text: "Invincible 0.4: sync survives a dropped connection." }, why: "Announce the release once its checks pass." });
if (asked.status !== "asked") throw new Error(`the agent's call wasn't held for you: ${JSON.stringify(asked)}`);
if (typeof asked.action === "string") heldApprovals.push(asked.action);
await admin("requestSecret", { name: "github-token", purpose: "To open the pull request for the sync fix." });
// A rule of yours that tells you, and a command of one of its runs it matched: a notice in the Inbox.
await admin("setRule", { name: "pushes", does: "tell", words: ["git"], contains: "push" });
await admin("ruleTold", { run: "q-release", rule: "pushes", command: "git push origin release/0.4", exitCode: 0 });

// ---------- --heavy: a busy fleet ----------
/** A message to the primary, its answer streamed to its end: the kept chat it is in. */
const chatOnce = async (input: Record<string, unknown>): Promise<string | null> => {
  const response = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify(input) });
  if (!response.ok) throw new Error(`chat: ${response.status} ${await response.text()}`);
  let kept: string | null = null;
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data:")) continue;
    const event = JSON.parse(line.slice(5)) as { type?: string; id?: string; conversation?: string };
    if (event.type === "conversation" && event.id) kept = event.id;
    if (event.type === "turn" && event.conversation) kept = event.conversation;
  }
  return kept;
};
/** One of --heavy's tasks that ended proven, for the pictures. */
let provenFixture: string | null = null;
/** --heavy's kept chats with the primary (GET /__dev/chats). */
const longChats: string[] = [];
let shownChat: string | null = null;
/** --heavy's chat where your agent gave two tasks (GET /__dev/chats): one proven and shipped, the other reviewed. */
let givenChat: string | null = null;
/** How many tasks /__dev/give has had given. */
let gaveParts = 0;
/** The task that chat gave which was shipped as its pull request (GET /__dev/tasks). */
let shippedFixture: string | null = null;
/** How many words /__dev/say has written. */
let said = 0;
if (heavy) {
  const started = Date.now();
  const more = [
    { id: "designer", name: "Designer", role: "planner", instructions: "Keeps the apps' screens consistent, and measures them." },
    { id: "tester", name: "Tester", role: "engineer", instructions: "Writes the failing test first, then hands it over." },
    { id: "ops", name: "Ops", role: "engineer", instructions: "Keeps the nodes up, their backups taken and their disks clear." },
    { id: "docs", name: "Docs", role: "planner", instructions: "Writes what each change means for whoever reads the docs next." },
  ];
  for (const agent of more) await admin("saveAgent", agent);
  for (const { id } of more) own[id] = (await admin("directAgent", { id })).room.id;
  // A hundred more tasks: proven (a gate failed before the work and passes after), reviewed but not proven (each gate
  // passed before), failed, and queued behind Builder's, which never ends.
  const subjects = ["the importer", "sync", "the ledger", "pairing", "the vault", "the fleet view", "backups", "the gateway", "notifications", "the CLI"];
  const plan: { agent: string; kind: "prove" | "keep" | "fail" | "queue" }[] = [
    ...Array.from({ length: 30 }, (_, i) => ({ agent: ["writer", "designer", "tester", "ops", "docs"][i % 5]!, kind: "prove" as const })),
    ...Array.from({ length: 35 }, (_, i) => ({ agent: ["writer", "designer", "tester", "ops", "docs"][i % 5]!, kind: "keep" as const })),
    ...Array.from({ length: 25 }, (_, i) => ({ agent: ["coder", "tester"][i % 2]!, kind: "fail" as const })),
    ...Array.from({ length: 10 }, () => ({ agent: "builder", kind: "queue" as const })),
  ];
  const given: string[] = [];
  for (const [i, { agent, kind }] of plan.entries()) {
    const subject = subjects[i % subjects.length]!;
    const key = `h${i}`;
    const goal = kind === "prove" ? `TASK_PROVE_${key}: make ${subject} handle the case its test names, with that test.` : kind === "keep" ? `TASK_KEEP: tidy ${subject}, keeping its tests green.` : kind === "fail" ? `TASK_FAIL: make ${subject} run on a fresh database, with a test.` : `TASK_SYNC: make ${subject} resume after a dropped connection.`;
    const gates = kind === "prove" ? [`bun test ${subject.replace(/^the /, "").replace(/ /g, "-")} # gate-prove-${key}`] : kind === "keep" ? [`bun test # gate-keep`] : kind === "fail" ? ["bun test db/ # gate-fail"] : ["test -f result.txt # gate-sync"];
    const title = `${["Fix", "Check", "Speed up", "Harden", "Document"][i % 5]} ${subject} (${i + 1})`;
    given.push((await admin("createTeamTask", { room: own[agent], assignee: agent, title, goal, dependsOn: [], gates })).task.id);
  }
  await until("the heavy fixture's tasks to end", async () => {
    const tasks = (await admin("team")).tasks as { id: string; assignee: string; status: string }[];
    return given.every((id) => { const t = tasks.find((task) => task.id === id); return !t || t.assignee === "builder" || !["queued", "running"].includes(t.status); });
  }, 600_000);
  provenFixture = given[0] ?? null;
  // A chat where your agent gives two tasks at once (the card of what it gave under its answer, and their run's timeline),
  // before the long chats, so the latest stays the one that shows what an answer can hold. Its agent doesn't write first
  // there as they end (where the node has the switch). One of them, once proven, is shipped as its pull request (as the
  // node's markShipped writes it, on the task's own record), and one approval of yours is sent with its receipt (as a
  // connector writes one): their receipts, in its thread and in Needs you's recent decisions.
  if (routes.teamFirst) await admin("teamFirst", { on: false });
  // (The day's $1 is spent by now: room for what it gives, then the budget the usage meter shows again.)
  await admin("setUsageBudget", { usd: 1000, per: "day" });
  givenChat = await chatOnce({ save: true, messages: [{ role: "user", content: `Have the agents ${GIVE_TWO}.` }] });
  const gaveTwo = ((await admin("team")).tasks as { id: string; title: string }[]).filter((task) => task.title === "Restore the last workspace" || task.title === "Check the missing-file case");
  await until("the tasks the chat gave to end", async () => (await Promise.all(gaveTwo.map((task) => ended(task.id)()))).every(Boolean), 120_000).catch((error) => say((error as Error).message));
  await admin("setUsageBudget", { usd: 1, per: "day" });
  // Write-first on again once the node has let both ends be (it looks at them on its own tick), as every other test has it.
  if (routes.teamFirst) {
    const { Database } = await import("bun:sqlite");
    const chats = new Database(join(home.dir, "chats.db"), { readonly: true });
    await until("the ends of what the chat gave to be let be", () => gaveTwo.length > 0 && chats.query<{ n: number }, [string]>("SELECT count(*) AS n FROM handoffs WHERE conversation = ? AND told IS NOT NULL").get(givenChat ?? "")?.n === gaveTwo.length, 90_000).catch((error) => say((error as Error).message));
    chats.close();
    await admin("teamFirst", { on: true });
  }
  const restore = gaveTwo.find((task) => task.title === "Restore the last workspace");
  const check = gaveTwo.find((task) => task.title === "Check the missing-file case");
  {
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(home.dir, "team.db"));
    // Their runs as long as a real one's, in the moments before they ended (a stand-in's take a second): the check given,
    // begun a second later and done in 42 s; the restore given a second after it, begun at 3 s and done at 1 min 30 s.
    const records = ((await admin("team")).tasks as { id: string; record?: { endedAt: number } }[]).filter((task) => task.id === restore?.id || task.id === check?.id);
    const given = Math.max(Date.now() - 120_000, ...records.map((task) => task.record?.endedAt ?? 0)) - 93_000;
    const timed = db.query("UPDATE team_jobs SET created_at = ?, data = json_set(json_set(data, '$.record.startedAt', ?), '$.record.endedAt', ?) WHERE id = ? AND json_extract(data, '$.record') IS NOT NULL");
    if (check) timed.run(given, given + 1_000, given + 43_000, check.id);
    if (restore) timed.run(given + 1_000, given + 3_000, given + 93_000, restore.id);
    if (restore) {
      db.query("UPDATE team_jobs SET data = json_set(data, '$.shipped', json(?)) WHERE id = ?").run(JSON.stringify({ url: "https://github.com/example/workspace/pull/128", pr: 128 }), restore.id);
      shippedFixture = restore.id;
    }
    db.close();
  }
  const sent = `a_${"S".repeat(22)}`;
  daemon!.store.emit(daemon!.identity, "action.requested", { id: sent, connector: "github", tool: "create_pull_request", args: { title: "Restore the last workspace", base: "main" }, class: "outward", target: "example/workspace", by: "loop:release", why: "Open the pull request for the workspace restore.", expires: Date.now() + 3_600_000 });
  daemon!.store.emit(daemon!.identity, "action.decided", { id: sent, verdict: "approved", note: "Draft only, please." }, { trust: "owner" });
  daemon!.store.emit(daemon!.identity, "action.done", { id: sent, ok: true, status: 201, receipt: "201 Created\nhttps://github.com/example/workspace/pull/128" });
  // Long chats with the primary: three of twenty-five exchanges each, and one that shows what an answer can hold.
  for (const topic of ["the 0.4 release", "the sync engine", "the nodes' disks"]) {
    let conversation: string | null = null;
    for (let n = 1; n <= 25; n++) {
      const message = { role: "user", content: `SEED ${n}: where are we with ${topic}? (${n} of 25)` };
      conversation = await chatOnce(conversation ? { conversation, messages: [message] } : { save: true, messages: [message] });
    }
    if (conversation) longChats.push(conversation);
  }
  shownChat = await chatOnce({ save: true, messages: [{ role: "user", content: "Show me what the release looks like." }] });
  // More approvals waiting: the release bot's posts, each held for you.
  for (const text of ["Sync survives a dropped connection: thanks to everyone who tested it.", "The importer now reads ISO 8601 dates.", "Backups are taken daily on every node.", "0.4 is out: here is what changed."]) {
    const held = await call(bot, "callConnector", { connector: "forge", tool: "post", args: { text }, why: "Tell people what shipped." });
    if (typeof held.action === "string") heldApprovals.push(held.action);
  }
  await admin("requestSecret", { name: "npm-token", purpose: "To publish the CLI's package." });
  say(`heavy: ${more.length + agents.length} agents, ${given.length} more tasks, 4 long chats, 5 approvals (${Math.round((Date.now() - started) / 1000)} s)`);
}

// ---------- its own event loop: how late its ticks came ----------
/**
 * The dev node's own event loop, ticked each LAG_TICK_MS: each tick over LAG_TOLD_MS late, and each minute's worst, kept
 * (GET /__dev/lag) and written to <dir>/lag.log with its time. The node beats each 1.5 s and the app renews its stream after
 * 4.5 s with none, so a tick some 3 s late is a renewal at rest (CI 3822, 28 November 2026: three in a busy minute), and
 * testRequestsAtRest says what this saw in its minute: a failure says whether the node itself went silent.
 */
const LAG_TICK_MS = 100;
const LAG_TOLD_MS = 1000;
const lagLate: { at: number; ms: number }[] = [];
const lagMinutes: { at: number; worst: number }[] = [];
let lagWorst = 0;
{
  const log = join(dir, "lag.log");
  let last = performance.now();
  let minute = Date.now();
  setInterval(() => {
    const now = performance.now();
    const late = Math.round(now - last - LAG_TICK_MS);
    last = now;
    lagWorst = Math.max(lagWorst, late);
    if (late > LAG_TOLD_MS) {
      lagLate.push({ at: Date.now(), ms: late });
      appendFileSync(log, `${new Date().toISOString()} a tick ${late} ms late\n`);
    }
    if (Date.now() - minute >= 60_000) {
      lagMinutes.push({ at: Date.now(), worst: lagWorst });
      appendFileSync(log, `${new Date().toISOString()} the minute's worst: ${lagWorst} ms\n`);
      lagWorst = 0;
      minute = Date.now();
    }
  }, LAG_TICK_MS);
}

// ---------- the app's way in: a front that counts, and can go silent ----------
/** Every request the app sent through the front (its /api ones; the dev node's own go straight to the node). */
const requests: { at: number; method: string; path: string; status: number; ms: number }[] = [];
/** A dead link while on: nothing goes through either way, as a half-open connection carries nothing. */
let blackhole = false;
/** The app's requests a dead link holds at the front now, each as it came: said by /__dev/requests. */
const waiting = new Set<{ at: number; method: string; path: string }>();
let unblocked: (() => void)[] = [];
/** What whoami says your agent is called, in what the app reads (null: as the node says), and the app's streams open. */
let primaryName: string | null = null;
const streams = new Set<AbortController>();
/** A node of yours, never here, that handed tasks over in what the app reads (POST /__dev/handed). */
const LAPTOP = { id: `n_${"h".repeat(43)}`, name: "laptop" };
let handed = false;
/** The paths whose next answer is lost on its way back (POST /__dev/lose). */
const losing = new Set<string>();
const through = (): Promise<void> => (blackhole ? new Promise((go) => unblocked.push(go)) : Promise.resolve());
const nodeOrigin = `http://127.0.0.1:${proxyPort}`;
let pokes = 0;
let loops = 0;
const { p256 } = (await import(Bun.resolveSync("@noble/curves/nist.js", join(import.meta.dir, "../../../packages/core/src")))) as typeof import("../../../packages/core/node_modules/@noble/curves/nist.js");
/** A device asks to join, by the name given: something that needs you, as soon as the node takes it. */
const askToJoin = async (name: string): Promise<number> => {
  const asking = core.decodeInvite((await admin("createInvite", { kind: "client" })).invite);
  const fields: core.PairRequestFields = { invite: asking.i, device: core.clientIdFromKey(p256.getPublicKey(p256.utils.randomSecretKey(), false)), name, kind: "client" };
  const response = await fetch(`${nodeOrigin}/link/pair/request`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...fields, proof: core.pairProof(core.fromB64u(asking.s), fields) }) });
  await response.text();
  return response.status;
};
/** The Easy Connect asks waiting (pairing rows whose invite is a sign-in's). */
const ssoAsks = async () =>
  ((await admin("pairings")) as { pairings: core.PairingView[] }).pairings
    .filter((ask) => ask.invite.startsWith("sso.") && ask.via)
    .map((ask) => ({ invite: ask.invite, name: ask.name, device: ask.device, sas: ask.sas, via: ask.via, scopes: ask.scopes ?? [] }));
let signIns = 0;
/**
 * A device of its own signing in with GitHub, as a phone does (core's connect.ts): its start signed with its key and
 * committed to a verifier, GitHub's stand-in, the node's confirmation page confirmed (a same-origin post, as Safari's),
 * then its finish signed for the node the start proved. What a sign-in never grants waits after as its ask.
 */
const signInElsewhere = async (name: string): Promise<{ name: string; device: string; sas: string | null }> => {
  const secret = p256.utils.randomSecretKey();
  const device = core.clientIdFromKey(p256.getPublicKey(secret, false));
  const verifier = core.b64u(crypto.getRandomValues(new Uint8Array(32)));
  const fields: core.SsoStartFields = { provider: "github", device, name, returnTo: "native", clientCommitment: core.sha256B64u(verifier), challenge: core.nodeChallenge(), ts: Date.now() };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json();
    if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(answer)}`);
    return answer;
  };
  const begun = (await post("/connect/sso/start", { ...fields, sig: core.b64u(core.signP256(secret, core.ssoStartSigningInput(fields))) })) as core.SsoStartResponse;
  const back = (await fetch(begun.authorizeUrl, { redirect: "manual" })).headers.get("location") ?? "";
  const page = await (await fetch(back, { redirect: "manual" })).text();
  const confirm = page.match(/name="confirm" value="([^"]+)"/)?.[1] ?? "";
  const confirmed = await fetch(`${origin}/connect/sso/confirm`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin, "sec-fetch-site": "same-origin" },
    body: new URLSearchParams({ tx: begun.tx, confirm, action: "connect" }),
  });
  const answer = core.parseConnectLink(confirmed.headers.get("location") ?? "");
  if (answer?.kind !== "sso-callback" || !answer.ticket) throw new Error(`the node's page gave no ticket: ${confirmed.status}`);
  const challenge = core.nodeChallenge();
  const ts = Date.now();
  const sig = core.b64u(core.signP256(secret, core.ssoFinishSigningInput({ tx: begun.tx, ticketHash: core.sha256B64u(answer.ticket), device, node: begun.node, challenge, ts })));
  const finished = (await post("/connect/sso/finish", { tx: begun.tx, ticket: answer.ticket, device, clientVerifier: verifier, challenge, ts, sig })) as core.SsoFinishResponse;
  say(`"${name}" signed in with GitHub (${device.slice(0, 10)}…)${finished.awaiting ? `, and asks for ${finished.awaiting.scopes.join(", ")}: ${finished.awaiting.code}` : ""}`);
  return { name, device, sas: finished.awaiting?.code ?? null };
};
let invite: { url: string; invite: string };
const appInvites = new Set<string>();
const front = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 255,
  fetch: async (req) => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__dev/")) {
      const control = url.pathname.slice("/__dev/".length);
      // A fresh invite each time, each let in by itself with --auto-approve: a run's simulators each pair with their own.
      if (control === "invite") {
        const fresh = (await admin("createInvite", { kind: "client", origin: `http://127.0.0.1:${front.port}`, scopes: core.CLIENT_DEFAULT_SCOPES })) as { url: string; invite: string };
        appInvites.add(core.decodeInvite(fresh.invite).i);
        return new Response(fresh.url);
      }
      if (control === "lag") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return Response.json({ now: Date.now(), late: lagLate.filter((t) => t.at >= since), minutes: lagMinutes.filter((m) => m.at >= since), current: lagWorst });
      }
      if (control === "requests") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return Response.json({ now: Date.now(), requests: requests.filter((r) => r.at >= since), waiting: [...waiting] });
      }
      if (control === "name" && req.method === "POST") {
        primaryName = url.searchParams.get("name") || null;
        for (const stream of streams) stream.abort();
        say(`your agent is called ${primaryName ?? "what its node calls it"}`);
        return Response.json({ name: primaryName });
      }
      if (control === "lose" && req.method === "POST") {
        const path = url.searchParams.get("path") ?? "";
        losing.add(path);
        return Response.json({ path });
      }
      if (control === "slow" && req.method === "POST") {
        const route = url.searchParams.get("route") ?? "";
        const ms = Number(url.searchParams.get("ms") ?? 0) || 0;
        if (!(route in routes)) return new Response("no such route", { status: 404 });
        slow.set(route, ms);
        return Response.json({ route, ms });
      }
      if (control === "handed" && req.method === "POST") {
        handed = url.searchParams.get("on") === "1";
        return Response.json({ on: handed });
      }
      if (control === "blackhole" && req.method === "POST") {
        blackhole = url.searchParams.get("on") === "1";
        if (!blackhole) for (const go of unblocked.splice(0)) go();
        say(`the link is ${blackhole ? "dead (a black hole)" : "back"}`);
        return Response.json({ blackhole, at: Date.now() });
      }
      // A task given from a chat and held at its first command, for the card's ⋯ (stopped there: its agent is free again).
      // Each a part of its own: work you stopped isn't given again that day.
      if (control === "give" && req.method === "POST") {
        const title = `Check the importer's dates (part ${++gaveParts})`;
        await admin("setUsageBudget", { usd: 1000, per: "day" });
        const chat = await chatOnce({ save: true, messages: [{ role: "user", content: `Hand the importer's dates to an agent (part ${gaveParts}).` }] });
        await admin("setUsageBudget", { usd: 1, per: "day" });
        const task = ((await admin("team")).tasks as { id: string; title: string }[]).find((one) => one.title === title);
        return task ? Response.json({ chat, task: task.id }) : new Response(`your agent gave no "${title}"`, { status: 500 });
      }
      // The designer's work in a repository or not: only while a picture needs what it changed read (a repository's task
      // wants the GitHub connector, so none given meanwhile would end well).
      if (control === "repository" && req.method === "POST") {
        const on = url.searchParams.get("on") === "1";
        await admin("saveAgent", { id: "designer", name: "Designer", role: "planner", instructions: "Keeps the apps' screens consistent, and measures them.", ...(on ? { repository: "https://github.com/example/workspace" } : {}) });
        return Response.json({ on });
      }
      if (control === "tasks") return Response.json({ working: syncing.id, failed: failing.id, proven: provenFixture, shipped: shippedFixture });
      if (control === "approvals") return Response.json({ ids: heldApprovals });
      if (control === "model") return Response.json({ lastWordAt: modelLastWordAt });
      if (control === "chats") return Response.json({ long: longChats, shown: shownChat, given: givenChat });
      if (control === "say" && req.method === "POST") {
        const room = own[url.searchParams.get("agent") ?? "builder"];
        if (!room) return new Response("no such agent's room", { status: 404 });
        await admin("postTeamMessage", { room, text: `A word from another device of yours (${++said}).` });
        return Response.json({ room, at: Date.now() });
      }
      if (control === "demo" && req.method === "POST") {
        const n = demoOf.size + 1;
        const task = (await admin("createTeamTask", { room: own.writer, assignee: "writer", title: "Sync resumes after a dropped link", goal: `TASK_PROVE_d${n} TASK_DEMO_STEPS demo-${n}: make sync resume after a dropped connection, with the test that drops it.`, dependsOn: [], gates: [`bun test sync # gate-prove-d${n}`] })).task;
        demoOf.set(task.id, `demo-${n}`);
        return Response.json({ task: task.id });
      }
      if (control === "demo/fail" && req.method === "POST") {
        const n = demoOf.size + 1;
        const task = (await admin("createTeamTask", { room: own.writer, assignee: "writer", title: "The importer's types match", goal: `TASK_KEEP TASK_DEMO_STEPS demo-${n}: make the importer's types match its callers, with the typecheck.`, dependsOn: [], gates: ["bun test importer # gate-demo-pass", "bun run typecheck # gate-demo-fail"] })).task;
        demoOf.set(task.id, `demo-${n}`);
        return Response.json({ task: task.id });
      }
      if (control === "demo/until" && req.method === "POST") {
        const task = url.searchParams.get("task") ?? "";
        const want = url.searchParams.get("state") ?? "";
        const demo = demoOf.get(task);
        if (!demo || !["running", "review", "done", "failed"].includes(want)) return Response.json({ error: "no such demo task, or state" }, { status: 400 });
        const deadline = Date.now() + 240_000;
        while (Date.now() < deadline) {
          const status = ((await admin("team")).tasks as { id: string; status: string }[]).find((t) => t.id === task)?.status;
          const held = demoHeld.filter((step) => step.demo === demo);
          if (want === "review" ? held.some((step) => step.at === "review") : status === want) return Response.json({ status, held: held.map((step) => step.at) });
          // What holds it short of there is let go: nothing while it's asked to be at work, its review only when asked past it.
          const next = want === "running" ? undefined : held.find((step) => want !== "review" || step.at !== "review");
          if (next) {
            demoHeld.splice(demoHeld.indexOf(next), 1);
            next.go();
          }
          await Bun.sleep(250);
        }
        return Response.json({ error: `the demo didn't reach ${want} in four minutes` }, { status: 504 });
      }
      if (control === "sso/ask" && req.method === "POST") {
        return Response.json(await signInElsewhere(url.searchParams.get("name") ?? `Pixel ${++signIns}`));
      }
      if (control === "sso/asks") return Response.json({ asks: await ssoAsks() });
      if (control === "sso/tidy" && req.method === "POST") {
        const asks = await ssoAsks();
        for (const ask of asks) await admin("rejectPairing", { invite: ask.invite, device: ask.device });
        const { notices } = (await admin("notices")) as { notices: { key: string }[] };
        const alerts = notices.filter((notice) => notice.key.startsWith("sso-enrolled:"));
        for (const notice of alerts) await admin("dismissNotice", { key: notice.key });
        return Response.json({ rejected: asks.length, dismissed: alerts.length });
      }
      if (control === "poke" && req.method === "POST") {
        const label = `Poke ${++pokes} iPad`;
        const status = await askToJoin(label);
        return Response.json({ label, at: Date.now(), status });
      }
      if (control === "agents" && req.method === "POST") {
        const want = Math.min(20, Math.max(0, Math.floor(Number(url.searchParams.get("count") ?? 0)) || 0));
        const team = (await admin("team")) as { agents: { id: string }[]; rooms: { direct?: boolean }[] };
        const have = new Set(team.agents.map((agent) => agent.id));
        const jobs = [
          ["analyst", "Analyst", "Reads the numbers behind each release and says what moved."],
          ["auditor", "Auditor", "Checks what the others ship against the rules it was given."],
          ["curator", "Curator", "Keeps the fleet's notes tidy and finds what was said before."],
          ["editor", "Editor", "Edits the docs and the release notes for plain words."],
          ["scout", "Scout", "Looks for what changed upstream and what it breaks here."],
          ["steward", "Steward", "Keeps the budgets and says when one runs low."],
          ["translator", "Translator", "Puts the app's words into the languages it ships in."],
          ["archivist", "Archivist", "Files what each task proved where it can be found again."],
          ["mentor", "Mentor", "Explains the codebase to whoever asks, with its references."],
          ["herald", "Herald", "Says what each release changed, to whoever needs to hear it."],
        ] as const;
        for (const [id, name, instructions] of jobs) {
          if (have.size >= want) break;
          if (have.has(id)) continue;
          await admin("saveAgent", { id, name, role: "planner", instructions });
          have.add(id);
        }
        return Response.json({ count: have.size, rooms: team.rooms.filter((room) => !room.direct).length });
      }
      if (control === "loop" && req.method === "POST") {
        const { draft } = (await admin("draftLoop", { name: `standup-${++loops}`, schedule: "0 9 * * 1-5", tz: "UTC", task: { kind: "tell", text: "Stand up: what moved yesterday, what's next" }, wakes: [{ kind: "webhook" }], label: "Morning stand-up", why: "You asked for a nudge each weekday morning." })) as { draft: { id: string } };
        return Response.json({ draft: draft.id });
      }
      return new Response("not found", { status: 404 });
    }
    if (blackhole) {
      const held = { at: Date.now(), method: req.method, path: url.pathname + url.search };
      if (url.pathname.startsWith("/api/")) waiting.add(held);
      await through();
      waiting.delete(held);
    }
    const entry = { at: Date.now(), method: req.method, path: url.pathname + url.search, status: 0, ms: 0 };
    if (url.pathname.startsWith("/api/")) requests.push(entry);
    const headers = new Headers(req.headers);
    headers.delete("host");
    const whoami = url.pathname === "/api/whoami" && primaryName !== null;
    const told = handed && (url.pathname === "/api/team" || url.pathname === "/api/fleet");
    if (whoami || told) headers.delete("accept-encoding");
    const stream = url.pathname === "/api/live" ? new AbortController() : null;
    if (stream) streams.add(stream);
    const gone = stream ? AbortSignal.any([req.signal, stream.signal]) : req.signal;
    gone.addEventListener("abort", () => stream && streams.delete(stream));
    const upstream = await fetch(nodeOrigin + url.pathname + url.search, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      signal: gone,
      redirect: "manual",
      // As it came: compressed bodies pass through compressed.
      decompress: false,
    } as RequestInit);
    entry.status = upstream.status;
    if (losing.delete(url.pathname)) {
      // (Done, and answered: none of it reaches the app but its connection's end.)
      await upstream.arrayBuffer();
      entry.status = 0;
      return new Response(new ReadableStream({ pull: (out) => out.error(new Error("the answer was lost")) }), { headers: { "content-type": "application/json" } });
    }
    if (whoami && upstream.ok) return Response.json({ ...((await upstream.json()) as Record<string, unknown>), primaryName }, { headers: { date: upstream.headers.get("date") ?? new Date().toUTCString() } });
    if (told && upstream.ok) {
      const said = (await upstream.json()) as { tasks?: { id: string; status: string; givenBy?: string; proposedBy?: string }[]; devices?: object[] };
      const by = core.handedBy(LAPTOP.id);
      const proposal = said.tasks?.find((task) => task.status === "proposed");
      if (proposal) proposal.givenBy = proposal.proposedBy = by;
      const working = said.tasks?.find((task) => task.id === syncing.id);
      if (working) working.givenBy = by;
      if (said.devices) said.devices.push({ ...said.devices[0], ...LAPTOP });
      return Response.json(said);
    }
    const passed = upstream.body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, out) {
          await through();
          out.enqueue(chunk);
        },
        flush() {
          entry.ms = Date.now() - entry.at;
        },
      }),
    );
    return new Response(passed ?? null, { status: upstream.status, headers: upstream.headers });
  },
});
servers.push(front);

// ---------- pairing ----------
const origin = `http://127.0.0.1:${front.port}`;
invite = await admin("createInvite", { kind: "client", origin, scopes: core.CLIENT_DEFAULT_SCOPES });
/** The app's own invites, by their ids (invite.txt's, and each /__dev/invite gave): a request made with one is an app's. */
appInvites.add(core.decodeInvite(invite.invite).i);
// Easy Connect, with GitHub's stand-in: the node's public address is the front's, where the app comes in.
await admin("setPublicOrigin", { origin });
await admin("setSsoProvider", { provider: "github", clientId: "Iv1.dev-node-stand-in", clientSecret: GITHUB_SECRET, allowed: [{ id: GITHUB_USER.id, label: GITHUB_USER.login }] });
writeFileSync(join(dir, "invite.txt"), `${invite.url}\n`);
writeFileSync(join(dir, "front.txt"), `${origin}\n`);
say(`node keep (fleet homelab) at ${origin}`);
say(`invite: ${invite.url}`);
say(`Easy Connect: Continue with GitHub (a stand-in at ${github}, signing you in as ${GITHUB_USER.login}) at ${origin}`);
say(`(also in ${join(dir, "invite.txt")}; approve a request with: echo <code> > ${join(dir, "approve")}${autoApprove ? ", or it is let in by itself (--auto-approve)" : ""})`);

// A second device asks too once the app is in, so the app's Inbox has a device to answer: a fake key, a code of its own.
let appPaired = false;
const approveFile = join(dir, "approve");
const seen = new Set<string>();
for (;;) {
  const { pairings } = (await admin("pairings")) as { pairings: core.PairingView[] };
  for (const pending of pairings) {
    if (!seen.has(pending.device)) {
      seen.add(pending.device);
      say(`pairing request: "${pending.name}" (${pending.kind}) shows ${pending.sas}`);
      if (!appPaired) writeFileSync(join(dir, "pairing.txt"), `${pending.sas}\n`);
    }
  }
  const asked = existsSync(approveFile);
  const letIn = autoApprove ? pairings.find((pending) => appInvites.has(pending.invite)) : undefined;
  if ((!appPaired && asked) || letIn) {
    const code = !letIn && asked ? readFileSync(approveFile, "utf8").replace(/\D/g, "") : null;
    if (!letIn && asked) unlinkSync(approveFile);
    // (Let in by itself: a request made with one of the apps' invites, whatever its code.)
    const match = letIn ?? pairings.find((pending) => pending.sas.replace(/\s/g, "") === code);
    if (!match) say(`no request shows ${code}: nothing approved`);
    else {
      await admin("approvePairing", { invite: match.invite, device: match.device });
      appInvites.delete(match.invite);
      rmSync(join(dir, "pairing.txt"), { force: true });
      say(`approved "${match.name}" (${match.device.slice(0, 10)}…)${letIn ? " by itself (--auto-approve)" : ""}`);
      if (!appPaired) say(`a second device asks to join: ${await askToJoin("Invincible app on iPad")}`);
      appPaired = true;
    }
  }
  await sleep(500);
}
