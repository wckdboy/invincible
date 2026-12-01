import { describe, expect, test } from "bun:test";
import { codeTokenShaped, ConnectorManifest, credentialsIn, findSecrets, GENERIC_NOTIFICATION, notifyClean, notifyLine, readNotifyPayload, redact, redactedJson, SeatLabel, shownPairs, type SecretFinding, type SkillDoc, skillSecret, tokenShaped } from "../src/index.ts";
import { holdsSecret } from "../src/a2a-words.ts";
import { marked } from "../src/secret-scan.ts";

/*
 * A key with characters between its own that are never drawn is the key it is shown as, at every door (the review of 30
 * November 2026, H1): found, and taken out whole, what hides in it with it. The routes' own doors are the node's
 * (packages/node/test/hidden-keys.e2e.test.ts).
 */

/** (Fakes, made here: the repository holds no token-shaped text.) */
const KEYS: readonly (readonly [kind: string, key: string])[] = [
  ["Anthropic API key", ["sk", "ant", "api03", "FAKE".repeat(8)].join("-")],
  ["OpenRouter API key", ["sk", "or", "v1", "FAKE".repeat(8)].join("-")],
  ["API key (sk-…)", ["sk", "proj", "FAKE".repeat(8)].join("-")],
  ["Zhipu / Z.ai API key", `${"0f".repeat(16)}.${"FAKE".repeat(4)}`],
  ["Xiaomi MiMo Token Plan key", ["tp", "FAKE".repeat(7)].join("-")],
  ["GitHub token", ["ghp", "FAKE".repeat(9)].join("_")],
  ["AWS access key", ["AKIA", "FAKE".repeat(4)].join("")],
  ["Google API key", ["AIza", "FAKE".repeat(8), "FAK"].join("")],
  ["Google OAuth access token", ["ya29", "FAKE".repeat(8)].join(".")],
  ["Google OAuth refresh token", ["1", "", `0${"FAKE".repeat(8)}`].join("/")],
  ["Slack token", ["xoxb", "FAKE".repeat(8)].join("-")],
  ["Hugging Face token", ["hf", "FAKE".repeat(8)].join("_")],
  ["private key", ["-----BEGIN RSA PRIVATE", "KEY-----"].join(" ")],
  ["Invincible invite", ["gi1", "FAKE".repeat(11)].join(".")],
  ["password assignment", ["password", " hunter2hunter2"].join(":")],
  ["password assignment", ["DB_PASSWORD", ' "two words of it"'].join('":')],
  ["high-entropy token", ["Xq7vB2mK", "9pL4wR8t", "Z3nC6yH1", "sD5fG0jQ"].join("")],
];
/** One of each kind of what is never drawn (and a run of several). */
const UNDRAWN: readonly (readonly [name: string, hidden: string])[] = [
  ["a zero-width space", "\u200b"], ["a joiner", "\u200d"], ["a word joiner", "\u2060"], ["a byte-order mark", "\ufeff"], ["a soft hyphen", "\u00ad"], ["a filler", "\u3164"],
  ["a variation selector", "\ufe00"], ["the emoji's", "\ufe0f"], ["a supplementary one", "\u{e0100}"], ["a tag", "\u{e0041}"], ["an override", "\u202e"], ["a control", "\u0007"], ["a NUL", "\u0000"], ["the braille blank", "\u2800"],
  ["several", "\u200b\u{e0020}\ufe0f\u{e01ef}"],
];
const apart = (key: string, hidden: string): string => [...key].join(hidden);

const covers = (text: string, inner: string, found: readonly SecretFinding[]): boolean => {
  const at = text.indexOf(inner);
  return found.some((f) => f.index <= at && at + inner.length <= f.index + f.length);
};

