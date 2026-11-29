import { describe, expect, test } from "bun:test";
import type { TeamTask, TeamTrailEntry } from "@invincible/core/team";
import { proofSummary, type ProofSummaryTask } from "./proof.ts";
import { proofOf } from "./steps.ts";

/* A task's trail as the node writes it (team-runtime.ts progress()), its lines in the order they happened. */
const T0 = 1_764_000_000_000;
const trail = (...texts: string[]): TeamTrailEntry[] => texts.map((text, i) => ({ n: i + 1, at: T0 + i * 10_000, text }));
const GATES = ["bun test packages/link", "bun run typecheck"];
const task = (over: Partial<ProofSummaryTask> = {}): ProofSummaryTask => ({ status: "done", verified: true, error: null, output: "", gates: GATES, changes: undefined, fix: undefined, shipped: undefined, record: undefined, ...over });
const CHANGES = { artifact: `art_${"a".repeat(22)}`, files: 3, base: "0".repeat(40) } as NonNullable<TeamTask["changes"]>;

/** Proven: a gate that failed before the work passes after it, and a reviewer that didn't write it passed it. */
const PROVEN = trail(
  "Gates · 1. bun test packages/link\n2. bun run typecheck",
  "Gates before the work · 1. exit 1 · bun test packages/link\n2. exit 0 · bun run typecheck",
  "Submitted for review · it resumes",
  "Gate 1/2 · exit 0 · bun test packages/link\nexit 0 · 1200 ms\n14 pass",
  "Gate 2/2 · exit 0 · bun run typecheck",
  "Review · pass\nResumes from the last acknowledged chunk; the new test covers a drop mid-file.",
);

