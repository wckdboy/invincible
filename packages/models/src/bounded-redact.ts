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
 * Each reader of a stranger's text (a server's output, an answer's check) has a share of this thread at a time, and the
 * event loop has its turn after each share: so however many read at once, no one of them holds the loop longer than its
 * share, and none waits for more than one share of each of the others. (A single frame is read whole, at most 512 KB of it.)
 */
const SHARE_MS = 4;
const waiting: (() => void)[] = [];
let giving = false;
function give(): void {
  const next = waiting.shift();
  giving = next !== undefined;
  if (!next) return;
  next();
  setImmediate(give);
}
export class Share {
  private until = 0;
  /** Null while its share lasts; else once the others have had theirs, and the loop its turn. */
  turn(): Promise<void> | null {
    if (performance.now() < this.until) return null;
    return new Promise<void>((resolve) => {
      waiting.push(() => {
        this.until = performance.now() + SHARE_MS;
        resolve();
      });
      if (giving) return;
      giving = true;
      setImmediate(give);
    });
  }
}

/** `known` replaced, all of them, before anything else is done to a text: what is cut after holds none of one. */
function unknown(text: string, known: readonly string[]): string {
  let out = text;
  for (const value of known) if (value.length >= 6) out = out.split(value).join("[redacted]");
  return out;
}

/** Where to cut a text at most at `at`: where the word there begins, so nothing is passed on of what a cut would leave a part of. */
function cutAt(text: string, at: number): number {
  if (at >= text.length) return text.length;
  let start = Math.max(at, 0);
  while (start > 0 && at - start < 8192 && /[^\s"'`,;(){}[\]<>]/.test(text[start - 1]!)) start--;
  return start;
}

/** Where a text's keys are, scanned a piece at a time. */
async function spans(text: string, share: Share): Promise<{ index: number; end: number; kind: string }[]> {
  const out: { index: number; end: number; kind: string }[] = [];
  for (let at = 0; ; ) {
    const last = at + PIECE >= text.length;
    const piece = text.slice(at, at + PIECE);
    // (A piece that begins inside a word says nothing of that word's beginning: the piece before it had it.)
    const inside = at > 0 && !/\s/.test(text[at - 1]!);
    for (const found of findSecrets(scannable(piece))) {
      if (inside && found.index === 0) continue;
      const index = at + found.index;
      let end = index + found.length;
      // (One that reaches its piece's end is read again from its own beginning, for where it ends; past that, to its word's end.)
      if (!last && found.index + found.length >= piece.length) {
        const again = findSecrets(scannable(text.slice(index, index + PIECE))).find((f) => f.index === 0);
        end = Math.max(end, index + (again?.length ?? 0));
        if (end >= index + PIECE) while (end < text.length && !/\s/.test(text[end]!)) end++;
      }
      out.push({ index, end, kind: found.kind });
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
    await share.turn();
  }
}

/** A text (with none of `known` in it any more) with anything that looks like a key replaced, as core's redact does it. */
async function redacted(text: string, share: Share): Promise<string> {
  const found = (await spans(text, share)).sort((a, b) => a.index - b.index || b.end - a.end);
  const pieces: string[] = [];
  let at = 0;
  for (let i = 0; i < found.length; ) {
    const { index, kind } = found[i]!;
    let end = found[i]!.end;
    for (i++; i < found.length && found[i]!.index < end; i++) end = Math.max(end, found[i]!.end);
    if (index < at) continue;
    pieces.push(text.slice(at, index), `[redacted ${kind}]`);
    at = end;
  }
  return pieces.length ? pieces.join("") + text.slice(at) : text;
}

/** A short text redacted at once: at most a piece of it, cut where a word of it begins. */
export function redactShort(text: string, known: readonly string[] = []): string {
  const whole = unknown(text, known);
  const out = whole.slice(0, cutAt(whole, PIECE));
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

/** As much of one answer's text as is checked and passed on, in characters. */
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
export async function redactValue<T>(value: T, known: readonly string[], o: { most: number; cut: boolean; share?: Share }): Promise<{ value: T; checked: number }> {
  const share = o.share ?? new Share();
  let checked = 0;
  const one = async (given: string): Promise<string> => {
    await share.turn();
    const text = unknown(given, known);
    // (What an answer is made of, its parts' kinds and names, is checked and never cut: there is only so much of it in a line.)
    if (o.cut && text.length <= 64) return redactShort(text);
    const left = o.most - checked;
    if (text.length > left && !o.cut) throw new TooLong(`it came to over ${Math.round(o.most / 1024)} KB of text, too long to check for keys`);
    checked += Math.min(text.length, left);
    if (text.length <= left) return await redacted(text, share);
    return left <= 0 ? "(left out: the answer is too long)" : `${await redacted(text.slice(0, cutAt(text, left)), share)}… (cut: the answer is too long)`;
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
