import { describe, expect, test } from "bun:test";
import { isKeyed, routes } from "@invincible/core";
import { alreadyDone, HELD_MS, Once } from "./once.ts";

/* A place's changes that happen once (lib/once.ts), with a clock in hand. */

function place() {
  let now = 1_000_000;
  return { one: new Once(() => now), pass: (ms: number) => (now += ms) };
}
const PATH = "/api/team/messages";
const said = (text: string) => ({ room: "forge", text });

describe("a change's key, at its place", () => {
  test("is kept while its answer is lost, for five minutes; after that the same words are another change", () => {
    const { one, pass } = place();
    const first = one.begin(PATH, said("continue"));
    one.end(first, true);
    pass(HELD_MS - 1);
    const again = one.begin(PATH, said("continue"));
    expect(again.key).toBe(first.key);
    // (Lost again, held again from then.)
    one.end(again, true);
    pass(HELD_MS - 1);
    expect(one.begin(PATH, said("continue")).key).toBe(first.key);
    one.end(again, true);
    pass(HELD_MS);
    expect(one.begin(PATH, said("continue")).key).not.toBe(first.key);
    expect(HELD_MS).toBe(300_000);
  });

  test("a loop run hours after one whose answer was lost is run: the press is another change", () => {
    const { one, pass } = place();
    const lost = one.begin("/api/loops/run", { name: "nightly" });
    one.end(lost, true);
    pass(2 * 60 * 60_000);
    expect(one.begin("/api/loops/run", { name: "nightly" }).key).not.toBe(lost.key);
  });

  test("goes as soon as its words are edited or cleared, and once what came of it is known", () => {
    const { one } = place();
    const lost = one.begin(PATH, said("continue"));
    one.end(lost, true);
    one.edited();
    const next = one.begin(PATH, said("continue"));
    expect(next.key).not.toBe(lost.key);
    one.end(next, false);
    expect(one.begin(PATH, said("continue")).key).not.toBe(next.key);
  });

  test("two sent one after the other are two, the same words too; one lost is held whatever the other came to", () => {
    const { one } = place();
    const a = one.begin(PATH, said("continue"));
    const b = one.begin(PATH, said("continue"));
    expect(a.key).not.toBe(b.key);
    one.end(a, true);
    one.end(b, false);
    expect(one.begin(PATH, said("continue")).key).toBe(a.key);
  });

  test("what was lost is found by its words, to be sent where it went first; edited, or given up on, it isn't", () => {
    const { one, pass } = place();
    const steer = one.begin("/api/turns/steer", { turn: "tn_1", text: "shorter" });
    expect(one.lostWhere((body) => body.text === "shorter")).toBeNull();
    one.end(steer, true);
    expect(one.lostWhere((body) => body.text === "shorter")).toEqual(steer);
    expect(one.lostWhere((body) => body.text === "longer")).toBeNull();
    pass(HELD_MS);
    expect(one.lostWhere((body) => body.text === "shorter")).toBeNull();
  });

  test("a repeat's answer says when it was done; a first one says nothing of the kind", () => {
    expect(alreadyDone({ run: "r1", repeated: { at: new Date(2026, 10, 30, 14, 2).getTime() } })).toMatch(/^Already done at .*2:02/);
    for (const answer of [{ run: "r1" }, null, undefined, "x", { repeated: {} }]) expect(alreadyDone(answer)).toBeNull();
  });
});

test("no place of the app sends a change that has a key without it", async () => {
  const keyed: string[] = Object.values(routes).filter((route) => isKeyed(route.input)).map((route) => route.path);
  const src = new URL("..", import.meta.url).pathname;
  const without: string[] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(src)) {
    if (file.endsWith(".test.ts")) continue;
    const text = await Bun.file(`${src}${file}`).text();
    for (const [, path] of text.matchAll(/\.(?:post|bytes|events|stream)(?:<[^\n]*?>)?\(\s*"(\/api\/[^"]+)"/g)) if (keyed.includes(path!)) without.push(`${file}: ${path}`);
  }
  expect(without).toEqual([]);
});
