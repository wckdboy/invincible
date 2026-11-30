/*
 * The way back to a phone's list, its home (views/sidebar.ts backToList): how many entries of the app's history back it
 * is. Each entry carries a stamp, set as the app comes to it (shell.ts): its place in the run of entries, and the place
 * of the latest list at or before it. An entry gone back to has its stamp already; a new one counts on from the entry it
 * was opened from, so the stamps ahead that the browser dropped are never counted. Pure: no history, no DOM. (Which place
 * the app was on before this one was not enough: a chat opened from another chat is the same place, and the arrow came
 * back to the first chat, 30 November 2026.)
 */

export interface Stamp {
  /** Its place in the run of entries. */
  at: number;
  /** The place of the latest list at or before it (its own, where it is the list); null: none. */
  list: number | null;
}

/** Where a stamp is kept in an entry's state, beside whatever else is there. */
const KEY = "invincible";

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** The stamp an entry's state carries; null where it has none (another's state, a broken one). */
export function stampOf(state: unknown): Stamp | null {
  const kept = state !== null && typeof state === "object" ? (state as Record<string, unknown>)[KEY] : null;
  if (kept === null || typeof kept !== "object") return null;
  const { at, list } = kept as { at?: unknown; list?: unknown };
  return count(at) && (list === null || (count(list) && list <= at)) ? { at, list } : null;
}

/** An entry's state with its stamp, whatever else it holds kept. */
export const withStamp = (state: unknown, stamp: Stamp): Record<string, unknown> => ({ ...(state !== null && typeof state === "object" ? state : {}), [KEY]: stamp });

/**
 * The stamp of the entry the app is on: `own`, what it carries already (gone back or forward to, reloaded, or its place
 * changed under it), else the one after `from`, the entry it was opened from. `isList`: whether it is the list now.
 */
export function stampedAs(own: Stamp | null, from: Stamp | null, isList: boolean): Stamp {
  const at = own?.at ?? (from ? from.at + 1 : 0);
  if (isList) return { at, list: at };
  const before = own ? own.list : (from?.list ?? null);
  // (It was the list, and is something else now: what was before it isn't known.)
  return { at, list: own && before === own.at ? null : before };
}

/** How far the entry is from the list before it, as history.go takes it: below 0, that many back; 0, there is none. */
export const backSteps = (stamp: Stamp | null): number => (stamp && stamp.list !== null && stamp.list < stamp.at ? stamp.list - stamp.at : 0);
