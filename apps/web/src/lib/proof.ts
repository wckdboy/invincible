import type { TeamTask } from "@invincible/core/team";
import { factsOfProof, factsOfRecord, type GateState, type Proof, proofSeal } from "./steps.ts";
import { shippedLine, taskAnswers, taskEnd } from "./task-card.ts";
import { duration } from "./time.ts";

/*
 * A task's proof, summarised: what a verified task opens on, calm and in one place (the owner's mockups were the
 * inspiration, 29 November 2026: "the proof speaks first"). The desk shows it in its task's panel, a phone in a sheet.
 * Pure (no DOM), held by the vectors' `proofSummaries`, so the iPhone, iPad, Mac and Android apps say the same.
 *
 * - Its headline is its verdict (verdictOf, through proofSeal): never "All checks passed" over gates that proved
 *   nothing. While it is in hand, what it is checking.
 * - A line of what it rests on: its gates counted, and what its reviewer did.
 * - A segment for each check, its gates in order and then its review, each passed, failed, running or waiting, and how
 *   many passed of them all.
 * - Each check with its result in a word: a gate's command, with its exit, how long it took and the first thing it said;
 *   the independent review, with what the reviewer said.
 * - What can make a pass say less than it seems (caveats), said in words.
 * - What it changed, where the caller knows (the files, lines added and taken away), and its one next step.
 */

export type ProofSummaryTask = Pick<TeamTask, "status" | "verified" | "error" | "output" | "gates" | "changes" | "fix" | "shipped" | "record">;

export interface ProofCheck {
  kind: "gate" | "review";
  /** A gate's command whole (drawn in mono), or "Independent review". */
  title: string;
  /** A gate's exit, its time and the first thing it said; the review's words, or that it wasn't reached. */
  facts: string;
  /** Its result in a word: Passed, Failed, Running, Next, Not run; for the review Passed, Sent back, Reading, Waits, Not reached. */
  word: string;
  state: GateState;
}

export interface ProofSummary {
  /** Its verdict (Proven, Reviewed, not proven, Failed · gate 2, Sent back, Stopped…), or what it is checking while in hand. */
  headline: string;
  /** Whether it ended passed (its verdict's mark), or null while it is in hand. */
  passed: boolean | null;
  /** What its verdict rests on, in words (proofSeal's), or why it didn't pass; null while it is in hand. */
  by: string | null;
  /** What it rests on: "2 of 2 gates passed · reviewer passed it". */
  line: string;
  /** Where its gates ran (a node's name, said in mono), when the caller knows. */
  where: string | null;
  /** Each check's state, its gates in order and then its review. */
  segments: GateState[];
  /** How many of its checks passed, of all of them. */
  done: number;
  of: number;
  checks: ProofCheck[];
  caveats: string[];
  /** What it changed, when the caller knows: files, lines added and lines taken away. */
  files: { files: number; added: number | null; removed: number | null } | null;
  /** Its one next step: ship it, give it again, resume it, or open its pull request (null: none). */
  next: "ship" | "again" | "resume" | "approve" | "shipped" | null;
  /** Where its work went, once shipped, in the ship mark's own words and to its address (lib/task-card.ts shippedLine):
   * its pull request, or its branch, sent. Null: not shipped. */
  shipped: { text: string; url: string } | null;
}

const REVIEWER_LINE: Record<Proof["reviewer"], string> = { passed: "reviewer passed it", "sent back": "reviewer sent it back", reading: "reviewer is reading it", waits: "reviewer waits for the gates", none: "reviewer not reached" };
const REVIEW_STATE: Record<Proof["reviewer"], GateState> = { passed: "passed", "sent back": "failed", reading: "running", waits: "waiting", none: "waiting" };
const REVIEW_WORD: Record<Proof["reviewer"], string> = { passed: "Passed", "sent back": "Sent back", reading: "Reading", waits: "Waits", none: "Not reached" };
const inHand = (status: TeamTask["status"]): boolean => status === "proposed" || status === "queued" || status === "running";

export function proofSummary(task: ProofSummaryTask, proof: Proof, known: { where?: string | null; files?: ProofSummary["files"] } = {}): ProofSummary {
  const running = task.status === "running";
  const gateWord = (state: GateState): string => (state === "passed" ? "Passed" : state === "failed" ? "Failed" : state === "running" ? "Running" : running ? "Next" : "Not run");
  const checks: ProofCheck[] = proof.gates.map((gate) => ({
    kind: "gate",
    title: gate.command,
    facts: gate.exit !== null ? [`exit ${gate.exit}`, gate.ms !== null && gate.ms >= 1 ? duration(gate.ms) : null, gate.said || null].filter(Boolean).join(" · ") : "",
    word: gateWord(gate.state),
    state: gate.state,
  }));
  const notes = proof.review?.notes.split("\n").find((line) => line.trim())?.trim().slice(0, 200) ?? "";
  checks.push({
    kind: "review",
    title: "Independent review",
    facts: [proof.sameModel ? "by the same model that did the work" : null, notes ? `“${notes}”` : null].filter(Boolean).join(" · "),
    word: REVIEW_WORD[proof.reviewer],
    state: REVIEW_STATE[proof.reviewer],
  });

  const verified = task.status === "done" && task.verified;
  const seal = inHand(task.status) ? null : proofSeal(task, factsOfRecord(task.record) ?? factsOfProof(proof), taskEnd(task)?.why ?? "");
  const headline = seal
    ? seal.word
    : proof.reviewer === "reading"
      ? "The reviewer is reading it"
      : proof.gates.some((gate) => gate.state === "running")
        ? "Running its gates"
        : "Not checked yet";
  const caveats = [
    proof.provesNothing ? (verified ? "Each gate passed before the work too, so none shows it was done: the reviewer decided alone." : "Each gate passes before any work, so none can show this work was done.") : null,
    !proof.gates.length && verified ? "No commands were given to prove it: the reviewer decided alone." : null,
  ].filter((line): line is string => line !== null);
  const counted = proof.gates.length ? `${proof.passed} of ${proof.gates.length} ${proof.gates.length === 1 ? "gate" : "gates"} passed` : "No gates";
  const answer = taskAnswers(task).prominent;
  return {
    headline,
    passed: seal ? seal.passed : null,
    by: seal?.by || null,
    line: `${counted} · ${REVIEWER_LINE[proof.reviewer]}`,
    where: known.where ?? null,
    segments: checks.map((check) => check.state),
    done: checks.filter((check) => check.state === "passed").length,
    of: checks.length,
    checks,
    caveats,
    files: known.files ?? (task.changes ? { files: task.changes.files, added: null, removed: null } : null),
    // (Its pull request where the node's mark says one; sent as a branch, nothing left to do here: its receipt says it.)
    shipped: shippedLine(task),
    next: task.shipped ? "shipped" : answer === "ship" || answer === "again" || answer === "resume" || answer === "approve" ? answer : null,
  };
}
