import type { AttachmentRef, ChatStreamEvent, StoredMessage } from "@invincible/core";
import { type ChatNeeds, type ChatState, chatStateWords, holdWords, type QueueHold } from "@invincible/core/turns";
import { archiveStep, stepsOf } from "./chats.ts";
import { plural } from "./text.ts";

/*
 * Turns the node owns, as the app shows them. Pure functions (no DOM), unit-tested:
 * what sending does while it works (steer or queue), a chat's state as a badge, and
 * how a turn's stream becomes the thread on screen, from its start or (after a reload,
 * a dropped connection, on another device) rebuilt from what the node replays.
 */

/* ---------- the composer: steer or queue ---------- */

/** What Enter does while it's working, on this device. */
export type EnterPref = "steer" | "queue";

/**
 * What sending does. With nothing running, it sends. While it works, Enter does what this device
 * chose and the modifier (Ctrl or ⌘ with Enter) does the other; where a message can't be queued
 * (a temporary chat is kept nowhere, so there's nowhere to keep it), both steer.
 */
export function composerAction(input: { busy: boolean; enter: EnterPref; modifier: boolean; canQueue: boolean }): "send" | "steer" | "queue" {
  if (!input.busy) return "send";
  if (!input.canQueue) return "steer";
  const other: EnterPref = input.enter === "steer" ? "queue" : "steer";
  return input.modifier ? other : input.enter;
}

/** The line under the composer: what the keys do now. */
export function composerHint(input: { busy: boolean; enter: EnterPref; canQueue: boolean; coarse: boolean; mac: boolean }): string {
  // On a phone the controls say it themselves (Queue, Steer, Stop): there's no room for a line, and no keys to name.
  if (input.coarse) return "";
  if (!input.busy) return "Enter to send · Shift+Enter for a new line";
  const mod = input.mac ? "⌘" : "Ctrl";
  if (!input.canQueue) return "Enter steers it now · Esc stops it";
  return input.enter === "steer" ? `Enter steers it now · ${mod}+Enter queues it · Esc stops it` : `Enter queues it · ${mod}+Enter steers it now · Esc stops it`;
}

/** Why a chat or a room asks for what it would otherwise do alone: its words come through a device others speak through (TEAM_SCOPE). */
export function throughNote(through: string, devices: readonly { id: string; name: string }[], who = "your agent"): string {
  const name = through.startsWith("arm:") ? `the agent ${through.slice("arm:".length)}` : (devices.find((device) => device.id === through)?.name ?? "a device of yours");
  return outsideNote(name, who);
}
/** The same, whose words they are known by name (a room's). */
export const outsideNote = (name: string, who = "your agent"): string => `Words come in here through ${name}, where others speak too: what ${who} would approve alone waits for you.`;

/** A side question typed into the composer: "/btw how long will this take?" (null: it isn't one). */
export function asideOf(text: string): string | null {
  const m = /^\s*\/(?:btw|aside)(?:\s+([\s\S]*))?$/i.exec(text);
  return m ? (m[1] ?? "").trim() : null;
}

/* ---------- what waits above the composer, in the words every app says (the apps' vectors) ---------- */

/** The line over messages sent to steer it that haven't reached it yet (it's mid-tool, or mid-thought). */
export function steeringLine(count: number): string {
  return `On ${count === 1 ? "its" : "their"} way to it: it's told at its next safe point (a tool that's running finishes first)`;
}

/** The queue's head: how many, and what becomes of them; held, why, and that nothing goes until you resume. */
export function queueHead(q: { queued: number; held: QueueHold | null; busy: boolean }): { count: string; rest: string } {
  const count = plural(q.queued, "message");
  if (q.held) return { count: `${count} held`, rest: `: ${holdWords(q.held)}. Nothing is sent until you resume.` };
  return { count: `${count} queued`, rest: q.busy ? ": sent in order when it's done with this turn." : ": waiting for room on the node." };
}

/** Messages of yours that hadn't reached it when its turn ended: queued first and held in a kept chat, back in the box otherwise. */
export function undeliveredWords(u: { texts: number; queued: boolean }): { title: string; detail: string } {
  return u.queued
    ? { title: `${plural(u.texts, "message")} didn't reach it before the turn ended`, detail: "Queued, first in line, and held until you resume." }
    : { title: "Your message didn't reach it before the turn ended", detail: "It's back in the message box." };
}

/** The message box while it works: steer or queue, or steer alone where nothing can be kept (a temporary chat). */
export const busyPlaceholder = (canQueue: boolean): string => (canQueue ? "Steer it, or queue what's next…" : "Steer it…");

