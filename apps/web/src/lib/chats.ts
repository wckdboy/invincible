import type { ConversationSummary, StoredMessage } from "@invincible/core";
import { calendarDay } from "./time.ts";

/*
 * Chat history and projects as the app shows them. Pure functions (no DOM), unit-tested.
 */

export interface ChatGroup {
  label: string;
  items: ConversationSummary[];
}

const DAY = 86_400_000;

/** Pinned first, then by when they were last active: today, yesterday, this week, earlier. */
/** A pause long enough that a chat says when it went on (Grok Bot's small centred times): a quarter of an hour. */
export const MARK_AFTER_MS = 15 * 60_000;

/**
 * Which of a chat's messages are marked with when they were said (time.ts timeMark), by their indexes: the first whose
 * time is known, then each said on another day than the one before it (the calendar's, in [zone]), or a quarter of an
 * hour or more after it. A message whose time isn't known is never marked and never counts: your agent's answers are
 * given none, so an answer is said under what it answers (I10's rule for the iPhone).
 */
export function timeMarks(ats: readonly (number | null)[], zone?: string): number[] {
  const timeZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const marked: number[] = [];
  let last: number | null = null;
  ats.forEach((at, index) => {
    if (at === null) return;
    if (last === null || at - last >= MARK_AFTER_MS || calendarDay(at, timeZone) !== calendarDay(last, timeZone)) marked.push(index);
    last = at;
  });
  return marked;
}

export function groupConversations(list: ConversationSummary[], now = Date.now()): ChatGroup[] {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  const groups: ChatGroup[] = ["Pinned", "Today", "Yesterday", "This week", "Earlier"].map((label) => ({ label, items: [] }));
  for (const c of [...list].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const at = c.updatedAt;
    groups[c.pinned ? 0 : at >= today ? 1 : at >= today - DAY ? 2 : at >= today - 6 * DAY ? 3 : 4]!.items.push(c);
  }
  return groups.filter((g) => g.items.length);
}

