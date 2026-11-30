#!/usr/bin/env bun
/*
 * The Android app held to its performance budgets (apps/android/perf/Budgets.json), on an emulator against a dev node
 * with a busy fleet (apps/apple/scripts/dev-node.ts --heavy --auto-approve), its front reached with adb reverse:
 *   - cold start: am start -W's TotalTime, the median of five (one that gives no time is said, and counted out);
 *   - ready to use: Android's own "Fully drawn" (the app's reportFullyDrawn, once what it opens on is drawn), the median
 *     of five cold starts: the list with its rows, as the launcher opens it, and your agent's kept chat (twenty-five
 *     exchanges) with its turns and its composer, opened by its link as a notification opens it;
 *   - requests at rest: what the app asks the dev node's counting front in a minute with its first screen in front (the
 *     primary's conversation, since 27 November 2026) and nothing changing;
 *   - screens at rest: an agent's page, a task's at work, failed and ended, and a kept chat, each opened by its link from
 *     a cold start, as a notification opens it, and given a minute with nothing done, every request counted by its path.
 *     A screen reads what it shows only as the live stream says its topic moved, as the web's pages do: its room no
 *     oftener than the app reads the team it is part of, a task's trail no oftener than that either (the node writes each
 *     line with its task's entry in the team), the chat's under way no oftener than it reads the team and the chats (each
 *     one more: a move just before the minute began);
 *   - words shown: yours written in an agent's room on the node, as from another device (/__dev/say), until that agent's
 *     page in front shows them, by its own mark in the log (PerfProbe), three times: an event's time from the node to the
 *     screen, as a room carries it;
 *   - an answer of your agent's: three asked in its chat as a person asks (typed, Send), each timed from Send to its first
 *     words drawn, and from the stand-in model's last word (the dev node's /__dev/model, the Mac's clock, the emulator's set
 *     against it) to its last drawn, by the app's own marks (PerfProbe); and the janky frames from its first words drawn
 *     to its last;
 *   - a change shown: a device asking to join (/__dev/poke) until the app's count of what needs you says it, by its own
 *     mark in the log (PerfProbe: debuggable builds and the benchmark build only), three times;
 *   - a dead link: the front a black hole (/__dev/blackhole) until the app says it can't reach its node, then back, three
 *     times, each after the link has been up half a minute (one cut sooner backs off, by the shared rule);
 *   - the list scrolled: dumpsys gfxinfo's janky frames over eight swipes down and up on the app's first screen, the list
 *     (a phone's whole screen), with twenty agents on the node beside the fleet's rooms: more rows than it holds;
 *   - the list's search and + within reach: on the app's first screen, the list (a phone's whole screen, a tablet's
 *     sidebar), each found by its words in the accessibility tree, its top in the screen's bottom quarter (the owner's
 *     word of 28 November 2026: at the list's bottom right, within a thumb's reach); how many aren't, or aren't there;
 *   - New room's Create with the keyboard up: twelve agents on the node, the sheet opened from + as a person opens it, its
 *     name typed on the device's keyboard and an agent ticked; Create's whole button on the screen above the keyboard,
 *     and a tap on it making the room (the lead's word of 28 November 2026: with ten agents it sat below the fold);
 *   - the forms' actions with the keyboard up, on a small phone with large type: the screen made 360 × 640 dp and its
 *     type 1.5 times, each form's field typed in on the device's keyboard, its label whole and its action's whole button
 *     on the screen above the keyboard: Give a task's Give it, Add a key's Seal, a connector's key's Seal it, and Join your node's Ask
 *     to join with an invite pasted (the lead's word of 29 November 2026, after the iPhone's sat under its keyboard);
 *   - your agent's chat as it opens: --heavy's 25-exchange chat by its link from a cold start, with what waits on you, at
 *     the emulator's own size and at 360 × 640 dp: how much of the chat's list the conversation takes, what takes the
 *     rest, and whether its latest exchange (your latest message and what came after) starts on the screen;
 * A number over its limit fails the run (exit 1); a target missed is said in every run. The Mac's load is said beside
 * the numbers: timing on a shared Mac is only as good as its quiet. What was measured is written as each part ends.
 * The renderer that drew the frames (SurfaceFlinger's GLES line) is named beside every number. What moves on screen (the
 * scroll's janky frames) is held only where a GPU draws, as on a phone: launch the emulator with -gpu host. On a software
 * renderer (SwiftShader, which the Device panel's headless boot gets) it is said, marked "software renderer, not a
 * phone", and not held: there even a list with no faces and no bar was 94.9 % janky (Budgets.json).
 * Each number comes from the build phones run, the benchmark build (./gradlew :app:assembleBenchmark: the release's R8 and
 * its shipped profile, not debuggable, the debug key; sh.invincible.bot.benchmark, its profile applied and compiled before
 * the run, as a phone's background dexopt leaves it), but those read from the app's own marks (words shown, a change
 * shown, a dead link: PerfProbe, debuggable builds only), which come from the debug build; both installed and joined to
 * the dev node. Each line names its build, and Budgets.json's builds says the same of each number (the lead's word, 29
 * November 2026: a debug build runs its code through the interpreter and the JIT; its cold start was 2.5 s, the
 * benchmark build's 0.46 to 0.7).
 *
 *   bun apps/android/scripts/perf.ts --front http://127.0.0.1:<port> [--serial emulator-5554] [--out results.json]
 *     [--bench sh.invincible.bot.benchmark]   the benchmark build's package
 *     [--only start,ready,rest,screens,said,answer,stream,change,deadlink,scroll,reach,newroom,keyboard,chatopen]   these parts alone (all of them without it)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frames, window } from "./framestats.ts";

const arg = (name: string, fallback?: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const front = arg("front");
if (!front) throw new Error("--front: the dev node's front, as the app reaches it (http://127.0.0.1:<port>)");
const serial = arg("serial", "emulator-5554")!;
const out = arg("out");
const PARTS = ["start", "ready", "rest", "screens", "said", "answer", "stream", "change", "deadlink", "scroll", "reach", "newroom", "keyboard", "chatopen"] as const;
const only = arg("only")?.split(",").map((part) => part.trim());
for (const part of only ?? []) if (!(PARTS as readonly string[]).includes(part)) throw new Error(`--only: no part ${part} (${PARTS.join(", ")})`);
const doing = (part: (typeof PARTS)[number]) => !only || only.includes(part);
const PKG = "sh.invincible.bot.debug";
const ACTIVITY = `${PKG}/sh.invincible.bot.MainActivity`;
/** The app as phones run it (the lead's word, 29 November 2026): the benchmark build (./gradlew :app:assembleBenchmark: the
 * release's R8 and its shipped profile, not debuggable, the debug key), installed and joined to the dev node beside the
 * debug build. Every part runs on it but those that read the app's own marks (PerfProbe: debuggable builds only), which
 * run on the debug build; Budgets.json's builds says the same of each number, and a run that differs fails. */
