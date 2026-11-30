import { plainLine } from "./plain.ts";

/*
 * A tool's structured answer (an MCP tool's structuredContent) in one short line, for where there's room for one: a
 * chat's step, a terminal, a card's head. Its top level as key and value, what's deeper counted, nothing in it that
 * hides or steers (plainLine). The whole of it is shown elsewhere, as JSON.
 *
 * No schema library here (the app imports this directly).
 */

/** How much one line holds at most. */
export const COMPACT_MAX = 140;

const scalar = (value: unknown): string | null => {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") {
    const words = plainLine(value);
    return `"${words.length > 40 ? `${words.slice(0, 39)}…` : words}"`;
  }
  return null;
};

/** One value inside: a scalar as it is, a list by its count, an object by its keys'. */
const inside = (value: unknown): string => {
  const plain = scalar(value);
  if (plain !== null) return plain;
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (value && typeof value === "object") {
    const n = Object.keys(value).length;
    return `{${n} key${n === 1 ? "" : "s"}}`;
  }
  return "?";
};

/** The line: an object's keys and values ("issues: 3 · open: 2 · labels: 4 items"), a list's count and first, a scalar. */
export function compactValue(value: unknown, max = COMPACT_MAX): string {
  let line: string;
  if (Array.isArray(value)) line = value.length ? `${inside(value)}: ${inside(value[0])}${value.length > 1 ? ", …" : ""}` : "no items";
  else if (value && typeof value === "object") {
    const entries = Object.entries(value);
    line = entries.length ? entries.map(([key, v]) => `${plainLine(key).slice(0, 40)}: ${inside(v)}`).join(" · ") : "{}";
  } else line = inside(value);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/*
 * JSON from outside (a service's answer) nests as deep as it likes: twenty thousand brackets are 40 KB on the wire, and
 * JSON.stringify(x, null, 2) makes 800 million characters of them, while anything that recurses over it (a digest, a
 * renderer) runs out of stack long before. So how deep it nests is read without parsing and without recursing, as it
 * comes (a stream's chunks, SSE's data lines among them), and what would pretty-print it is sized before it expands.
 */

/** As deep as JSON from outside may nest: far past any real answer or schema, far short of what hurts. */
export const MAX_JSON_DEPTH = 100;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
const RETURN = 0x0d;
const OPENS = new Set([0x5b, 0x7b]);
const CLOSES = new Set([0x5d, 0x7d]);

/**
 * How deep JSON text nests, read as it comes: brackets outside strings counted, never parsed, never recursed. A raw line
 * end (LF or CR: an SSE line may end in either) ends any string, since valid JSON has neither inside one, so a line that
 * isn't JSON (an SSE comment with a lone quote) can't hide the brackets after it. In a stream of `events` a blank line
 * ends one and the next begins at no depth (a comment's stray bracket doesn't add up); in a plain body it is only space.
 */
export class JsonNesting {
  depth = 0;
  deepest = 0;
  private inString = false;
  private escaped = false;
  /** Nothing on this line yet (a CR aside: it only ever comes before an LF, or ends a line this doesn't rely on). */
  private blank = true;

  constructor(private readonly events = false) {}

  /** Reads the next chunk (bytes, or text); says how deep it has nested so far. */
  feed(chunk: Uint8Array | string): number {
    const text = typeof chunk === "string";
    for (let i = 0; i < chunk.length; i++) {
      const c = text ? (chunk as string).charCodeAt(i) : (chunk as Uint8Array)[i]!;
      if (c === NEWLINE || c === RETURN) {
        this.inString = false;
        this.escaped = false;
        if (c === NEWLINE) {
          if (this.events && this.blank) this.depth = 0;
          this.blank = true;
        }
        continue;
      }
      this.blank = false;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === BACKSLASH) this.escaped = true;
        else if (c === QUOTE) this.inString = false;
      } else if (c === QUOTE) this.inString = true;
      else if (OPENS.has(c)) {
        this.depth++;
        if (this.depth > this.deepest) this.deepest = this.depth;
      } else if (CLOSES.has(c) && this.depth > 0) this.depth--;
    }
    return this.deepest;
  }
}

/** How deep JSON text nests at its deepest. */
export const nestingOf = (text: string): number => new JsonNesting().feed(text);

/**
 * At most how many characters JSON.stringify(JSON.parse(text), null, indent) makes of `text`, read without parsing it:
 * each bracket, comma and colon outside strings, with the line and the indent it brings.
 */
export function prettySize(text: string, indent = 2): number {
  let size = text.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BACKSLASH) escaped = true;
      else if (c === QUOTE || c === NEWLINE || c === RETURN) inString = false;
    } else if (c === QUOTE) inString = true;
    else if (OPENS.has(c)) size += 1 + indent * ++depth;
    else if (CLOSES.has(c)) size += 1 + indent * (depth = Math.max(0, depth - 1));
    else if (c === 0x2c) size += 1 + indent * depth;
    else if (c === 0x3a) size += 1;
  }
  return size;
}

/** How much pretty-printed JSON is shown at most: past it (or past MAX_JSON_DEPTH), the text is shown as it came. */
export const PRETTY_MAX = 200_000;

/** JSON text pretty-printed to show, where that is bounded; else the text as it came (it is never expanded past `max`). */
export function prettyJson(text: string, max = PRETTY_MAX): string {
  if (nestingOf(text) > MAX_JSON_DEPTH || prettySize(text) > max) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
