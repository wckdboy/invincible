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
