/*
 * Plain text: words as they were written, with nothing in them that hides, reorders or
 * steers. What a model, an agent or another device wrote is shown through these wherever
 * the surface itself gives no protection: a terminal acts on escape sequences and
 * carriage returns, and any surface can be made to read other than it is by
 * bidirectional overrides and zero-width characters.
 *
 * No schema library here (the app imports this directly).
 */

/**
 * Characters that can hide or reorder text, or steer a terminal, as Unicode says what each is (plain.test.ts holds this to
 * those properties, every code point): controls (Cc, but the tab and the newline), what reorders (Bidi_Control), what is
 * never drawn (Default_Ignorable_Code_Point: zero-width characters and joiners, the soft hyphen, fillers, tags, variation
 * selectors, what is kept for more of them) and what only formats (Cf, but the number signs of Arabic and the like, which are
 * drawn). And two that are drawn as nothing, the braille blank and the null notehead. The emoji variation selector apart
 * (U+FE0F, below).
 */
const HIDES =
  "\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u2800\\u3164\\ufe00-\\ufe0e\\ufeff\\uffa0\\ufff0-\\ufffb\\u{13430}-\\u{1343f}\\u{1bca0}-\\u{1bca3}\\u{1d159}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}";
/** The emoji variation selector where it is what makes an emoji one (❤️, 1️⃣): kept there, and hidden anywhere else. */
const EMOJI = "(\\p{Extended_Pictographic}\\ufe0f|[0-9#*]\\ufe0f\\u20e3)";
const HIDDEN = new RegExp(`${EMOJI}|[${HIDES}\\ufe0f]`, "gu");
/** Every kind of line break: CRLF, a bare carriage return, NEL, the line and paragraph separators. */
const BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;

/** Its lines kept, each kind of line break as a newline, nothing hidden in it. */
export const plainText = (text: string): string => text.replace(BREAKS, "\n").replace(HIDDEN, (_, emoji?: string) => emoji ?? "");

/** One line, nothing hidden in it: every run of whitespace (line breaks of every kind included) is one space. */
export const plainLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();

/** What can't be seen as it is: everything HIDDEN takes out, every other kind of line break (a carriage return, NEL, the
 * line and paragraph separators), and every space that isn't a plain one (a tab, a no-break space, the other widths). */
const UNSEEN = new RegExp(`${EMOJI}|[\\t${HIDES}\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufe0f]`, "gu");

