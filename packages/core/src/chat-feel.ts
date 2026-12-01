import { z } from "zod";

/*
 * How a turn of yours felt, in numbers: from your message to the model's first byte, to the first word you see, to the
 * end; what went to the model, by part; its rounds of tools, and how long each took. Kept by the node that answered
 * (never the mind's log), so it is never unknown again. Numbers only: never a word of a prompt, an answer, a tool's
 * input or its result. `invincible doctor --chat` draws it (feelLines).
 */

/** What one model call is given, by part: its persona and guides, its tools' schemas, what is recalled of you and your
 * mind, what else it is told (a project, archived entries, skills, the time), what was said before, and this turn's own:
 * your question, its calls and what they came to. */
export const FEEL_PARTS = ["system", "tools", "memory", "context", "history", "turn"] as const;
export type FeelPart = (typeof FEEL_PARTS)[number];

/**
 * What a turn may wait for besides its models' answers: before one is asked, (`sort`) before a quick one's first word is
 * shown, or (`worktree`, being made) before what works on your agent's computer runs.
 */
export const FEEL_WAITS = ["slot", "worktree", "archive", "skills", "sort"] as const;
export type FeelWait = (typeof FEEL_WAITS)[number];

/** What began a turn: a message of yours, one that was queued, a look of its own, a message in a room. */
export const FEEL_HOWS = ["asked", "queued", "look", "room"] as const;
export type FeelHow = (typeof FEEL_HOWS)[number];

/** How long a chat should take, the owner's targets (1 December 2026): the first word at p50 and p95, a simple answer's end, an ordinary turn's prompt. */
export const CHAT_TARGETS = { wordP50: 1500, wordP95: 3000, end: 5000, prompt: 8000 } as const;

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Milliseconds since the message that began the turn. */
const Ms = z.number().int().min(0).max(7 * 24 * 3_600_000);

/** One call to a model, of a turn's. */
export const ModelCallFeel = z.object({
  model: z.string().min(1).max(256),
  sent: Ms,
  /** The first thing it streamed, whatever it was (its reasoning among them); null: nothing came. */
  byte: Ms.nullable(),
  /** The first word of it you see; null: it said none. */
  word: Ms.nullable(),
  end: Ms,
  /** What it was given, in characters, by part (a provider counts tokens of the whole alone: partTokens). */
  chars: z.object(Object.fromEntries(FEEL_PARTS.map((part) => [part, Count])) as Record<FeelPart, typeof Count>),
  /** Its tokens, as its provider reported them (null: it reported nothing). */
  usage: z.object({ input: Count, output: Count, cached: Count.optional(), reasoning: Count.optional() }).nullable(),
  /** It ended with its answer, with calls to tools, or failed (or was cut short). */
  ended: z.enum(["words", "calls", "failed"]),
});
export type ModelCallFeel = z.infer<typeof ModelCallFeel>;

/** One tool it called: in which model call, when it began, how long it ran, and the characters it came to. */
export const ToolFeel = z.object({ name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), call: Count, at: Ms, ms: Ms, ok: z.boolean(), chars: Count });
export type ToolFeel = z.infer<typeof ToolFeel>;

/** One turn. */
export const ChatFeel = z.object({
  /** When its message came (ms). */
  at: Count,
  how: z.enum(FEEL_HOWS),
  role: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  calls: z.array(ModelCallFeel).max(64),
  tools: z.array(ToolFeel).max(256),
  /** What it waited for, in milliseconds each. */
  waits: z.partialRecord(z.enum(FEEL_WAITS), Ms),
  /** The first word you saw, whichever call said it; null: none. */
  word: Ms.nullable(),
  end: Ms,
  state: z.enum(["done", "error", "stopped"]),
});
export type ChatFeel = z.infer<typeof ChatFeel>;

/** The node's answer: its last turns, the newest first. */
export interface ChatFeelView {
  node: string;
  turns: ChatFeel[];
}

/** A call's tokens by part: its provider's count of the whole, shared as the characters are. Null: it reported none. */
export function partTokens(call: ModelCallFeel): Record<FeelPart, number> | null {
  if (!call.usage) return null;
  const all = FEEL_PARTS.reduce((sum, part) => sum + call.chars[part], 0);
  return Object.fromEntries(FEEL_PARTS.map((part) => [part, all ? Math.round((call.usage!.input * call.chars[part]) / all) : 0])) as Record<FeelPart, number>;
}

/** A turn in one row: what the table shows of it. */
export interface FeelRow {
  at: number;
  how: FeelHow;
  state: ChatFeel["state"];
  /** The models asked, in their order (a quick one, then the one it handed over to); null: none was. */
  model: string | null;
  /** From your message to the first call's leaving (this node's own share), its first byte, the first word, the end. */
  sent: number | null;
  byte: number | null;
  word: number | null;
  end: number;
  /** Model calls. */
  rounds: number;
  /** Tokens in: the first call's and the largest call's (null: not reported), and the share of them all read from the provider's cache. */
  firstInput: number | null;
  mostInput: number | null;
  cached: number | null;
  output: number;
  reasoning: number;
  tools: { name: string; ms: number; ok: boolean }[];
}