/** Every word of the query in the title or the project, by its id or the name the row shows (any case). */
export function filterConversations(list: ConversationSummary[], query: string, projectName: (id: string) => string = (id) => id): ConversationSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((c) => {
    const text = `${c.title} ${c.project ?? ""} ${c.project ? projectName(c.project) : ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The conversation the primary's row opens: the one last active (a pin does not make one more recent). Null: none kept yet. */
export const mostRecent = (list: readonly ConversationSummary[]): ConversationSummary | null =>
  list.reduce<ConversationSummary | null>((latest, c) => (!latest || c.updatedAt > latest.updatedAt ? c : latest), null);

/** What its menu offers before anything about the chat on screen: a new chat, and every kept one. */
export const CHATS_MENU = [
  { value: "new", label: "New chat" },
  { value: "history", label: "All chats…" },
] as const;

export interface ChatAction {
  value: "aside" | "rename" | "pin" | "pulls" | "delete";
  label: string;
  meta?: string;
}

/**
 * What a chat's one menu offers to do with the chat itself, in order: a side question when there is something to
 * ask about, and for a kept chat its name, its pin and its end. A new chat with nothing said has none.
 */
export function chatActions(chat: { kept: boolean; pinned: boolean; aside: boolean; node: string }): ChatAction[] {
  return [
    ...(chat.aside ? [{ value: "aside" as const, label: "Ask on the side…", meta: "Answered apart: what it's doing goes on" }] : []),
    ...(chat.kept
      ? [
          { value: "rename" as const, label: "Rename…" },
          { value: "pin" as const, label: chat.pinned ? "Unpin" : "Pin to the top of your chats" },
          { value: "pulls" as const, label: "Pull requests…", meta: "Its own branch's, and those you link" },
          { value: "delete" as const, label: "Delete…", meta: `For good, on ${chat.node}` },
        ]
      : []),
  ];
}

type ChatPull = NonNullable<ConversationSummary["pulls"]>[number];

/** The pull request a chat's chip says: its first open one (its branch's before those you linked), else its first. */
export function mainPull(pulls: readonly ChatPull[] | null | undefined): ChatPull | null {
  return pulls?.find((p) => p.state === "open") ?? pulls?.[0] ?? null;
}

type ChatWorktree = NonNullable<ConversationSummary["worktree"]>;

/** A chat's own worktree as its bar's details say it: its folder, what it began from, and the computer it is on. */
export function worktreeDetails(worktree: ChatWorktree): { path: string; from: string | null; on: string } {
  return { path: worktree.path, from: worktree.base, on: worktree.environment.startsWith("vm:") ? "your agent's computer" : "a node of yours" };
}

export interface KeptStep {
  kind: "asked" | "model" | "fallback" | "archive" | "tool" | "answer" | "error" | "stopped" | "steered";
  text: string;
  detail?: string;
  state: "done" | "warn" | "error";
  /** For tool steps: the tool's name (for its icon) and the call's id. */
  tool?: { name: string; id: string };
}

/** The archived entries an answer was given, as one step: how many, and each by its id and title. */
export function archiveStep(entries: { id: string; title: string; kind: string; trust: string }[]): { text: string; detail?: string } {
  // Its skills go with an answer as their own step (kind "skill"): notes it had at hand, not archived entries it read.
  const skills = entries.length > 0 && entries.every((e) => e.kind === "skill");
  const text = skills ? `Had ${entries.length} skill${entries.length === 1 ? "" : "s"} at hand` : `Read ${entries.length} archived ${entries.length === 1 ? "entry" : "entries"}`;
  if (!entries.length) return { text };
  return { text, detail: entries.map((e) => `[${e.id}] ${e.title}${e.trust === "untrusted" ? " (untrusted)" : ""}`).join(" · ") };
}

/** A kept answer's steps, as the chat shows them while one streams. */
export function stepsOf(answer: StoredMessage, role: string): KeptStep[] {
  const steps: KeptStep[] = [{ kind: "asked", text: `Asked as ${role}`, state: "done" }];
  for (const s of answer.steps) {
    if (s.kind === "model") steps.push({ kind: "model", text: `Thinking with ${s.ref}`, state: "done" });
    else if (s.kind === "fallback") steps.push({ kind: "fallback", text: `${s.from} didn't answer`, detail: s.error, state: "warn" });
    else if (s.kind === "archive") steps.push({ kind: "archive", ...archiveStep(s.entries), state: "done" });
    else if (s.kind === "tool") {
      const detail = [s.input, s.summary].filter(Boolean).join(" → ");
      steps.push({ kind: "tool", text: s.title, ...(detail ? { detail } : {}), state: s.ok === false ? "warn" : "done", tool: { name: s.name, id: s.id } });
    }
  }
  if (answer.content) steps.push({ kind: "answer", text: "Answering", state: "done" });
  if (answer.status === "error") steps.push({ kind: "error", text: "Couldn't answer", ...(answer.error ? { detail: answer.error } : {}), state: "error" });
  if (answer.status === "stopped") steps.push({ kind: "stopped", text: "Stopped", state: "warn" });
  // You sent a message while it was answering: this answer stands as far as it got, and the turn went on after it.
  if (answer.status === "steered") steps.push({ kind: "steered", text: "Your message reached it here", state: "done" });
  return steps;
}

/** A project's id from its name: lowercase letters, digits and dashes, unique among those taken. */
export function projectIdFrom(name: string, taken: string[] = []): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/æ/g, "ae")
      .replace(/ø/g, "o")
      .replace(/å/g, "a")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 34) || "project";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}

/** Whether a kept chat's title is only its first message's first words, as the node titles a new chat (core's titleFrom:
 * its first line, at most 60 characters), so the thread says it right under it: then it isn't said above it again. */
export function titleRepeats(title: string, first: string): boolean {
  const line = first.replace(/\s+/g, " ").trim();
  return line !== "" && title === (line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line);
}
