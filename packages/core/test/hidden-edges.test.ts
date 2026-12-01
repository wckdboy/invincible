import { describe, expect, test } from "bun:test";
import { codeTokenShaped, findSecrets, marked, redact, type SecretFinding, signedTokens, tokenShaped, withoutHidden } from "../src/index.ts";

/*
 * Where something hid, a key may begin and end, and go on: what stands beside it there, a word or another key, is no part of
 * it, and nothing of it is left once what was found is taken out (the re-review of 30 November 2026, M2). The scan of a text
 * as it is written finds none, since what hides breaks it up; nor as it is shown, where the word beside it is joined to it.
 */

/** (Fakes, made here: the repository holds no token-shaped text.) */
const KEYS: readonly (readonly [kind: string, key: string])[] = [
  ["Anthropic API key", ["sk", "ant", "api03", "FAKE".repeat(8)].join("-")],
  ["OrcaRouter API key", ["sk", "orca", "FAKE".repeat(5)].join("-")],
  ["OpenRouter API key", ["sk", "or", "v1", "FAKE".repeat(8)].join("-")],
  ["API key (sk-…)", ["sk", "proj", "FAKE".repeat(8)].join("-")],
  ["API key (sk-…)", ["sk", "FAKE".repeat(8)].join("-")],
  ["Zhipu / Z.ai API key", `${"0f".repeat(16)}.${"FAKE".repeat(4)}`],
  ["Xiaomi MiMo Token Plan key", ["tp", "FAKE".repeat(7)].join("-")],
  ["Xiaomi MiMo Token Plan key", ["ttp", "FAKE".repeat(7)].join("-")],
  ["GitHub token", ["ghp", "FAKE".repeat(9)].join("_")],
  ["GitHub token", ["github", "pat", "FAKE".repeat(12)].join("_")],
  ["AWS access key", ["AKIA", "FAKE".repeat(4)].join("")],
  ["AWS access key", ["ASIA", "FAKE".repeat(4)].join("")],
  ["Google API key", ["AIza", "FAKE".repeat(8), "FAK"].join("")],
  ["Google OAuth access token", ["ya29", "FAKE".repeat(8)].join(".")],
  ["Google OAuth refresh token", ["1", "", `0${"FAKE".repeat(8)}`].join("/")],
  ["Slack token", ["xoxb", "FAKE".repeat(8)].join("-")],
  ["Hugging Face token", ["hf", "FAKE".repeat(8)].join("_")],
  ["private key", ["-----BEGIN RSA PRIVATE", "KEY-----"].join(" ")],
  ["Invincible gateway token", ["gw", `${"FAKE".repeat(10)}FAK`].join("_")],
  ["Invincible admin token", ["adm", `${"FAKE".repeat(10)}FAK`].join("_")],
  ["Invincible invite", ["gi1", "FAKE".repeat(11)].join(".")],
];
/** What hides, of each kind, and (the last) what a browser draws as nothing, though a terminal moves by it. */
const HIDDEN = ["\u200b", "\u200d", "\ufeff", "\u00ad", "\u202e", "\ufe0f", "\u{e0100}", "\u{e0041}", "\u0007", "\u0000", "\u2800", "\u200b\u{e0020}\ufe0f", "\r", "\r\u200b\r"];
const KINDS = new Set(KEYS.map(([kind]) => kind));

const covers = (found: readonly SecretFinding[], from: number, to: number): boolean => found.some((f) => f.index <= from && to <= f.index + f.length);
/** What a text holds of a key that is known by its name, once all that hides is out of it. */
const kept = (text: string): string[] => findSecrets(withoutHidden(text.replace(/\r(?!\n)/g, "\u200b")).text).filter((f) => KINDS.has(f.kind)).map((f) => f.kind);

