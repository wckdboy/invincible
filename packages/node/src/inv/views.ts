import { boundWord, moneyLabel, plainLine, plainText, taskBranch, type TeamChangesView, type TeamTask, type TeamTrailEntry } from "@invincible/core";
import type { StateLook } from "../../../../apps/web/src/lib/agent-state.ts";
import { stepGroups, type StepTone, workedFor } from "../../../../apps/web/src/lib/steps.ts";
import { ended, type ProofJson, type ProofState } from "./proof.ts";
import { columns, faint, fit, framed, paint, proofHead, proofLines, type Style, strong } from "./render.ts";

/*
 * inv show's views (docs/CLI.md, "The views"): a task's run as a timeline, its proof, its changes as a unified diff,
 * opening its pull request, and the receipt once it is open, a key each. Their ideas came from the owner's mockups (29
 * November 2026); they are drawn as the rest of inv draws (render.ts): the state words' colours (blue at work, green
 * passed, red failed, amber needs you, grey quiet), section titles strong, times and hints faint, and frames for the
 * proof and for what you are asked. Pure: what a task's node said, in, and the lines a terminal shows, out.
 *
 * - Piped: plain lines, printed once, nothing cut. Laid out for a terminal (or --width): one column of margin, a rule
 *   under the head, the keys beneath a rule when they can be pressed, and every line cut to the width less one.
 * - `--ascii`: each mark of inv's own in ASCII, in the one column it took (+ and x for ✓ and ✗, # for the bars, - | +
 *   for the rules and frames, ~ where a line is cut), so every layout holds; a task's own words keep their letters.
 * - What a model or an agent wrote (a title, a command, a diff's lines) is printed as plain text: none of its escape
 *   codes reaches the terminal.
 */

export type ViewName = "run" | "proof" | "diff" | "approve" | "receipt";
export const VIEWS: readonly ViewName[] = ["run", "proof", "diff", "approve", "receipt"];
/** The key that shows each view (y, on approve, opens its pull request and shows the receipt). */
export const VIEW_KEYS: Readonly<Record<string, ViewName>> = { r: "run", p: "proof", d: "diff", a: "approve" };

/** How lines are shown: in colour or not, how wide (32 at least), in ASCII alone, and whether laid out for that width. */
export interface Look {
  color: boolean;
  width: number;
  ascii: boolean;
  cut: boolean;
}

export interface TimelineRow {
  name: string;
  role: "primary" | "agent" | "gates" | "reviewer";
  /** When it worked: from, to (ms), in order, none touching another. */
  spans: [number, number][];
  ms: number;
}
export interface TimelineEvent {
  at: number;
  text: string;
  tone: StepTone;
}
export interface Timeline {
  /** From its being given to its end (now, while it works). */
  start: number;
  end: number;
  rows: TimelineRow[];
  events: TimelineEvent[];
}

const STATE_TONE: Readonly<Record<ProofState, StepTone>> = {
  verified: "ok",
  unproven: "warn",
  failed: "failed",
  rejected: "failed",
  error: "failed",
  stopped: "neutral",
  "needs-you": "warn",
  working: "neutral",
  queued: "neutral",
};

/** Spans in order, those that touch or overlap made one. */
function joined(spans: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, Math.max(from, to)]);
  }
  return out;
}

/**
 * A task's run as a timeline, from its trail: your agent's bar from its being given to its end; its agent's while it
 * worked; its gates' (those run before the work, and each round after it); its reviewer's. Each step of the work is a
 * span from the line before it to its own last line, as a gate's time is read. Its events are the apps' own steps
 * (steps.ts), each at the time it ended, after its being given and before its verdict. Its names and its words are plain
 * text (as inv peek --json gives its lines), so a script that prints them prints none of an agent's escape codes.
 */