const BENCH = arg("bench", "sh.invincible.bot.benchmark")!;
const BENCH_ACTIVITY = `${BENCH}/sh.invincible.bot.MainActivity`;
type Build = "benchmark" | "debug";
const BUILD_OF: Record<(typeof PARTS)[number], Build> = {
  start: "benchmark",
  ready: "benchmark",
  rest: "benchmark",
  screens: "benchmark",
  said: "debug",
  answer: "debug",
  stream: "benchmark",
  change: "debug",
  deadlink: "debug",
  scroll: "benchmark",
  reach: "benchmark",
  newroom: "benchmark",
  keyboard: "benchmark",
  chatopen: "benchmark",
};
const ADB = process.env.ADB ?? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb`;
const budgets = JSON.parse(readFileSync(join(import.meta.dir, "../perf/Budgets.json"), "utf8")) as Record<string, unknown>;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const adb = async (...args: string[]) => (await Bun.$`${ADB} -s ${serial} ${args}`.quiet().nothrow()).stdout.toString();
const load = async () => (await Bun.$`sysctl -n vm.loadavg`.text()).trim();
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const post = (path: string) => fetch(`${front}${path}`, { method: "POST" });
/** The app's requests to the node since then, as the dev node's front counted them. */
const requestsSince = async (since: number) => ((await (await fetch(`${front}/__dev/requests?since=${since}`)).json()) as { requests: { path: string }[] }).requests;
/** The build a part runs on, its package and activity, the other build stopped so only this one is in front (and asks the
 * node anything). */
const runOn = async (part: (typeof PARTS)[number]) => {
  const bench = BUILD_OF[part] === "benchmark";
  await adb("shell", "am", "force-stop", bench ? PKG : BENCH);
  return bench ? { pkg: BENCH, activity: BENCH_ACTIVITY } : { pkg: PKG, activity: ACTIVITY };
};

/** The app's marks (PerfProbe) from now on, as they come: each with the device's own time of it, in ms. */
async function marks(): Promise<{ next: (pattern: RegExp, within: number) => Promise<{ at: number; line: string } | null>; skip: () => void; stop: () => void }> {
  await adb("logcat", "-c");
  const proc = Bun.spawn([ADB, "-s", serial, "logcat", "-v", "epoch", "-s", "InvinciblePerf:I"], { stdout: "pipe" });
  const seen: { at: number; line: string }[] = [];
  (async () => {
    const reader = proc.stdout.getReader();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      rest += new TextDecoder().decode(value);
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const at = Number(/^\s*(\d+\.\d+)/.exec(line)?.[1]);
        if (Number.isFinite(at)) seen.push({ at: at * 1000, line });
      }
    }
  })();
  let read = 0;
  return {
    next: async (pattern, within) => {
      for (const end = Date.now() + within; Date.now() < end; await sleep(25)) {
        while (read < seen.length) {
          const m = seen[read++]!;
          if (pattern.test(m.line)) return m;
        }
      }
      return null;
    },
    /** What came so far is passed over: the next mark looked for is one from now on. */
    skip: () => {
      read = seen.length;
    },
    stop: () => proc.kill(),
  };
}

/** The device's clock now, in ms (the marks' clock: the emulator's, not the Mac's). */
const deviceNow = async () => Number((await adb("shell", "date", "+%s%3N")).trim());

const results: Record<string, unknown> = { load: await load() };
/** What draws the frames (SurfaceFlinger's GLES line): a GPU's, as a phone's, or a software renderer's, no phone's. */
const gles = /GLES: (.*)/.exec(await adb("shell", "dumpsys", "SurfaceFlinger"))?.[1]?.trim() ?? "unknown";
const software = /SwiftShader|llvmpipe|softpipe/i.test(gles);
const renderer = software ? "a software renderer, not a phone" : `a GPU (${/Translator \(([^)]+)\)/.exec(gles)?.[1] ?? gles})`;
results.renderer = { gles, software };
/** What moves on screen, held only where a GPU draws it: on a software renderer the frames are the renderer's own. */
const DRAWN = new Set(["scrollJankyPercent", "streamJankyPercent"]);
/** What was measured so far, written as each part ends: a later part failing keeps the earlier numbers. */
const save = () => {
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
};
/** Held to the budgets at the end: [name, what was measured, its target, the build it was measured on]. */
const checks: [string, number, number | undefined, Build][] = [];

// The benchmark build, where a part runs on it: there, not debuggable, its shipped profile in place and compiled with
// it, as a phone's background dexopt leaves it (an install alone only verifies it, and the profile is applied later):
// the state most launches see.
if (PARTS.some((part) => doing(part) && BUILD_OF[part] === "benchmark")) {
  if (!(await adb("shell", "pm", "list", "packages", BENCH)).split("\n").some((line) => line.trim() === `package:${BENCH}`)) {
    throw new Error(`--bench: ${BENCH} isn't installed: ./gradlew :app:assembleBenchmark, adb install app/build/outputs/apk/benchmark/app-benchmark.apk, then join it to the dev node`);
  }
  if (/\bDEBUGGABLE\b/.test(await adb("shell", "dumpsys", "package", BENCH))) throw new Error(`--bench: ${BENCH} is debuggable, and a debug build's times are a debug build's`);
  await adb("shell", "am", "broadcast", "-a", "androidx.profileinstaller.action.INSTALL_PROFILE", "-n", `${BENCH}/androidx.profileinstaller.ProfileInstallReceiver`);
  await adb("shell", "cmd", "package", "compile", "-m", "speed-profile", "-f", BENCH);
  const compiled = /\[status=([a-z-]+)\]/.exec((await adb("shell", "dumpsys", "package", "dexopt")).split(`[${BENCH}]`)[1] ?? "")?.[1] ?? "unknown";
  results.benchmark = { package: BENCH, compiled };
  if (compiled !== "speed-profile") console.log(`the benchmark build is compiled ${compiled}, not with its profile: its times are said as they are`);
}

// Cold start. (A start the emulator gives no time for, starved by the Mac's other work, is said and counted out.)
if (doing("start")) {
  const { pkg, activity } = await runOn("start");
  const starts: number[] = [];
  for (let i = 0; i < 5; i++) {
    await adb("shell", "am", "force-stop", pkg);
    await sleep(1500);
    starts.push(Number(/TotalTime: (\d+)/.exec(await adb("shell", "am", "start", "-W", "-n", activity))?.[1] ?? NaN));
    await sleep(3000);
  }
  const timed = starts.filter(Number.isFinite);
  results.coldStartMs = { each: starts, median: timed.length ? median(timed) : NaN, untimed: starts.length - timed.length };
  save();
  checks.push(["coldStartMs", (results.coldStartMs as { median: number }).median, budgets.coldStartTargetMs as number, BUILD_OF.start]);
}

