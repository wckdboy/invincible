#!/usr/bin/env bun
/*
 * The Android app held to its performance budgets (apps/android/perf/Budgets.json), on an emulator against a dev node
 * with a busy fleet (apps/apple/scripts/dev-node.ts --heavy --auto-approve), its front reached with adb reverse:
 *   - cold start: am start -W's TotalTime, the median of five (one that gives no time is said, and counted out);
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
 *   - a change shown: a device asking to join (/__dev/poke) until the app's count of what needs you says it, by its own
 *     mark in the log (PerfProbe: debuggable builds only), three times;
 *   - a dead link: the front a black hole (/__dev/blackhole) until the app says it can't reach its node, then back, three
 *     times, each after the link has been up half a minute (one cut sooner backs off, by the shared rule);
 *   - the list scrolled: dumpsys gfxinfo's janky frames over eight swipes down and up on the app's first screen, the list
 *     (a phone's whole screen), with twenty agents on the node beside the fleet's rooms: more rows than it holds;
 *   - the list's search and + within reach: on the app's first screen, the list (a phone's whole screen, a tablet's
 *     sidebar), each found by its words in the accessibility tree, its top in the screen's bottom quarter (the owner's
 *     word of 28 November 2026: at the list's bottom right, within a thumb's reach); how many aren't, or aren't there;
 *   - New room's Create with the keyboard up: twelve agents on the node, the sheet opened from + as a person opens it, its
 *     name typed on the device's keyboard and an agent ticked; Create's whole button on the screen above the keyboard,
 *     and a tap on it making the room (the lead's word of 28 November 2026: with ten agents it sat below the fold).
 * A number over its limit fails the run (exit 1); a target missed is said in every run. The Mac's load is said beside
 * the numbers: timing on a shared Mac is only as good as its quiet. What was measured is written as each part ends.
 * The renderer that drew the frames (SurfaceFlinger's GLES line) is named beside every number. What moves on screen (the
 * scroll's janky frames) is held only where a GPU draws, as on a phone: launch the emulator with -gpu host. On a software
 * renderer (SwiftShader, which the Device panel's headless boot gets) it is said, marked "software renderer, not a
 * phone", and not held: there even a list with no faces and no bar was 94.9 % janky (Budgets.json).
 *
 *   bun apps/android/scripts/perf.ts --front http://127.0.0.1:<port> [--serial emulator-5554] [--out results.json]
 *     [--only start,rest,screens,said,change,deadlink,scroll,reach,newroom]   these parts alone (all of them without it)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const arg = (name: string, fallback?: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
};
const front = arg("front");
if (!front) throw new Error("--front: the dev node's front, as the app reaches it (http://127.0.0.1:<port>)");
const serial = arg("serial", "emulator-5554")!;
const out = arg("out");
const PARTS = ["start", "rest", "screens", "said", "change", "deadlink", "scroll", "reach", "newroom"] as const;
const only = arg("only")?.split(",").map((part) => part.trim());
for (const part of only ?? []) if (!(PARTS as readonly string[]).includes(part)) throw new Error(`--only: no part ${part} (${PARTS.join(", ")})`);
const doing = (part: (typeof PARTS)[number]) => !only || only.includes(part);
const PKG = "sh.invincible.bot.debug";
const ACTIVITY = `${PKG}/sh.invincible.bot.MainActivity`;
const ADB = process.env.ADB ?? `${process.env.HOME}/Library/Android/sdk/platform-tools/adb`;
const budgets = JSON.parse(readFileSync(join(import.meta.dir, "../perf/Budgets.json"), "utf8")) as Record<string, number | string>;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const adb = async (...args: string[]) => (await Bun.$`${ADB} -s ${serial} ${args}`.quiet().nothrow()).stdout.toString();
const load = async () => (await Bun.$`sysctl -n vm.loadavg`.text()).trim();
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const post = (path: string) => fetch(`${front}${path}`, { method: "POST" });
/** The app's requests to the node since then, as the dev node's front counted them. */
const requestsSince = async (since: number) => ((await (await fetch(`${front}/__dev/requests?since=${since}`)).json()) as { requests: { path: string }[] }).requests;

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
const DRAWN = new Set(["scrollJankyPercent"]);
/** What was measured so far, written as each part ends: a later part failing keeps the earlier numbers. */
const save = () => {
  if (out) writeFileSync(out, JSON.stringify(results, null, 2));
};
/** Held to the budgets at the end: [name, what was measured, its target]. */
const checks: [string, number, number | undefined][] = [];

// Cold start. (A start the emulator gives no time for, starved by the Mac's other work, is said and counted out.)
if (doing("start")) {
  const starts: number[] = [];
  for (let i = 0; i < 5; i++) {
    await adb("shell", "am", "force-stop", PKG);
    await sleep(1500);
    starts.push(Number(/TotalTime: (\d+)/.exec(await adb("shell", "am", "start", "-W", "-n", ACTIVITY))?.[1] ?? NaN));
    await sleep(3000);
  }
  const timed = starts.filter(Number.isFinite);
  results.coldStartMs = { each: starts, median: timed.length ? median(timed) : NaN, untimed: starts.length - timed.length };
  save();
  checks.push(["coldStartMs", (results.coldStartMs as { median: number }).median, budgets.coldStartTargetMs as number]);
}

// At rest: its first screen in front (the primary's conversation), a minute, nothing changing.
if (doing("rest")) {
  await adb("shell", "am", "start", "-n", ACTIVITY);
  await sleep(5000);
  const since = Date.now();
  await sleep(60_000);
  const asked = (await requestsSince(since)).length;
  results.requestsAtRestPerMinute = asked;
  save();
  checks.push(["requestsAtRestPerMinute", asked, undefined]);
}

