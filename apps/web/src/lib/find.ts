import type { ConversationSummary } from "@invincible/core";
import { filterConversations } from "./chats.ts";

/*
 * The list's search: what the pill at the bottom of a phone's and a tablet's list finds (the lead's word of 28 November
 * 2026: "Grok Bot-level simplicity", the iPhone's search). Pure, unit-tested; ⌘K's palette keeps finding everything.
 */

/** A row of the list the search looks through: your agent's, an agent's or a room's, by its name and the line it shows. */
export interface Findable {
  kind: "primary" | "agent" | "room";
  name: string;
  line: string;
}

/** A page it can find: by its name, or a word it also goes by ("inbox" for Needs you). */
export interface FindablePage {
  label: string;
  keywords?: readonly string[];
}

export interface Finds<R, P> {
  agents: R[];
  rooms: R[];
  chats: ConversationSummary[];
  pages: P[];
}

/** Whether the text holds every word, in any case. */
const holds = (text: string, words: readonly string[]): boolean => {
  const low = text.toLowerCase();
  return words.every((word) => low.includes(word));
};

/**
 * What the list's search finds for what is typed, as the iPhone's does (Home.filter, then Chats.filter): nothing before a
 * word is typed; then every row whose name and line hold each word, your agent's and the agents' first, then the rooms',
 * each in the order given (the list's, the latest first); then the chats whose title or project does (filterConversations);
 * then the pages whose name, or a word they also go by, does. No fuzzy near-misses: a word finds what holds it.
 */
export function listFinds<R extends Findable, P extends FindablePage>(
  query: string,
  input: { rows: readonly R[]; chats: readonly ConversationSummary[]; pages: readonly P[]; projectName?: (id: string) => string },
): Finds<R, P> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { agents: [], rooms: [], chats: [], pages: [] };
  const rows = input.rows.filter((row) => holds(`${row.name} ${row.line}`, words));
  return {
    agents: rows.filter((row) => row.kind !== "room"),
    rooms: rows.filter((row) => row.kind === "room"),
    chats: filterConversations([...input.chats], query, input.projectName),
    pages: input.pages.filter((page) => holds([page.label, ...(page.keywords ?? [])].join(" "), words)),
  };
}