// Ready to use after a cold start (the lead's word, 29 November 2026: the first frame isn't the chat): Android's own
// "Fully drawn" line, which the app's reportFullyDrawn writes once what it opens on is drawn with what it holds (ReportDrawnWhen
// in the list and the chat), read from the log, the median of five each: the list as the launcher opens it, and your
// agent's kept chat (--heavy's long one) by its link, as a notification opens it. One that reports nothing is said and
// counted out; none at all is no number, and fails.
if (doing("ready")) {
  const { pkg, activity } = await runOn("ready");
  const chats = (await (await fetch(`${front}/__dev/chats`)).json()) as { long: string[]; shown: string | null };
  /** One cold start's "Fully drawn", and (a chat's) when the app's read of that chat came back, both from the start. A
   * chat said ready before its read came back (allowing 250 ms for the Mac's and the emulator's clocks) wasn't, and one
   * whose read never went (its welcome drawn in its place: until 29 November 2026 a read asked before the node had proved
   * itself was refused on the phone, and never asked again) was missed: each is counted out, as one that says nothing is. */
  const drawn = async (chat?: string): Promise<{ ms: number; readBack?: number; missed?: boolean }> => {
    await adb("shell", "am", "force-stop", pkg);
    await sleep(1500);
    await adb("logcat", "-c");
    const since = Date.now();
    await adb("shell", "am", "start", "-W", ...(chat ? ["-a", "android.intent.action.VIEW", "-d", `invincible://chat/${chat}`] : []), "-n", activity);
    let ms = NaN;
    for (let tries = 0; tries < 20 && !Number.isFinite(ms); tries++) {
      const said = /Fully drawn [^:\s]+: \+(?:(\d+)s)?(\d+)ms/.exec(await adb("logcat", "-d", "-s", "ActivityTaskManager:I"));
      if (said) ms = Number(said[1] ?? 0) * 1000 + Number(said[2]);
      else await sleep(500);
    }
    if (!chat) return { ms };
    const read = ((await (await fetch(`${front}/__dev/requests?since=${since}`)).json()) as { requests: { at: number; path: string; ms: number }[] }).requests.find((r) => r.path.startsWith("/api/conversations/get"));
    if (!read) return { ms: NaN, missed: true };
    const readBack = read.at + read.ms - since;
    return { ms: ms + 250 < readBack ? NaN : ms, readBack, missed: false };
  };
  const five = async (chat?: string) => {
    const each: number[] = [];
    const readBack: (number | undefined)[] = [];
    let missed = 0;
    for (let i = 0; i < 5; i++) {
      const one = await drawn(chat);
      each.push(one.ms);
      readBack.push(one.readBack);
      if (one.missed) missed += 1;
      await sleep(3000);
    }
    const timed = each.filter(Number.isFinite);
    return { each, median: timed.length ? median(timed) : NaN, untimed: each.length - timed.length, ...(chat ? { readBack, missed } : {}) };
  };
  results.listReadyMs = await five();
  save();
  checks.push(["listReadyMs", (results.listReadyMs as { median: number }).median, budgets.listReadyTargetMs as number, BUILD_OF.ready]);
  if (!chats.long[0]) throw new Error("ready: no kept chat on the node to open (start the dev node with --heavy)");
  results.chatReadyMs = { ...(await five(chats.long[0])), chat: chats.long[0] };
  save();
  checks.push(["chatReadyMs", (results.chatReadyMs as { median: number }).median, budgets.chatReadyTargetMs as number, BUILD_OF.ready]);
  checks.push(["chatOpenMissed", (results.chatReadyMs as { missed: number }).missed, undefined, BUILD_OF.ready]);
}

// At rest: its first screen in front (the primary's conversation), a minute, nothing changing.
if (doing("rest")) {
  const { activity } = await runOn("rest");
  await adb("shell", "am", "start", "-n", activity);
  await sleep(5000);
  const since = Date.now();
  await sleep(60_000);
  const asked = (await requestsSince(since)).length;
  results.requestsAtRestPerMinute = asked;
  save();
  checks.push(["requestsAtRestPerMinute", asked, undefined, BUILD_OF.rest]);
}

// Screens at rest, each opened by its link from a cold start: what each asks in a minute, by path, and whether it read
// only as its topics moved.
if (doing("screens")) {
  const { pkg, activity } = await runOn("screens");
  const tasks = (await (await fetch(`${front}/__dev/tasks`)).json()) as { working: string; failed: string; proven: string | null };
  const chats = (await (await fetch(`${front}/__dev/chats`)).json()) as { long: string[]; shown: string | null };
  const screens: [string, string][] = [["agent", "invincible://agent/builder"], ["task-working", `invincible://task/${tasks.working}`], ["task-failed", `invincible://task/${tasks.failed}`]];
  if (tasks.proven) screens.push(["task-ended", `invincible://task/${tasks.proven}`]);
  if (chats.long[0]) screens.push(["chat-kept", `invincible://chat/${chats.long[0]}`]);
  const atRest: Record<string, { total: number; byPath: Record<string, number>; follows: boolean; why?: string }> = {};
  let unfollowed = 0;
  for (const [name, link] of screens) {
    await adb("shell", "am", "force-stop", pkg);
    await sleep(1500);
    await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", link, "-n", activity);
    // (Its first reads, and the app's, done: a cold start reads everything once.)
    await sleep(15_000);
    const since = Date.now();
    await sleep(60_000);
    const byPath: Record<string, number> = {};
    const asked = await requestsSince(since);
    for (const request of asked) {
      const path = request.path.split("?")[0]!;
      byPath[path] = (byPath[path] ?? 0) + 1;
    }
    const n = (path: string) => byPath[path] ?? 0;
    const why: string[] = [];
    if (n("/api/team/room") > n("/api/team") + 1) why.push(`its room read ${n("/api/team/room")} times, the team ${n("/api/team")}`);
    if (n("/api/team/trail") > n("/api/team") + 1) why.push(`its trail read ${n("/api/team/trail")} times, the team ${n("/api/team")}`);
    if (n("/api/conversations/underway") > n("/api/team") + n("/api/turns") + 1) why.push(`what is under way read ${n("/api/conversations/underway")} times, the team and the chats ${n("/api/team") + n("/api/turns")}`);
    if (why.length) unfollowed += 1;
    atRest[name] = { total: asked.length, byPath, follows: why.length === 0, ...(why.length ? { why: why.join("; ") } : {}) };
    console.log(`${why.length ? "on a timer" : "follows its topics"}  ${name}: ${asked.length} requests in a minute ${JSON.stringify(byPath)}${why.length ? ` (${why.join("; ")})` : ""}`);
  }
  results.screensAtRest = atRest;
  save();
  checks.push(["screensReadingOnATimer", unfollowed, undefined, BUILD_OF.screens]);
}

