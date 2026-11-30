import { expect, test } from "bun:test";
import { nestsWithin, parseBoundedJson } from "../src/json-bounded.ts";

/* JSON from a stranger, its nesting counted over its text before it is parsed (json-bounded.ts). */

const deep = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;

test("nesting is counted over the text, a string's brackets and escapes aside", () => {
  expect(nestsWithin(deep(64), 64)).toBe(true);
  expect(nestsWithin(deep(65), 64)).toBe(false);
  expect(nestsWithin(JSON.stringify({ a: "[[[[[[[[[[{{{{{{{{", b: ['\\"[[[[', "\\\\"] }), 3)).toBe(true);
  expect(nestsWithin('{"a":{"b":{"c":1}}}', 2)).toBe(false);
});

test("20,000 deep (40 KB) is refused at once, as a SyntaxError, before JSON.parse makes anything of it", () => {
  const text = deep(20_000);
  expect(text.length).toBe(40_000);
  const started = performance.now();
  expect(() => parseBoundedJson(text, 64)).toThrow(SyntaxError);
  expect(() => parseBoundedJson(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"a":${text}}}}`, 64)).toThrow("deeper than 64");
  expect(performance.now() - started).toBeLessThan(200);
  expect(parseBoundedJson('{"a":[1,{"b":2}]}', 64)).toEqual({ a: [1, { b: 2 }] });
});
