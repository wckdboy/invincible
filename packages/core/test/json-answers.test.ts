import { describe, expect, test } from "bun:test";
import { findSecrets, redact, redactAnswer, SCAN_LIMIT, type SecretFinding } from "../src/index.ts";

/*
 * Keys in JSON as text (a service's answer, a command's output): JSON spells a line's end as two characters, the second a
 * letter, where a key begins no word; and a control character out, which a key may have between its own. An answer that is
 * JSON is read string by string as each is, and JSON that is cut, or stands in other words, with its escapes as a word's edge.
 */

/** (Fakes, made here: the repository holds no token-shaped text.) */
const KEYS: readonly (readonly [kind: string, key: string])[] = [
  ["Anthropic API key", ["sk", "ant", "api03", "FAKE".repeat(8)].join("-")],
  ["API key (sk-…)", ["sk", "FAKE".repeat(8)].join("-")],
  ["Zhipu / Z.ai API key", `${"0f".repeat(16)}.${"FAKE".repeat(4)}`],
  ["Xiaomi MiMo Token Plan key", ["tp", "FAKE".repeat(7)].join("-")],
  ["GitHub token", ["ghp", "FAKE".repeat(9)].join("_")],
  ["AWS access key", ["AKIA", "FAKE".repeat(4)].join("")],
  ["Google API key", ["AIza", "FAKE".repeat(8), "FAK"].join("")],
  ["Google OAuth access token", ["ya29", "FAKE".repeat(8)].join(".")],
  ["Google OAuth refresh token", ["1", "", `0${"FAKE".repeat(8)}`].join("/")],
  ["Slack token", ["xoxb", "FAKE".repeat(8)].join("-")],
  ["Hugging Face token", ["hf", "FAKE".repeat(8)].join("_")],
  ["Invincible gateway token", ["gw", `${"FAKE".repeat(10)}FAK`].join("_")],
  ["Invincible invite", ["gi1", "FAKE".repeat(11)].join(".")],
];
const AWS = KEYS.find(([kind]) => kind === "AWS access key")![1];
const ESCAPES = ["\\n", "\\r", "\\t", "\\b", "\\f", "\\u000a", "\\u2028"];
const covers = (found: readonly SecretFinding[], from: number, to: number): boolean => found.some((f) => f.index <= from && to <= f.index + f.length);