/** A character as it is shown in its place when it can't be seen: ⟨U+202E⟩. */
export const codePointLabel = (char: string): string => `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;

/**
 * Text a person must see exactly (an operation that waits for their approval): every character that can't be seen as it
 * is (UNSEEN) is shown in its place as ⟨U+XXXX⟩, never taken out, and its lines are kept. `hidden`: those characters,
 * each once, in the order they first came. A terminal acts on none of what is left.
 */
export function visibleText(text: string): { text: string; hidden: string[] } {
  const hidden: string[] = [];
  const shown = text.replace(UNSEEN, (char, emoji?: string) => {
    if (emoji !== undefined) return emoji;
    if (!hidden.includes(char)) hidden.push(char);
    return codePointLabel(char);
  });
  return { text: shown, hidden };
}

/**
 * What isn't drawn as itself, or may be drawn as nothing: every control, format, unassigned and private-use character, a
 * lone half of a pair, every line and paragraph separator, every space that isn't a plain one, and everything Unicode says
 * is ignored where it isn't known (the variation selectors, the tags and the fillers among them); and the few letters and
 * marks that are blanks or joiners.
 */
const UNDRAWN = /[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1d159}\u{16fe4}\u{1107f}\u{13440}-\u{13442}]|(?! )\p{Zs}/gu;

/**
 * Someone else's text a person must see all of before they trust it (a package's tools as its review shows them): each
 * character that isn't drawn as itself is shown in its place as ⟨U+XXXX⟩, but a line's end. Wider than visibleText, which
 * leaves what words and emoji are written with.
 */
export const drawnText = (text: string): string => text.replace(UNDRAWN, (char) => (char === "\n" ? char : codePointLabel(char)));
/** Whether every character of it is drawn as itself, on one line. */
export const isDrawn = (text: string): boolean => text.search(UNDRAWN) < 0;
/** The same text with none of them in it: what is read by what can't see them shown (its lines kept). */
export const onlyDrawn = (text: string): string => text.replace(UNDRAWN, (char) => (char === "\n" ? char : char === "\t" || /\p{Z}/u.test(char) ? " " : ""));

/** Text that arrives in pieces (an answer as it is written), each piece made plain as it comes: a line break split
 * between two pieces is still one line break, and an emoji whose variation selector comes in the next is still one (but a
 * keycap's, whose digit is words until its box comes: it is shown without). */
export function plainStream(): (piece: string) => string {
  let afterCarriageReturn = false;
  let afterPictograph = false;
  return (piece) => {
    if (!piece) return "";
    const rest = afterCarriageReturn && piece.startsWith("\n") ? piece.slice(1) : piece;
    const selector = afterPictograph && rest.startsWith("\ufe0f");
    afterCarriageReturn = piece.endsWith("\r");
    afterPictograph = /\p{Extended_Pictographic}$/u.test(piece);
    return selector ? `\ufe0f${plainText(rest.slice(1))}` : plainText(rest);
  };
}

/** A space of another kind than the plain one (the line separators are BREAKS). */
const SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
/** What an emoji is written in: one character, with what makes it what it is drawn as (a skin tone, its selector, a keycap's
 * box, a flag's tags), and so many of those joined. */
const ONE = "\\p{Emoji}(?:\\p{Emoji_Modifier}|\\ufe0f?\\u20e3|\\ufe0f|[\\u{e0020}-\\u{e007e}]{1,8}\\u{e007f})?";
/** Each emoji, and each character that is drawn as nothing or as no character: what plain text takes out, half a surrogate
 * pair, private use, what isn't assigned (one kept for an emoji to come isn't drawn as nothing: see drawn). */
const PARTS = new RegExp(`(${ONE}(?:\\u200d${ONE}){0,9})|[${HIDES}\\ufe0f\\p{Cs}\\p{Co}\\p{Cn}]`, "gu");
const IN_EMOJI = /[\u200d\ufe0f\u{e0020}-\u{e007f}]/u;
const OF_EMOJI = new RegExp(IN_EMOJI, "gu");

let drawnAsOne: RegExp | null | undefined;
/** Whether it is one emoji, as Unicode recommends each be written (RGI_Emoji). (Made as it is first needed: an engine that
 * doesn't know the property knows none.) */
function isEmoji(text: string): boolean {
  if (drawnAsOne === undefined) {
    try {
      drawnAsOne = new RegExp("^\\p{RGI_Emoji}$", "v");
    } catch {
      drawnAsOne = null;
    }
  }
  return drawnAsOne !== null && drawnAsOne.test(text);
}

/** One of an emoji's characters (ONE) with its selector where its drawing needs it, and not where it doesn't. */
function spelled(one: string): string {
  const bare = one.replace(/\ufe0f/g, "");
  if (bare.endsWith("\u20e3")) return `${bare.slice(0, -1)}\ufe0f\u20e3`;
  return /^\p{Emoji}$/u.test(bare) && !/^\p{Emoji_Presentation}$/u.test(bare) ? `${bare}\ufe0f` : bare;
}

/** A text with every character of it that can't be seen as `unseen` has it, and its emoji each as it is drawn, however it was
 * spelled. */
function drawn(text: string, unseen: (char: string) => string): string {
  return text.replace(PARTS, (part, emoji?: string) => {
    if (emoji === undefined) return /^\p{Extended_Pictographic}$/u.test(part) ? part : unseen(part);
    if (!IN_EMOJI.test(emoji) && !emoji.endsWith("\u20e3")) return emoji;
    const whole = emoji.split("\u200d").map(spelled).join("\u200d");
    if (!IN_EMOJI.test(whole) || isEmoji(whole)) return whole;
    // (Not one emoji: each of those joined is what it is alone, and what joins them joins nothing.)
    return emoji
      .split("\u200d")
      .map((one) => {
        if (!IN_EMOJI.test(one)) return one;
        const alone = spelled(one);
        return !IN_EMOJI.test(alone) || isEmoji(alone) ? alone : one.replace(OF_EMOJI, unseen);
      })
      .join(emoji.includes("\u200d") ? unseen("\u200d") : "");
  });
}

/**
 * Words that are sent where nobody sees them again, as they are shown: each kind of line break a newline, each kind of space
 * a plain one, no blanks at a line's end, each emoji as it is drawn; and what they hold that can't be seen at all (each
 * once, in order), which isn't in `text`. Words that hold any aren't what they are shown as, so whoever sends some refuses
 * those; the rest are sent as `text`, which is what is shown of them.
 *
 * An emoji's own joiners, selectors and tags are seen: they are what it is drawn as. Only in one of those Unicode
 * recommends (RGI_Emoji: every emoji a keyboard has), written as Unicode says it is: so neither a sequence made up nor an
 * emoji's spelling carries what its drawing doesn't show. A joiner between letters (Persian's half-space, some of India's
 * scripts) is unseen, as plain text has it.
 */
export function asShown(words: string): { text: string; unseen: string[] } {
  const unseen: string[] = [];
  const said = drawn(words.replace(BREAKS, "\n").replace(SPACES, " "), (char) => {
    if (!unseen.includes(char)) unseen.push(char);
    return "";
  });
  const text = said.replace(/[ \t]+/g, (run, at: number) => (at + run.length === said.length || said[at + run.length] === "\n" ? "" : run));
  return { text, unseen };
}

/** Words shown exactly: as they are where they are what they are shown as (asShown), and every character that isn't as its
 * code point. */
export const shownExactly = (words: string): string => drawn(words, codePointLabel).replace(SPACES, codePointLabel).replace(/[\u2028\u2029]/g, codePointLabel);
