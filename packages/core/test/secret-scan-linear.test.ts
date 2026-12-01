import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSecrets, marked, redact, SCAN_LIMIT, type ScanOptions, type SecretFinding } from "../src/secret-scan.ts";
import * as before from "./secret-scan-oracle.ts";
import { LONGEST, WORST } from "./secret-scan-worst.ts";

/*
 * The secret scan takes time in step with a text's length, whatever the text (it once took seconds on 51 characters and
 * would have taken a quarter of an hour on half a megabyte), and finds what it always found. Its measure is the scan as it
 * stood before (secret-scan-oracle.ts), on tens of thousands of texts made to tell the two apart: the same findings, each
 * at its place, and the same text left by redact(). Past its two bounds (SCAN_LIMIT, LOOKS) it may find more, never less;
 * and of a text that holds what is never drawn, it finds what that scan finds in it as it is written and as it is shown
 * (its tokens of no kind that is known by name, as it is shown but for its controls, which part them), and the keys known by
 * name in what is shown of it between any two places where something hid, and after JSON's escapes.
 */

/** The same texts each time (a failure says which), and others where a seed is given. */
const SEED = Number(process.env.SCAN_SEED ?? 20261130);
function chance(seed: number) {
  let state = seed >>> 0;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 2 ** 32);
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, below: (n: number) => Math.floor(next() * n) };
}
type Chance = ReturnType<typeof chance>;

const HEX = "0123456789abcdef";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const ALNUM = `${LOWER}${LOWER.toUpperCase()}0123456789`;
const made = (c: Chance, alphabet: string, n: number): string => Array.from({ length: n }, () => alphabet[c.below(alphabet.length)]).join("");

/** Each known key's shape: what it begins with, what its body is made of, and how long that is at least (or exactly). */
const SHAPES: readonly (readonly [string, string, number, string?])[] = [
  ["sk-ant-", `${ALNUM}_-`, 20], ["sk-orca-", `${ALNUM}_-`, 16], ["sk-or-", `${ALNUM}_-`, 20], ["sk-", `${ALNUM}_-`, 20], ["sk-proj-", `${ALNUM}_-`, 20], ["sk-svcacct-", `${ALNUM}_-`, 20],
  ["", HEX, 32, "."], ["tp-", ALNUM, 24], ["ttp-", ALNUM, 24], ["ghp_", ALNUM, 30], ["gho_", ALNUM, 30], ["github_pat_", `${ALNUM}_`, 40], ["AKIA", `${LOWER.toUpperCase()}0123456789`, 16], ["ASIA", `${LOWER.toUpperCase()}0123456789`, 16],
  ["AIza", `${ALNUM}_-`, 35], ["ya29.", `${ALNUM}._-`, 20], ["1//0", `${ALNUM}_-`, 20], ["xoxb-", `${ALNUM}-`, 10], ["hf_", ALNUM, 30], ["gw_", `${ALNUM}_-`, 43], ["adm_", `${ALNUM}_-`, 43], ["gi1.", `${ALNUM}_-`, 40],
];
const UNDRAWN = ["\u200b", "\u200d", "\ufeff", "\u00ad", "\u202e", "\ufe0f", "\ufe00", "\u{e0100}", "\u{e0041}", "\u0007", "\u0000", "\u2800", "\u3164", "\u200b\u{e01ef}"];
const GLUE = ["", "", " ", " ", "\n", "\\\n", "\\", "\t", "\r\n", " ", " ", "​", "﻿", "‮", "é", "ſ", "K", "İ", "𝒳", "\ud800", ",", ";", ".", ":", "=", "-", "_", "/", "\\", "|", "&", "?", "#", "@", "%", "(", ")", "[", "]", "{", "}", "<", ">", '"', "'", "`", "$", "*", "!", "…"];
const WORDS = ["token", "Token", "TOKEN", "tokens", "password", "Password", "passwd", "secret", "SECRET", "api", "key", "api_key", "api-key", "apikey", "APIKEY", "access", "access_key", "access-key", "accesskey", "my", "DB", "x", "AWS", "a1", "9", "ſecret", "toKen", "mytoken", "tokenizer", "keys", "refresh_token", "client-secret"];
const VALUES = [
  "hunter2hunter2", "short", "12345678", "${DB_PASSWORD}", "${env:TOKEN}", "$GITHUB_TOKEN", "$uperman1234", "%DB_PASSWORD%", "{{ api_key }}", "<your-key-here>", "<token>", "****", "xxxxxxxx", "•••••", "....", "…", "undefined", "null", "your-key-here", "your_api_key", "yourtoken", "your--key", "yourkey!", "YOUR-SECRET-HERE",
  "process.env.API_KEY", "process.env.X || 'aFallbackOf16ch'", "os.environ[\"TOKEN\"]", "os.getenv('PW', 'aDefaultOf12')", "request.headers.get('authorization')", "getToken()", "getToken(", "hash('aPassword1')", "config.Tr0ub4dor3x", "config.token", "john.smith1", "a.b(c(d))", "a.b(c(d(e)))", "f(),)", "f()x", "a?.b?.c", "this.secret;", "creds.password,", "fooBar.bazQux", "[redacted]", "[redacted API key]", "[REDACTED x]y", "[redacted", "[redacted x", "aaaa____bbbb", "$$$$$$$$", "_________", "a.b.c.d.e.f.g", "Summer2024.Secret", "`tick`ed", "process.env.X || \"abc\\\nhunter2hunter2\"", "$DB_PASS ?? 'a\\\n\\\nb\\'c\\\n'", "get(\"a\\\r\nb\")", "'quoted value here'", "\"quoted value here\"", "\"open", "'open", "\"line\rreturn.x\"", "a.b c", "!!!!!!!!!", "value.,;:!?",
];
const SEPARATORS = ["=", ":", " = ", ": ", "\":\"", "\": \"", "'=", "\" = ", " :\n ", "=\n\n", "=>", "==", ":=", " ", "", "\t=\t", "\"\n:", "= ", " = "];