export function timelineOf(task: TeamTask, entries: readonly TeamTrailEntry[], names: { primary: string; agent: string }, verdict: { word: string; state: ProofState }, now: number): Timeline {
  const start = task.createdAt;
  const done = ended(task.status);
  const end = Math.max(start, task.record?.endedAt ?? (done ? task.updatedAt : now));
  const began = task.record?.startedAt ?? entries[0]?.at ?? start;
  const atOf = new Map(entries.map((entry) => [entry.n, entry.at]));
  const index = new Map(entries.map((entry, i) => [entry.n, i]));
  const before = (n: number): number => {
    const i = index.get(n) ?? 0;
    return i > 0 ? entries[i - 1]!.at : began;
  };
  const spans = { agent: [] as [number, number][], gates: [] as [number, number][], reviewer: [] as [number, number][] };
  const groups = stepGroups(entries);
  for (const group of groups) spans[group.kind === "gate" ? "gates" : group.kind === "review" ? "reviewer" : "agent"].push([before(group.from), atOf.get(group.to) ?? group.at]);
  // (The gates run before the work are a line of their own, never a step of the apps'.)
  for (const entry of entries) if (entry.text.startsWith("Gates before the work · ")) spans.gates.push([before(entry.n), entry.at]);
  const total = (list: [number, number][]) => list.reduce((sum, [from, to]) => sum + (to - from), 0);
  const primary = plainLine(names.primary);
  const agent = plainLine(names.agent);
  const rows: TimelineRow[] = [{ name: primary, role: "primary", spans: [[start, end]], ms: end - start }];
  for (const [role, name] of [["agent", agent], ["gates", "Gates"], ["reviewer", "Reviewer"]] as const) {
    const list = joined(spans[role]);
    if (list.length) rows.push({ name, role, spans: list, ms: total(list) });
  }
  const events: TimelineEvent[] = [
    { at: start, text: `Given to ${agent}`, tone: "neutral" },
    ...groups.map((group) => ({ at: atOf.get(group.to) ?? group.at, text: plainLine(group.text), tone: group.tone })),
    ...(done ? [{ at: end, text: verdict.word, tone: STATE_TONE[verdict.state] }] : []),
  ];
  return { start, end, rows, events };
}

/** What the views show of a task, as its node said it. */
export interface Shown {
  task: TeamTask;
  proof: ProofJson;
  timeline: Timeline;
  /** Its agent's name, and your agent's. */
  agent: string;
  primary: string;
  /** Where its agent's VM is (a node's name), its project's name, and its agent's GitHub repository: null when not known. */
  node: string | null;
  project: string | null;
  repository: { owner: string; repo: string } | null;
  /** Its changes as its node read them, why they couldn't be, or null while they haven't been asked. */
  changes: TeamChangesView | { error: string } | null;
  /** Where its work went, once a ship of it went: its pull request, or its branch where none was named (pull false). */
  shipped: { url: string; pr: number | null; pull?: false } | null;
  /** What came of y: said beneath the view. */
  note: { tone: "ok" | "failed"; text: string } | null;
  /** y was answered (sent, its receipt naming no pull request, or waiting on your word): it isn't offered again. */
  sent?: boolean;
  /** Your devices' names by id, this one's "this terminal": who sent its work, as its mark names the device. */
  devices?: Readonly<Record<string, string>>;
  /** Whether a key can be pressed (a terminal): y is offered only then. */
  interactive: boolean;
}

/** A view as a terminal shows it: its frame's head, the view, and the keys beneath (a view taller than it scrolls). */
export interface Screen {
  head: string[];
  body: string[];
  foot: string[];
}
export const screenLines = (screen: Screen): string[] => [...screen.head, ...screen.body, ...screen.foot];


type Tone = StateLook["tone"];

/** A step's mark and colour, as inv draws a task's steps (render.ts stepLine): ✓ green, ✗ red, ! amber, · grey. */
const MARK: Readonly<Record<StepTone, [mark: string, tone: Tone]>> = { ok: ["✓", "ok"], failed: ["✗", "failed"], warn: ["!", "needs"], neutral: ["·", "neutral"] };

/**
 * Each mark inv draws that isn't ASCII, as --ascii draws it: one column for each, so every layout (a frame's border,
 * a bar's track, a cut line) holds as it was laid out.
 */
const ASCII: Readonly<Record<string, string>> = { "─": "-", "│": "|", "┌": "+", "┐": "+", "└": "+", "┘": "+", "█": "#", "●": "*", "○": "o", "✓": "+", "✗": "x", "⚠": "!", "·": "-", "…": "~", "“": '"', "”": '"', "‘": "'", "’": "'", "−": "-", "–": "-", "—": "-", "→": ">", "↑": "^", "↓": "v" };
const ASCII_AT = new RegExp(`[${Object.keys(ASCII).join("")}]`, "gu");

