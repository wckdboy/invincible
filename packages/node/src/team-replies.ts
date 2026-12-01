import { findSecrets, redact, TEAM_LIMITS, type TeamReplyEvent } from "@invincible/core";

/*
 * What the agents answer, as they say it (routes.teamReplies): kept in memory while a reply is written and for a little
 * after, for the devices that watch. The room's message is the reply; this only shows it coming. Nothing is told that
 * the message would not say: words are held back until they are whole, a credential's are withheld with all that follows
 * (as the message's are), and a reply that turns out to have nothing to add was never begun to be told.
 */

/** Told at once when it begins, then by this many characters at a time: each telling reads all it wrote for a credential. */
const STEP = 24;
/** Kept this long after it ended, for a device that lost its way there. */
const KEPT_MS = 5 * 60_000;
const SILENT = "[SILENT]";

/** What of a reply being written may be told: whole words, nothing while it may be silence, and nothing of a key's block until it has ended. */
export function tellable(text: string): string {
  const said = text.trim();
  if (said === SILENT || (said.length < SILENT.length && SILENT.startsWith(said))) return "";
  const block = text.lastIndexOf("-----BEGIN");
  const until = block >= 0 && !/-----END [^-]*-----/.test(text.slice(block)) ? block : text.length;
  const whole = text.slice(0, until);
  const last = Math.max(whole.lastIndexOf(" "), whole.lastIndexOf("\n"), whole.lastIndexOf("\t"));
  return last < 0 ? "" : whole.slice(0, last + 1);
}

/** As the room would keep it (team-store's teamOutput), or null: it holds what looks like a credential, and is told no further. */
function clean(text: string): string | null {
  const safe = redact(text).slice(0, TEAM_LIMITS.message);
  return findSecrets(safe).length ? null : safe;
}

interface Reply {
  id: string;
  room: string;
  trigger: string;
  agent: string;
  name: string;
  events: TeamReplyEvent[];
  /** All it wrote, and how much of it was told. */
  text: string;
  told: string;
  over: boolean;
  forget?: ReturnType<typeof setTimeout>;
}

export interface ReplyNow {
  id: string;
  room: string;
  trigger: string;
  agent: string;
  name: string;
}

export class TeamReplies {
  private readonly replies = new Map<string, Reply>();
  private readonly watching = new Set<() => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** It begins (again): what it said before is said over. */
  begin(now: ReplyNow): void {
    const before = this.replies.get(now.id);
    if (before?.forget) clearTimeout(before.forget);
    this.replies.set(now.id, { ...now, events: [{ type: "begins", reply: now.id, agent: now.agent, name: now.name, at: this.now() }], text: "", told: "", over: false });
    this.tell();
  }

  said(id: string, event: { type: "text"; text: string } | { type: "tool"; id: string; name: string; title: string; input: string } | { type: "tool_result"; id: string; ok: boolean; summary: string }): void {
    const reply = this.replies.get(id);
    if (!reply || reply.over) return;
    if (event.type === "text") {
      reply.text += event.text;
      const whole = tellable(reply.text);
      if (whole.length - reply.told.length < (reply.told ? STEP : 1)) return;
      const now = clean(whole);
      if (now === null || !now.startsWith(reply.told) || now.length === reply.told.length) return;
      reply.events.push({ type: "text", reply: id, text: now.slice(reply.told.length) });
      reply.told = now;
    } else if (event.type === "tool") reply.events.push({ type: "tool", reply: id, id: event.id, name: event.name, title: clean(event.title) ?? event.name, input: clean(event.input) ?? "" });
    else reply.events.push({ type: "tool_result", reply: id, id: event.id, ok: event.ok, summary: clean(event.summary)?.slice(0, 500) ?? "" });
    this.tell();
  }

  /** It ended: posted whole, with nothing to add, or not at all. */
  ended(id: string, how: { message: string; text: string } | { silent: true } | { why: string }): void {
    const reply = this.replies.get(id);
    if (!reply || reply.over) return;
    reply.over = true;
    reply.events.push("message" in how ? { type: "said", reply: id, agent: reply.agent, name: reply.name, ...how } : "why" in how ? { type: "ended", reply: id, agent: reply.agent, name: reply.name, why: how.why } : { type: "silent", reply: id });
    reply.forget = setTimeout(() => this.replies.delete(id), KEPT_MS);
    (reply.forget as { unref?: () => void }).unref?.();
    this.tell();
  }

  /** What was told of the replies to a message: each whole from its start, with which of them this holds. */
  of(room: string, trigger: string): { id: string; events: readonly TeamReplyEvent[] }[] {
    return [...this.replies.values()].filter((reply) => reply.room === room && reply.trigger === trigger).map(({ id, events }) => ({ id, events }));
  }

  watch(look: () => void): () => void {
    this.watching.add(look);
    return () => void this.watching.delete(look);
  }

  /** Something of a reply moved (one was stopped as it waited): whoever watches looks again. */
  tell(): void {
    for (const look of [...this.watching]) look();
  }
}