function shape(c: Chance): string {
  const [prefix, alphabet, least, then] = c.pick(SHAPES);
  const key = prefix + made(c, alphabet, Math.max(0, least + c.pick([-2, -1, 0, 0, 0, 1, 2, 7, 60, 200])));
  const whole = then ? `${key}${then}${made(c, ALNUM, 16 + c.pick([-1, 0, 0, 1]))}` : key;
  switch (c.below(7)) {
    case 0: {
      // Split over two tokens, or joined by what can't be seen.
      const at = c.below(whole.length + 1);
      return whole.slice(0, at) + c.pick(GLUE) + whole.slice(at);
    }
    case 1: {
      // One character another.
      const at = c.below(whole.length + 1);
      return whole.slice(0, at) + c.pick([..."aZ9_-.=/+ é"]) + whole.slice(at + 1);
    }
    case 2:
      return c.pick([whole.toUpperCase(), whole.toLowerCase(), `${c.pick(["x", "_", "-", ".", "é"])}${whole}`, `${whole}${c.pick(["x", "_", "-", ".", "="])}`]);
    default:
      return whole;
  }
}
/** A run of one alphabet, at the lengths the rules draw lines at, with and without what pads base64. */
const runOf = (c: Chance): string => made(c, c.pick([HEX, HEX.toUpperCase(), ALNUM, `${ALNUM}+/`, `${ALNUM}-_`, LOWER]), c.pick([7, 8, 15, 16, 31, 32, 33, 40, 43, 44, 63, 64, 65, 88, 128, 199, 200, 201, 260])) + c.pick(["", "", "", "=", "==", ".", "-"]);
const name = (c: Chance): string => Array.from({ length: 1 + c.below(4) }, () => c.pick(WORDS)).join(c.pick(["_", "-", "", "--", ".", "_-"]));
const value = (c: Chance): string => (c.below(3) ? c.pick(VALUES) : c.pick([shape, runOf])(c));
const pair = (c: Chance): string => `${c.pick(["", "export ", "--", "\"", "'", "`", "- ", "x", "_", "-"])}${name(c)}${c.pick(SEPARATORS)}${value(c)}${c.pick(["", "", "\"", "'", "`", ";", ",", ")", " || \"aLiteral8\"", " || \"abc\\\nhunter2hunter2\"", " ?? 'ab\\\ncd\\\nhunter2'", " + \"\\\\\nabcdefgh\"", " ?? 'abcdefgh'", " + x)"])}`;
const url = (c: Chance): string => `${c.pick(["https://", "postgres://", "git+ssh://", "//", ""])}${c.pick(["", "user:", "x-access-token:"])}${c.below(2) ? `${value(c)}@` : ""}host.example.test/${c.pick(["", "a/b", runOf(c)])}?${name(c)}=${value(c)}&${c.pick(WORDS)}=${value(c)}${c.pick(["", "#frag", "&x=1"])}`;
const line = (c: Chance): string => c.pick([() => `Authorization: Bearer ${shape(c)}`, () => `{"${name(c)}":"${value(c)}","n":${c.below(99)}}`, () => `${name(c)}: ${value(c)}`, () => `curl -H '${name(c)}: ${value(c)}' ${url(c)}`, () => `-----BEGIN ${c.pick(["", "RSA ", "OPENSSH ", "X Y Z ", "a "])}PRIVATE KEY${c.pick(["-----", "----", " -----"])}`, () => `<script integrity="sha${c.pick([256, 384, 512])}-${runOf(c)}">`, () => `${c.pick(["n_", "c_", "x_"])}${runOf(c)}`])();
const text = (c: Chance): string => Array.from({ length: 1 + c.below(9) }, () => c.pick([shape, runOf, pair, pair, pair, url, line, name, value])(c) + c.pick(GLUE)).join("");

/** What is said of a character, worked out once for each there is. */
function ofEach(say: (char: string) => boolean): (char: string) => boolean {
  const known = new Map<string, boolean>();
  return (char) => {
    const said = known.get(char) ?? say(char);
    known.set(char, said);
    return said;
  };
}
const control = ofEach((char) => /\p{Cc}/u.test(char));
const endsLine = ofEach((char) => /[\r\u0085\u2028\u2029]/.test(char));
/** Whether a character is never drawn, as Unicode says what it is (plain.test.ts): the tab, and what ends a line, apart. */
const undrawn = ofEach((char) => !/[\t\n\r\u0085]/.test(char) && !/[\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}]/u.test(char) && /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cf}\p{Cc}\u2800\u{1d159}]/u.test(char));
const hides = (text: string): boolean => [...text].some((char) => undrawn(char) || char === "\u0085");
/** A text as it is shown (or but for its controls, which are left; or with no carriage return), and where each of its characters is, worked out one character at a time. */
function shownAs(text: string, controls = false, returns = true): { text: string; from: number[] } {
  let shown = "";
  const from: number[] = [];
  let at = 0;
  for (const char of text) {
    if ((controls && control(char)) || (!undrawn(char) && !(char === "\r" && (!returns || text[at + 1] === "\n")))) {
      shown += endsLine(char) ? "\n" : char;
      for (let unit = 0; unit < char.length; unit++) from.push(at + unit);
    }
    at += char.length;
  }
  return { text: shown, from };
}
const TOKEN = "high-entropy token";
const placed = (found: readonly SecretFinding[], from: readonly number[]): SecretFinding[] => found.map((f) => ({ kind: f.kind, index: from[f.index]!, length: from[f.index + f.length - 1]! + 1 - from[f.index]! }));
/** Each token of no kind that is known by name in a text (a run of its characters, 32 to 200 of them, of three kinds and well mixed), by its own measure. */
function tokensIn(text: string, opts: ScanOptions): SecretFinding[] {
  return [...text.matchAll(/[A-Za-z0-9_+/=.-]+/g)].flatMap(({ 0: run, index }) => {
    if (run.length < 32 || run.length > 200 || run.includes(".") || /^[nc]_/.test(run) || opts.isPublic?.(run)) return [];
    if (/^(?:sha256-.{44}|sha384-.{64}|sha512-.{88})$/.test(run) && /^\w+-[A-Za-z0-9+/]+={0,2}$/.test(run)) return [];
    const bits = [...new Set(run)].map((char) => (run.split(char).length - 1) / run.length).reduce((sum, p) => sum - p * Math.log2(p), 0);
    return /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run) && bits > 4.2 ? [{ kind: TOKEN, index, length: run.length }] : [];
  });
}
/** What the scan of before finds in a text as it is shown, its tokens as they are but for its controls, where it is written. */
function foundShown(text: string, opts: ScanOptions = {}): SecretFinding[] {
  const [shown, parted] = [shownAs(text), shownAs(text, true)];
  const said = placed(before.findSecrets(shown.text, opts), shown.from).filter((f) => f.kind !== TOKEN);
  const tokens = placed(tokensIn(parted.text, opts), parted.from).filter((f) => !said.some((o) => o.index < f.index + f.length && f.index < o.index + o.length));
  return [...said, ...tokens].sort((a, b) => a.index - b.index);
}
/** In order of where they are; of those that begin together, as the scan of before says them: a key known by name (as its own list has them), an assignment, a token. */
const LISTED = ["Anthropic API key", "OrcaRouter API key", "OpenRouter API key", "API key (sk-…)", "Zhipu / Z.ai API key", "Xiaomi MiMo Token Plan key", "GitHub token", "AWS access key", "Google API key", "Google OAuth access token", "Google OAuth refresh token", "Slack token", "Hugging Face token", "private key", "Invincible gateway token", "Invincible admin token", "Invincible invite"];
const listed = (kind: string): number => (kind === TOKEN ? 1_000 : kind === "password assignment" ? 999 : LISTED.indexOf(kind));
const inOrder = (a: SecretFinding, b: SecretFinding): number => a.index - b.index || listed(a.kind) - listed(b.kind) || b.length - a.length;
/** What the scan of before finds in a text as it is written and as it is shown: each, but one within another of its kind. */
function bothWays(text: string, opts: ScanOptions = {}): SecretFinding[] {
  const inside = (f: SecretFinding, others: SecretFinding[]) => others.some((o) => o.kind === f.kind && o.index <= f.index && f.index + f.length <= o.index + o.length);
  let found = before.findSecrets(text, opts);
  for (const reading of [hides(text) ? foundShown(text, opts) : [], escapes(text) ? keysIn(edged(text)) : []]) {
    const more = reading.filter((f) => !inside(f, found));
    if (more.length) found = [...found.filter((f) => !inside(f, more)), ...more].sort(inOrder);
  }
  return found;
}
/** A text with a space for each letter of JSON's escapes (a line's end, a control), which is no letter of a word: as long as it was. */
const edged = (text: string): string => text.replace(/\\[bfnrt]/g, "\\ ").replace(/\\u[0-9a-fA-F]{4}/g, "\\     ");
const escapes = (text: string): boolean => edged(text) !== text;
/** The keys known by name that the scan of before finds in a text. */
const keysIn = (text: string): SecretFinding[] => before.findSecrets(text).filter((f) => f.kind !== TOKEN && f.kind !== "password assignment");
/** Whether two characters of a text may be drawn as one after the other where something is between them: what is never drawn, or a carriage return alone. */
const runs = (text: string): boolean => hides(text.replace(/\u0085/g, "")) || /\r(?!\n)/.test(text);
/** The keys known by name that the scan of before finds in what is shown of a text between any two places where something hid, where each is written. */
const foundAtEdges = (text: string): SecretFinding[] => [...atEdges(text), ...(escapes(text) ? atEdges(edged(text)) : [])].sort((a, b) => a.index - b.index);
function atEdges(text: string): SecretFinding[] {
  let shown = "";
  const from: number[] = [];
  const edges = new Set([0]);
  let at = 0;
  for (const char of text) {
    if (undrawn(char) || (char === "\r" && text[at + 1] !== "\n")) edges.add(shown.length);
    else {
      shown += endsLine(char) ? "\n" : char;
      for (let unit = 0; unit < char.length; unit++) from.push(at + unit);
    }
    at += char.length;
  }
  const found = new Map<string, SecretFinding>();
  for (const start of edges) {
    for (const end of new Set([...edges, shown.length])) {
      if (end <= start) continue;
      for (const f of keysIn(shown.slice(start, end))) found.set(`${f.kind} ${f.index + start} ${f.length}`, { ...f, index: f.index + start });
    }
  }
  return placed([...found.values()], from).sort((a, b) => a.index - b.index);
}
/** What is left of a text once each known value, and all that, is taken out. */
function leftBothWays(text: string, known: (string | null | undefined)[] = [], opts: ScanOptions = {}): string {
  if (!hides(text) && !/\r/.test(text) && !escapes(text)) return before.redact(text, known, opts);
  let left = text;
  for (const value of known) {
    if (!value || value.length < 6) continue;
    // (Each place it is at, as it is written, as it is shown and with no carriage return; those that lie over one another are one.)
    const spans: [number, number][] = [];
    const find = (what: string, read: { text: string; from: number[] } | null): void => {
      const where = read?.text ?? left;
      if (what.length >= 6) for (let at = where.indexOf(what); at >= 0; at = where.indexOf(what, at + what.length)) spans.push(read ? [read.from[at]!, read.from[at + what.length - 1]! + 1] : [at, at + what.length]);
    };
    find(value, null);
    find(shownAs(value).text, hides(left) ? shownAs(left) : null);
    find(shownAs(value, false, false).text, runs(left) ? shownAs(left, false, false) : null);
    const apart: [number, number][] = [];
    for (const span of spans.sort((a, b) => a[0] - b[0])) {
      const last = apart.at(-1);
      if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
      else apart.push([...span]);
    }
    for (const [start, end] of apart.reverse()) left = `${left.slice(0, start)}[redacted]${left.slice(end)}`;
  }
  return marked(left, bothWays(left, opts)).text;
}
const scanBothWays = { findSecrets: bothWays, redact: leftBothWays };

/** What one scan says of a text, and what it leaves of it. */
const said = (scan: Pick<typeof before, "findSecrets" | "redact">, it: string, known: string[], isPublic?: (token: string) => boolean) => ({ it, found: scan.findSecrets(it, isPublic ? { isPublic } : {}), left: scan.redact(it, known, isPublic ? { isPublic } : {}) });
const now = { findSecrets, redact };

/** Whether each of `less` lies within what `more` covers. */
function within(less: SecretFinding[], more: SecretFinding[]): SecretFinding[] {
  const spans: { from: number; to: number }[] = [];
  for (const f of [...more].sort((a, b) => a.index - b.index)) {
    const last = spans.at(-1);
    if (last && f.index <= last.to) last.to = Math.max(last.to, f.index + f.length);
    else spans.push({ from: f.index, to: f.index + f.length });
  }
  return less.filter((f) => !spans.some((s) => s.from <= f.index && f.index + f.length <= s.to));
}

describe("the scan finds what it found before", () => {
  test("on 60,000 made texts: keys whole, split and nearly, runs at each length, names and values, URLs, JSON, headers, Unicode", () => {
    const c = chance(SEED);
    let found = 0;
    let hidden = 0;
    let more = 0;
    let atEdges = 0;
    for (let i = 0; i < 60_000; i++) {
      const it = text(c);
      const known = c.below(5) ? [] : [it.slice(3, 12)];
      const isPublic = c.below(6) ? undefined : (token: string) => token.length % 2 === 0;
      const old = said(hides(it) || /\r/.test(it) || escapes(it) ? scanBothWays : before, it, known, isPublic);
      if (old.found.length) found++;
      if (hides(it)) {
        hidden++;
        const written = before.findSecrets(it, isPublic ? { isPublic } : {});
        if (JSON.stringify(written) !== JSON.stringify(old.found)) more++;
        if (within(written, old.found).length) expect({ it, missed: within(written, old.found) }).toEqual({ it, missed: [] });
      }
      const got = said(now, it, known, isPublic);
      if (runs(it)) {
        const edged = foundAtEdges(it);
        if (within(edged, got.found).length) expect({ it, missed: within(edged, got.found) }).toEqual({ it, missed: [] });
        if (within(old.found, got.found).length) expect({ it, missed: within(old.found, got.found) }).toEqual({ it, missed: [] });
        // (Where they find more than the two readings do, all that is found is theirs or those'.)
        const more = edged.some((f) => within([f], old.found.filter((o) => o.kind === f.kind)).length);
        if (more) atEdges++;
        if (more && within(got.found, [...old.found, ...edged]).length) expect({ it, more: within(got.found, [...old.found, ...edged]) }).toEqual({ it, more: [] });
        if (more) continue;
      }
      if (JSON.stringify(got) !== JSON.stringify(old)) expect(got).toEqual(old);
    }
    // (Most hold something: two scans that find nothing would agree too. Many hold what is never drawn, and some of those more for it.)
    expect(found).toBeGreaterThan(30_000);
    expect(hidden).toBeGreaterThan(10_000);
    expect(more).toBeGreaterThan(500);
    expect(atEdges).toBeGreaterThan(10);
  }, 120_000);

  test("on 20,000 of them with what is never drawn put between any of their characters: all that was found in them as they were, whole", () => {
    const c = chance(SEED + 2);
    let found = 0;
    for (let i = 0; i < 20_000; i++) {
      const it = text(c);
      const often = c.pick([0.02, 0.2, 1]);
      const spelled = [...it].map((char) => (c.next() < often ? char + c.pick(UNDRAWN) : char)).join("");
      const shown = shownAs(spelled);
      const got = findSecrets(spelled);
      const missed = within(foundShown(spelled), got);
      if (missed.length) expect({ spelled, missed }).toEqual({ spelled, missed: [] });
      if (hides(it) || it.includes("\r") || /[\u2028\u2029]/.test(it)) continue;
      expect(shown.text).toBe(it);
      const old = before.findSecrets(it);
      if (old.length) found++;
      const left = redact(spelled);
      for (const f of old) {
        const whole = spelled.slice(shown.from[f.index]!, shown.from[f.index + f.length - 1]! + 1);
        if (f.kind === "password assignment" || (f.kind === TOKEN && /\p{Cc}/u.test(whole))) continue;
        if (left.includes(whole)) expect({ spelled, left, f }).toBeNull();
      }
    }
    expect(found).toBeGreaterThan(5_000);
  }, 120_000);

  test("on 20,000 of keys and words that only what hides is between, and in: all that is found between any two places where something hid, and nothing but that and what both readings find", () => {
    const c = chance(SEED + 3);
    const HIDDEN = [...UNDRAWN, "\r", "\r\u200b"];
    let atEdges = 0;
    for (let i = 0; i < 20_000; i++) {
      const often = c.pick([0.01, 0.05]);
      const pieces = Array.from({ length: 1 + c.below(4) }, () => (c.below(3) ? [...shape(c)].map((char) => (c.next() < often ? char + c.pick(HIDDEN) : char)).join("") : c.pick(WORDS)));
      const spelled = pieces.map((piece) => piece + c.pick([...HIDDEN, "", " ", "."])).join("").slice(0, 400);
      const [edged, both, got] = [foundAtEdges(spelled), bothWays(spelled), findSecrets(spelled)];
      if (within(edged, both).length) atEdges++;
      const [lost, more] = [within([...edged, ...both], got), within(got, [...both, ...edged])];
      if (lost.length || more.length) expect({ spelled, lost, more }).toEqual({ spelled, lost: [], more: [] });
    }
    expect(atEdges).toBeGreaterThan(1_000);
  }, 120_000);

  test("on every text of up to five of the pieces an assignment is made of", () => {
    const pieces = ["token", "api_", "key", "x-", "=", ": ", "\n", '"', "'", "[redacted", "]", "hunter2hunter2", "a.b(", "${A_LONG_ONE}"];
    let texts = 0;
    const each = (it: string, left: number): void => {
      texts++;
      const old = before.findSecrets(it);
      const got = findSecrets(it);
      if (JSON.stringify(got) !== JSON.stringify(old)) expect({ it, got }).toEqual({ it, got: old });
      if (left) for (const piece of pieces) each(it + piece, left - 1);
    };
    // (Four of any; five that begin with a name: the fifth piece matters only after one.)
    each("", 4);
    for (const start of ["token", "x-token", "api_key"]) each(start, 4);
    expect(texts).toBeGreaterThan(150_000);
  }, 120_000);

  test("on a text of real lines, whole", () => {
    const real = Array.from({ length: 400 }, (_, i) => `const password${i} = process.env.PASSWORD_${i} ?? config.get("password");\nexport API_KEY_${i}=hunter2hunter${i}\n| ${i} | token | a-b-c-d | 0f6a77a3c9e1b2d4f5a6b7c8d9e0f1a2b3c4d5e6 |`).join("\n");
    expect(said(now, real, [])).toEqual(said(before, real, []));
  });
});

describe("past its bounds it finds more, never less", () => {
  test("a text over the limit is scanned by whole lines up to it; the rest is one finding, and is never shown", async () => {
    const c = chance(SEED + 1);
    const key = `sk-ant-${"FAKE".repeat(8)}`;
    const ends = [key, `token=${key}`, `"token": "${key}"`, "password = 'two words here, quoted'", "secret:\n\n  hunter2hunter2", "api_key\n=\nhunter2hunter2", "token\n", "x-access-token: \n\n\n\nhunter2hunter2\n", made(c, ALNUM, 64), "token=[redacted x]hunter2hunter2", "token=process.env.X || 'aFallbackOf16ch'", "token:\ntoken:\ntoken:\nhunter2hunter2", '"api_key"\n:\n hunter2hunter2', "'x-access-key'\n\n=\n\n'hunter2hunter2 and more'", "passwd'\n  : hunter2hunter2"];
    for (const { end, back, limit, scan } of await atTheLimits(ends, (end) => [0, 1, Math.floor(end.length / 2), end.length, end.length + 1])) {
      const it = `${"ordinary words here\n".repeat(Math.ceil(limit / 20)).slice(0, limit - back - 1)}\n${end}\nand after it ${key}\n`;
      const old = before.findSecrets(it);
      const got = scan.findSecrets(it);
      expect({ end, back, missed: within(old, got) }).toEqual({ end, back, missed: [] });
      const rest = got.at(-1)!;
      expect({ kind: rest.kind, to: rest.index + rest.length }).toEqual({ kind: "text too long to scan", to: it.length });
      expect(rest.index).toBeGreaterThan(limit - 200);
      expect(rest.index).toBeLessThanOrEqual(limit);
      expect(rest.index === 0 || it[rest.index - 1] === "\n").toBe(true);
      // What comes before the cut is said as a scan of the whole text says it.
      expect(got.slice(0, -1)).toEqual(old.filter((f) => f.index < rest.index));
      const left = scan.redact(it);
      expect(left).not.toContain(key);
      expect(left.endsWith("[redacted text too long to scan]")).toBe(true);
    }
  }, 120_000);

  test("one line longer than the limit isn't shown at all; at the limit, it is scanned as ever", () => {
    expect(redact("a ".repeat(SCAN_LIMIT / 2))).toBe("a ".repeat(SCAN_LIMIT / 2));
    expect(findSecrets(`${"a ".repeat(SCAN_LIMIT / 2)}b`)).toEqual([{ kind: "text too long to scan", index: 0, length: SCAN_LIMIT + 1 }]);
    expect(redact(`${"a ".repeat(SCAN_LIMIT / 2)}b`)).toBe("[redacted text too long to scan]");
    // (Names without their values all the way up leave nothing to show before the cut.)
    expect(findSecrets("token:\n".repeat(SCAN_LIMIT / 7 + 1))[0]).toMatchObject({ kind: "text too long to scan", index: 0 });
  });

  test("what is past twice the limit isn't read for a known value either, whatever was taken out before it, and is never shown", async () => {
    const small = await boundedAt(200, 4, 64 * 1024);
    const longest: number[] = [];
    const known = "known-value";
    const spelled = (n: number) => `${Array.from({ length: n }, () => [...known].join("\u200b")).join(" ")} and\u200b more\n`;
    const matchAll = String.prototype.matchAll;
    const indexOf = String.prototype.indexOf;
    try {
      // (Each text that is looked through, by its length.)
      String.prototype.matchAll = function (this: string, pattern: RegExp) { longest.push(this.length); return matchAll.call(this, pattern); } as typeof matchAll;
      String.prototype.indexOf = function (this: string, what: string, from?: number) { longest.push(this.length); return indexOf.call(this, what, from); };
      for (const it of [spelled(400), `${"words of it\u200b\n".repeat(900)}the last`, `${spelled(10)}${"x".repeat(5_000)}`, `${"a\n".repeat(150)}${spelled(400)}`, `${`${[...known].join("\u200b")}\n`.repeat(17)}${[...known].join("\n\u200b").slice(0, 20)}${"x".repeat(5_000)}`]) {
        longest.length = 0;
        const left = small.redact(it, [known, "another-known-value"]);
        expect([longest.length > 0, Math.max(...longest) <= 400, left.endsWith("[redacted text too long to scan]"), left.replace(/\u200b/g, "").includes(known), left.includes(it.slice(-9)), left.includes("k\n")]).toEqual([true, true, true, false, false, false]);
      }
    } finally {
      String.prototype.matchAll = matchAll;
      String.prototype.indexOf = indexOf;
    }
    // Between the two, as ever: what is taken out makes room for what is after it.
    const it = `${Array.from({ length: 12 }, () => `${[...known].join("\u200b")}\n`).join("")}and more\n`;
    expect([it.length > 200, it.length < 400, small.redact(it, [known])]).toEqual([true, true, `${"[redacted]\n".repeat(12)}and more\n`]);
    expect(small.redact("", [known])).toBe("");
  });

  test("a text read as it is written and as it is shown is read past its references as far as one is, for both", async () => {
    const small = await boundedAt(1 << 20, 0, 60);
    const it = "token=process.env.A\ntoken=process.env.B\ntoken=process.env.C\n";
    expect(small.findSecrets(it)).toEqual([]);
    expect(small.findSecrets(`${it}\u200b`).map((f) => [f.kind, f.index])).toEqual([["password assignment", 40]]);
  });

  test("references too many to read past are found as credentials are: what was found before is, and more", () => {
    for (const unit of ["token=process.env.A ? ", "token=a.getB({ ", "token=process.env.A ? 'x' + ", "token=process.env.A || 'aFallbackOf16ch' + "]) {
      // (A literal at the end, which the last of them are found by.)
      const it = `${unit.repeat(8_000)} 'aFallbackOf16ch'`;
      const old = before.findSecrets(it);
      expect(old.length).toBeGreaterThan(0);
      expect({ unit, missed: within(old, findSecrets(it)) }).toEqual({ unit, missed: [] });
    }
    // Where each ends on its own line, as in a file of them, none is too many.
    const file = "API_KEY=$API_KEY_OF_MINE\n".repeat(20_000);
    expect(findSecrets(file)).toEqual([]);
  }, 60_000);
});

/**
 * The scan itself with its bounds brought down to where a short text reaches them (nothing else of it changed): what they
 * do, on tens of thousands of texts rather than a few of four megabytes.
 */
async function boundedAt(limit: number, each: number, besides: number): Promise<typeof now> {
  let source = readFileSync(join(import.meta.dir, "../src/secret-scan.ts"), "utf8");
  for (const [from, to] of [["\"./hidden.ts\"", JSON.stringify(join(import.meta.dir, "../src/hidden.ts"))], ["export const SCAN_LIMIT = 4 * 1024 * 1024;", `export const SCAN_LIMIT = ${limit};`], ["const LOOKS = { each: 4, besides: 64 * 1024 };", `const LOOKS = { each: ${each}, besides: ${besides} };`]] as const) {
    expect(source.split(from).length).toBe(2);
    source = source.replace(from, to);
  }
  const dir = mkdtempSync(join(tmpdir(), "invincible-secret-scan-"));
  try {
    const file = join(dir, `at-${limit}-${each}-${besides}.ts`);
    writeFileSync(file, source);
    return (await import(file)) as typeof now;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A limit that a text of a few lines reaches. */
const SMALL = 4_096;
/**
 * Each text at each place across the limit's cut, with the scan and its limit: at every place with the limit brought down
 * to a few lines, where each takes a millisecond, and at one with the limit as it is.
 */
async function atTheLimits(ends: readonly string[], backs: (end: string) => number[]): Promise<{ end: string; back: number; limit: number; scan: typeof now }[]> {
  const small = await boundedAt(SMALL, 4, 64 * 1024);
  return ends.flatMap((end) => [...backs(end).map((back) => ({ end, back, limit: SMALL, scan: small })), { end, back: Math.ceil(end.length / 2), limit: SCAN_LIMIT, scan: now }]);
}

describe("a literal may go on past its line's end (a backslash before the newline)", () => {
  /** What the review of 30 November 2026 found shown, each a text and what it must not leave. */
  const REVIEWED: readonly (readonly [string, string])[] = [
    [`${"token=process.env.A ? ".repeat(97)}\n${'token=process.env.X || "abc\\\nREALSECRETpart2"\n'}`, "REALSECRETpart2"],
    [`${"token=process.env.A ? ".repeat(140)}\n${'password=$DB_PASS || "FAKE\\\nhunter2hunter2hunter2"\n'}`, "hunter2hunter2hunter2"],
    // (One that ends at the last character read: the thousandth from the reference.)
    [`${"token=process.env.A ? ".repeat(140)}\ntoken=$AAAAAAA "${"x".repeat(989)}"`, 'x"'],
  ];
  test.each(REVIEWED)("past the references read past, %#", (it, secret) => {
    expect(before.redact(it)).not.toContain(secret);
    expect(redact(it)).not.toContain(secret);
    expect(within(before.findSecrets(it), findSecrets(it))).toEqual([]);
  });

  test("across the limit's cut: none of it is left before it", async () => {
    const ends = ['token=process.env.X || "FAKEfirstline\\\nhunter2hunter2"\n', 'password=$DB_PASS || "FAKEfirstline\\\n\\\nhunter2\\\nhunter2"\n', "token=a.get('x', 'FAKEfirstline\\\n\\\\\\\nhunter2')\n"];
    for (const { end, back, limit, scan } of await atTheLimits(ends, (end) => Array.from({ length: end.length + 1 }, (_, back) => back))) {
      const it = `${"\n".repeat(limit - back)}${end}and after it\n`;
      expect({ end, back, limit, missed: within(before.findSecrets(it), scan.findSecrets(it)) }).toEqual({ end, back, limit, missed: [] });
      expect(scan.redact(it)).not.toContain("FAKEfirstline");
    }
  }, 120_000);

  test("across the limit's cut, as it is shown: what is never drawn before a line's end leaves nothing half read", async () => {
    const key = `sk-ant-${"FAKE".repeat(8)}`;
    const ends = ['token=process.env.X || "FAKEfirstline\\\u200b\nhunter2hunter2"\n', "token=process.env.X || \"FAKEfirstline\\\r\nhunter2hunter2\"\u200b\n", "token=process.env.X || \"FAKEfirstline\\\r\n\\\r\nhunter2\\\r\nhunter2\"\u200b\n", "to\u200bken:\u200b\n\u200b\nhunter2hunter2\n", "\"x-access\u200b-key\"\u200b\n:\n 'hunter2 and more'\n", `${[...key].join("\u200b")}\n`, `words of it ${key} token=process.env.X || "FAKEfirstline\\\u200b\nhunter2hunter2"\n`];
    for (const { end, back, limit, scan } of await atTheLimits(ends, (end) => Array.from({ length: end.length }, (_, at) => at + 1))) {
      const it = `${"\n".repeat(limit - back)}${end}and after it\n`;
      const [got, left] = [scan.findSecrets(it), scan.redact(it)];
      const old = foundShown(it.slice(limit - back)).map((f) => ({ ...f, index: f.index + limit - back }));
      expect({ end, back, limit, missed: within(old, got) }).toEqual({ end, back, limit, missed: [] });
      for (const part of ["FAKEfirstline", "hunter2", "F\u200bA\u200bK\u200bE"]) expect({ end, back, limit, shown: left.includes(part) }).toEqual({ end, back, limit, shown: false });
      const rest = got.find((f) => f.kind === "text too long to scan")!;
      expect({ end, back, limit, to: rest.index + rest.length, at: it[rest.index - 1] }).toEqual({ end, back, limit, to: it.length, at: "\n" });
      // (In order of where they are, what comes after the cut as it is shown is taken out from there, with what was found in it.)
      expect({ end, back, limit, order: got.map((f) => f.index) }).toEqual({ end, back, limit, order: got.map((f) => f.index).sort((a, b) => a - b) });
      expect({ end, back, limit, tail: left.slice(-64).includes("words of it") && it.indexOf("words of it") >= rest.index }).toEqual({ end, back, limit, tail: false });
    }
  }, 120_000);

  test("on 30,000 made texts, over bounds brought down to them: after references, inside literals, across the cut", async () => {
    let reached = 0;
    let found = 0;
    for (const [limit, each, besides] of [[160, 4, 64 * 1024], [1 << 20, 0, 60], [120, 1, 40]] as const) {
      const small = await boundedAt(limit, each, besides);
      const c = chance(SEED + limit);
      const literal = () => `${c.pick(['"', "'"])}${Array.from({ length: 1 + c.below(6) }, () => c.pick(["\\\n", "\\\n", "\\\\", "\\\r\n", "\\'", "abc", "hunter2hunter2", " ", "\n", "x"])).join("")}${c.pick(['"', "'", ""])}`;
      let over = 0;
      const reference = () => `${name(c)}${c.pick(["=", ": ", " = ", ":\n"])}${c.pick(["process.env.A", "$DB_PASS_OF", "a.get('x', ", "os.getenv(", "config.token", "${A_LONG_ONE}"])}${c.pick([" || ", " ?? ", " ? ", " + ", " ", "\\\n", "\n"])}`;
      for (let i = 0; i < 10_000; i++) {
        const it = Array.from({ length: 1 + c.below(14) }, () => c.pick([reference, reference, literal, literal, () => pair(c), () => line(c), () => c.pick(GLUE)])()).join(c.pick(["", " ", "\n"]));
        const old = before.findSecrets(it);
        if (old.length) found++;
        const got = small.findSecrets(it);
        if (JSON.stringify(got) !== JSON.stringify(old)) reached++;
        const missed = within(old, got);
        if (missed.length) expect({ it, missed }).toEqual({ it, missed: [] });
        // As it is shown, too: whatever is put between its characters, what is found in it as it stands is found whole.
        const spelled = [...it].map((char) => (c.below(9) ? char : char + c.pick(UNDRAWN))).join("");
        const unseen = within(foundShown(spelled), small.findSecrets(spelled));
        if (unseen.length) expect({ spelled, unseen }).toEqual({ spelled, unseen: [] });
        if (spelled.length > limit) over++;
      }
      if (limit < 1000) expect(over).toBeGreaterThan(2_000);
    }
    // (Most hold something, and many are past a bound: two scans that agree everywhere would say nothing of it.)
    expect(found).toBeGreaterThan(15_000);
    expect(reached).toBeGreaterThan(6_000);
  }, 120_000);
});

describe("the scan takes time in step with the text's length", () => {
  test("half a megabyte of each text made to make it slow, and as long as one may be of the slowest", async () => {
    // (A scan that backtracks can't be interrupted from inside: its process is ended, and the first text it didn't end is the one.
    // Four processes, a quarter of the texts each: what one cost is its process's own time.)
    const parts = [0, 1, 2, 3].map(async (part) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "secret-scan-worst.ts"), String(part), "4"], { stdout: "pipe", stderr: "inherit", stdin: "ignore" });
      const end = setTimeout(() => child.kill("SIGKILL"), 90_000);
      const said = await new Response(child.stdout).text();
      clearTimeout(end);
      await child.exited;
      return said.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { name: string; ms: number });
    });
    const lines = (await Promise.all(parts)).flat();
    const ended = new Set(lines.map((l) => l.name));
    expect([...Object.keys(WORST), ...Object.keys(LONGEST)].find((n) => !ended.has(n))).toBeUndefined();
    // Of the processor's time, whatever else the machine does: each scans twice, in some tenths of a second at the most
    // (and eight times that for eight times the text).
    expect(lines.filter((l) => l.ms > (l.name in LONGEST ? 6_000 : 1_500))).toEqual([]);
  }, 120_000);
});