describe("a key with something hidden in it, beside something else that hides and a word", () => {
  test.each(KEYS)("%s: found whole at each place, and nothing of it left", (kind, key) => {
    for (const hidden of HIDDEN) {
      for (let at = 1; at < key.length; at++) {
        const spelled = key.slice(0, at) + hidden + key.slice(at);
        for (const [before, after] of [["Key", ""], ["Key", " now"], ["x_", "."]] as const) {
          const text = `${before}${hidden}${spelled}${after}`;
          const start = before.length + hidden.length;
          const found = findSecrets(text);
          expect([text, found.some((f) => f.kind === kind), covers(found, start, start + spelled.length)]).toEqual([text, true, true]);
          expect([text, kept(redact(text))]).toEqual([text, []]);
        }
      }
    }
  });

  test.each(KEYS)("%s: with a word after what hides at its end, and both sides of it", (kind, key) => {
    for (const hidden of HIDDEN) {
      for (const at of [1, 5, key.length - 1]) {
        const spelled = key.slice(0, at) + hidden + key.slice(at);
        for (const before of ["", "Key", "9"]) {
          const text = `${before}${before && hidden}${spelled}${hidden}andWords`;
          const start = text.indexOf(spelled);
          const found = findSecrets(text);
          expect([text, found.some((f) => f.kind === kind), covers(found, start, start + spelled.length)]).toEqual([text, true, true]);
          expect([text, kept(redact(text))]).toEqual([text, []]);
        }
      }
    }
  });

  test("two of them with one thing hidden between: each pair, both found", () => {
    for (const [, one] of KEYS) {
      for (const [, two] of KEYS) {
        const hidden = "\u200b";
        const [a, b] = [one, two].map((key) => `${key.slice(0, 7)}${hidden}${key.slice(7)}`) as [string, string];
        const text = `${a}${hidden}${b}`;
        const found = findSecrets(text);
        // (One that goes on as long as its letters do takes the next one in.)
        expect([text, covers(found, 0, a.length) || covers(found, 0, text.length), kept(redact(text))]).toEqual([text, true, []]);
        for (let at = a.length + 1; at < text.length; at++) if (!covers(found, at, at + 1)) expect({ text, at, char: text[at], found: found.map((f) => [f.kind, text.slice(f.index, f.index + f.length)]) }).toBeNull();
      }
    }
  });

  test("one that begins inside another is one where something hid there, and only there: elsewhere it is as in a text that hides nothing", () => {
    const refresh = KEYS.find(([kind]) => kind === "Google OAuth refresh token")![1];
    // (Its run takes the next one's first character, after a dash of its own.)
    const glued = `${refresh}-${refresh}`;
    const plain = findSecrets(glued);
    expect(plain).toHaveLength(1);
    for (const text of [`${glued} \u200b`, `\u200b ${glued}`, `\r${glued}`]) expect([text, findSecrets(text).map((f) => [f.kind, f.length])]).toEqual([text, plain.map((f) => [f.kind, f.length])]);
    expect(findSecrets(`${refresh}-\u200b${refresh}`)).toHaveLength(2);
    // Between what hid and it, words of its own: the part after what hid holds it, whatever the one before goes on to.
    const spelled = `${refresh.slice(0, 9)}\u200b${refresh.slice(9)}`;
    expect(findSecrets(`${refresh}\u200bwords-${spelled}`).map((f) => f.index)).toEqual([0, refresh.length + "\u200bwords-".length]);
  });

  test("one is found once, as long as it goes: not again from a place inside it where something hid", () => {
    const key = ["sk", "FAKE".repeat(8)].join("-");
    const text = `Key\u200b${key.slice(0, 9)}\u200b${key.slice(9)}\u200b${key.slice(0, 9)}\u200b${key.slice(9)}`;
    expect(findSecrets(text)).toEqual([{ kind: "API key (sk-…)", index: 4, length: text.length - 4 }]);
  });

  test("what hides at its ends is left, and a word that only a hidden character joins to it", () => {
    const [, key] = KEYS[10]!;
    expect(redact(`Key\u200b${key.slice(0, 9)}\u200b${key.slice(9)}\u200bword`)).toBe("Key\u200b[redacted AWS access key]\u200bword");
    expect(redact(`Key\r${key.slice(0, 9)}\r${key.slice(9)}\rword\r\n`)).toBe("Key\r[redacted AWS access key]\rword\r\n");
    // Nothing that isn't one is one for it: too short, too long, and a word that only looks like the beginning of one.
    for (const words of [`Key\u200b${key.slice(0, 18)}\u200bword`, `Key\u200b${key}1`, `Key\u200b${key}1x`, "AK\u200bIA of \u200bwords", "sk-\u200bwords and\u200b more"]) expect([words, findSecrets(words).filter((f) => KINDS.has(f.kind))]).toEqual([words, []]);
  });

  // (Said in SECURITY.md: what is found where it needn't be, and what isn't found.)
  test("a name that begins as a key does is one with the field after it, where a control is all that parts them; a line's end parts them (1)", () => {
    const hash = "0f6a77a3c9e1b2d4f5a6b7c8d9e0f1a2b3c4d5e6";
    for (const [name, kind] of [["sk-login-fix", "API key (sk-…)"], ["tp-link", "Xiaomi MiMo Token Plan key"], ["hf_models", "Hugging Face token"]] as const) {
      for (const control of ["\u0000", "\u001f", "\r"]) expect([name, control, redact(`${name}${control}${hash} main`)]).toEqual([name, control, `[redacted ${kind}] main`]);
      for (const parted of ["\n", "\t", " "]) expect([name, parted, findSecrets(`${name}${parted}${hash} main`)]).toEqual([name, parted, []]);
      expect([name, findSecrets(`${name}\u0000Ada Example\u0000`)]).toEqual([name, []]);
    }
  });

  test("a key glued to a word's letters, another kind's prefix among them, isn't one, as ever: what hides between them is an edge, and nothing is none (8)", () => {
    const [aws, github] = [KEYS.find(([kind]) => kind === "AWS access key")![1], KEYS.find(([kind]) => kind === "GitHub token")![1]];
    for (const [prefix, key] of [["gw_", aws], ["hf_", github], ["ghp_", github], ["AIza", aws]] as const) {
      for (const spelled of [key, `${key.slice(0, 6)}\u200b${key.slice(6)}`]) {
        expect([prefix, spelled, findSecrets(`${prefix}${spelled} x`)]).toEqual([prefix, spelled, []]);
        expect([prefix, spelled, redact(`${prefix}\u200b${spelled} x`)]).toEqual([prefix, spelled, `${prefix}\u200b[redacted ${key === aws ? "AWS access key" : "GitHub token"}] x`]);
      }
    }
    // (After a prefix that ends in a dash, a word begins.)
    expect(findSecrets(`sk-${aws}`).map((f) => f.kind)).toEqual(["API key (sk-…)", "AWS access key"]);
  });

  test("a signed token after a word and what hides, split: a seat's door", () => {
    const signed = ["eyJ0eXAiOiJK", "eyJmYWtlIjox", "FAKEFAKEFAKE"].join(".");
    for (const hidden of HIDDEN) {
      for (let at = 1; at < signed.length; at++) {
        const text = `Bearer${hidden}${signed.slice(0, at)}${hidden}${signed.slice(at)}`;
        for (const shaped of [tokenShaped, codeTokenShaped]) expect([text, shaped(text)]).toEqual([text, "a signed token"]);
      }
      const ant = ["sk", "ANT", "x"].join("-");
      expect([hidden, tokenShaped(`Key${hidden}${[...ant].join(hidden)}`)]).toEqual([hidden, "an Anthropic key or token"]);
    }
    // (What hides between the characters of a part makes it no longer.)
    for (const short of ["eyJ0eXAiOiJK.eyJmYWtlIjox", "eyJ0eXAi.eyJmYWtl.FAKEFA", "eyJ0eXAiOiJK.eyJmY.FAKEFAKEFAKE"]) expect([short, tokenShaped(short), tokenShaped([...short].join("\u200b"))]).toEqual([short, null, null]);
  });

  test("two signed tokens with one thing hidden between: each found", () => {
    const signed = ["eyJ0eXAiOiJK", "eyJmYWtlIjox", "FAKEFAKEFAKE"].join(".");
    for (const hidden of HIDDEN) {
      for (const at of [1, 2, 12, 13, 20, signed.length - 1]) {
        const one = `${signed.slice(0, at)}${hidden}${signed.slice(at)}`;
        const text = `(${one}${hidden}${one}${hidden}`;
        expect([text, marked(text, signedTokens(text, 8)).text]).toEqual([text, `([redacted token]${hidden}`]);
      }
    }
  });
});