/** One line of a diff, or of any text an agent wrote, as plain text: nothing hidden in it, its indentation kept. */
const plainRow = (text: string): string => plainText(text).replace(/\n/g, " ").replace(/\t/g, "    ");
/** A time of day to the second, as inv prints a trail's (render.ts trailLines). */
const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
/** A name in so many of a terminal's columns: cut with … where it is wider, padded where narrower (a wide character two). */
function named(text: string, room: number): string {
  const cut = fit(text, room);
  return cut + " ".repeat(Math.max(0, room - columns(cut)));
}
/** A file's heading in a unified diff, its path as git wrote it (quoted where it has an unusual character). */
const FILE_HEADING = /^diff --git (?:a\/.* b\/(.*)|"a\/.*" "b\/(.*)")$/;
/** What it cost, as inv's proof says it (at most, or at least, where its record says so), or null. */
const costOf = (proof: ProofJson): string | null => (proof.costUsd === null ? null : `${boundWord(!proof.costComplete, proof.costAtMost)}${moneyLabel(proof.costUsd)}`);
/** The keys that show a view, as the keys' line names them. */
const KEY_WORDS: readonly [key: string, view: ViewName][] = [["r", "run"], ["p", "proof"], ["d", "diff"], ["a", "approve"]];

/** Where a task's work went, as its mark says it (core's TeamTaskShipped): its pull request's address and number, or
 * where none was named its branch's address, pull false. A mark from before (its address and number alone) is a pull
 * request's. */
export const shippedOf = (task: Pick<TeamTask, "shipped">): Shown["shipped"] =>
  task.shipped ? { url: task.shipped.url, pr: task.shipped.pr, ...(task.shipped.pull === false ? { pull: false as const } : {}) } : null;

/** The work that can't be opened as a pull request, and why (the node's own rule: it refuses the same), or null. */
export function cantOpen(task: TeamTask, repository: Shown["repository"]): string | null {
  if (task.status === "running" || task.status === "queued" || task.status === "proposed" || task.status === "interrupted") return "Nothing to open yet: it hasn't finished.";
  if (task.status !== "done" || !task.verified) return "Only verified work is opened as a pull request: this wasn't verified.";
  if (!task.changes) return "It kept no changes to open.";
  if (task.fix) return "A fix goes onto its pull request's branch: its push waits in Needs you.";
  if (!repository) return "Its agent works in no GitHub repository.";
  return null;
}