/** A steer sent before the node has said which turn it is. */
export const JUST_STARTING = "It's only just starting: try again in a moment.";

/** A queue's change asked of a chat the node doesn't keep (a temporary one). */
export const NOT_KEPT = "This chat isn't kept, so nothing is queued behind it.";

/** Why files didn't go with a message sent while it works: they go with one it answers from its start. */
export const FILES_WAIT = "Files go with your next message, once it's done: wait for it, or stop it first.";

/** A side question's note: what it's answered from, and that it changes nothing unless you bring it back. */
export const asideNote = (working: boolean): string =>
  working
    ? "Answered apart, from this chat and what it's said and done so far in this turn. It doesn't change what it's doing, and it never sees it unless you bring it back."
    : "Answered apart, from what this chat holds. It isn't added to the chat unless you bring it back.";

/** What Bring back did: steered the turn under way, or joined the chat. */
export const broughtBackWords = (how: "steered" | "kept"): string => (how === "steered" ? "Brought back: it reaches it at its next safe point" : "Brought back: it's in the chat now");

/** What a side question's box suggests: about the work under way, or about what the chat holds. */
export const asidePlaceholder = (working: boolean): string => (working ? "e.g. What is it waiting on?" : "e.g. Which file was that in?");

/** While a side question's answer hasn't begun. */
export const ASIDE_ANSWERING = "Answering on the side…";

/** The titles of what went wrong with a side question: its answer, and bringing it back. */
export const ASIDE_FAILED = "It couldn't answer on the side";
export const BRING_BACK_FAILED = "Couldn't bring it back";

/** A side question asked before there's anything to ask it about. */
export const ASIDE_NOTHING_YET = { title: "Nothing to ask on the side yet", detail: "A side question is about a chat: ask something first." } as const;

/* ---------- a chat's state at a glance ---------- */

export interface StateBadge {
  text: string;
  tone: "accent" | "warn" | "danger" | "info" | "neutral";
  /** It's working in it right now. */
  live: boolean;
}

/** A chat's state as a badge (null: it's done, and a badge would only be noise). */
export function stateBadge(c: { state: ChatState; queued: number; held: QueueHold | null; needs: ChatNeeds | null }): StateBadge | null {
  const text = chatStateWords(c);
  if (!text) return null;
  const tone = c.state === "working" ? "accent" : c.state === "waiting" ? "warn" : c.state === "failed" ? "danger" : c.state === "queued" ? (c.held ? "warn" : "info") : "neutral";
  return { text, tone, live: c.state === "working" };
}

/* ---------- the thread: a turn's stream, as turns on screen ---------- */

export type StepState = "active" | "done" | "warn" | "error";
export interface Step {
  /** An icon's name (the view maps a tool to its own). */
  icon: string;
  text: string;
  detail?: string;
  state: StepState;
  /** A tool call's id (tool steps only), and the tool's name. */
  tool?: string;
  toolName?: string;
  /** A call still running that says how it's going (an MCP server's progress, or its task's standing): its latest word. */
  progress?: ToolProgress;
  /** When a tool step began (ms), as this page saw it. */
  at?: number;
}

/** How long a call runs before it may be stopped alone from its step (a quick one never shows a button that flashes). */
export const STOPPABLE_AFTER_MS = 2_000;

/** Whether a call has said anything of how it's going (one that only can be stopped has said nothing yet). */
export const saysHow = (p: ToolProgress): boolean => p.done !== null || p.message !== null;

/** Whether a running step's call may be stopped alone now: one that can be (the node says so), and that is long. */
export const stoppable = (s: Step, now: number): boolean => s.state === "active" && !!s.tool && !!s.progress && (saysHow(s.progress) || (s.at !== undefined && now - s.at >= STOPPABLE_AFTER_MS));

/** How a running call is going: how far of how much (null where it doesn't say), and its service's words. */
export interface ToolProgress {
  done: number | null;
  total: number | null;
  message: string | null;
}

/** A call's progress as a line ("Compiling part 3 · 3 of 4", "40 %") and how far, 0 to 1, where it says (null: it doesn't). */
export function progressLine(p: ToolProgress): { text: string; fraction: number | null } {
  const fraction = p.done !== null && p.total !== null && p.total > 0 ? Math.min(1, p.done / p.total) : null;
  const amount = p.done === null ? null : p.total !== null ? `${p.done} of ${p.total}` : `${p.done} so far`;
  return { text: [p.message, amount].filter(Boolean).join(" · ") || "Working on it", fraction };
}