test("the signed tokens in 60,000 texts are what a pattern finds in them, and where something hides, that and more", () => {
  const c = chance(SEED + 1);
  let found = 0;
  for (let i = 0; i < 60_000; i++) {
    const least = c.pick([2, 3, 8]);
    const text = Array.from({ length: 1 + c.below(14) }, () => c.pick(["eyJ", "eyJ", "eyJabcdefgh", "a", "abc", "abcdefgh", "_", "-", ".", ".", ".", "..", " ", "é", "eyJabc.abc.abc", "ey", "J"])).join("");
    const pattern = new RegExp(`\\beyJ[A-Za-z0-9_-]{${least},}\\.[A-Za-z0-9_-]{${least},}\\.[A-Za-z0-9_-]{${least},}`, "g");
    const old = [...text.matchAll(pattern)].map((m) => ({ kind: "token", index: m.index, length: m[0].length }));
    if (old.length) found++;
    // (And what begins in one of a token's own parts, which the pattern has read past.)
    const got = signedTokens(text, least).filter((f) => !old.some((o) => o.index < f.index && f.index < o.index + o.length));
    if (JSON.stringify(got) !== JSON.stringify(old)) expect({ text, least, got }).toEqual({ text, least, got: old });
    const spelled = [...text].map((char) => (c.below(12) ? char : char + c.pick(HIDDEN))).join("");
    const all = signedTokens(spelled, least);
    for (const read of [spelled, withoutHidden(spelled).text]) {
      for (const m of read.matchAll(pattern)) {
        const from = read === spelled ? null : withoutHidden(spelled).from;
        const [start, end] = [from ? from[m.index]! : m.index, from ? from[m.index + m[0].length - 1]! + 1 : m.index + m[0].length];
        if (!covers(all, start, end)) expect({ spelled, least, all, start, end }).toBeNull();
      }
    }
  }
  expect(found).toBeGreaterThan(5_000);
});