/** A view of a task, at a width, as its lines. */
export function viewScreen(view: ViewName, shown: Shown, look: Look): Screen {
  const width = Math.max(32, Math.floor(look.width));
  const narrow = width < 68;
  const style: Style = { color: look.color, width: look.cut ? width : null };
  const laid = style.width !== null;
  const m = laid ? " " : "";
  const { task, proof, timeline } = shown;
  const opened = shown.shipped ?? shippedOf(task);
  // (Approving work that is open already shows its receipt.)
  const showing: ViewName = view === "approve" && opened ? "receipt" : view;
  const rule = faint(style, `${m}${"─".repeat(width - 2)}`);
  const repository = shown.repository ? `${shown.repository.owner}/${shown.repository.repo}` : null;
  const heading = (name: string, after = ""): string => `${m}${strong(style, name)}${after}`;

  // The head, as the board's first line: its title strong and its word in its colour; whose, where and which, faint.
  const left = `${strong(style, plainLine(task.title))} · ${paint(style, proofHead(proof).tone, plainLine(proof.word))}`;
  const right = plainLine([`${shown.agent}${shown.node ? ` on ${shown.node}` : ""}`, shown.project, task.id].filter(Boolean).join(" · "));
  const head: string[] = [];
  if (!laid) head.push(`${left} · ${right}`);
  else {
    const gap = width - 2 - columns(left) - columns(right);
    head.push(...(gap >= 2 ? [`${m}${left}${" ".repeat(gap)}${faint(style, right)}`] : [`${m}${left}`, `${m}${faint(style, right)}`]), rule);
  }

  const body: string[] = [];
  if (showing === "run") {
    body.push(heading("RUN", faint(style, ` · ${ended(task.status) ? "took" : "so far"} ${workedFor(timeline.end - timeline.start)}`)));
    if (repository) body.push(`${m}repo    ${repository}${opened ? faint(style, ` · ${taskBranch(task.title, task.id)}`) : ""}`);
    body.push("");
    // Each that worked, on one track in proportion, in inv's own colours: your agent's whole run grey, its agent's work
    // blue, its gates and its review as they came out (green passed, red failed).
    const nameRoom = narrow ? 10 : 12;
    const track = narrow ? 16 : 36;
    const span = Math.max(1, timeline.end - timeline.start);
    const cell = (ms: number) => Math.max(0, Math.min(track, Math.round(((ms - timeline.start) / span) * track)));
    const gates: Tone = proof.gates.some((gate) => gate.exit !== null && gate.exit !== 0) ? "failed" : proof.gates.length && proof.gates.every((gate) => gate.exit === 0) ? "ok" : "neutral";
    const review: Tone = !proof.review ? "neutral" : proof.review.verdict === "pass" ? "ok" : "failed";
    const ROW: Readonly<Record<TimelineRow["role"], Tone>> = { primary: "neutral", agent: "work", gates, reviewer: review };
    for (const one of timeline.rows) {
      const filled = Array<boolean>(track).fill(false);
      for (const [from, to] of one.spans) {
        const a = Math.min(track - 1, cell(from));
        const b = Math.max(a + 1, cell(to));
        for (let i = a; i < b && i < track; i++) filled[i] = true;
      }
      let bar = "";
      for (let i = 0; i < track; ) {
        let j = i;
        while (j < track && filled[j] === filled[i]) j++;
        bar += filled[i] ? paint(style, ROW[one.role], "█".repeat(j - i)) : " ".repeat(j - i);
        i = j;
      }
      body.push(`${m}${named(plainLine(one.name), nameRoom)} ${bar} ${faint(style, workedFor(one.ms))}`);
    }
    body.push("");
    // Its steps as inv draws a task's steps (a mark in its colour, the quiet ones faint), each at its time.
    for (const event of timeline.events) {
      const [mark, tone] = MARK[event.tone];
      const text = plainLine(event.text);
      body.push(`${m}${faint(style, clock(event.at))}  ${paint(style, tone, mark)} ${event.tone === "neutral" ? faint(style, text) : text}`);
    }
  } else if (showing === "proof") {
    const checks = [...proof.gates.map((gate) => gate.exit === 0), ...(proof.review ? [proof.review.verdict === "pass"] : [])];
    body.push(heading("PROOF", faint(style, ` · ${checks.filter(Boolean).length} of ${plural(checks.length, "check")} passed`)));
    // (Its proof as inv proof shows it, to the line.)
    body.push(...proofLines(proof, style));
  } else if (showing === "diff") {
    const changes = shown.changes;
    if (!repository && !task.changes) body.push(heading("DIFF"), `${m}${faint(style, "It worked in no repository: there is nothing to diff.")}`);
    else if (!changes) body.push(heading("DIFF"), `${m}${faint(style, "Its changes: reading them.")}`);
    else if ("error" in changes) {
      body.push(heading("DIFF"), `${m}${paint(style, "needs", `Its changes can't be read now: ${plainLine(changes.error).replace(/[.\s]+$/, "")}.`)}`);
      if (task.changes) body.push(`${m}${faint(style, `Its record keeps ${plural(task.changes.files, "changed file")}, as ${task.changes.artifact}.`)}`);
    } else {
      const added = changes.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
      const removed = changes.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
      body.push(heading("DIFF", `${faint(style, ` · ${plural(changes.files.length + changes.untracked.length, "file")} · `)}${paint(style, "ok", `+${added}`)} ${paint(style, "failed", `−${removed}`)}`));
      let first = true;
      // (Between a file's heading and its first hunk, git's own lines: its index, its ---/+++, its modes. Never after:
      // there a line that starts "--- " is one of the diff's, a comment taken out of a SQL file, say.)
      let fileHead = false;
      for (const text of changes.diff.split("\n")) {
        const file = FILE_HEADING.exec(text);
        if (file) {
          body.push("", `${m}${strong(style, plainRow(file[1] ?? file[2]!))}`);
          first = false;
          fileHead = true;
          continue;
        }
        if (first && !text) continue;
        if (text.startsWith("@@")) {
          fileHead = false;
          body.push(`${m}${faint(style, plainRow(text))}`);
        } else if (fileHead) {
          if (text.startsWith("Binary files ")) body.push(`${m}${faint(style, "a binary file changed")}`);
        } else if (text.startsWith("+")) body.push(`${m}${paint(style, "ok", plainRow(text))}`);
        else if (text.startsWith("-")) body.push(`${m}${paint(style, "failed", plainRow(text))}`);
        else if (text.startsWith("\\")) body.push(`${m}${faint(style, plainRow(text))}`);
        else if (text) body.push(`${m}${plainRow(text)}`);
      }
      for (const path of changes.untracked) body.push("", `${m}${paint(style, "ok", `+ ${plainRow(path)}`)}  ${faint(style, "new, not yet added")}`);
      if (changes.cut) body.push("", `${m}${faint(style, "Cut where its node stops: the rest is in its kept changes.")}`);
    }
  } else if (showing === "approve") {
    body.push(heading("APPROVE", faint(style, " · its pull request, before it is opened")));
    const why = cantOpen(task, shown.repository);
    // (As inv frames what it asks of you: what it is, then how to answer.)
    if (why) body.push(...framed("No pull request to open", [why], style, "neutral", shown.interactive ? "r back to its run" : ""));
    else {
      const lines = [`repo    ${repository}`, `branch  ${taskBranch(task.title, task.id)}`, "into    its default branch", `proof   ${proofLine(proof)}`, "", "Opening it publishes this branch to GitHub,", "for review: nothing is merged.", ""];
      lines.push(!shown.interactive ? `in a terminal: inv show ${task.id} --view approve, then y` : shown.sent ? "r back to its run" : "y opens it · r back to its run");
      body.push(...framed("Open a pull request?", lines, style, "needs"));
    }
  } else {
    body.push(heading("RECEIPT"));
    if (!opened) body.push(`${m}${faint(style, "No pull request yet: a asks to open one.")}`);
    else {
      const cost = costOf(proof);
      // (As its node marked it, where it did: when it went, who sent it and from which device of yours, and what its
      // connector said. A mark from before 29 November 2026 keeps none of it.)
      const mark = task.shipped?.url === opened.url ? task.shipped : null;
      const from = (device: string | undefined) => (device ? plainLine(shown.devices?.[device] ?? `device ${device}`) : "the node's own terminal");
      const lines = [
        `url     ${plainLine(opened.url)}`,
        ...(repository ? [`repo    ${repository}`] : []),
        `branch  ${taskBranch(task.title, task.id)}`,
        ...(mark?.at ? [`when    ${new Date(mark.at).toISOString().slice(0, 16).replace("T", " ")} UTC`] : []),
        ...(mark?.by ? [`by      ${mark.by === "primary" ? "your agent, on its own word" : `you, from ${from(mark.device)}`}`] : []),
        `proof   ${proofLine(proof)}`,
        ...(cost ? [`cost    ${cost}`] : []),
        `task    ${task.id} · ${plainLine(task.title)}`,
        ...(mark?.receipt ? [`receipt ${plainLine(mark.receipt)}`] : []),
      ];
      // (Sent with no pull request named, as the apps say it: its branch, never a pull request opened.)
      const sent = opened.pull === false;
      body.push(...framed(sent ? "Sent: its branch" : `Pull request${opened.pr ? ` #${opened.pr}` : ""} opened`, lines, style, "ok", sent ? "no pull request named: nothing is merged" : "open for review: nothing is merged"));
    }
  }
  if (shown.note) body.push("", `${m}${paint(style, shown.note.tone, plainLine(shown.note.text))}`);

  // Its keys, where they can be pressed: as inv's hints are, faint, " · " between, the view shown strong.
  const foot: string[] = [];
  if (laid && shown.interactive) {
    const on = showing === "receipt" ? "approve" : showing;
    const keys = [...KEY_WORDS.map(([key, name]) => (name === on ? strong(style, `${key} ${name}`) : faint(style, `${key} ${name}`))), faint(style, "q leaves")];
    const between = faint(style, " · ");
    // (Narrow, on two lines, so none of them is cut.)
    foot.push(rule, ...(narrow ? [keys.slice(0, 3), keys.slice(3)] : [keys]).map((some) => `${m}${some.join(between)}`));
  }
  const drawn = (lines: string[]): string[] =>
    lines.map((line) => {
      const cut = laid ? fit(line, width - 1) : line;
      return look.ascii ? cut.replace(ASCII_AT, (char) => ASCII[char]!) : cut;
    });
  return { head: drawn(head), body: drawn(body), foot: drawn(foot) };
}

/** What proves it, in a line: its word, how many of its gates passed, and its review. */
function proofLine(proof: ProofJson): string {
  const passed = proof.gates.filter((gate) => gate.exit === 0).length;
  const review = proof.review?.verdict === "pass" ? (proof.review.sameModel ? " and a review by the model that did it" : " and an independent review") : "";
  return `${proof.word} · ${passed} / ${proof.gates.length} gate${proof.gates.length === 1 ? "" : "s"}${review}`;
}