// Screens at rest, each opened by its link from a cold start: what each asks in a minute, by path, and whether it read
// only as its topics moved.
if (doing("screens")) {
  const tasks = (await (await fetch(`${front}/__dev/tasks`)).json()) as { working: string; failed: string; proven: string | null };
  const chats = (await (await fetch(`${front}/__dev/chats`)).json()) as { long: string[]; shown: string | null };
  const screens: [string, string][] = [["agent", "invincible://agent/builder"], ["task-working", `invincible://task/${tasks.working}`], ["task-failed", `invincible://task/${tasks.failed}`]];
  if (tasks.proven) screens.push(["task-ended", `invincible://task/${tasks.proven}`]);
  if (chats.long[0]) screens.push(["chat-kept", `invincible://chat/${chats.long[0]}`]);
  const atRest: Record<string, { total: number; byPath: Record<string, number>; follows: boolean; why?: string }> = {};
  let unfollowed = 0;
  for (const [name, link] of screens) {
    await adb("shell", "am", "force-stop", PKG);
    await sleep(1500);
    await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", link, "-n", ACTIVITY);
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
  checks.push(["screensReadingOnATimer", unfollowed, undefined]);
}

// Words shown: yours, written on the node as from another device, until the agent's page in front shows them.
if (doing("said")) {
  await adb("shell", "am", "force-stop", PKG);
  await sleep(1500);
  await adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "invincible://agent/builder", "-n", ACTIVITY);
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
  console.log(`words shown in ${shown.join(", ")} ms (said, not held)`);
}

// A change shown, and a dead link said and back.
if (doing("change") || doing("deadlink")) {
  await adb("shell", "am", "start", "-n", ACTIVITY);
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
    checks.push(["changeShownMs", (results.changeShownMs as { worst: number }).worst, undefined]);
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
    checks.push(["deadLinkNoticedMs", (results.deadLinkNoticedMs as { worst: number }).worst, undefined]);
    checks.push(["deadLinkBackMs", (results.deadLinkBackMs as { worst: number }).worst, undefined]);
  }
  log.stop();
}

// The list scrolled, the app's first screen and where a person scrolls most: its rows your agent's, twenty agents' (added
// to the busy fleet's by /__dev/agents) and the rooms', more than the screen holds. (The work's page, which this scrolled
// until 29 November 2026, went with the list as home.)
if (doing("scroll")) {
  const fleet = (await (await post("/__dev/agents?count=20")).json()) as { count: number; rooms: number };
  await adb("shell", "am", "force-stop", PKG);
  // (From its first frame drawn, -W: a cold start can take longer than the wait, 4.8 s with the Mac's load at 11 on 29
  // November 2026, and the frames counted would then be the launch's.)
  await adb("shell", "am", "start", "-W", "-n", ACTIVITY);
  await sleep(4000);
  await adb("shell", "dumpsys", "gfxinfo", PKG, "reset");
  for (let i = 0; i < 8; i++) {
    await adb("shell", "input", "swipe", "540", "1800", "540", "500", "250");
    await sleep(500);
    await adb("shell", "input", "swipe", "540", "500", "540", "1800", "250");
    await sleep(500);
  }
  const info = await adb("shell", "dumpsys", "gfxinfo", PKG);
  const janky = Number(/Janky frames: \d+ \(([\d.]+)%\)/.exec(info)?.[1] ?? NaN);
  results.scrollJankyPercent = { janky, p50: /50th percentile: (\d+)ms/.exec(info)?.[1], p90: /90th percentile: (\d+)ms/.exec(info)?.[1], rows: 1 + fleet.count + fleet.rooms };
  save();
  checks.push(["scrollJankyPercent", janky, budgets.scrollJankyTargetPercent as number]);
}
// The list's search and + within a thumb's reach: their tops, as a share of the screen's height, from the accessibility
// tree of the app's first screen (read again a few times while it settles); the bottom quarter starts at 0.75.
if (doing("reach")) {
  await adb("shell", "am", "start", "-n", ACTIVITY);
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
  checks.push(["actionsOutOfReach", out, undefined]);
}
// New room's Create with the keyboard up: twelve agents on the node (/__dev/agents), the sheet opened from + as a person
// opens it, its name typed with the device's keyboard shown (Gboard for the part, whatever input method the device had put
// back after: a test helper's draws no keyboard), an agent ticked. Create's whole button on the screen above the keyboard,
// and a tap at its middle making the room (the sheet gone, the room open): how many of the two aren't so.
if (doing("newroom")) {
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
    await adb("shell", "am", "force-stop", PKG);
    await adb("shell", "am", "start", "-n", ACTIVITY);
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
    checks.push(["newRoomCreateMissed", missed, undefined]);
  } finally {
    if (had && had !== "null") await adb("shell", "ime", "set", had);
  }
}
results.loadAfter = await load();

// Held to the budgets: a limit over fails; a target missed is said.
let failed = false;
for (const [name, got, target] of checks) {
  const limit = budgets[name] as number;
  const held = !(software && DRAWN.has(name));
  const over = held && (!Number.isFinite(got) || got > limit);
  if (over) failed = true;
  const missed = target !== undefined && Number.isFinite(got) && got > target;
  const verdict = !held ? "said " : over ? "OVER " : missed ? "below its limit, target missed" : "met  ";
  console.log(`${verdict}  ${name}: ${got} (limit ${limit}${target !== undefined ? `, target ${target}` : ""}), on ${renderer}${held ? "" : ": not held"}`);
}
console.log(`the renderer: ${gles}`);
console.log(`the Mac's load: ${results.load} before, ${results.loadAfter} after`);
save();
process.exit(failed ? 1 : 0);