describe("a task's proof, summarised (the desk's panel and a phone's sheet)", () => {
  test("proven work opens on its verdict, what it rests on, a segment for each check, and each check's result word", () => {
    const s = proofSummary(task({ changes: CHANGES }), proofOf({ gates: GATES, status: "done" }, PROVEN), { where: "keep", files: { files: 3, added: 16, removed: 1 } });
    expect(s.headline).toBe("Proven");
    expect(s.passed).toBe(true);
    // What the verdict rests on, in words (proofSeal's).
    expect(s.by).toBe("a gate that failed before the work passes now, and a reviewer that didn't write it passed it");
    expect(s.line).toBe("2 of 2 gates passed · reviewer passed it");
    expect(s.where).toBe("keep");
    // Its gates, then its review: three checks, all passed.
    expect(s.segments).toEqual(["passed", "passed", "passed"]);
    expect([s.done, s.of]).toEqual([3, 3]);
    expect(s.checks.map((check) => [check.kind, check.title, check.word, check.state])).toEqual([
      ["gate", "bun test packages/link", "Passed", "passed"],
      ["gate", "bun run typecheck", "Passed", "passed"],
      ["review", "Independent review", "Passed", "passed"],
    ]);
    // A gate's facts: its exit, how long, the first thing it said; the review's: what the reviewer said, its first line.
    expect(s.checks[0]!.facts).toBe("exit 0 · 10 s · 14 pass");
    expect(s.checks[2]!.facts).toBe("“Resumes from the last acknowledged chunk; the new test covers a drop mid-file.”");
    expect(s.caveats).toEqual([]);
    expect(s.files).toEqual({ files: 3, added: 16, removed: 1 });
    // Its one next step: verified work with changes, not shipped, is shipped.
    expect(s.next).toBe("ship");
  });

  test("work whose gates passed before it too is 'Reviewed, not proven', never 'All checks passed', and says why", () => {
    const before = trail(
      "Gates before the work · 1. exit 0 · bun test packages/link\n2. exit 0 · bun run typecheck",
      "Submitted for review · done",
      "Gate 1/2 · exit 0 · bun test packages/link",
      "Gate 2/2 · exit 0 · bun run typecheck",
      "Review · pass\nLooks right.",
    );
    const s = proofSummary(task(), proofOf({ gates: GATES, status: "done" }, before));
    expect(s.headline).toBe("Reviewed, not proven");
    expect(s.passed).toBe(true);
    expect(s.caveats).toEqual(["Each gate passed before the work too, so none shows it was done: the reviewer decided alone."]);
    // Verified with nothing kept to ship: no next step but the panel's own.
    expect(s.next).toBeNull();
  });

  test("a failed gate names which, is red in its segment, and its next step is to give it again", () => {
    const failed = trail("Submitted for review · x", "Gate 1/2 · exit 0 · bun test packages/link", "Gate 2/2 · exit 2 · bun run typecheck\nsrc/a.ts(3,1): error TS2304");
    const s = proofSummary(task({ status: "failed", verified: false, error: "unverified" }), proofOf({ gates: GATES, status: "failed" }, failed));
    expect(s.headline).toBe("Failed · gate 2");
    expect(s.passed).toBe(false);
    expect(s.segments).toEqual(["passed", "failed", "waiting"]);
    expect([s.done, s.of]).toEqual([1, 3]);
    expect(s.checks.map((check) => check.word)).toEqual(["Passed", "Failed", "Not reached"]);
    expect(s.checks[1]!.facts).toBe("exit 2 · 10 s · src/a.ts(3,1): error TS2304");
    expect(s.next).toBe("again");
  });

  test("while it runs it says what it is checking, the next gate waits, and nothing is a verdict yet", () => {
    const running = trail("Submitted for review · x", "Gate 1/2 · exit 0 · bun test packages/link");
    const s = proofSummary(task({ status: "running", verified: false }), proofOf({ gates: GATES, status: "running" }, running));
    expect(s.headline).toBe("Running its gates");
    expect(s.passed).toBeNull();
    expect(s.by).toBeNull();
    expect(s.segments).toEqual(["passed", "running", "waiting"]);
    expect(s.checks.map((check) => check.word)).toEqual(["Passed", "Running", "Waits"]);
    expect(s.next).toBeNull();
    // Every gate passed: the reviewer is reading it.
    const read = proofSummary(task({ status: "running", verified: false }), proofOf({ gates: GATES, status: "running" }, trail("Submitted for review · x", "Gate 1/2 · exit 0 · bun test packages/link", "Gate 2/2 · exit 0 · bun run typecheck")));
    expect(read.headline).toBe("The reviewer is reading it");
    expect(read.checks.at(-1)!.word).toBe("Reading");
    // Not yet submitted: not checked yet, and its gates say so.
    const early = proofSummary(task({ status: "running", verified: false }), proofOf({ gates: GATES, status: "running" }, trail("Plan · x")));
    expect(early.headline).toBe("Not checked yet");
    expect(early.checks.map((check) => check.word)).toEqual(["Next", "Next", "Waits"]);
  });

  test("no gates: the reviewer alone decides, and the summary says so instead of counting nothing", () => {
    const s = proofSummary(task({ gates: [] }), proofOf({ gates: [], status: "done" }, trail("Submitted for review · x", "Review · pass\nok")));
    expect(s.headline).toBe("Reviewed, not proven");
    expect(s.line).toBe("No gates · reviewer passed it");
    expect(s.segments).toEqual(["passed"]);
    expect(s.caveats).toEqual(["No commands were given to prove it: the reviewer decided alone."]);
  });

  test("sent back by the reviewer, a review by the same model, and shipped work each read as they are", () => {
    const back = trail("Submitted for review · x", "Gate 1/2 · exit 0 · a", "Gate 2/2 · exit 0 · b", "Review · revise\nThe banner is not wired.");
    const s = proofSummary(task({ status: "failed", verified: false, error: "unverified" }), proofOf({ gates: GATES, status: "failed" }, back));
    expect(s.headline).toBe("Sent back");
    expect(s.segments).toEqual(["passed", "passed", "failed"]);
    expect(s.checks.at(-1)!.word).toBe("Sent back");
    const same = trail(...PROVEN.map((entry) => entry.text).slice(0, -1), "Review · by the same model that did the work (a/b): no other reviewer model could answer", "Review · pass\nok");
    const alone = proofSummary(task(), proofOf({ gates: GATES, status: "done" }, same));
    expect(alone.headline).toBe("Reviewed, not proven");
    expect(alone.checks.at(-1)!.facts).toBe("by the same model that did the work · “ok”");
    const shipped = proofSummary(task({ changes: CHANGES, shipped: { url: "https://github.com/o/r/pull/7", pr: 7 } }), proofOf({ gates: GATES, status: "done" }, PROVEN));
    // Where it went, in the ship mark's own words (shippedLine), as its next: its pull request, or its branch, sent.
    expect([shipped.next, shipped.shipped]).toEqual(["shipped", { text: "Pull request #7", url: "https://github.com/o/r/pull/7" }]);
    // Sent as a branch (pull false): no pull request to open; its receipt says what was sent.
    const branch = proofSummary(task({ changes: CHANGES, shipped: { url: "https://github.com/o/r/tree/b", pr: null, pull: false } as TeamTask["shipped"] }), proofOf({ gates: GATES, status: "done" }, PROVEN));
    expect([branch.next, branch.shipped]).toEqual(["shipped", { text: "Sent: its branch", url: "https://github.com/o/r/tree/b" }]);
  });

  test("a stopped task, cut short, is resumed or given again: its next step is to resume it", () => {
    const s = proofSummary(task({ status: "stopped", verified: false }), proofOf({ gates: GATES, status: "stopped" }, trail("Plan · x")));
    expect(s.headline).toBe("Stopped");
    expect(s.passed).toBe(false);
    expect(s.next).toBe("resume");
  });
});