/** One argument of a tool's steps in these turns, each value that fits `shape` once, in the order it asked. */
function askedIn(turns: Turn[], toolName: string, argument: string, shape: RegExp): string[] {
  const values: string[] = [];
  for (const turn of turns) {
    for (const step of turn.steps) {
      if (step.toolName !== toolName || !step.detail) continue;
      // The step's detail is the tool's arguments as JSON, then " → " and what it answered.
      const end = step.detail.indexOf("} → ");
      let value: unknown;
      try {
        value = (JSON.parse(end >= 0 ? step.detail.slice(0, end + 1) : step.detail) as Record<string, unknown>)[argument];
      } catch {
        continue;
      }
      if (typeof value === "string" && shape.test(value) && !values.includes(value)) values.push(value);
    }
  }
  return values;
}

/** The keys it asked for in these turns (its request_secret steps, by the name each named), once each, in the order it asked. */
export function keysAskedIn(turns: Turn[]): string[] {
  return askedIn(turns, "request_secret", "name", /^[A-Za-z0-9._:-]{1,128}$/);
}

/** The connectors it asked for in these turns (its connector_request steps, by the connector each named), once each, in order. */
export function connectorsAskedIn(turns: Turn[]): string[] {
  return askedIn(turns, "connector_request", "connector", /^[a-z][a-z0-9-]{0,39}$/);
}

export interface Turn {
  id: number;
  /** The kept message this is, once the node has said (kept chats). */
  sid?: number;
  role: "user" | "assistant";
  content: string;
  /** Your files with it (your turns), as the node keeps them. */
  attachments?: AttachmentRef[];
  /** A look of its come back (a "user" turn that isn't yours): when it set it, and its note. */
  look?: { set: number; note: string };
  /** The roster role that answered (assistant turns). */
  as?: string;
  model?: string;
  steps: Step[];
  /** "steered": you sent a message while it was answering; the turn went on in the next answer. */
  status: "streaming" | "done" | "error" | "stopped" | "steered";
  error?: string;
  fallbacks: number;
  startedAt: number;
  endedAt?: number;
}

export interface Thread {
  turns: Turn[];
  nextId: number;
  /** The answer the stream is writing now. */
  target: Turn | null;
  /** Where the running turn's own answers begin in `turns` (what a replay rebuilds from); null: not known here. */
  base: number | null;
}

const STEP_ICON: Record<string, string> = { asked: "arrow-up", model: "models", fallback: "alert", archive: "library", answer: "chat", error: "x-circle", stopped: "stop", steered: "arrow-up", tool: "zap" };

/** A kept message as a turn on screen, with its answer's steps. */
/**
 * Whether a kept chat holds what isn't on screen: a message more or fewer, another in a place, or one that ended or
 * changed since (another device asked in it, retried, or stopped it). By the node's own ids, states and words; a turn
 * of this device's not yet told its kept id is matched by its words and state (redrawing it would only move the screen).
 */
export function keptDiffers(shown: readonly Pick<Turn, "sid" | "status" | "content">[], kept: readonly Pick<StoredMessage, "id" | "status" | "content">[]): boolean {
  if (shown.length !== kept.length) return true;
  return kept.some((m, i) => {
    const t = shown[i]!;
    return (t.sid !== undefined && t.sid !== m.id) || t.status !== m.status || t.content !== m.content;
  });
}

/**
 * A kept chat read again with no turn in it to watch: the turns to show, or null when what's on screen is what the node
 * keeps (keptDiffers), so nothing is redrawn. A message of this device's that the node never took (it refused it, or
 * never heard it: the answer failed before the node said which it is) is kept nowhere else: it stays at the end, with
 * why and Retry, unless the node turns out to hold that question after all.
 */
export function shownAgain(shown: readonly Turn[], kept: readonly StoredMessage[], turn: (m: StoredMessage) => Turn): Turn[] | null {
  const answer = shown.at(-1);
  const asked = shown.at(-2);
  const lastAsked = kept.filter((m) => m.role === "user").at(-1);
  const untaken =
    answer?.role === "assistant" && answer.status === "error" && answer.sid === undefined && asked?.role === "user" && asked.sid === undefined && lastAsked?.content !== asked.content ? [asked, answer] : [];
  const rest = shown.slice(0, shown.length - untaken.length);
  return keptDiffers(rest, kept) ? [...kept.map(turn), ...untaken] : null;
}