describe("JSON that is cut, or in other words", () => {
  test.each(KEYS)("%s: an escape before it is where it begins, with what hides in it or not", (kind, key) => {
    for (const escape of ESCAPES) {
      for (const spelled of [key, `${key.slice(0, 3)}\u200b${key.slice(3)}`, [...key].join("\r")]) {
        const text = `{"out":"one${escape}${spelled} and more`;
        const start = text.indexOf(spelled);
        const found = findSecrets(text);
        expect([text, found.some((f) => f.kind === kind), covers(found, start, start + spelled.length)]).toEqual([text, true, true]);
        // (`\\ttp-…` may be read as a key that begins with the escape's own letter, and is taken out with it.)
        if (escape === "\\t" && kind.startsWith("Xiaomi")) expect([text, /^\{"out":"one\\(?:t)?\[redacted [^\]]+\] and more$/.test(redact(text))]).toEqual([text, true]);
        else expect([text, redact(text)]).toEqual([text, `{"out":"one${escape}[redacted ${kind}] and more`]);
      }
    }
  });

  test("what comes after a backslash is a letter of a name still, where that is what it is; ordinary code and paths hold nothing", () => {
    // (A key that begins with the letter an escape has is found after a backslash as it was: `\` is an edge.)
    const tp = KEYS.find(([kind]) => kind.startsWith("Xiaomi"))![1];
    expect(findSecrets(`C:\\${tp} x`).map((f) => [f.kind, f.index])).toEqual([["Xiaomi MiMo Token Plan key", 3]]);
    for (const words of ['const a = "one\\ntwo\\tthree\\r\\n";', "C:\\new\\temp\\readme.txt", "/^\\bfoo\\b\\n$/", "\\newcommand{\\token}{x}", "\\u00e9t\\u00e9", '"\\nsk-login-fix\\n"', "\\\\server\\share\\folder"]) expect([words, findSecrets(words), redact(words)]).toEqual([words, [], words]);
  });
});

describe("an answer that is JSON", () => {
  const all = (text: string): string => redactAnswer(text);
  test.each(KEYS)("%s: at a line's beginning, with a control in it, in a name, in JSON in a string: taken out, the rest as it came", (kind, key) => {
    const marker = `[redacted ${kind}]`;
    for (const spelled of [key, [...key].join("\u0007"), `${key.slice(0, 2)}\u200b${key.slice(2)}`]) {
      const inner = JSON.stringify({ more: `two\n${spelled}` });
      const text = `{ "out" : ${JSON.stringify(`one\n${spelled}\ttwo`)},\n\t"list":[1e400, 12345678901234567890, ${JSON.stringify(`\r${spelled}`)}],  ${JSON.stringify(`\n${spelled}`)}: null, "in":${JSON.stringify(inner)} }`;
      const left = all(text);
      expect([spelled, left]).toEqual([
        spelled,
        `{ "out" : ${JSON.stringify(`one\n${marker}\ttwo`)},\n\t"list":[1e400, 12345678901234567890, ${JSON.stringify(`\r${marker}`)}],  ${JSON.stringify(`\n${marker}`)}: null, "in":${JSON.stringify(JSON.stringify({ more: `two\n${marker}` }))} }`,
      ]);
      expect(() => JSON.parse(left)).not.toThrow();
    }
  });

  test("a known value is taken out however its string spells it, and what a name and its value say together as ever", () => {
    const known = 'fixture"of\\its\u0007own';
    expect(redactAnswer(JSON.stringify({ said: `you sent ${known}` }), [known])).toBe(JSON.stringify({ said: "you sent [redacted]" }));
    expect(redactAnswer('{"said":"you sent f\\u0069xture-of-its-own"}', ["fixture-of-its-own"])).toBe('{"said":"you sent [redacted]"}');
    expect(redactAnswer(JSON.stringify({ password: "hunter2hunter2", n: 1 }))).toBe(redact(JSON.stringify({ password: "hunter2hunter2", n: 1 })));
    expect(redactAnswer(JSON.stringify(`\n${AWS}`))).toBe('"\\n[redacted AWS access key]"');
    expect(redactAnswer(JSON.stringify({ id: "Xq7vB2mK9pL4wR8tZ3nC6yH1sD5fG0jQ" }), [], { isPublic: () => true })).toBe('{"id":"Xq7vB2mK9pL4wR8tZ3nC6yH1sD5fG0jQ"}');
    const apart = JSON.stringify({ id: "Xq7vB2mK9pL4wR8t\u200bZ3nC6yH1sD5fG0jQ\n" });
    expect([redactAnswer(apart), redactAnswer(apart, [], { isPublic: () => true })]).toEqual(['{"id":"[redacted high-entropy token]\\n"}', apart]);
  });

  test("what holds nothing is the same text, whatever it is; what isn't JSON is redacted as any text is", () => {
    for (const text of ["", "plain words", '{"a": "one\\ntwo", "b": [1, 2.50, "\\u00e9"]}', "[1,2", '{"a":"x', "[".repeat(200_000), `${'{"a":'.repeat(50_000)}`, '"\\ud800"', "{}", "  [ ]\n"]) expect([text.slice(0, 40), redactAnswer(text) === text]).toEqual([text.slice(0, 40), true]);
    expect(redactAnswer(`{"a":"one\\n${AWS}", `)).toBe('{"a":"one\\n[redacted AWS access key]", ');
    expect(redactAnswer(`said {"a":"one\\n${AWS}"}`)).toBe('said {"a":"one\\n[redacted AWS access key]"}');
    expect(redactAnswer(`key ${AWS}`, ["words"])).toBe("key [redacted AWS access key]");
  });

  test("one longer than is scanned is read as text alone: it is never shown past there", () => {
    const parse = JSON.parse;
    let longest = 0;
    try {
      JSON.parse = ((text: string) => ((longest = Math.max(longest, text.length)), parse(text))) as typeof JSON.parse;
      const text = `["\\n",\n${'"ordinary words"\n,'.repeat(SCAN_LIMIT / 16)}1]`;
      expect([text.length > SCAN_LIMIT, redactAnswer(text).endsWith("[redacted text too long to scan]"), longest < 100]).toEqual([true, true, true]);
    } finally {
      JSON.parse = parse;
    }
  });
});
