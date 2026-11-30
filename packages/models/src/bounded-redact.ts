import { redact, withoutValue } from "@invincible/core";

/*
 * A stranger's text checked for keys (core's secret-scan.ts, which takes time in step with a text's length) on the node's
 * own thread, no more of it in all than is said: what is past that is never passed on unchecked: it is cut off, or the whole
 * is refused, as its reader asks.
 */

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

/** `known` replaced, all of them, the longest first (one may begin with another), before anything else is done to a text: what is cut after holds none of one. */
function unknown(text: string, known: readonly string[]): string {
  let out = text;
  for (const value of [...known].sort((a, b) => b.length - a.length)) if (value.length >= 6) out = withoutValue(out, value);
  return out;
}

/** Where to cut a text at most at `at`: where the word there begins, so nothing is passed on of what a cut would leave a part of. */
function cutAt(text: string, at: number): number {
  if (at >= text.length) return text.length;
  let start = Math.max(at, 0);
  while (start > 0 && at - start < 8192 && /[^\s"'`,;(){}[\]<>]/.test(text[start - 1]!)) start--;
  return start;
}

/** What is past a cut is checked with it, this much of it, so a key of several words that goes on over the cut is found whole. */
const AHEAD = 8192;
/** A text (with none of `known` in it any more) redacted, and cut at most at `at`. */
function upTo(text: string, at: number): string {
  const clean = redact(text.slice(0, cutAt(text, at + AHEAD)));
  return clean.slice(0, cutAt(clean, at));
}

/** A short text redacted: at most 2 KB of it, cut where a word of it begins. */
export const redactShort = (text: string, known: readonly string[] = []): string => upTo(unknown(text, known), ERROR_TEXT);

/** As much of one answer's text as is checked and passed on, in characters. */
export const ANSWER_TEXT = 256 * 1024;
export const CALL_TEXT = 64 * 1024;
/** And of an error's: it is said in other words' place, and read again on its way. */
export const ERROR_TEXT = 2048;

/** Too much text to check: what asked for it says so. */
export class TooLong extends Error {}

/**
 * Every string in a value, its keys' too, redacted. `most`: how much text of it is checked; past it, `cut`: the strings are
 * cut there and left out after, each saying so; else it is refused whole (TooLong). Says how much was checked, and whether
 * any of it was cut.
 */
export async function redactValue<T>(value: T, known: readonly string[], o: { most: number; cut: boolean; share?: Share }): Promise<{ value: T; checked: number; cut: boolean }> {
  const share = o.share ?? new Share();
  let checked = 0;
  let cut = false;
  const one = async (given: string): Promise<string> => {
    await share.turn();
    const text = unknown(given, known);
    // (What an answer is made of, its parts' kinds and names, is checked and never cut: there is only so much of it in a line.)
    if (o.cut && text.length <= 64) return redact(text);
    const left = o.most - checked;
    if (text.length > left && !o.cut) throw new TooLong(`it came to over ${Math.round(o.most / 1024)} KB of text, too long to check for keys`);
    checked += Math.min(text.length, left);
    if (text.length <= left) return redact(text);
    cut = true;
    return left <= 0 ? "(left out: the answer is too long)" : `${upTo(text, left)}… (cut: the answer is too long)`;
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
  return { value: (await each(value)) as T, checked, cut };
}
