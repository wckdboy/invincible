/*
 * What text hides: the one list of the characters that hide, reorder or steer, for every place that takes them out, shows
 * them, or must read words as they are shown (plain.ts, secret-scan.ts, a notification's words). A file of its own, with no
 * imports, so the service worker carries it and nothing else.
 */

/**
 * Characters that can hide or reorder text, or steer a terminal, as Unicode says what each is (plain.test.ts holds this to
 * those properties, every code point): controls (Cc, but the tab and the newline), what reorders (Bidi_Control), what is
 * never drawn (Default_Ignorable_Code_Point: zero-width characters and joiners, the soft hyphen, fillers, tags, variation
 * selectors, what is kept for more of them) and what only formats (Cf, but the number signs of Arabic and the like, which are
 * drawn). And two that are drawn as nothing, the braille blank and the null notehead. The emoji variation selector apart
 * (U+FE0F, below). A carriage return and NEL, which end lines as well, are ranges of their own.
 */
export const HIDDEN_RANGES: readonly (readonly [first: number, last: number])[] = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0d, 0x0d], [0x0e, 0x1f], [0x7f, 0x84], [0x85, 0x85], [0x86, 0x9f], [0xad, 0xad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x202a, 0x202e], [0x2060, 0x206f], [0x2800, 0x2800], [0x3164, 0x3164], [0xfe00, 0xfe0e], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], [0x13430, 0x1343f], [0x1bca0, 0x1bca3], [0x1d159, 0x1d159], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
/** Ranges as a pattern's class has them. */
const classOf = (ranges: typeof HIDDEN_RANGES): string => ranges.map(([first, last]) => `\\u{${first.toString(16)}}-\\u{${last.toString(16)}}`).join("");
/** What hides, as a pattern's class has it. */
export const HIDES = classOf(HIDDEN_RANGES);
/** The emoji variation selector. */
export const EMOJI_SELECTOR = 0xfe0f;
/** It, where it is what makes an emoji one (❤️, 1️⃣): kept there, and hidden anywhere else. */
export const EMOJI = "(\\p{Extended_Pictographic}\\ufe0f|[0-9#*]\\ufe0f\\u20e3)";
/** Anything hidden, and (its first group) an emoji with its own selector, to be kept as it is. */
export const HIDDEN = new RegExp(`${EMOJI}|[${HIDES}\\ufe0f]`, "gu");
/** One line, a space where anything hidden was: for words that must not read as others for what is in them, or that are cut to a length. */
export const spacedLine = (text: string): string => text.replace(HIDDEN, (_, emoji?: string) => emoji ?? " ").replace(/\s+/g, " ").trim();

/** What hides, and ends no line (an emoji's selector too): what stands between two characters shown one after the other. */
const BETWEEN = `${classOf(HIDDEN_RANGES.filter(([first]) => first !== 0x0d && first !== 0x85))}\\ufe0f`;
const ANY_HIDDEN = new RegExp(`[${BETWEEN}\\u0085]`, "u");
const TAKEN_OUT = new RegExp(`(?:[${BETWEEN}]|\\r(?=\\n))+`, "gu");
/** The same, but the controls (Cc): what sets one field of a tool's output apart from the next. */
const UNDRAWN = new RegExp(`[${classOf(HIDDEN_RANGES.filter(([first]) => first > 0x9f))}\\ufe0f]+`, "gu");

/** What a screen may draw nothing of between two characters: what hides, and a carriage return (a browser draws none), which alone ends no line. */
const RUNS = new RegExp(`[${BETWEEN}\\r]+`, "gu");
const ANY_RUN = new RegExp(`[${BETWEEN}]|\\r(?!\\n)`, "u");

/** Whether a text holds anything that hides (the carriage returns of its lines' ends apart). One look through it. */
export const holdsHidden = (text: string): boolean => ANY_HIDDEN.test(text);
/** Whether two characters of a text may be drawn as one after the other where something is between them (RUNS). */
export const holdsRuns = (text: string): boolean => ANY_RUN.test(text);

/** A text as it is read another way than it is written, and where in the text each of its characters is. */
export interface Reading {
  text: string;
  from: Uint32Array;
}

/**
 * A text as it is shown (plainText, an emoji's selector gone too: its place is kept, not its look): for what must be found
 * as it is shown and taken out as it is written (secret-scan.ts). In time in step with the text's length, and four bytes for
 * each of its characters.
 */
export const withoutHidden = (text: string): Reading => without(text, TAKEN_OUT);

/** The same with its controls left where they are: what is parted by one stays parted. */
export const withControls = (text: string): Reading => without(text, UNDRAWN);

/** What stands in a text where something hid (withMarks): one of what hides itself, so nothing else of it is one. */
export const MARK = "\u200b";
/** The same with a mark in place of each run of what may be drawn as nothing: where a word may begin or end, and may go on. */
export const withMarks = (text: string): Reading => without(text, RUNS, MARK);
/** The same with nothing in its place. */
export const withoutRuns = (text: string): string => without(text, RUNS).text;

/** A half of a pair without its other, which is no character: drawn as one that can't be (U+FFFD). Left as it is, two of them would be one character once what is between them is out. */
export const wholeCharacters = (text: string): string => text.replace(/\p{Cs}/gu, "\ufffd");

/** A text without what `hides` matches (a `mark`, of one character, in place of each), each kind of line's end a newline. */
function without(written: string, hides: RegExp, mark = ""): Reading {
  const text = wholeCharacters(written);
  const from = new Uint32Array(text.length);
  const kept: string[] = [];
  let length = 0;
  let at = 0;
  const keep = (to: number): void => {
    kept.push(text.slice(at, to));
    while (at < to) from[length++] = at++;
  };
  for (const hidden of text.matchAll(hides)) {
    keep(hidden.index);
    if (mark) {
      kept.push(mark);
      from[length++] = at;
    }
    at += hidden[0].length;
  }
  keep(text.length);
  return { text: kept.join("").replace(/[\r\u0085\u2028\u2029]/g, "\n"), from: from.subarray(0, length) };
}
