import { describe, expect, test } from "bun:test";
import { backSteps, stampedAs, stampOf, type Stamp } from "./back.ts";

/*
 * The way back to a phone's list, its home (views/sidebar.ts backToList): how many entries back it is, from a stamp each
 * entry of the app's history carries. A run of entries here is walked as the app walks them: each a new one after the
 * last, or one gone back to, which has its stamp already.
 */

/** The app going to new entries in turn, "list" or anything else: each one's stamp. */
function walk(...places: string[]): Stamp[] {
  const stamps: Stamp[] = [];
  for (const place of places) stamps.push(stampedAs(null, stamps.at(-1) ?? null, place === "list"));
  return stamps;
}

describe("the way back to a phone's list", () => {
  test("from a chat opened from its row: one entry back, the list's own, popped as the iPhone's", () => {
    expect(backSteps(walk("list", "chat").at(-1)!)).toBe(-1);
  });

  test("however many entries of one place were opened since: straight to the list, never to the chat before this one", () => {
    // Seen in a browser, 30 November 2026: list, a chat, another kept chat, and the arrow came to the first chat.
    expect(backSteps(walk("list", "chat", "chat").at(-1)!)).toBe(-2);
    expect(backSteps(walk("list", "room", "task", "room", "task").at(-1)!)).toBe(-4);
  });

  test("to the latest list before it, not to one further back", () => {
    expect(backSteps(walk("list", "chat", "list", "room").at(-1)!)).toBe(-1);
  });

  test("a link opened cold, with no list before it, has none to go back to: the list is opened instead", () => {
    expect(backSteps(walk("task").at(-1)!)).toBe(0);
    expect(backSteps(walk("settings", "task").at(-1)!)).toBe(0);
    // On the list itself there is nowhere to go.
    expect(backSteps(walk("list").at(-1)!)).toBe(0);
  });

  test("an entry gone back to keeps its stamp, and what is opened from there counts on from it", () => {
    const [list, chat] = walk("list", "chat", "chat");
    // Back from the second chat to the first: its own stamp, not a new one.
    expect(stampedAs(chat!, { at: 9, list: 9 }, false)).toEqual(chat!);
    const room = stampedAs(null, chat!, false);
    expect([room, backSteps(room)]).toEqual([{ at: 2, list: 0 }, -2]);
    expect(stampedAs(list!, chat!, true)).toEqual(list!);
  });

  test("an entry whose place was changed under it (a list grown wider becomes a chat) no longer counts as the list", () => {
    const [list] = walk("list");
    const grown = stampedAs(list!, null, false);
    expect([grown, backSteps(grown), backSteps(stampedAs(null, grown, false))]).toEqual([{ at: 0, list: null }, 0, 0]);
    // (And a chat narrowed back into the list is it again.)
    expect(stampedAs(grown, null, true)).toEqual({ at: 0, list: 0 });
  });

  test("only a stamp is read from an entry's state: another's, or a broken one, is none", () => {
    for (const state of [null, undefined, 3, "x", {}, { invincible: 1 }, { invincible: { at: -1, list: null } }, { invincible: { at: 1.5, list: 0 } }, { invincible: { at: 1, list: 2 } }, { invincible: { at: 1, list: "0" } }]) expect([state, stampOf(state)]).toEqual([state, null]);
    expect(stampOf({ other: 1, invincible: { at: 3, list: 1 } })).toEqual({ at: 3, list: 1 });
    expect(stampOf({ invincible: { at: 3, list: null } })).toEqual({ at: 3, list: null });
  });
});
