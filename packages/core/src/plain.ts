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
