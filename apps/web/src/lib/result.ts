/*
 * A task's result, as it ends its thread (the owner's mockups, as inspiration, 29 November 2026: results end with a
 * headline, a line of detail and one action, not a wall of text): what the agent said, its first sentence the headline,
 * its second the line of detail, and the rest a tap away (More). The one action is its proof's, right under it. Pure (no
 * DOM), held by the vectors' `results`, so the apps split it the same.
 */

export interface TaskResult {
  /** Its first sentence, plainly (null: it said nothing, or nothing a headline can be: left as said, under `rest`). */
  headline: string | null;
  /** Its second sentence, plainly: one line of detail (null: none, or too long for one). */
  detail: string | null;
  /** The rest of what it said, as it said it (Markdown), a tap away (null: nothing more). */
  rest: string | null;
}

/** The longest a headline may be, and a line of detail: past these it is a paragraph, and left as said. */
const HEADLINE_MAX = 160;
const DETAIL_MAX = 240;

/** A line of Markdown, plainly: its inline marks gone (code, emphasis, links), its spaces one each. */
export function plainLine(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, "$1$2")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Words whose stop never ends a sentence. */
const ABBREVIATED = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|incl|approx|no|fig)$/i;

/** A paragraph's sentences, as written: a stop (. ! ? …), perhaps a closing quote or bracket, then space and a capital
 * or an opening quote or bracket. A version, a file's name or a date never ends one; nor does a short abbreviation. */
function sentences(paragraph: string): string[] {
  const out: string[] = [];
  const end = /[.!?…]["”’)\]]?(?=\s+["“‘(\[]?\p{Lu})/gu;
  let from = 0;
  for (let found = end.exec(paragraph); found; found = end.exec(paragraph)) {
    const stop = found.index + found[0].length;
    if (found[0].startsWith(".") && ABBREVIATED.test(paragraph.slice(from, found.index))) continue;
    out.push(paragraph.slice(from, stop).trim());
    from = stop;
  }
  const last = paragraph.slice(from).trim();
  if (last) out.push(last);
  return out;
}

/** The first sentence of what was said, plainly (the given card's line: lib/given.ts). */
export function firstSentence(text: string): string {
  const first = text.trim().split(/\n\s*\n/)[0] ?? "";
  return plainLine(sentences(first)[0] ?? first);
}

/** A line that starts what is not a sentence: a heading, a list's item, a fence, a quote. */
const BLOCK = /^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|```|~~~|>)/;

export function resultOf(said: string | null | undefined): TaskResult {
  const text = (said ?? "").trim();
  if (!text) return { headline: null, detail: null, rest: null };
  const lines = text.split("\n");
  // Its first paragraph, up to a blank line or to a line that starts a list, a heading, a fence or a quote.
  let cut = lines.findIndex((line, i) => (i > 0 && !line.trim()) || BLOCK.test(line));
  if (cut === 0) return { headline: null, detail: null, rest: text };
  if (cut < 0) cut = lines.length;
  const parts = sentences(lines.slice(0, cut).join("\n"));
  const after = lines.slice(cut).join("\n").trim();
  const headline = plainLine(parts[0] ?? "");
  if (!headline || headline.length > HEADLINE_MAX) return { headline: null, detail: null, rest: text };
  const second = parts[1] !== undefined ? plainLine(parts[1]) : null;
  const detail = second && second.length <= DETAIL_MAX ? second : null;
  const rest = [parts.slice(detail ? 2 : 1).join(" ").trim(), after].filter(Boolean).join("\n\n");
  return { headline, detail, rest: rest || null };
}
