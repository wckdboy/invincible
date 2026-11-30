import { describe, expect, test } from "bun:test";
import { compactValue, JsonNesting, MAX_JSON_DEPTH, nestingOf, prettyJson, prettySize } from "../src/structured.ts";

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

describe("JSON from outside, nested as deep as it likes", () => {
  /** What the A2A review measured: twenty thousand brackets, 40 KB on the wire. */
  const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;

  test("how deep it nests, read without parsing or recursing, in chunks as it comes", () => {
    expect(nestingOf(deep)).toBe(20_000);
    const reading = new JsonNesting();
    for (let i = 0; i < deep.length; i += 4096) reading.feed(new TextEncoder().encode(deep.slice(i, i + 4096)));
    expect(reading.deepest).toBe(20_000);
    expect(nestingOf('{"a":[{"b":"[[[[[[ in a string \\" still ]]]"}]}')).toBe(3);
    expect(nestingOf('{"a":{"b":{}}}')).toBe(3);
  });

  test("a line that isn't JSON can't hide what comes after it (an SSE comment with a lone quote)", () => {
    expect(nestingOf(`: "\ndata: ${deep}\n\n`)).toBe(20_000);
    // (An escaped backslash ends no string early, and a closed object leaves no depth behind.)
    expect(nestingOf(`data: {"a":"\\\\"}\ndata: [[[1]]]`)).toBe(3);
  });

  test("nor can one that ends in a bare CR (an SSE line may), or any mix of line ends", () => {
    for (const end of ["\n", "\r", "\r\n"]) expect([end, nestingOf(`: "${end}data: {"jsonrpc":"2.0","result":${deep}}${end}${end}`)]).toEqual([end, 20_001]);
  });

  test("a stream's events each begin at no depth: stray brackets in its comments never add up, in a body they do", () => {
    const comments = ": ping [\n\n".repeat(500);
    expect(new JsonNesting(true).feed(comments)).toBe(1);
    expect(new JsonNesting(true).feed(": ping [\r\n\r\n".repeat(500))).toBe(1);
    expect(new JsonNesting().feed(comments)).toBe(500);
    // (A blank line inside a plain body is only space: it starts nothing over.)
    expect(new JsonNesting().feed("[[[\n\n[[[")).toBe(6);
    expect(new JsonNesting(true).feed(`data: ${deep}\n\n`)).toBe(20_000);
  });

  test("pretty-printed only where that is bounded: the deep nest is shown as it came, at once, never expanded", () => {
    const started = performance.now();
    expect(prettyJson(deep)).toBe(deep);
    expect(performance.now() - started).toBeLessThan(100);
    const wide = `[${Array.from({ length: 5000 }, () => '{"a":[1,2,3]}').join(",")}]`;
    expect(prettySize(wide)).toBeGreaterThan(200_000);
    expect(prettyJson(wide)).toBe(wide);
    expect(nestingOf(`${"[".repeat(MAX_JSON_DEPTH + 1)}${"]".repeat(MAX_JSON_DEPTH + 1)}`)).toBe(MAX_JSON_DEPTH + 1);
  });

  test("what is pretty-printed is as JSON.stringify makes it, and its size bounded above by prettySize", () => {
    for (const text of ['{"issues":3,"open":2,"labels":["bug","ui"],"owner":{"login":"ada"}}', "[]", '{"a":{}}', '"plain"', "not json"]) {
      const shown = prettyJson(text);
      let expected = text;
      try {
        expected = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* shown as it came */
      }
      expect(shown).toBe(expected);
      expect(prettySize(text)).toBeGreaterThanOrEqual(shown.length);
    }
  });
});