export function turnOf(m: StoredMessage, role: string, id: number): Turn {
  const steps: Step[] =
    m.role === "assistant"
      ? stepsOf(m, role).map((s) => ({ icon: STEP_ICON[s.kind] ?? "check", text: s.text, ...(s.detail ? { detail: s.detail } : {}), state: s.state, ...(s.tool ? { tool: s.tool.id, toolName: s.tool.name } : {}) }))
      : [];
  return {
    id,
    sid: m.id,
    role: m.role,
    content: m.content,
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
    ...(m.look ? { look: m.look } : {}),
    as: role,
    ...(m.model ? { model: m.model } : {}),
    steps,
    // An answer the node is still writing is shown as it stands; attaching to its turn brings the rest.
    status: m.status,
    ...(m.error ? { error: m.error } : {}),
    fallbacks: m.steps.filter((s) => s.kind === "fallback").length,
    startedAt: m.createdAt,
    ...(m.endedAt ? { endedAt: m.endedAt } : {}),
  };
}

function step(turn: Turn, next: Step): void {
  // (A tool's step ends with its own result: others may begin before it.)
  const last = turn.steps.at(-1);
  if (last?.state === "active" && !last.tool) ended(last);
  turn.steps.push(next);
}

function ended(s: Step): void {
  s.state = "done";
  delete s.progress;
}

/** Nothing more comes to it: what was still under way is. */
function endSteps(turn: Turn): void {
  for (const s of turn.steps) if (s.state === "active") ended(s);
}

/** How long a model has been at work with nothing to show, and how much it has sent in that time, in words. */
const atWork = (ms: number, chars: number): string => `${Math.round(ms / 1000)} s${chars ? `, ${chars.toLocaleString("en")} characters so far` : ""}`;

const blank = (thread: Thread, as: string, now: number, model?: string): Turn => {
  const turn: Turn = { id: thread.nextId++, role: "assistant", content: "", as, ...(model ? { model } : {}), steps: [], status: "streaming", fallbacks: 0, startedAt: now };
  thread.turns.push(turn);
  thread.target = turn;
  return turn;
};

/** You send a message: it and the answer to come join the thread (the answer is what the stream then writes). */
export function beginTurn(thread: Thread, question: string, as: string, now: number, attachments: AttachmentRef[] = []): Turn {
  thread.turns.push({ id: thread.nextId++, role: "user", content: question, ...(attachments.length ? { attachments } : {}), steps: [], status: "done", fallbacks: 0, startedAt: now });
  thread.base = thread.turns.length;
  const answer = blank(thread, as, now);
  step(answer, { icon: "arrow-up", text: `Asked as ${as}`, state: "done" });
  return answer;
}

const STOPPED: Record<string, string> = { you: "Stopped by you", limit: "Stopped at the node's limit for one turn", node: "Stopped: the node itself was stopping", unwatched: "Stopped: nobody was watching this temporary chat any more" };

/**
 * One event of a turn's stream, applied to the thread. Returns the one turn that changed,
 * "all" when the thread's shape did (turns added or removed), or null when nothing on screen did.
 */