/** The same texts each time (a failure says which), and others where a seed is given. */
const SEED = Number(process.env.SCAN_SEED ?? 20261201);
function chance(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 2 ** 32);
  return { below: (n: number) => Math.floor(next() * n), pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]! };
}

test("on 60,000 made texts: with what was found taken out and all that hides after it, none holds a key it held, and each key planted is gone", () => {
  const c = chance(SEED);
  const WORDS = ["Key", "x", "_", "9", "word", "A", "deadbeef", "FAKE", "sk", "AKIA", "1", "token", "a-b", "ya29", "eyJ"];
  const PLAIN = [" ", " ", ", ", "\n", "(", "\"", "=", "/", "\r\n", "é"];
  const hide = (): string => Array.from({ length: 1 + c.below(2) }, () => c.pick(HIDDEN)).join("");
  let split = 0;
  for (let i = 0; i < 60_000; i++) {
    const planted: string[] = [];
    const piece = (): string => {
      if (c.below(5) < 2) return c.pick(WORDS);
      const key = c.pick(KEYS)[1];
      planted.push(key);
      const often = c.pick([0, 1, 2, 30]);
      return [...key].map((char, at) => (at && c.below(often === 30 ? 1 : 40) < often ? hide() + char : char)).join("");
    };
    const text = Array.from({ length: 1 + c.below(6) }, () => piece() + (c.below(4) ? hide() : c.pick(PLAIN))).join("");
    const left = redact(text);
    if (left !== text && /[^\w]/.test(text)) split++;
    const still = kept(left);
    if (still.length) expect({ text, left, still }).toEqual({ text, left, still: [] });
    const out = withoutHidden(left.replace(/\r(?!\n)/g, "\u200b")).text;
    for (const key of planted) if (out.includes(key)) expect({ text, left, key }).toBeNull();
  }
  expect(split).toBeGreaterThan(40_000);
}, 120_000);
