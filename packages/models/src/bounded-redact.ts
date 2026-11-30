import { findSecrets, scannable } from "@invincible/core";

/*
 * A stranger's text checked for keys (core's secret-scan.ts) on the node's own thread, whatever the text: a piece at a time,
 * each small enough that the slowest text there is holds the thread for a moment, with the event loop's turn between them,
 * and no more of it in all than is said. What is past that is never passed on unchecked: it is cut off, or the whole is
 * refused, as its reader asks.
 */

/** How much is scanned at once, and how much of it is scanned again with what comes after it: longer than any key is. */
const PIECE = 2048;
const OVERLAP = 512;

/**
 * The event loop's turn, once what reads strangers' text here has had its own for `TURN_MS`: all of it together, however
 * many servers it is, so that a dozen that flood at once hold this thread no longer than one.
 */
const TURN_MS = 8;
let began = 0;
let next: Promise<void> | null = null;
export function turn(): Promise<void> | null {
  if (performance.now() - began < TURN_MS) return null;
  return (next ??= new Promise<void>((resolve) =>
    setImmediate(() => {
      next = null;
      began = performance.now();
      resolve();
    }),
  ));
}

/** Where a text's keys are, scanned a piece at a time. */
async function spans(text: string): Promise<{ index: number; end: number; kind: string }[]> {
  const out: { index: number; end: number; kind: string }[] = [];
  for (let at = 0; ; ) {
    const last = at + PIECE >= text.length;
    const piece = text.slice(at, at + PIECE);
    // (A piece that begins inside a word says nothing of that word's beginning: the piece before it had it.)
    const inside = at > 0 && !/\s/.test(text[at - 1]!);
    for (const found of findSecrets(scannable(piece))) {
      if (inside && found.index === 0) continue;
      let end = at + found.index + found.length;
      // (One that reaches its piece's end may go on: to the end of its word.)
      if (!last && found.index + found.length >= piece.length) while (end < text.length && !/\s/.test(text[end]!)) end++;
      out.push({ index: at + found.index, end, kind: found.kind });
    }
    if (last) return out;
    // The next begins at a word's beginning where there is one to begin at.
    let next = at + PIECE - OVERLAP;
    for (let back = next; back > next - OVERLAP; back--) {
      if (!/\s/.test(text[back - 1]!)) continue;
      next = back;
      break;
    }
    at = next;
    await turn();
  }
}

/** A text with `known` and anything that looks like a key replaced, as core's redact does it. */
export async function redactInTurns(text: string, known: readonly string[]): Promise<string> {
  let out = text;
  for (const value of known) if (value.length >= 6) out = out.split(value).join("[redacted]");
  const found = (await spans(out)).sort((a, b) => a.index - b.index || b.end - a.end);
  const pieces: string[] = [];
  let at = 0;
  for (let i = 0; i < found.length; ) {
    const { index, kind } = found[i]!;
    let end = found[i]!.end;
    for (i++; i < found.length && found[i]!.index < end; i++) end = Math.max(end, found[i]!.end);
    if (index < at) continue;
    pieces.push(out.slice(at, index), `[redacted ${kind}]`);
    at = end;
  }
  return pieces.length ? pieces.join("") + out.slice(at) : out;
}

/** The same of a short text, at once: at most a piece of it, cut there. */
export function redactShort(text: string, known: readonly string[] = []): string {
  let out = text.slice(0, PIECE);
  for (const value of known) if (value.length >= 6) out = out.split(value).join("[redacted]");
  let at = 0;
  let clean = "";
  for (const found of findSecrets(scannable(out))) {
    if (found.index < at) {
      at = Math.max(at, found.index + found.length);
      continue;
    }
    clean += `${out.slice(at, found.index)}[redacted ${found.kind}]`;
    at = found.index + found.length;
  }
  return clean + out.slice(at);
}

/** As much of one answer's text as is checked and passed on, in characters, and of any one string of it. */
export const ANSWER_TEXT = 256 * 1024;
export const CALL_TEXT = 64 * 1024;
/** And of an error's: it is said in other words' place, and read again on its way. */
export const ERROR_TEXT = PIECE;

/** Too much text to check: what asked for it says so. */
export class TooLong extends Error {}

/**
 * Every string in a value, its keys' too, redacted. `most`: how much text of it is checked; past it, `cut`: the strings are
 * cut there and left out after, each saying so; else it is refused whole (TooLong). Says how much was checked.
 */
export async function redactValue<T>(value: T, known: readonly string[], o: { most: number; cut: boolean }): Promise<{ value: T; checked: number }> {
  let checked = 0;
  const one = async (text: string): Promise<string> => {
    // (What an answer is made of, its parts' kinds and names, is checked and never cut: there is only so much of it in a line.)
    if (o.cut && text.length <= 64) {
      await turn();
      return redactShort(text, known);
    }
    const left = o.most - checked;
    if (text.length > left && !o.cut) throw new TooLong(`it came to over ${Math.round(o.most / 1024)} KB of text, too long to check for keys`);
    checked += Math.min(text.length, left);
    await turn();
    if (text.length <= left) return await redactInTurns(text, known);
    return left <= 0 ? "(left out: the answer is too long)" : `${await redactInTurns(text.slice(0, left), known)}… (cut: the answer is too long)`;
  };
  const each = async (item: unknown): Promise<unknown> => {
    if (typeof item === "string") return await one(item);
    if (Array.isArray(item)) {
      const out: unknown[] = [];
      for (const part of item) out.push(await each(part));
      return out;
    }
    if (item && typeof item === "object") {
      const out: [string, unknown][] = [];
      for (const [key, part] of Object.entries(item)) out.push([await one(key), await each(part)]);
      return Object.fromEntries(out);
    }
    return item;
  };
  return { value: (await each(value)) as T, checked };
}
