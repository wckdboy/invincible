import type { LookView, UnderwayTask } from "@invincible/core";
import { lookedLine } from "@invincible/core/turns";

/*
 * What is under way in a chat, in words (views/underway.ts draws it above the message box): each task it gave an agent
 * there that hasn't ended, and each look it set itself there that waits. Pure, so it is unit-tested.
 */

const clock = (at: number, tz?: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(tz ? { timeZone: tz } : {}) }).format(at);
const day = (at: number, tz?: string) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", ...(tz ? { timeZone: tz } : {}) }).format(at);

/** A time as the row says it: "23:07" today, "Wed 25 Nov, 09:00" on another day (here, or in `tz`). */
export function whenWords(at: number, now: number, tz?: string): string {
  return day(at, tz) === day(now, tz) ? clock(at, tz) : `${day(at, tz)}, ${clock(at, tz)}`;
}

/** A task's line: its agent, how it stands, and what it is. */
export function taskWords(task: Pick<UnderwayTask, "name" | "status" | "title" | "progress">): { who: string; state: string; what: string } {
  const state = task.status === "queued" ? "waiting its turn" : task.progress.trim() ? task.progress.trim().split("\n")[0]!.slice(0, 80) : "at work";
  return { who: task.name, state, what: task.title };
}

/** A task's face: its agent's own glass, as the team keeps it (the sidebar draws the same), never one its handle picks;
 * its handle's only where the team doesn't hold the agent (yet). */
export function taskFace(task: Pick<UnderwayTask, "assignee" | "name">, agents: readonly { id: string; avatar?: unknown }[]): { id: string; name: string; profile: unknown } {
  return { id: task.assignee, name: task.name, profile: agents.find((agent) => agent.id === task.assignee)?.avatar };
}

/** A look's line: when it looks again, and what at. */
export function lookWords(look: Pick<LookView, "at" | "note">, now: number, tz?: string): string {
  return `Looking again at ${whenWords(look.at, now, tz)}: ${look.note}`;
}

/** A look of its come back, as the thread shows its message: when it said it would, and what at. */
export function lookedWords(look: { set: number; note: string }, now: number, tz?: string): string {
  return lookedLine(look, whenWords(look.set, now, tz));
}

/**
 * How soon to ask again: soon while a task is under way or it is answering (it may give work); just after a look of its
 * comes due, then soon until the node takes it (within its tick, and the look is gone from the row then); else seldom.
 */
export function nextLookMs(shown: { tasks: number; looks: readonly number[] }, answering: boolean, now: number): number {
  if (shown.tasks > 0 || answering) return 5_000;
  const soonest = Math.min(...shown.looks);
  return soonest <= now ? 5_000 : Math.min(30_000, soonest - now + 1_000);
}

/**
 * The tasks the strip above a chat's message box shows: those under way that no card of the tasks the chat gave shows
 * (lib/given.ts; its row says how each stands, and its ⋯ stops it). The owner's phone rule of 28 November 2026, nothing
 * pinned over the message box, over the strip's of 24 November, where the chat says it already (the lead's word, 30
 * November 2026). A task given before the chat's loaded answers is in no card, and stays.
 */
export function stripTasks<T extends Pick<UnderwayTask, "id">>(tasks: readonly T[], carded: ReadonlySet<string>): T[] {
  return tasks.filter((task) => !carded.has(task.id));
}