describe("a key with what is never drawn between its characters", () => {
  test.each(UNDRAWN)("%s: each kind of key is found as what it is, and taken out whole", (_, hidden) => {
    for (const [kind, key] of KEYS) {
      // Between every two characters, and at each one place.
      for (const spelled of [apart(key, hidden), ...Array.from({ length: key.length - 1 }, (_one, i) => key.slice(0, i + 1) + hidden + key.slice(i + 1))]) {
        const text = `say ${spelled} now`;
        const found = findSecrets(text);
        // (A token of no kind that is known by name, a control alone parts still: hidden-output.test.ts says why.)
        if (kind === "high-entropy token" && /\p{Cc}/u.test(hidden)) {
          expect([spelled, found]).toEqual([spelled, []]);
          continue;
        }
        expect([spelled, found.map((f) => f.kind)]).toEqual([spelled, expect.arrayContaining([kind])]);
        expect([spelled, covers(text, spelled, found)]).toEqual([spelled, true]);
        const left = redact(text);
        expect([spelled, /^say \[redacted [^\[\]]+\] now$/.test(left) ? "taken out" : left]).toEqual([spelled, "taken out"]);
      }
    }
  });

  test("the first finding is all of it, also where a part of it is a key of its own", () => {
    const [, key] = KEYS[0]!;
    const text = `say ${key.slice(0, 34)}\u200b${key.slice(34)} now`;
    expect(text.slice(findSecrets(text)[0]!.index, findSecrets(text)[0]!.index + findSecrets(text)[0]!.length)).toBe(`${key.slice(0, 34)}\u200b${key.slice(34)}`);
    expect(findSecrets(text).filter((f) => f.kind === "Anthropic API key")).toHaveLength(1);
  });

  test("a known value is taken out however it is spelled, what hides in it with it", () => {
    for (const [, hidden] of UNDRAWN) {
      expect(redact(`say ${apart("known-value", hidden)} now`, ["known-value"])).toBe("say [redacted] now");
      expect(redact(`say known-value, then ${apart("known-value", hidden)}${apart("known-value", hidden)}`, ["known-value"])).toBe("say [redacted], then [redacted][redacted]");
    }
    // One kept with what hides in it, or on lines that end another way, is the same value.
    expect(redact("say known-value now\u200b", ["known\u200b-value\ufeff"])).toBe("say [redacted] now\u200b");
    expect(redact("one line\nand an\u200bother\n", ["line\r\nand another"])).toBe("one [redacted]\n");
    // (Not one too short to be told from words, however much hides in it.)
    expect(redact("words\u200b", ["w\u200b\u200b\u200b\u200b\u200bo"])).toBe("words\u200b");
  });

  test("a known value kept with what hides in it is the one a text shows without (C2)", () => {
    for (const [name, hidden] of UNDRAWN) {
      for (const kept of [apart("known-value", hidden), `${hidden}known-value${hidden}`]) expect([name, redact("say known-value now", [kept]), redact(`say ${kept} and known-value`, [kept])]).toEqual([name, "say [redacted] now", "say [redacted] and [redacted]"]);
    }
    expect([redact("say known now", ["known\u200b"]), redact("known-value", ["known\u200b-value", "known-value"])]).toEqual(["say known now", "[redacted]"]);
  });

  test("a known value with a carriage return in it, which a browser draws as nothing, is the value (3)", () => {
    for (const spelled of ["known\r-value", [..."known-value"].join("\r"), "kn\r\rown\u200b\r-value"]) {
      expect([spelled, redact(`say ${spelled} now`, ["known-value"])]).toEqual([spelled, "say [redacted] now"]);
      expect([spelled, redact(`say known-value, ${spelled} now`, [spelled])]).toEqual([spelled, "say [redacted], [redacted] now"]);
      expect([spelled, redact(`\u200b${spelled}\r\nnow`, ["known-value"])]).toEqual([spelled, "\u200b[redacted]\r\nnow"]);
    }
    // One of two lines is on two lines, however they end; and one that is all returns but for a few characters is told from no words.
    for (const end of ["\n", "\r\n"]) expect([end, redact(`say one${end}two-of-it now`, ["one\ntwo-of-it"]) === `say one${end}two-of-it now`]).toEqual([end, end !== "\n"]);
    // (A return alone ends a line as it is shown elsewhere, as NEL does: a value of two lines is on two that one parts.)
    for (const end of ["\r", "\u0085", "\u2028"]) expect([end, redact(`say one${end}two-of-it\u200b now`, ["one\ntwo-of-it"])]).toEqual([end, "say [redacted]\u200b now"]);
    expect([redact("say one\ntwo-of-it\u200b now", ["one\r\ntwo-of-it"]), redact("words\r", ["w\r\r\r\r\ro"])]).toEqual(["say [redacted]\u200b now", "words\r"]);
  });

  test("a known value that is in the marker's own words is taken out of the text, and not of the marker (C8)", () => {
    expect(redact("say redact, redacted or r\u200bedacted, then redact", ["redact"])).toBe("say [redacted], [redacted]ed or [redacted]ed, then [redacted]");
    // One found as it is written and one found as it is shown, where they lie over one another: all that either is.
    expect(redact("say abc\u200babcabc now", ["abcabc"])).toBe("say [redacted] now");
  });

  test("what is found without it is found where it stands: what comes before and after is left as it was", () => {
    const [, key] = KEYS[0]!;
    const text = `\ufeffa\u200bb\r\n❤\ufe0f 1\ufe0f⃣ ${apart(key, "\u{e0100}")}\r\nc\u200bd\u{e0041}`;
    expect(redact(text)).toBe("\ufeffa\u200bb\r\n❤\ufe0f 1\ufe0f⃣ [redacted Anthropic API key]\r\nc\u200bd\u{e0041}");
    expect(marked(text, findSecrets(text)).kinds).toEqual(["Anthropic API key"]);
  });

  test("words apart on lines of their own aren't one: no line's end is taken out, whichever kind it is", () => {
    const [, key] = KEYS[0]!;
    for (const end of ["\n", "\r\n", "\u0085", "\u2028", "\u2029"]) expect([end, findSecrets(`${key.slice(0, 20)}\u200b${end}${key.slice(20, 30)}`)]).toEqual([end, []]);
    // (But a carriage return alone, which a browser draws as nothing: what is after it is read as after nothing too, and goes with the key.)
    expect(redact(`${key.slice(0, 20)}\r${key.slice(20, 30)} words`)).toBe("[redacted Anthropic API key] words");
    // (A value on the line after its name is its value, whichever kind of line's end is between: NEL, which no pattern takes for one.)
    for (const end of ["\n", "\r\n", "\r", "\u0085", "\u2028"]) expect([end, redact(`password${end}:${end}hunter2hunter2${end}words`)]).toEqual([end, `[redacted password assignment]${end}words`]);
    // A key on a line that another kind of line end ends is found, and the next line is left.
    for (const end of ["\r\n", "\u0085", "\u2028"]) expect([end, redact(`${apart(key, "\u200b")}${end}words`)]).toEqual([end, `[redacted Anthropic API key]${end}words`]);
  });

  test("what is public is public without it; ordinary words with it are nothing", () => {
    const token = KEYS.at(-1)![1];
    expect(findSecrets(apart(token, "\u200b"), { isPublic: (it) => it === token })).toEqual([]);
    for (const words of ["\u{1f468}\u200d\u{1f469}\u200d\u{1f467} three days in Lisbon", "Donau\u00addampf\u00adschiff", "می\u200cخواهم", "\u001b[31mred\u001b[0m \u001b[1mbold\u001b[0m", "\ufeffname,price\r\npassword reset,3\r\n", "token:\u200b"]) expect([words, findSecrets(words), redact(words)]).toEqual([words, [], words]);
  });

  test("a text that holds none of it is read once (each token is asked about once), one that does, twice", () => {
    const token = KEYS.at(-1)![1];
    const asked = (text: string): number => {
      let n = 0;
      findSecrets(text, { isPublic: () => (n++, true) });
      return n;
    };
    expect([asked(`a ${token} b`), asked(`a\r\n${token}\tb\r\n`), asked(`a ${token} é 日本 \u{1f468}`), asked(`a\u200b ${token}`)]).toEqual([1, 1, 1, 2]);
  });
});