// Words shown: yours, written on the node as from another device, until the agent's page in front shows them.
if (doing("said")) {
  const { pkg, activity } = await runOn("said");
  await adb("shell", "am", "force-stop", pkg);
  await sleep(1500);
  await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "invincible://agent/builder", "-n", activity);
  await sleep(15_000);
  const log = await marks();
  const shown: number[] = [];
  for (let i = 0; i < 3; i++) {
    // (The agent's answer to the last, and anything else meanwhile, passed over.)
    await sleep(8000);
    log.skip();
    const at = await deviceNow();
    await post("/__dev/say?agent=builder");
    const m = await log.next(/said \d+/, 15_000);
    shown.push(m ? Math.round(m.at - at) : NaN);
  }
  log.stop();
  results.saidShownMs = { each: shown, worst: Math.max(...shown) };
  save();
  console.log(`words shown in ${shown.join(", ")} ms, on the debug build (said, not held)`);
}

// An answer of your agent's (the lead's word of 29 November 2026: what a person waits on most): its 25-exchange chat
// opened by its link, three messages asked in it as a person asks (its box tapped, the words typed, Send), each timed by
// the app's own marks (PerfProbe, the debug build): from "answer sent" to "answer first" (the frame its first words are drawn
// in: answerFirstWordMs), and from the stand-in model's last word (GET /__dev/model, the Mac's clock, the emulator's own
// set against it at the start: the gap between them read and taken off) to "answer done" (the frame its last words are
// drawn in, its turn ended: answerTailMs). The worst of three is held.
const typeAndSend = async (text: string) => {
  const nodes = [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
  const at = (said: RegExp) => {
    const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(nodes.find((node) => said.test(node)) ?? "");
    return b ? [String(Math.round((Number(b[1]) + Number(b[3])) / 2)), String(Math.round((Number(b[2]) + Number(b[4])) / 2))] : null;
  };
  const box = at(/class="android\.widget\.EditText"/);
  if (!box) throw new Error("answer: the chat's message box isn't on the screen");
  await adb("shell", "input", "tap", ...box);
  await sleep(800);
  await adb("shell", "input", "text", text.replaceAll(" ", "%s"));
  await sleep(800);
  const again = [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
  const send = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(again.find((node) => /content-desc="Send"/.test(node)) ?? "");
  if (!send) throw new Error("answer: no Send in the chat's box");
  await adb("shell", "input", "tap", String(Math.round((Number(send[1]) + Number(send[3])) / 2)), String(Math.round((Number(send[2]) + Number(send[4])) / 2)));
};
const openLongChat = async (pkg: string, activity: string): Promise<string> => {
  const chats = (await (await fetch(`${front}/__dev/chats`)).json()) as { long: string[] };
  if (!chats.long[0]) throw new Error("answer: no kept chat on the node to open (start the dev node with --heavy)");
  await adb("shell", "am", "force-stop", pkg);
  await sleep(1500);
  await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", `invincible://chat/${chats.long[0]}`, "-n", activity);
  await sleep(15_000);
  return chats.long[0];
};
if (doing("answer")) {
  const { pkg, activity } = await runOn("answer");
  await openLongChat(pkg, activity);
  // (The emulator's clock against the Mac's: the least of three readings, each taken between two of the Mac's.)
  const gaps: number[] = [];
  for (let i = 0; i < 3; i++) {
    const before = Date.now();
    const device = await deviceNow();
    gaps.push(device - (before + Date.now()) / 2);
  }
  const gap = gaps.sort((a, b) => Math.abs(a) - Math.abs(b))[0]!;
  const log = await marks();
  const first: number[] = [];
  const tail: number[] = [];
  // (Each split where the phone heard it: Send to its first words heard from the node, and on to drawn; the model's last
  // word to its end heard, and on to drawn.)
  const split: { heard: number; drawn: number; ended: number; lastDrawn: number }[] = [];
  for (let i = 0; i < 3; i++) {
    log.skip();
    await typeAndSend(`Where are we now, ${i + 1}?`);
    const sent = await log.next(/answer sent/, 10_000);
    const heard = await log.next(/answer heard/, 30_000);
    const words = await log.next(/answer first/, 30_000);
    const ended = await log.next(/answer ended/, 90_000);
    const done = await log.next(/answer done/, 90_000);
    const last = ((await (await fetch(`${front}/__dev/model`)).json()) as { lastWordAt: number }).lastWordAt;
    first.push(sent && words ? Math.round(words.at - sent.at) : NaN);
    tail.push(done && last ? Math.round(done.at - gap - last) : NaN);
    split.push({
      heard: sent && heard ? Math.round(heard.at - sent.at) : NaN,
      drawn: heard && words ? Math.round(words.at - heard.at) : NaN,
      ended: ended && last ? Math.round(ended.at - gap - last) : NaN,
      lastDrawn: ended && done ? Math.round(done.at - ended.at) : NaN,
    });
    await sleep(3000);
  }
  log.stop();
  const worst = (xs: number[]) => (xs.every(Number.isFinite) ? Math.max(...xs) : NaN);
  results.answerFirstWordMs = { each: first, worst: worst(first) };
  results.answerTailMs = { each: tail, worst: worst(tail), clockGapMs: Math.round(gap) };
  results.answerSplit = split;
  console.log(`answers: ${split.map((s, i) => `#${i + 1} first ${first[i]} (heard ${s.heard}, drawn +${s.drawn}), tail ${tail[i]} (end heard ${s.ended}, drawn +${s.lastDrawn})`).join("; ")}`);
  save();
  checks.push(["answerFirstWordMs", worst(first), budgets.answerFirstWordTargetMs as number, BUILD_OF.answer]);
  checks.push(["answerTailMs", worst(tail), undefined, BUILD_OF.answer]);
}

// The frames while an answer streams (the benchmark build), from the frame its first words are drawn in to the frame its
// last are, by the app's own marks ("answer first" and "answer done", each with its frame's time: the benchmark build says
// them too) against gfxinfo's framestats, read as the last words are drawn. Since 30 November 2026 (the lead's word): until
// then it counted every frame from Send to a second after the answer's end, the focused box's caret blinking before and
// after included, a seventh of them on the Mac's emulator. Said beside it: the app's own part of each frame, p90 (its UI
// thread, its issue and its swap), and how many came after an idle gap. Each word comes alone, about every 67 ms, and a frame
// alone is given one vsync to complete in, where a frame in a run is given two; on the Mac's emulator the host's GPU takes
// about 15.5 ms of each frame whatever draws it (Settings' frames too), so a frame alone misses at about 17 ms, the app's
// own part about 6 ms of it (30 November 2026: 49 to 64 % janky, and 3.4 % once with atrace running beside it). Held only
// where a GPU draws, as scrolling is. Unverified: the 10 % target on a phone, none attached yet.
if (doing("stream")) {
  const { pkg, activity } = await runOn("stream");
  await openLongChat(pkg, activity);
  const log = await marks();
  await adb("shell", "dumpsys", "gfxinfo", pkg, "reset");
  await typeAndSend("Where are we with the release?");
  const frameOf = (mark: { line: string } | null) => Number(/answer (?:first|done) (\d+)/.exec(mark?.line ?? "")?.[1] ?? NaN);
  const first = frameOf(await log.next(/answer first/, 60_000));
  const last = Number.isFinite(first) ? frameOf(await log.next(/answer done/, 60_000)) : NaN;
  log.stop();
  if (!Number.isFinite(first) || !Number.isFinite(last)) {
    throw new Error("stream: no answer first and answer done marks with their frame times from the benchmark build (one built before 30 November 2026 says none)");
  }
  const stream = window(frames(await adb("shell", "dumpsys", "gfxinfo", pkg, "framestats")), first, last);
  if (stream.cut) console.log(`stream: framestats had let go of the answer's first frames; its ${stream.frames} frames are of its end alone`);
  results.streamJankyPercent = stream;
  save();
  checks.push(["streamJankyPercent", stream.janky, budgets.streamJankyTargetPercent as number, BUILD_OF.stream]);
}

// A change shown, and a dead link said and back.
if (doing("change") || doing("deadlink")) {
  const { activity } = await runOn("change");
  await adb("shell", "am", "start", "-n", activity);
  await sleep(5000);
  const log = await marks();
  if (doing("change")) {
    const shown: number[] = [];
    for (let i = 0; i < 3; i++) {
      const at = await deviceNow();
      await post("/__dev/poke");
      const m = await log.next(/needs \d+/, 10_000);
      shown.push(m ? Math.round(m.at - at) : NaN);
      await sleep(2000);
    }
    results.changeShownMs = { each: shown, worst: Math.max(...shown) };
    save();
    checks.push(["changeShownMs", (results.changeShownMs as { worst: number }).worst, undefined, BUILD_OF.change]);
  }
  if (doing("deadlink")) {
    const noticed: number[] = [];
    const back: number[] = [];
    for (let i = 0; i < 3; i++) {
      await sleep(31_000);
      const at = await deviceNow();
      await post("/__dev/blackhole?on=1");
      const lost = await log.next(/link lost/, 20_000);
      noticed.push(lost ? Math.round(lost.at - at) : NaN);
      const off = await deviceNow();
      await post("/__dev/blackhole?on=0");
      const again = await log.next(/link back/, 60_000);
      back.push(again ? Math.round(again.at - off) : NaN);
    }
    results.deadLinkNoticedMs = { each: noticed, worst: Math.max(...noticed) };
    results.deadLinkBackMs = { each: back, worst: Math.max(...back) };
    save();
    checks.push(["deadLinkNoticedMs", (results.deadLinkNoticedMs as { worst: number }).worst, undefined, BUILD_OF.deadlink]);
    checks.push(["deadLinkBackMs", (results.deadLinkBackMs as { worst: number }).worst, undefined, BUILD_OF.deadlink]);
  }
  log.stop();
}

// The list scrolled, the app's first screen and where a person scrolls most: its rows your agent's, twenty agents' (added
// to the busy fleet's by /__dev/agents) and the rooms', more than the screen holds. (The work's page, which this scrolled
// until 29 November 2026, went with the list as home.)
if (doing("scroll")) {
  const { pkg, activity } = await runOn("scroll");
  const fleet = (await (await post("/__dev/agents?count=20")).json()) as { count: number; rooms: number };
  await adb("shell", "am", "force-stop", pkg);
  // (From its first frame drawn, -W: a cold start can take longer than the wait, 4.8 s with the Mac's load at 11 on 29
  // November 2026, and the frames counted would then be the launch's.)
  await adb("shell", "am", "start", "-W", "-n", activity);
  await sleep(4000);
  await adb("shell", "dumpsys", "gfxinfo", pkg, "reset");
  for (let i = 0; i < 8; i++) {
    await adb("shell", "input", "swipe", "540", "1800", "540", "500", "250");
    await sleep(500);
    await adb("shell", "input", "swipe", "540", "500", "540", "1800", "250");
    await sleep(500);
  }
  const info = await adb("shell", "dumpsys", "gfxinfo", pkg);
  const janky = Number(/Janky frames: \d+ \(([\d.]+)%\)/.exec(info)?.[1] ?? NaN);
  results.scrollJankyPercent = { janky, p50: /50th percentile: (\d+)ms/.exec(info)?.[1], p90: /90th percentile: (\d+)ms/.exec(info)?.[1], rows: 1 + fleet.count + fleet.rooms };
  save();
  checks.push(["scrollJankyPercent", janky, budgets.scrollJankyTargetPercent as number, BUILD_OF.scroll]);
}
// The list's search and + within a thumb's reach: their tops, as a share of the screen's height, from the accessibility
// tree of the app's first screen (read again a few times while it settles); the bottom quarter starts at 0.75.
if (doing("reach")) {
  const { activity } = await runOn("reach");
  await adb("shell", "am", "start", "-n", activity);
  await sleep(3000);
  let tops: { search: number | null; plus: number | null } = { search: null, plus: null };
  for (let tries = 0; tries < 5 && (tops.search === null || tops.plus === null); tries++) {
    if (tries) await sleep(1000);
    const nodes = [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
    const height = Number(/bounds="\[0,0\]\[\d+,(\d+)\]"/.exec(nodes[0] ?? "")?.[1] ?? NaN);
    const top = (label: string): number | null => {
      const at = /bounds="\[\d+,(\d+)\]/.exec(nodes.find((node) => node.includes(`content-desc="${label}"`)) ?? "");
      return at && height ? Math.round((Number(at[1]) / height) * 1000) / 1000 : null;
    };
    tops = { search: top("Search agents, rooms and chats"), plus: top("New") };
  }
  const out = Object.values(tops).filter((top) => top === null || top < 0.75).length;
  results.actionsOutOfReach = { out, tops };
  save();
  checks.push(["actionsOutOfReach", out, undefined, BUILD_OF.reach]);
}
// New room's Create with the keyboard up: twelve agents on the node (/__dev/agents), the sheet opened from + as a person
// opens it, its name typed with the device's keyboard shown (Gboard for the part, whatever input method the device had put
// back after: a test helper's draws no keyboard), an agent ticked. Create's whole button on the screen above the keyboard,
// and a tap at its middle making the room (the sheet gone, the room open): how many of the two aren't so.
if (doing("newroom")) {
  const { pkg, activity } = await runOn("newroom");
  const agents = ((await (await post("/__dev/agents?count=12")).json()) as { count: number }).count;
  const GBOARD = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
  const had = (await adb("shell", "settings", "get", "secure", "default_input_method")).trim();
  await adb("shell", "ime", "enable", GBOARD);
  await adb("shell", "ime", "set", GBOARD);
  const name = `Reach ${Date.now() % 100_000}`;
  const box = (node: string | undefined) => {
    const at = node ? /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node) : null;
    return at ? { left: Number(at[1]), top: Number(at[2]), right: Number(at[3]), bottom: Number(at[4]) } : null;
  };
  /** The screen's nodes, read again a few times while it settles until one is said as asked (or not, when it must go). */
  const nodes = async (said?: RegExp, there = true): Promise<string[]> => {
    let all: string[] = [];
    for (let tries = 0; tries < 6; tries++) {
      if (tries) await sleep(1000);
      all = [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
      if (!said || all.some((node) => said.test(node)) === there) break;
    }
    return all;
  };
  const press = async (said: RegExp, what: string): Promise<void> => {
    const at = box((await nodes(said)).find((node) => said.test(node)));
    if (!at) throw new Error(`nothing to press on the screen: ${what} (is another reader of its accessibility tree open?)`);
    await adb("shell", "input", "tap", String(Math.round((at.left + at.right) / 2)), String(Math.round((at.top + at.bottom) / 2)));
    await sleep(1500);
  };
  try {
    await adb("shell", "am", "force-stop", pkg);
    await adb("shell", "am", "start", "-n", activity);
    await sleep(3000);
    await press(/content-desc="New"/, "+");
    await press(/text="New room"/, "New room");
    // (An agent ticked first, then its name typed: the keyboard up from there on, as it is while a name is written.)
    await press(/text="Analyst"/, "an agent (Analyst)");
    await press(/class="android\.widget\.EditText"/, "its name");
    await adb("shell", "input", "text", name.replace(" ", "%s"));
    await sleep(1500);
    const ime = /type=ime frame=\[\d+,(\d+)\]\[\d+,\d+\][^\n]*visible=true/.exec(await adb("shell", "dumpsys", "window"));
    if (!ime) throw new Error("the keyboard didn't come up over New room");
    const keyboardTop = Number(ime[1]);
    const shown = await nodes(/text="Create room"/);
    const height = box(shown[0])?.bottom ?? NaN;
    // (Its button: the least clickable box round its words, which are a node of their own inside it.)
    const words = box(shown.find((node) => /text="Create room"/.test(node)));
    const create = !words
      ? null
      : (shown
          .filter((node) => node.includes('clickable="true"'))
          .map(box)
          .filter((at): at is NonNullable<typeof at> => at !== null && at.left <= words.left && at.top <= words.top && at.right >= words.right && at.bottom >= words.bottom)
          .sort((a, b) => (a.right - a.left) * (a.bottom - a.top) - (b.right - b.left) * (b.bottom - b.top))[0] ?? null);
    // (Its whole button: as tall as Material's least, 48 dp, at the density the screen has: an override's, a tablet's.)
    const density = await adb("shell", "wm", "density");
    const dpi = Number((/Override density: (\d+)/.exec(density) ?? /Physical density: (\d+)/.exec(density))?.[1] ?? 160);
    const least = Math.floor((48 * dpi) / 160) - 2;
    const whole = Boolean(create && create.top >= 0 && create.bottom <= keyboardTop && create.bottom <= height && create.bottom - create.top >= least);
    // (The name as the field holds it: a loaded emulator's keyboard drops keys, "Reach 12345" once came out "RR".)
    const typed = /text="([^"]*)"/.exec(shown.find((node) => node.includes('class="android.widget.EditText"')) ?? "")?.[1] ?? "";
    let made = false;
    if (whole && create && typed) {
      await adb("shell", "input", "tap", String(Math.round((create.left + create.right) / 2)), String(Math.round((create.top + create.bottom) / 2)));
      // (Made: the sheet gone, its Create and Creating… with it, and the room open under the name typed.)
      const sheet = (node: string) => /text="(Create room|Creating…)"/.test(node);
      let after: string[] = [];
      for (let tries = 0; tries < 15; tries++) {
        if (tries) await sleep(1000);
        after = await nodes();
        if (!after.some(sheet)) break;
      }
      made = !after.some(sheet) && after.some((node) => !node.includes('class="android.widget.EditText"') && node.includes(`"${typed}`));
    }
    const missed = (whole ? 0 : 1) + (made ? 0 : 1);
    results.newRoomCreateMissed = { missed, agents, keyboardTop, screen: height, create, typed, whole, made };
    save();
    checks.push(["newRoomCreateMissed", missed, undefined, BUILD_OF.newroom]);
  } finally {
    if (had && had !== "null") await adb("shell", "ime", "set", had);
  }
}
// The forms' actions with the keyboard up, on a small phone with large type (the lead's word of 29 November 2026: on the
// iPhone, Join's Ask to join sat under the keyboard, and a tap meant for it landed on a key): the screen made 360 × 640 dp
// (wm size and density) and its type 1.5 times (font_scale), Gboard shown as for New room once the form is open, and the
// app started again for each form so it takes them. Each form opened as a person opens it, its first field tapped and typed in, then its action's
// whole button looked for on the screen above the keyboard: Give a task's Give it (the agents' page, from search), Add a
// key's Seal (Settings, Keys), a connector's key's Seal it (Settings, Connectors, Cloudflare), and last Join your node's Ask
// to join, the app's data cleared and an invite of the dev node's pasted, then tapped, so the build is joined again as it
// was found. How many aren't whole above the keyboard, or (Ask to join) don't join. The screen, its type and the input
// method are put back as they were.
if (doing("keyboard")) {
  const { pkg, activity } = await runOn("keyboard");
  const GBOARD = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
  const had = { ime: (await adb("shell", "settings", "get", "secure", "default_input_method")).trim(), size: /Override size: (\S+)/.exec(await adb("shell", "wm", "size"))?.[1], density: /Override density: (\d+)/.exec(await adb("shell", "wm", "density"))?.[1], scale: (await adb("shell", "settings", "get", "system", "font_scale")).trim() };
  const box = (node: string | undefined) => {
    const at = node ? /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node) : null;
    return at ? { left: Number(at[1]), top: Number(at[2]), right: Number(at[3]), bottom: Number(at[4]) } : null;
  };
  const nodes = async (said?: RegExp): Promise<string[]> => {
    let all: string[] = [];
    for (let tries = 0; tries < 6; tries++) {
      if (tries) await sleep(1000);
      all = [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
      if (!said || all.some((node) => said.test(node))) break;
    }
    return all;
  };
  /** A tap at the middle of what is said so, the list swiped up to find it if it is further down. */
  const press = async (said: RegExp, what: string): Promise<void> => {
    let at = box((await nodes(said)).find((node) => said.test(node)));
    for (let swipes = 0; !at && swipes < 4; swipes++) {
      await adb("shell", "input", "swipe", "360", "1000", "360", "400", "300");
      await sleep(1000);
      at = box((await nodes(said)).find((node) => said.test(node)));
    }
    if (!at) throw new Error(`nothing to press on the screen: ${what}`);
    await adb("shell", "input", "tap", String(Math.round((at.left + at.right) / 2)), String(Math.round((at.top + at.bottom) / 2)));
    await sleep(1500);
  };
  /** Its field tapped with Gboard shown (navigated to with the device's own input method: Gboard's suggestions garble what
   * is typed into search), and typed in. */
  const type = async (text: string) => {
    await adb("shell", "ime", "set", GBOARD);
    await press(/class="android\.widget\.EditText"/, "its field");
    await adb("shell", "input", "text", text);
    await sleep(2000);
  };
  const start = async () => {
    await adb("shell", "am", "force-stop", pkg);
    await adb("shell", "am", "start", "-n", activity);
    await sleep(3500);
  };
  /** Its action's whole button on the screen above the keyboard: the least clickable box round its words, as tall as
   * Material's least (48 dp) at the screen's density, its bottom at or above the keyboard's top. And its field's label
   * whole: an outlined field's label sits half over its top border, and a scroll's edge cut it through (the lead's word,
   * 29 November 2026). The accessibility tree clips what it says to what shows, so a cut label is a node shorter than its
   * line (bodySmall's 16 sp, at the type's 1.5 and the screen's density), or none. */
  const whole = async (words: RegExp, label: string): Promise<{ whole: boolean; keyboardTop: number | null; action: ReturnType<typeof box>; label: ReturnType<typeof box>; labelWhole: boolean }> => {
    const ime = /type=ime frame=\[\d+,(\d+)\]\[\d+,\d+\][^\n]*visible=true/.exec(await adb("shell", "dumpsys", "window"));
    const keyboardTop = ime ? Number(ime[1]) : null;
    const shown = await nodes(words);
    const height = box(shown[0])?.bottom ?? NaN;
    const said = box(shown.find((node) => words.test(node)));
    const action = !said
      ? null
      : (shown
          .filter((node) => node.includes('clickable="true"'))
          .map(box)
          .filter((at): at is NonNullable<typeof at> => at !== null && at.left <= said.left && at.top <= said.top && at.right >= said.right && at.bottom >= said.bottom)
          .sort((a, b) => (a.right - a.left) * (a.bottom - a.top) - (b.right - b.left) * (b.bottom - b.top))[0] ?? null);
    const least = Math.floor((48 * 320) / 160) - 2;
    const labelAt = box(shown.find((node) => node.includes(`text="${label}"`)));
    const labelWhole = Boolean(labelAt && labelAt.bottom - labelAt.top >= Math.floor((16 * 1.5 * 320) / 160) - 3 && (keyboardTop === null || labelAt.bottom <= keyboardTop));
    return { whole: Boolean(keyboardTop !== null && action && action.top >= 0 && action.bottom <= keyboardTop && action.bottom <= height && action.bottom - action.top >= least) && labelWhole, keyboardTop, action, label: labelAt, labelWhole };
  };
  /** What a person reads on it: its words, or a merged row's description beginning with them ("Agents, Your agents…"). */
  const said = (label: string) => new RegExp(`(text|content-desc)="${label}(, [^"]*)?"`);
  const forms: Record<string, unknown> = {};
  let hidden = 0;
  try {
    await adb("shell", "wm", "size", "720x1280");
    await adb("shell", "wm", "density", "320");
    await adb("shell", "settings", "put", "system", "font_scale", "1.5");
    await adb("shell", "ime", "enable", GBOARD);
    const form = async (name: string, words: RegExp, label: string, open: () => Promise<void>, text: string) => {
      if (had.ime && had.ime !== "null") await adb("shell", "ime", "set", had.ime);
      await start();
      await open();
      await type(text);
      const seen = await whole(words, label);
      forms[name] = seen;
      if (!seen.whole) hidden++;
      return seen;
    };
    await form("give", said("Give it"), "What's to be done", async () => {
      await press(said("Search agents, rooms and chats"), "search");
      await adb("shell", "input", "text", "agents");
      await sleep(1500);
      await press(said("Agents"), "the agents' page");
      await press(said("Give a task"), "Give a task");
    }, "Tidy%sthe%slogs");
    await form("key", said("Seal"), "Paste the key", async () => {
      await press(said("Settings"), "Settings");
      await press(said("Keys"), "Keys");
      await press(said("Add a key"), "Add a key");
    }, "sk-test-0000");
    await form("connector", said("Seal it"), "Paste its key", async () => {
      await press(said("Settings"), "Settings");
      await press(said("Connectors"), "Connectors");
      await press(said("Cloudflare"), "Cloudflare");
      if ((await nodes()).some((node) => said("Add Cloudflare").test(node))) await press(said("Add Cloudflare"), "Add Cloudflare");
    }, "cf-test-0000");
    // (Last: its data cleared and joined again, so the build is left as it was found.)
    const invite = (await (await fetch(`${front}/__dev/invite`)).text()).trim();
    await adb("shell", "pm", "clear", pkg);
    const join = await form("join", said("Ask to join"), "Invite link or address", async () => {}, invite);
    let joined = false;
    if (join.action) {
      await adb("shell", "input", "tap", String(Math.round((join.action.left + join.action.right) / 2)), String(Math.round((join.action.top + join.action.bottom) / 2)));
      for (let tries = 0; tries < 20 && !joined; tries++) {
        await sleep(1000);
        joined = (await nodes()).some((node) => said("Settings").test(node));
      }
    }
    forms.joined = joined;
    if (!joined) hidden++;
  } finally {
    if (had.ime && had.ime !== "null") await adb("shell", "ime", "set", had.ime);
    await adb("shell", "settings", "put", "system", "font_scale", had.scale && had.scale !== "null" ? had.scale : "1.0");
    await adb("shell", "wm", "size", had.size ?? "reset");
    await adb("shell", "wm", "density", had.density ?? "reset");
  }
  results.keyboardActionsHidden = { hidden, forms };
  save();
  checks.push(["keyboardActionsHidden", hidden, undefined, BUILD_OF.keyboard]);
}
// Your agent's chat as it opens (the lead's word of 29 November 2026: a person should open on the conversation, as
// Grok's does): --heavy's 25-exchange chat by its link from a cold start, with what waits on you there, at the emulator's
// own size and at 360 × 640 dp. The chat's items are tagged by what each is (ChatScreen: chat.message, chat.latest for
// your latest message and what came after it, chat.needs, chat.away, chat.welcome, chat.other in chat.list), and the
// accessibility tree clips each to what shows: the share of the list's height the conversation takes, what takes the
// rest, whether any of the latest exchange is on the screen, and whether what waits is. Its share is said; a size with no
// part of the latest exchange on the screen is counted (chatOpenLatestHidden), and one where asks wait but none is on the
// screen (chatOpenAsksHidden): until 30 November 2026 a small phone showed a screen of asks and none of the conversation,
// or, where the asks came after the chat had scrolled to its end, the conversation and no word of them.
if (doing("chatopen")) {
  const { pkg, activity } = await runOn("chatopen");
  const chats = (await (await fetch(`${front}/__dev/chats`)).json()) as { long: string[]; shown: string | null };
  if (!chats.long[0]) throw new Error("chatopen: no kept chat on the node to open (start the dev node with --heavy)");
  const box = (node: string | undefined) => {
    const at = node ? /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node) : null;
    return at ? { left: Number(at[1]), top: Number(at[2]), right: Number(at[3]), bottom: Number(at[4]) } : null;
  };
  const had = { size: /Override size: (\S+)/.exec(await adb("shell", "wm", "size"))?.[1], density: /Override density: (\d+)/.exec(await adb("shell", "wm", "density"))?.[1] };
  const sizes: Record<string, unknown> = {};
  let hidden = 0;
  let asksHidden = 0;
  // (What waits on you in your agent's chat: --heavy's release bot's posts, held for your approval, among the rest.)
  const waiting = (((await (await fetch(`${front}/__dev/approvals`)).json()) as { ids: string[] }).ids.length ?? 0) > 0;
  try {
    for (const [name, size, density] of [["own", null, null], ["small", "720x1280", "320"]] as const) {
      await adb("shell", "wm", "size", size ?? had.size ?? "reset");
      await adb("shell", "wm", "density", density ?? had.density ?? "reset");
      await adb("shell", "am", "force-stop", pkg);
      await sleep(1500);
      await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", `invincible://chat/${chats.long[0]}`, "-n", activity);
      // (Read, and what waits on you drawn under it: what a person sees once it has settled. Read too soon, before its
      // asks were known, it once said the conversation took the whole list, and the asks came a moment later.)
      const dump = async () => [...(await adb("exec-out", "uiautomator", "dump", "/dev/tty")).matchAll(/<node [^>]*>/g)].map((m) => m[0]);
      // (Its asks come after its turns: what shows once both have come, 15 s on.)
      await sleep(15_000);
      const nodes = await dump();
      const tagged = (tag: string) => nodes.filter((node) => node.includes(`resource-id="${tag}"`)).map(box).filter((b): b is NonNullable<typeof b> => b !== null);
      const list = tagged("chat.list")[0];
      if (!list) throw new Error(`chatopen (${name}): the chat's list isn't on the screen`);
      const height = list.bottom - list.top;
      const share = (tag: string) => Math.round((tagged(tag).reduce((sum, b) => sum + (b.bottom - b.top), 0) / height) * 1000) / 10;
      const latest = tagged("chat.latest");
      const latestShown = latest.some((b) => b.bottom - b.top > 0);
      const latestStarts = latest.length > 0 && latest[0]!.top > list.top + 1;
      const asksShown = tagged("chat.needs").some((b) => b.bottom - b.top > 0);
      if (!latestShown) hidden += 1;
      if (waiting && !asksShown) asksHidden += 1;
      const seen = { listHeight: height, conversationPercent: Math.round((share("chat.message") + share("chat.latest")) * 10) / 10, latestPercent: share("chat.latest"), needsPercent: share("chat.needs"), awayPercent: share("chat.away"), welcomePercent: share("chat.welcome"), otherPercent: share("chat.other"), latestShown, latestStarts, asksShown };
      sizes[name] = seen;
      console.log(`chat open (${name}): the conversation ${seen.conversationPercent} % of the list (its latest exchange ${seen.latestPercent} %${latestStarts ? ", its start on the screen" : ""}), what waits ${seen.needsPercent} %${waiting && !asksShown ? " (asks wait, none on the screen)" : ""}, away ${seen.awayPercent} %, welcome ${seen.welcomePercent} %, other ${seen.otherPercent} %`);
    }
  } finally {
    await adb("shell", "wm", "size", had.size ?? "reset");
    await adb("shell", "wm", "density", had.density ?? "reset");
  }
  results.chatOpen = { chat: chats.long[0], waiting, sizes };
  results.chatOpenLatestHidden = hidden;
  results.chatOpenAsksHidden = asksHidden;
  save();
  checks.push(["chatOpenLatestHidden", hidden, undefined, BUILD_OF.chatopen]);
  checks.push(["chatOpenAsksHidden", asksHidden, undefined, BUILD_OF.chatopen]);
}
results.loadAfter = await load();

// Held to the budgets: a limit over fails; a target missed is said.
let failed = false;
const builds = (budgets.builds ?? {}) as Record<string, Build>;
for (const [name, got, target, build] of checks) {
  const limit = budgets[name] as number;
  // (Budgets.json says which build each number comes from: one measured on another isn't that number.)
  if (builds[name] !== build) {
    failed = true;
    console.log(`WRONG  ${name}: measured on the ${build} build, which Budgets.json's builds says is the ${builds[name] ?? "(none)"} build's`);
    continue;
  }
  const held = !(software && DRAWN.has(name));
  const over = held && (!Number.isFinite(got) || got > limit);
  if (over) failed = true;
  const missed = target !== undefined && Number.isFinite(got) && got > target;
  const verdict = !held ? "said " : over ? "OVER " : missed ? "below its limit, target missed" : "met  ";
  console.log(`${verdict}  ${name}: ${got} (limit ${limit}${target !== undefined ? `, target ${target}` : ""}), on the ${build} build, on ${renderer}${held ? "" : ": not held"}`);
}
if (results.benchmark) console.log(`the benchmark build: ${(results.benchmark as { package: string }).package}, compiled ${(results.benchmark as { compiled: string }).compiled}`);
console.log(`the renderer: ${gles}`);
console.log(`the Mac's load: ${results.load} before, ${results.loadAfter} after`);
save();
process.exit(failed ? 1 : 0);