export function applyEvent(thread: Thread, event: ChatStreamEvent, now: number): Turn | "all" | null {
  if (event.type === "turn") {
    if (!event.replay) {
      // This page started it: the answer is already there, and now it knows which kept message it is.
      if (thread.target && event.answer !== null) thread.target.sid = event.answer;
      return null;
    }
    // Attached to a turn already under way: its answers (and your steers between them) are rebuilt from what
    // the node replays. A page that was already showing the turn knows where they begin; one that loaded the
    // kept chat finds the turn's first answer by the kept message it is (or the first one after it, if that
    // answer came to nothing and wasn't kept).
    const known = thread.base ?? (event.answer !== null ? thread.turns.findIndex((t) => t.sid !== undefined && t.sid >= event.answer!) : -1);
    if (known >= 0 && known <= thread.turns.length) thread.turns.length = known;
    thread.base = thread.turns.length;
    const answer = blank(thread, event.role, event.startedAt);
    if (event.answer !== null) answer.sid = event.answer;
    step(answer, { icon: "arrow-up", text: `Asked as ${event.role}`, state: "done" });
    return "all";
  }
  const turn = thread.target;
  if (!turn) return null;
  switch (event.type) {
    case "model":
      turn.model = event.ref;
      step(turn, { icon: "models", text: `Thinking with ${event.ref}`, state: "active" });
      return turn;
    case "fallback": {
      turn.fallbacks++;
      const last = turn.steps.at(-1);
      if (last?.state === "active") Object.assign(last, { state: "warn", text: `${event.from} didn't answer`, detail: event.error });
      else step(turn, { icon: "alert", text: `${event.from} didn't answer`, detail: event.error, state: "warn" });
      return turn;
    }
    case "archive":
      // What the archive gave this answer, shown like a tool's step: which entries, by id and title.
      step(turn, { icon: "library", ...archiveStep(event.entries), state: "done" });
      return turn;
    case "tool":
      step(turn, { icon: "zap", text: event.title, ...(event.input ? { detail: event.input } : {}), state: "active", tool: event.id, toolName: event.name, at: now });
      return turn;
    case "tool_progress": {
      // How a call still running is going: its latest word stands for those before it.
      const s = turn.steps.find((x) => x.tool === event.id);
      if (s?.state === "active") s.progress = { done: event.done, total: event.total, message: event.message };
      return s ? turn : null;
    }
    case "thinking": {
      // Its model at work with nothing to show: said on the step it is at (a tool that runs says more than that).
      if (turn.steps.some((s) => s.tool && s.state === "active")) return null;
      if (turn.steps.at(-1)?.state !== "active") step(turn, { icon: "models", text: turn.model ? `Thinking with ${turn.model}` : "Thinking", state: "active" });
      turn.steps.at(-1)!.progress = { done: null, total: null, message: atWork(event.ms, event.chars) };
      return turn;
    }
    case "tool_result": {
      const s = turn.steps.find((x) => x.tool === event.id);
      if (s) {
        delete s.progress;
        s.state = event.ok ? "done" : "warn";
        s.detail = [s.detail, event.summary].filter(Boolean).join(" → ");
      }
      return turn;
    }
    case "text": {
      const last = turn.steps.at(-1);
      if (last?.text === "Answering" && last.state === "active") delete last.progress;
      else step(turn, { icon: "chat", text: "Answering", state: "active" });
      turn.content += event.text;
      return turn;
    }
    case "steer": {
      // Your message reached it: the answer so far stands as it is, your message follows, a new answer begins.
      const empty = !turn.content.trim() && !turn.steps.some((s) => s.tool);
      if (empty) thread.turns.splice(thread.turns.indexOf(turn), 1);
      else {
        turn.status = "steered";
        turn.endedAt = now;
        endSteps(turn);
        step(turn, { icon: "arrow-up", text: "Your message reached it here", state: "done" });
      }
      thread.turns.push({ id: thread.nextId++, role: "user", content: event.text, steps: [], status: "done", fallbacks: 0, startedAt: now });
      const next = blank(thread, turn.as ?? "planner", now, turn.model);
      step(next, { icon: "models", text: turn.model ? `Thinking with ${turn.model}` : "Thinking", state: "active" });
      return "all";
    }
    case "done":
      turn.model = event.ref;
      return turn;
    case "error":
      turn.error = event.error;
      return turn;
    case "stopped":
      turn.status = "stopped";
      turn.endedAt = now;
      endSteps(turn);
      step(turn, { icon: "stop", text: STOPPED[event.reason] ?? "Stopped", state: "warn" });
      return turn;
    default:
      return null;
  }
}

/** The stream has ended: the answer it was writing is settled (done, or failed with why). Returns it. */
export function endTurn(thread: Thread, now: number): Turn | null {
  const turn = thread.target;
  thread.target = null;
  thread.base = null;
  if (!turn) return null;
  if (turn.status === "streaming") {
    if (turn.error) {
      turn.status = "error";
      endSteps(turn);
      step(turn, { icon: "x-circle", text: "Couldn't answer", detail: turn.error, state: "error" });
    } else {
      turn.status = "done";
      endSteps(turn);
    }
  }
  turn.endedAt ??= now;
  return turn;
}

/** The watching was cut (not the turn): the answer says so while the page finds the turn again. */
export function failTurn(thread: Thread, message: string, now: number): Turn | null {
  const turn = thread.target;
  thread.target = null;
  thread.base = null;
  if (!turn) return null;
  turn.status = "error";
  turn.error = message;
  turn.endedAt = now;
  endSteps(turn);
  step(turn, { icon: "x-circle", text: "Couldn't answer", detail: message, state: "error" });
  return turn;
}

/* ---------- small words ---------- */

/** "stops by itself in 27 min" from a turn's deadline. */
export function stopsIn(deadline: number, now: number): string {
  const minutes = Math.max(0, Math.round((deadline - now) / 60_000));
  return minutes < 1 ? "stops by itself within a minute" : `stops by itself in ${minutes} min`;
}