describe("at core's doors", () => {
  const key = KEYS[0]![1];
  test.each(UNDRAWN)("with %s in a key: a notification, a skill, an address, a seat's name and code, an outside agent's words", (_, hidden) => {
    const spelled = apart(key, hidden);
    expect(notifyLine(`use ${spelled}`)).toBeNull();
    const doc: SkillDoc = { title: "Tidy", when: "often", steps: ["read"], proof: [], pitfalls: [] };
    for (const with_ of [{ title: spelled }, { steps: [`say ${spelled}`] }, { body: spelled }, { proof: [{ command: spelled, expect: "ok" }] }]) expect(skillSecret({ ...doc, ...with_ })).toBe("Anthropic API key");
    expect(holdsSecret(spelled)).toBe(true);
    expect(credentialsIn(`https://host.example.test/${spelled}/x`)).toBe(true);
    for (const shaped of [tokenShaped, codeTokenShaped]) {
      expect(shaped(spelled)).toBe("an Anthropic key or token");
      expect(shaped(apart(KEYS[5]![1], hidden))).toBe("GitHub token");
      expect(shaped(apart(["eyJ0eXAiOiJK", "eyJmYWtlIjox", "FAKEFAKEFAKE"].join("."), hidden))).toBe("a signed token");
    }
    expect(SeatLabel.safeParse(`Work ${spelled}`).success).toBe(false);
  });

  test("a signed token that only what hides parts from the word before it is one, as it is written", () => {
    const signed = ["eyJ0eXAiOiJK", "eyJmYWtlIjox", "FAKEFAKEFAKE"].join(".");
    expect([tokenShaped(`Bearer${signed}`), tokenShaped(`Bearer\u200b${signed}`)]).toEqual([null, "a signed token"]);
  });

  test("a manifest with one in a header is refused", () => {
    const manifest = { id: "forge", label: "Forge", origin: "https://forge.example.test", tools: { me: { description: "Who am I.", method: "GET", path: "/user", class: "read" } } };
    expect(ConnectorManifest.safeParse({ ...manifest, headers: { "x-app": "words" } }).success).toBe(true);
    const said = ConnectorManifest.safeParse({ ...manifest, headers: { "x-app": apart(key, "\u00ad") } });
    expect(said.success ? [] : said.error.issues.map((issue) => issue.message)).toContain("keys go in the vault, never in a manifest");
  });

  test("a value as JSON, without what its texts hold: JSON spells a control out, and a line's end as two characters, the second a letter (C7)", () => {
    const aws = KEYS.find(([kind]) => kind === "AWS access key")![1];
    for (const [name, hidden] of [...UNDRAWN, ["nothing", ""], ["a return", "\r"]] as const) {
      const named = { [`\n${apart(aws, hidden)}`]: 1 };
      expect([name, JSON.parse(redactedJson([{ named }]))]).toEqual([name, [{ named: { "\n[redacted AWS access key]": 1 } }]]);
      const value = { out: `one\n${apart(aws, hidden)}\n`, list: [{ deep: `\t${apart(key, hidden)}` }], n: 1, no: null, yes: true, plain: "one\n\"two\"" };
      const json = redactedJson(value);
      expect([name, JSON.parse(json)]).toEqual([name, { ...value, out: "one\n[redacted AWS access key]\n", list: [{ deep: "\t[redacted Anthropic API key]" }] }]);
    }
    // (And what the JSON says by its names, as ever; and what is no JSON is null.)
    expect([redactedJson({ password: "hunter2hunter2" }), redactedJson(undefined), redactedJson("plain")]).toEqual([redact(JSON.stringify({ password: "hunter2hunter2" })), "null", "\"plain\""]);
  });

  test("a name in a value that is shown as a credential's says what its value is, whatever hides in the name (9)", () => {
    for (const [name, hidden] of [...UNDRAWN, ["a return", "\r"]] as const) {
      const spelled = `pass${hidden}word`;
      for (const [held, left] of [["hunter2hunter2", "[redacted password assignment]"], [1234567890123, "[redacted password assignment]"], [["hunter2hunter2"], "[redacted password assignment]"], ["short", "short"]] as const) {
        expect([name, held, JSON.parse(redactedJson({ a: [{ [spelled]: held, n: 1 }] }))]).toEqual([name, held, { a: [{ [spelled]: left, n: 1 }] }] as never);
      }
      expect([name, shownPairs({ a: [{ [spelled]: "x", plain: "y" }], [`to${hidden}ken`]: 5 })]).toEqual([name, ['"password":"x"', '"token":5']]);
    }
    // (Beside the name it is shown as, neither is lost; and a name that hides nothing is its JSON's alone.)
    expect(JSON.parse(redactedJson({ "pass\u0007word": "hunter2hunter2", password: "short" }))).toEqual({ "pass\u0007word": "[redacted password assignment]", password: "short" });
    expect([shownPairs({ password: "x" }), shownPairs("words"), shownPairs(null)]).toEqual([[], [], []]);
  });

  test("a notification that holds anything hidden is never ours as it stands, and its words are cleaned with a space for each", () => {
    const payload = { ...GENERIC_NOTIFICATION, body: `use ${key}` };
    expect(readNotifyPayload(payload)).not.toBeNull();
    for (const [name, hidden] of UNDRAWN) {
      expect([name, readNotifyPayload({ ...payload, body: `use ${apart(key.slice(0, 20), hidden)}` })]).toEqual([name, null]);
      expect([name, notifyClean(`one${hidden}two`, 60)]).toEqual([name, "one two"]);
    }
    // (An emoji is drawn with its own selector.)
    expect(notifyClean("done ❤\ufe0f 1\ufe0f\u20e3", 60)).toBe("done ❤\ufe0f 1\ufe0f\u20e3");
  });

  test("a notification's words, cleaned and cut wherever, are clean: cut inside a keycap, its digit is left without what made it one (C5)", () => {
    for (const text of ["step 1\ufe0f\u20e3 of 2\ufe0f\u20e3, done ❤\ufe0f now", "\u{1f468}\ufe0f\u200d\u{1f469} and #\ufe0f\u20e3#\ufe0f\u20e3#\ufe0f\u20e3", "*\ufe0f\u20e3 *\ufe0f\u20e3 a b"]) {
      for (let max = 2; max <= text.length + 1; max++) {
        const line = notifyClean(text, max);
        expect([max, line.length <= max, notifyClean(line, max)]).toEqual([max, true, line]);
        if (line) expect([max, readNotifyPayload({ ...GENERIC_NOTIFICATION, body: notifyClean(text, Math.min(max, 140)) }) !== null]).toEqual([max, true]);
      }
    }
    expect([notifyClean("step 1\ufe0f\u20e3 of", 8), notifyClean("step 1\ufe0f\u20e3 of", 9), notifyClean("step 1\ufe0f\u20e3 of", 10)]).toEqual(["step 1…", "step 1\ufe0f\u20e3…", "step 1\ufe0f\u20e3…"]);
  });
});
