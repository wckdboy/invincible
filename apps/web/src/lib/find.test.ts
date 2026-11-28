import { describe, expect, test } from "bun:test";
import type { ConversationSummary } from "@invincible/core";
import { listFinds } from "./find.ts";

/*
 * The list's search (the pill at its bottom) finds as the iPhone's does (Home.filter, then Chats.filter: HomeTests'
 * searchFindsRowsByTheirNameOrLineYourAgentAmongThem, its rows here): nothing before a word is typed; then the rows whose
 * name and line hold every word, the agents first and then the rooms; then the chats; then the pages, only where the words
 * are in their names.
 */

const primary = { kind: "primary" as const, id: "primary", name: "Your agent", line: "Working on: Make sync resume" };
const builder = { kind: "agent" as const, id: "builder", name: "Builder", line: "Sync survives a dropped connection" };
const release = { kind: "room" as const, id: "room-1", name: "Release", line: "Ops · Ship 0.4" };
const chat = (id: string, title: string, project: string | null = null): ConversationSummary => ({ id, title, project, role: "planner", pinned: false, createdAt: 1, updatedAt: 1, count: 2, state: "done", queued: 0, held: null, needs: null });
const pages = [
  { id: "inbox", label: "Needs you", keywords: ["inbox", "approvals"] },
  { id: "loops", label: "Loops", keywords: ["schedule", "cron"] },
  { id: "settings", label: "Settings", keywords: [] },
];
const find = (query: string, rows: readonly (typeof primary | typeof builder | typeof release)[] = [primary, builder, release], chats: ConversationSummary[] = []) =>
  listFinds(query, { rows, chats, pages });
const ids = (found: ReturnType<typeof find>) => ({ agents: found.agents.map((row) => row.id), rooms: found.rooms.map((row) => row.id), chats: found.chats.map((c) => c.id), pages: found.pages.map((page) => page.id) });

describe("the list's search, as the iPhone's", () => {
  test("nothing before a word is typed: no pages, no rows, no chats", () => {
    expect(ids(find(""))).toEqual({ agents: [], rooms: [], chats: [], pages: [] });
    expect(ids(find("   "))).toEqual({ agents: [], rooms: [], chats: [], pages: [] });
  });

  test("a row by its name or its line, every word in either, in any case; your agent's among them", () => {
    expect(ids(find("sync")).agents).toEqual(["primary", "builder"]);
    expect(ids(find("dropped")).agents).toEqual(["builder"]);
    expect(ids(find("RELEASE ship")).rooms).toEqual(["room-1"]);
    expect(ids(find("your")).agents).toEqual(["primary"]);
    expect(ids(find("nothing like it"))).toEqual({ agents: [], rooms: [], chats: [], pages: [] });
  });

  test("the agents first, then the rooms, each in the list's order (the latest first), whatever came first in it", () => {
    const forge = { kind: "room" as const, id: "forge", name: "Forge", line: "Builder is working on sync" };
    expect(ids(find("builder", [forge, builder, release]))).toMatchObject({ agents: ["builder"], rooms: ["forge"] });
    expect(ids(find("sync", [forge, primary, builder]))).toMatchObject({ agents: ["primary", "builder"], rooms: ["forge"] });
  });

  test("then the chats, by their titles and projects (filterConversations, the iPhone's Chats.filter)", () => {
    const chats = [chat("a", "Release checklist"), chat("b", "Lunch"), chat("c", "Notes", "release")];
    expect(ids(find("release", [primary], chats))).toMatchObject({ agents: [], chats: ["a", "c"] });
    expect(ids(find("release checklist", [primary], chats)).chats).toEqual(["a"]);
  });

  test("then a page, only where the words are in its name or what it also goes by", () => {
    expect(ids(find("needs")).pages).toEqual(["inbox"]);
    expect(ids(find("inbox")).pages).toEqual(["inbox"]);
    expect(ids(find("loops cron")).pages).toEqual(["loops"]);
    // (A word in no page's name finds none: no fuzzy near-miss, no list of every page.)
    expect(ids(find("lps")).pages).toEqual([]);
    expect(ids(find("sync")).pages).toEqual([]);
  });
});
