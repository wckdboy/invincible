import { describe, expect, test } from "bun:test";
import { type TeamChangesView, taskBranch, type TeamTask, type TeamTaskShipped } from "@invincible/core";
import { proofFor } from "../../src/inv/proof.ts";
import { proofLines } from "../../src/inv/render.ts";
import { type Look, type Shown, screenLines, timelineOf, type ViewName, viewScreen } from "../../src/inv/views.ts";
import { GATE, gated, reviewed, T0, task, trail, worked } from "./fixtures.ts";

/*
 * inv show's views (docs/CLI.md, "The views"), from the owner's mockups (29 November 2026): the run as a timeline, its
 * proof, its changes as a unified diff, opening its pull request, and the receipt. What each says is read from the node
 * as it is (the task, its trail in the runner's own words, its changes), in the apps' own words where they have some.
 */

const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
const columns = (line: string): number => Bun.stringWidth(line);

const kept = { artifact: `art_${"a".repeat(22)}`, files: 2, base: "b".repeat(40) } as const;
const doneTask = (over: Partial<TeamTask> = {}): TeamTask =>
  task({
    status: "done",
    verified: true,
    output: "Fixed the race in retry().",
    record: { startedAt: T0 + 500, endedAt: T0 + 14_000, ended: "done", commands: 2, revisions: 0, spent: [] },
    changes: kept,
    ...over,
  });
const lines = trail([...worked([1]), ...gated([0]), ...reviewed("pass")]);

const changes: TeamChangesView = {
  id: "0123456789",
  task: "task-a1b2c3d4e5f6",
  path: null,
  base: "b".repeat(40),
  head: null,
  files: [
    { path: "packages/link/src/sync.ts", status: "M", added: 3, removed: 1 },
    { path: "packages/link/test/sync.test.ts", status: "M", added: 1, removed: 0 },
  ],
  untracked: [],
  diff: [
    "diff --git a/packages/link/src/sync.ts b/packages/link/src/sync.ts",
    "index 1111111..2222222 100644",
    "--- a/packages/link/src/sync.ts",
    "+++ b/packages/link/src/sync.ts",
    "@@ -10,3 +10,5 @@ export function sync() {",
    "-  return retry(run);",
    "+  const done = await retry(run);",
    "+  await settle(done);",
    "+  return done;",
    " }",
    "diff --git a/packages/link/test/sync.test.ts b/packages/link/test/sync.test.ts",
    "index 3333333..4444444 100644",
    "--- a/packages/link/test/sync.test.ts",
    "+++ b/packages/link/test/sync.test.ts",
    "@@ -1,2 +1,3 @@",
    '+test("waits for the retry", () => {});',
  ].join("\n"),
  cut: false,
};

function shown(over: Partial<Shown> & { taskOver?: Partial<TeamTask>; entries?: typeof lines } = {}): Shown {
  const { taskOver, entries = lines, ...rest } = over;
  const t = doneTask(taskOver);
  const proof = proofFor(t, entries, { word: t.status === "done" ? "Proven" : "Working · 1m", node: "ultra", project: "invincible", prices: {}, asking: false });
  return {
    task: t,
    proof,
    timeline: timelineOf(t, entries, { primary: "Invincible", agent: "Ada" }, { word: proof.word, state: proof.state }, T0 + 20_000),
    agent: "Ada",
    primary: "Invincible",
    node: "ultra",
    project: "invincible",
    repository: { owner: "example-owner", repo: "invincible" },
    changes,
    shipped: null,
    note: null,
    interactive: true,
    ...rest,
  };
}
const PLAIN_LOOK: Look = { color: false, width: 92, ascii: false, cut: true };
const text = (view: ViewName, s: Shown = shown(), look: Look = PLAIN_LOOK): string[] => screenLines(viewScreen(view, s, look));

