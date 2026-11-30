import { describe, expect, test } from "bun:test";
import { compactValue } from "../src/structured.ts";

/* A tool's structured answer in one line: its top level as key and value, what's deeper counted, nothing that steers. */

describe("a structured answer in one line", () => {
  test("an object's keys and values; lists and objects inside counted; strings quoted and clipped", () => {
    expect(compactValue({ issues: 3, open: 2, labels: ["bug", "ui", "web", "a11y"], owner: { login: "ada", id: 7 }, closed: false, note: null })).toBe('issues: 3 · open: 2 · labels: 4 items · owner: {2 keys} · closed: false · note: null');
    expect(compactValue({ title: "x".repeat(60) })).toBe(`title: "${"x".repeat(39)}…"`);
  });

  test("a list by its count and its first; a scalar as it is; empty ones said so", () => {
    expect(compactValue([{ id: 1 }, { id: 2 }])).toBe("2 items: {1 key}, …");
    expect(compactValue(["one"])).toBe('1 item: "one"');
    expect([compactValue([]), compactValue({}), compactValue(42), compactValue("hi"), compactValue(null)]).toEqual(["no items", "{}", "42", '"hi"', "null"]);
  });

  test("clipped to one line's room, with nothing in it that hides or steers", () => {
    const long = compactValue(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, i])));
    expect(long.length).toBe(140);
    expect(long.endsWith("…")).toBe(true);
    expect(compactValue({ "a\u001b[2Jb": "c‮d" })).toBe('a[2Jb: "cd"');
  });
});