export function feelRow(turn: ChatFeel): FeelRow {
  const first = turn.calls[0];
  const counted = turn.calls.flatMap((c) => (c.usage ? [c.usage] : []));
  const sum = (f: (u: (typeof counted)[number]) => number) => counted.reduce((n, u) => n + f(u), 0);
  const input = sum((u) => u.input);
  return {
    at: turn.at,
    how: turn.how,
    state: turn.state,
    model: [...new Set(turn.calls.map((c) => c.model))].join(" → ") || null,
    sent: first?.sent ?? null,
    byte: turn.calls.find((c) => c.byte !== null)?.byte ?? null,
    word: turn.word,
    end: turn.end,
    rounds: turn.calls.length,
    firstInput: turn.calls.find((c) => c.usage)?.usage?.input ?? null,
    mostInput: counted.length ? Math.max(...counted.map((u) => u.input)) : null,
    cached: input ? sum((u) => u.cached ?? 0) / input : null,
    output: sum((u) => u.output),
    reasoning: sum((u) => u.reasoning ?? 0),
    tools: turn.tools.map(({ name, ms, ok }) => ({ name, ms, ok })),
  };
}

/** A quantile of numbers, the nearest rank's (0: none). */
export function rank(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

const seconds = (ms: number | null): string => (ms === null ? "–" : ms < 10_000 ? `${(ms / 1000).toFixed(2)} s` : `${(ms / 1000).toFixed(1)} s`);
const tokens = (n: number | null): string => (n === null ? "–" : n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`);
const percent = (share: number | null): string => (share === null ? "–" : `${Math.round(share * 100)} %`);

/** A table: its columns as wide as their longest, numbers to the right. */
function columns(rows: readonly (readonly string[])[], left: readonly number[]): string[] {
  const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => (left.includes(i) ? cell.padEnd(width[i]!) : cell.padStart(width[i]!))).join("  ").trimEnd());
}

/** The turns as a terminal shows them, the newest first: a row each, then what is typical of them, then what a call is given by part. */
export function feelLines(view: ChatFeelView): string[] {
  if (!view.turns.length) return [`${view.node} has answered no chat of yours since it began to count (a turn is counted as it ends).`];
  const rows = view.turns.map(feelRow);
  const clock = (ms: number): string => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
  const table = [
    ["when (UTC)", "", "model", "sent", "first byte", "first word", "end", "rounds", "in", "most in", "cached", "out", "thought", "tools"],
    ...rows.map((r) => [
      clock(r.at),
      [r.how === "asked" ? "" : r.how, r.state === "done" ? "" : r.state].filter(Boolean).join(", "),
      r.model ?? "none",
      seconds(r.sent),
      seconds(r.byte),
      seconds(r.word),
      seconds(r.end),
      String(r.rounds),
      tokens(r.firstInput),
      tokens(r.mostInput),
      percent(r.cached),
      tokens(r.output),
      tokens(r.reasoning),
      r.tools.map((t) => `${t.name} ${seconds(t.ms)}${t.ok ? "" : " failed"}`).join(", "),
    ]),
  ];
  const lines = [`Your last ${rows.length} turn${rows.length === 1 ? "" : "s"} on ${view.node}, the newest first. Times are from your message.`, "", ...columns(table, [0, 1, 2, 13]), ""];
  const words = rows.flatMap((r) => (r.word === null ? [] : [r.word]));
  const bytes = rows.flatMap((r) => (r.byte === null ? [] : [r.byte]));
  const sent = rows.flatMap((r) => (r.sent === null ? [] : [r.sent]));
  const ends = rows.filter((r) => r.state === "done").map((r) => r.end);
  const typical = (name: string, values: readonly number[], target = ""): string[] => [name, seconds(rank(values, 0.5)), seconds(rank(values, 0.95)), seconds(rank(values, 1)), target];
  lines.push(
    ...columns(
      [
        ["", "p50", "p95", "most", "the target"],
        typical("sent to the model", sent),
        typical("first byte", bytes),
        typical("first word", words, `${seconds(CHAT_TARGETS.wordP50)} at p50, ${seconds(CHAT_TARGETS.wordP95)} at p95`),
        typical("end", ends, `${seconds(CHAT_TARGETS.end)} for a simple answer`),
      ],
      [0, 4],
    ),
    "",
  );
  // What it waited for, where anything, besides its models' answers.
  const waits = FEEL_WAITS.flatMap((what) => {
    const values = view.turns.flatMap((t) => (t.waits[what] ? [t.waits[what]!] : []));
    return values.length ? [`${what} ${seconds(rank(values, 0.5))} (most ${seconds(rank(values, 1))}, ${values.length} turn${values.length === 1 ? "" : "s"})`] : [];
  });
  if (waits.length) lines.push(`Waited besides, at p50: ${waits.join(", ")}.`, "");
  // What the first call of a turn is given, by part: the provider's tokens shared as the characters are.
  const firsts = view.turns.flatMap((t) => {
    const call = t.calls.find((c) => c.usage);
    return call ? [{ parts: partTokens(call)!, input: call.usage!.input }] : [];
  });
  if (firsts.length) {
    const typicalPart = (part: FeelPart) => rank(firsts.map((f) => f.parts[part]), 0.5)!;
    const whole = rank(firsts.map((f) => f.input), 0.5)!;
    lines.push(
      `A turn's first call, in tokens at p50 (by part, as its characters share the provider's count): ${tokens(whole)} (the target: under ${tokens(CHAT_TARGETS.prompt)}): ${FEEL_PARTS.map((part) => `${part} ${tokens(typicalPart(part))}`).join(", ")}.`,
    );
  } else lines.push("No provider said what its calls came to in tokens.");
  return lines;
}