describe("inv show's views", () => {
  const RULE = ` ${"─".repeat(90)}`;
  test("the run: its head as the board's first line, a bar for each that worked on one track, and its steps as inv draws them", () => {
    const out = text("run");
    // Its title and its word, whose, where and which; a rule beneath; its keys beneath a rule, as inv's hints are.
    expect(out[0]).toBe(` Fix the flaky link sync test · Proven${" ".repeat(8)}Ada on ultra · invincible · task-a1b2c3d4e5f6`);
    expect(out[1]).toBe(RULE);
    expect(out[2]).toBe(" RUN · took 14s");
    expect(out).toContain(" repo    example-owner/invincible");
    expect(out.slice(-2)).toEqual([RULE, " r run · p proof · d diff · a approve · q leaves"]);
    const bar = (name: string) => out.find((line) => line.startsWith(` ${name.padEnd(12)} `))!;
    const track = (name: string) => bar(name).slice(14, 14 + 36);
    // Your agent's, the whole run (given to ended); the agent's, its work; the gates', before and after it; the review's.
    expect(bar("Invincible")).toBe(` ${"Invincible".padEnd(12)} ${"█".repeat(36)} 14s`);
    for (const name of ["Ada", "Gates", "Reviewer"]) expect([name, track(name).length, track(name).includes("█"), /^[█ ]+$/.test(track(name))]).toEqual([name, 36, true, true]);
    // The agent's bar lies between the gates run before the work and those after it.
    const cells = (name: string) => [...track(name)].flatMap((c, i) => (c === "█" ? [i] : []));
    expect(Math.min(...cells("Ada"))).toBeGreaterThanOrEqual(Math.max(...cells("Gates").filter((i) => i < 10)));
    expect(Math.max(...cells("Ada"))).toBeLessThan(Math.min(...cells("Reviewer")));
    // Its steps in the apps' own words, each at its time, with inv's marks: · quiet, ! needs a look, ✓ passed.
    expect(out).toContain(` ${clock(T0)}  · Given to Ada`);
    expect(out).toContain(` ${clock(T0 + 3000)}  · Planned the work`);
    expect(out).toContain(` ${clock(T0 + 9000)}  ✓ Gate 1 of 1 · passed`);
    expect(out).toContain(` ${clock(T0 + 11_000)}  ✓ The reviewer passed it`);
    expect(out).toContain(` ${clock(T0 + 14_000)}  ✓ Proven`);
    // In colour, inv's own: your agent's run grey, its agent's work blue, its gates and its review green as they passed.
    const coloured = text("run", shown(), { ...PLAIN_LOOK, color: true });
    const tone = (name: string) => coloured.find((line) => line.startsWith(` ${name} `))!;
    expect([tone("Invincible"), tone("Ada"), tone("Gates"), tone("Reviewer")].map((line) => /\x1b\[(\d+)m█/.exec(line)?.[1])).toEqual(["90", "34", "32", "32"]);
  });

  test("the proof: as inv proof shows it, to the line, beneath how many of its checks passed", () => {
    const s = shown();
    const out = text("proof", s);
    expect(out[2]).toBe(" PROOF · 2 of 2 checks passed");
    const box = proofLines(s.proof, { color: false, width: 92 });
    expect(out.slice(3, 3 + box.length)).toEqual(box);
    expect(box[0]).toContain("Proven · by its gates and a reviewer that didn't do the work");
    expect(box.join("\n")).toContain(GATE);
    // A gate that failed after the work, and a review that sent it back: none of its checks passed.
    const failed = shown({ taskOver: { status: "failed", verified: false }, entries: trail([...worked([1]), ...gated([1]), ...reviewed("revise")]) });
    expect(text("proof", failed)[2]).toBe(" PROOF · 0 of 2 checks passed");
    expect(text("proof", failed).join("\n")).toContain("exit 1");
  });

  test("the diff: its files with their additions and deletions, each hunk's lines in inv's colours, git's own lines left out", () => {
    const out = text("diff");
    expect(out[2]).toBe(" DIFF · 2 files · +4 −1");
    expect(out).toContain(" packages/link/src/sync.ts");
    expect(out).toContain(" @@ -10,3 +10,5 @@ export function sync() {");
    expect(out).toContain(" -  return retry(run);");
    expect(out).toContain(" +  const done = await retry(run);");
    expect(out).toContain(' +test("waits for the retry", () => {});');
    // git's own lines about the files aren't shown: the file's path says it.
    expect(out.some((line) => /^ ?(diff --git|index |\+\+\+ |--- )/.test(line))).toBe(false);
    const coloured = text("diff", shown(), { ...PLAIN_LOOK, color: true });
    expect(coloured).toContain(" \x1b[31m-  return retry(run);\x1b[39m");
    expect(coloured).toContain(" \x1b[32m+  return done;\x1b[39m");
    expect(coloured).toContain(" \x1b[1mpackages/link/src/sync.ts\x1b[22m");
    // Its changes not read: said, in the colour of what needs a look.
    expect(text("diff", shown({ changes: { error: "its VM is stopped" } }))).toContain(" Its changes can't be read now: its VM is stopped.");
  });

  test("git's own lines are a file's heading alone: a line of the diff that looks like one (a SQL comment removed) is shown", () => {
    const sql = {
      ...changes,
      diff: ['diff --git "a/db/caf\\303\\251.sql" "b/db/caf\\303\\251.sql"', "index 1111111..2222222 100644", '--- "a/db/caf\\303\\251.sql"', '+++ "b/db/caf\\303\\251.sql"', "@@ -1,2 +1,2 @@", "--- keep the index", "+++ said twice", " select 1;"].join("\n"),
    };
    const out = text("diff", shown({ changes: sql }));
    // (A path git quotes, an unusual character in it, heads its file as git wrote it.)
    expect(out).toContain(" db/caf\\303\\251.sql");
    expect(out.filter((line) => /^ ?(diff --git|index )/.test(line) || /^ ?(---|\+\+\+) "/.test(line))).toEqual([]);
    expect(out).toContain(" --- keep the index");
    expect(out).toContain(" +++ said twice");
    expect(out).toContain("  select 1;");
  });

  test("a name in wide characters keeps the bars in line: each name is cut and padded by the columns it takes", () => {
    for (const agent of ["Ada", "エイダ", "エイダエイダエイダ"]) {
      const s = shown({ agent, timeline: timelineOf(doneTask(), lines, { primary: "Invincible", agent }, { word: "Proven", state: "verified" }, T0 + 20_000) });
      const out = text("run", s);
      const from = out.indexOf("", 3) + 1;
      const bars = out.slice(from, out.indexOf("", from));
      expect(bars).toHaveLength(4);
      // Its margin, the name's column (12), a space, and the track's 36, before its time.
      expect([agent, ...bars.map((line) => columns(line.replace(/ \S+$/, "")))]).toEqual([agent, 50, 50, 50, 50]);
      expect(columns(bars[1]!.slice(1).split(" ")[0]!)).toBeLessThanOrEqual(12);
    }
  });

  test("what an agent or a model wrote is printed as plain text: no escape code of its reaches the terminal, in colour or not", () => {
    const hostile = { ...changes, diff: `${changes.diff}\n+\x1b]52;c;cGF5bG9hZA==\x07printf owned\x1b[2J` };
    const s = shown({ changes: hostile, taskOver: { title: "Fix \x1b[31mit\x1b[0m now" } });
    for (const view of ["run", "proof", "diff", "approve"] as const) {
      for (const color of [false, true]) {
        const out = text(view, s, { ...PLAIN_LOOK, color }).join("\n");
        // (Colour on: only inv's own codes, its state colours, strong and faint; never an OSC, a screen clear, or the title's own.)
        expect([view, color, /\x1b(?!\[(?:0|1|2|22|3[1-4]|39|90)m)/.test(out)]).toEqual([view, color, false]);
      }
    }
    // (Its escape characters taken out, what was around them kept, as core's plain text does everywhere in inv.)
    expect(text("run", s).join("\n")).toContain("Fix [31mit[0m now");
  });

  test("opening its pull request: framed as what inv asks of you, y only where a person can press it; work that can't be opened says why", () => {
    const out = text("approve");
    expect(out[2]).toBe(" APPROVE · its pull request, before it is opened");
    expect(out[3]).toMatch(/^ ┌─ Open a pull request\? ─+┐$/);
    const box = out.join("\n");
    for (const line of ["repo    example-owner/invincible", `branch  ${taskBranch("Fix the flaky link sync test", "task-a1b2c3d4e5f6")}`, "into    its default branch", "proof   Proven · 1 / 1 gate and an independent review", "Opening it publishes this branch to GitHub,", "for review: nothing is merged.", "y opens it · r back to its run"]) expect(box).toContain(line);
    // Piped, nothing can be pressed: it says how instead.
    const piped = text("approve", shown({ interactive: false }), { ...PLAIN_LOOK, cut: false }).join("\n");
    expect(piped).not.toContain("y opens it");
    expect(piped).toContain("in a terminal: inv show task-a1b2c3d4e5f6 --view approve, then y");
    // Not shippable, said why (the node's own rule), and nothing to press.
    const why = (over: Partial<TeamTask>, repository: Shown["repository"] = { owner: "example-owner", repo: "invincible" }) => text("approve", shown({ taskOver: over, repository })).join("\n");
    expect(why({ status: "running", verified: false })).toContain("Nothing to open yet: it hasn't finished.");
    expect(why({ verified: false })).toContain("Only verified work is opened as a pull request: this wasn't verified.");
    const { changes: _none, ...noChanges } = doneTask();
    expect(text("approve", shown({ task: noChanges as TeamTask })).join("\n")).toContain("It kept no changes to open.");
    expect(why({}, null)).toContain("Its agent works in no GitHub repository.");
    for (const over of [{ status: "running" as const }, { verified: false }]) expect(why(over)).not.toContain("y opens it");
    // Its node's refusal, said beneath; and once it was sent, y isn't offered again.
    expect(text("approve", shown({ note: { tone: "failed", text: "Not opened: no GitHub connector" } }))).toContain(" Not opened: no GitHub connector");
    expect(text("approve", shown({ sent: true })).join("\n")).not.toContain("y opens it");
  });

  test("the receipt: the pull request opened, framed, by its number and address, with its proof and its cost", () => {
    const url = "https://github.com/example-owner/invincible/pull/128";
    const out = text("receipt", shown({ shipped: { url, pr: 128 } }));
    expect(out[2]).toBe(" RECEIPT");
    expect(out[3]).toMatch(/^ ┌─ Pull request #128 opened ─+┐$/);
    const box = out.join("\n");
    for (const line of [`url     ${url}`, "repo    example-owner/invincible", "proof   Proven · 1 / 1 gate and an independent review", "cost    $0.00", "task    task-a1b2c3d4e5f6 · Fix the flaky link sync test", "open for review: nothing is merged"]) expect(box).toContain(line);
    // Not opened yet: the receipt says so, and where it is asked.
    expect(text("receipt")).toContain(" No pull request yet: a asks to open one.");
  });

  // The node's mark (core's TeamTaskShipped, the lead's word of 29 November 2026): where a ship's receipt named no pull
  // request, its address is its branch's, pull false. Said as sent, as the apps say it, never as a pull request opened.
  test("the receipt of work sent with no pull request named: said as sent, by its branch's address, never as a pull request", () => {
    const t = shown().task;
    const branch = taskBranch(t.title, t.id);
    const url = `https://github.com/example-owner/invincible/tree/${branch}`;
    for (const s of [shown({ shipped: { url, pr: null, pull: false } }), shown({ taskOver: { shipped: { url, pr: null, pull: false, at: T0, by: "you", receipt: `pushed ${branch}` } } })]) {
      const out = text("receipt", s);
      expect(out[3]).toMatch(/^ ┌─ Sent: its branch ─+┐$/);
      const box = out.join("\n");
      for (const line of ["repo    example-owner/invincible", `branch  ${branch}`, "no pull request named: nothing is merged"]) expect(box).toContain(line);
      // (Its whole address where the terminal is wide enough for it.)
      expect(text("receipt", s, { ...PLAIN_LOOK, width: 140 }).join("\n")).toContain(`url     ${url}`);
      expect(box).not.toContain("Pull request");
      // (Approving it shows its receipt: y isn't offered.)
      expect(text("approve", s).join("\n")).not.toContain("y opens it");
    }
  });

  // What the node's mark keeps besides where it went (core's TeamTaskShipped): when, by whom, from which device of yours,
  // and what its connector said. A mark from before keeps none of it, and none is said.
  test("the receipt reads its node's mark: when it went, by whom and from which device, and what its connector said", () => {
    const url = "https://github.com/example-owner/invincible/pull/128";
    const at = Date.UTC(2026, 10, 29, 7, 58);
    const box = (mark: Partial<TeamTaskShipped>, devices?: Record<string, string>) => text("receipt", shown({ taskOver: { shipped: { url, pr: 128, pull: true, ...mark } }, ...(devices ? { devices } : {}) })).join("\n");
    const yours = box({ at, by: "you", device: "d_phone", receipt: `Opened pull request #128: ${url}` }, { d_phone: "Ada's iPhone" });
    expect(yours).toContain("when    2026-11-29 07:58 UTC");
    expect(yours).toContain("by      you, from Ada's iPhone");
    expect(yours).toContain(`receipt Opened pull request #128: ${url}`);
    expect(box({ at, by: "you", device: "d_this" }, { d_this: "this terminal" })).toContain("by      you, from this terminal");
    expect(box({ at, by: "you", device: "d_gone" })).toContain("by      you, from device d_gone");
    expect(box({ at, by: "you" })).toContain("by      you, from the node's own terminal");
    expect(box({ at, by: "primary" })).toContain("by      your agent, on its own word");
    // A mark from before: where it went, alone.
    const before = text("receipt", shown({ taskOver: { shipped: { url, pr: 128 } } })).join("\n");
    for (const label of ["when    ", "by      ", "receipt "]) expect(before).not.toContain(`│ ${label}`);
    // What its connector said is plain text, as anything from outside is.
    expect(box({ at, by: "you", receipt: "opened \x1b[2J#128\x1b]52;c;cGF5\x07" })).toContain("receipt opened [2J#128]52;c;cGF5");
  });

  test("--ascii --width 42: ASCII alone, each mark in the column it took, no line wider than 42; the track narrowed, the keys on two lines", () => {
    const narrow: Look = { color: false, width: 42, ascii: true, cut: true };
    const s = shown({ shipped: { url: "https://github.com/example-owner/invincible/pull/128", pr: 128 } });
    for (const view of ["run", "proof", "diff", "approve", "receipt"] as const) {
      const out = text(view, s, narrow);
      expect([view, out.filter((line) => columns(line) > 42)]).toEqual([view, []]);
      expect([view, out.join("\n").match(/[^\x20-\x7e\n]/g)]).toEqual([view, null]);
      // (Every frame and rule as it was laid out: line for line, the columns it takes drawn in full.)
      expect([view, out.map(columns)]).toEqual([view, text(view, s, { ...narrow, ascii: false }).map(columns)]);
    }
    const run = text("run", s, narrow);
    expect(run.find((line) => line.startsWith(" Invincible"))).toBe(` ${"Invincible".padEnd(10)} ${"#".repeat(16)} 14s`);
    expect(run.slice(-2)).toEqual([" r run - p proof - d diff", " a approve - q leaves"]);
    expect(text("proof", s, narrow).find((line) => line.startsWith(" +- "))).toMatch(/^ \+- Proven - .*-\+$/);
    expect(text("run", s, { ...narrow, color: true }).join("\n")).toContain("\x1b[");
  });

  test("the width is 32 at least: narrower lays out at 32; a wider terminal's whole width is used, less one", () => {
    for (const [width, most] of [[20, 31], [92, 91], [200, 199]] as const) {
      const out = text("run", shown(), { color: false, width, ascii: false, cut: true });
      expect([width, Math.max(...out.map(columns))]).toEqual([width, most]);
    }
  });
});

describe("the timeline, as --json gives it", () => {
  test("each that worked, with its spans and its time; and the run's steps, from its being given to its verdict", () => {
    const t = doneTask();
    const timeline = timelineOf(t, lines, { primary: "Invincible", agent: "Ada" }, { word: "Proven", state: "verified" }, T0 + 20_000);
    expect([timeline.start, timeline.end]).toEqual([T0, T0 + 14_000]);
    expect(timeline.rows.map((row) => [row.name, row.role])).toEqual([["Invincible", "primary"], ["Ada", "agent"], ["Gates", "gates"], ["Reviewer", "reviewer"]]);
    expect(timeline.rows[0]!.spans).toEqual([[T0, T0 + 14_000]]);
    expect(timeline.rows[1]!.spans).toEqual([[T0 + 2000, T0 + 8000]]);
    expect(timeline.rows[2]!.spans).toEqual([[T0 + 1000, T0 + 2000], [T0 + 8000, T0 + 9000]]);
    expect(timeline.rows[3]!.spans).toEqual([[T0 + 10_000, T0 + 11_000]]);
    expect(timeline.rows.map((row) => row.ms)).toEqual([14_000, 6000, 2000, 1000]);
    expect(timeline.events[0]).toEqual({ at: T0, text: "Given to Ada", tone: "neutral" });
    expect(timeline.events.at(-1)).toEqual({ at: T0 + 14_000, text: "Proven", tone: "ok" });
    // A task still at work: its run so far, to now.
    const working = task({ status: "running", createdAt: T0 });
    expect(timelineOf(working, lines.slice(0, 5), { primary: "Invincible", agent: "Ada" }, { word: "Working · 1m", state: "working" }, T0 + 30_000).end).toBe(T0 + 30_000);
  });

  test("its names and its steps' words are plain text, as inv peek --json gives its lines: none of an agent's escape codes", () => {
    const hidden = "\x1b]52;c;cGF5bG9hZA==\x07\u202e";
    const poisoned = lines.map((entry) => ({ ...entry, text: entry.text.replace(/\n|$/, `${hidden}$&`) }));
    const timeline = timelineOf(doneTask(), poisoned, { primary: "Ink\x1b[2J", agent: "Ada\u202e" }, { word: "Proven", state: "verified" }, T0 + 20_000);
    const said = [...timeline.rows.map((row) => row.name), ...timeline.events.map((event) => event.text)];
    expect(said.length).toBeGreaterThan(6);
    expect(said.filter((one) => /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(one))).toEqual([]);
    expect(said).toContain("Given to Ada");
    expect(timeline.rows[0]!.name).toBe("Ink[2J");
  });
});
