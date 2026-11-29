import type { GivenTask } from "@invincible/core";
import type { Agent, TeamSnapshot, TeamTask } from "@invincible/core/team";
import { factsOfRecord, verdictOf, workedFor } from "./steps.ts";
import { taskEnd } from "./task-card.ts";

/*
 * The tasks your agent gave the agents from a chat, as one compact card under the answer that gave them (the owner's
 * mockups, as inspiration, 29 November 2026: delegation reads as one card): each agent's face and name, what it did in a
 * line, and how long it took, or how it stands while it is in hand. Pure (no DOM), held by the vectors' `given`.
 */

/** The team as the card reads it. */
export interface GivenTeam {
  tasks: readonly TeamTask[];
  agents: readonly Pick<Agent, "id" | "name" | "avatar">[];
  removed?: TeamSnapshot["removed"];
}

export interface GivenRow {
  id: string;
  assignee: string;
  name: string;
  avatar: Agent["avatar"];
  /** What it did, in a line: the first sentence of what it said once it ended, its marks gone; else its title. */
  line: string;
  /** How long its run took once it ended ("42s"), or how it stands while in hand ("Working", "Queued"). */
  end: string;
  /** passed: ended and verified; failed: ended otherwise; work: at work; waiting: queued, proposed, or cut off. */
  tone: "passed" | "failed" | "work" | "waiting";
  /** Its verdict where it didn't pass ("Failed · gate 2", "Gave up", "Stopped"); null where it passed or is in hand. */
  verdict: string | null;
}

/** How far a device's clock may be from its node's: an answer begun this much after a task was given still gave it. */
export const GIVEN_SKEW_MS = 30_000;

/**
 * Which answer gave each task: the latest answer of its whose own time holds the moment it was given, else the latest
 * one begun before it (allowing GIVEN_SKEW_MS for this device's clock). A task given before the chat's turns on
 * screen is left out. Each answer's tasks, in the order they were given.
 */
export function givenToTurns(turns: readonly { id: number; role: "user" | "assistant"; startedAt: number; endedAt?: number }[], given: readonly GivenTask[]): Map<number, string[]> {
  const answers = turns.filter((turn) => turn.role === "assistant");
  const placed = new Map<number, string[]>();
  for (const one of [...given].sort((a, b) => a.at - b.at)) {
    const within = answers.filter((turn) => turn.startedAt <= one.at && one.at <= (turn.endedAt ?? Infinity)).at(-1);
    const before = within ?? answers.filter((turn) => turn.startedAt <= one.at + GIVEN_SKEW_MS).at(-1);
    if (!before) continue;
    placed.set(before.id, [...(placed.get(before.id) ?? []), one.task]);
  }
  return placed;
}

/** A line of what an agent said, plainly: its first sentence, without Markdown's marks. */
function firstSentence(said: string): string {
  const plain = said
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)!
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, "$1$2")
    .replace(/(^|\W)[*_]([^*_]+)[*_](?=\W|$)/g, "$1$2")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s+|^[-*]\s+/, "");
  const end = /[.!?](?=\s|$)/.exec(plain);
  return end ? plain.slice(0, end.index + 1) : plain;
}

const IN_HAND: Partial<Record<TeamTask["status"], { end: string; tone: GivenRow["tone"] }>> = {
  running: { end: "Working", tone: "work" },
  queued: { end: "Queued", tone: "waiting" },
  proposed: { end: "Asks you", tone: "waiting" },
};

/** The card's rows: each task still there, in the order given. */
export function givenRows(ids: readonly string[], team: GivenTeam): GivenRow[] {
  return ids.flatMap((id): GivenRow[] => {
    const task = team.tasks.find((one) => one.id === id);
    if (!task) return [];
    const agent = team.agents.find((one) => one.id === task.assignee);
    const name = agent?.name ?? team.removed?.find((one) => one.id === task.assignee)?.name ?? task.assignee;
    const base = { id, assignee: task.assignee, name, avatar: agent?.avatar };
    const hand = IN_HAND[task.status];
    if (hand) return [{ ...base, line: task.title, end: hand.end, tone: hand.tone, verdict: null }];
    const said = taskEnd(task)?.said;
    const passed = task.status === "done" && task.verified;
    const verdict = passed ? null : task.status === "interrupted" ? "Cut off" : (verdictOf(task, factsOfRecord(task.record))?.word ?? "Not verified");
    const ran = task.record ? task.record.endedAt - task.record.startedAt : null;
    return [{ ...base, line: said ? firstSentence(said) : task.title, end: ran !== null && ran >= 500 ? workedFor(ran) : "", tone: passed ? "passed" : task.status === "interrupted" ? "waiting" : "failed", verdict }];
  });
}

/** The card's head: how many tasks it gave, and how they stand ("Gave 3 tasks · 1 done · 2 in hand"). */
export function givenHead(rows: readonly Pick<GivenRow, "tone">[]): string {
  const n = rows.length;
  const done = rows.filter((row) => row.tone === "passed").length;
  const failed = rows.filter((row) => row.tone === "failed").length;
  const hand = n - done - failed;
  const gave = `Gave ${n} ${n === 1 ? "task" : "tasks"}`;
  if (done === n) return `${gave} · ${n === 1 ? "done" : "all done"}`;
  return [gave, done ? `${done} done` : null, hand ? `${hand} in hand` : null, failed ? `${failed} didn't pass` : null].filter(Boolean).join(" · ");
}
