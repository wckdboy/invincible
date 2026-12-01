import { holdsHidden, holdsRuns, MARK, type Reading, withControls, withMarks, withoutHidden, withoutRuns } from "./hidden.ts";

/*
 * Secrets never travel through chat or memory. Chat goes to model providers and
 * memory replicates in plaintext to every device, so anything that looks like a
 * credential is stopped at the door and redirected to the vault.
 */

export interface SecretFinding {
  kind: string;
  index: number;
  length: number;
}

const PATTERNS: [kind: string, pattern: RegExp][] = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ["OrcaRouter API key", /sk-orca-[A-Za-z0-9_-]{16,}/g],
  ["OpenRouter API key", /sk-or-[A-Za-z0-9_-]{20,}/g],
  ["API key (sk-…)", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g],
  // Zhipu's and Z.ai's keys (the GLM Coding Plan's too): an id of 32 hex digits, a dot, a secret of 16 letters and digits.
  ["Zhipu / Z.ai API key", /\b[0-9a-f]{32}\.[A-Za-z0-9]{16}\b/g],
  // Xiaomi MiMo's Token Plan keys (tp-, ttp- for a team): their docs say no more of the form, so any long body is one.
  ["Xiaomi MiMo Token Plan key", /\btt?p-[A-Za-z0-9]{24,}/g],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  // Google's OAuth tokens, a Google sign-in's (agy's among them: the review of 28 November 2026, M1): an access token,
  // ya29. and its body, which the high-entropy rule can't begin after a dot; a refresh token, 1//0 and its body.
  ["Google OAuth access token", /\bya29\.[A-Za-z0-9._-]{20,}/g],
  ["Google OAuth refresh token", /\b1\/\/0[A-Za-z0-9_-]{20,}/g],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g],
  ["Invincible gateway token", /\bgw_[A-Za-z0-9_-]{43}\b/g],
  ["Invincible admin token", /\badm_[A-Za-z0-9_-]{43}\b/g],
  ["Invincible invite", /\bgi1\.[A-Za-z0-9_-]{40,}/g],
];

/**
 * A key's pattern as it is read where things hid (withMarks): after each of its characters there may be a mark, which is no part of a
 * word (so `\\b` holds beside one). Made of the pattern itself, which is of characters, classes, `(?:…|…)` and their counts
 * alone, so that it takes time in step with the text's length as that does: no count is of more than one character.
 */
function throughMarks(pattern: RegExp): RegExp {
  const part = /(\\b|\(\?:|\||\)\??)|(\[[^\]]+\]|\\.|[^\\()[\]{}|?*+.^$])(\?|\*|\{(\d+)(,?)\})?/y;
  let source = "";
  for (let at = 0; at < pattern.source.length; at = part.lastIndex) {
    part.lastIndex = at;
    const found = part.exec(pattern.source);
    if (!found) throw new Error(`a key's pattern that can't be read through marks: ${pattern.source}`);
    const [, whole, one, count, least, more] = found;
    const each = `${one}${MARK}?`;
    // (A run goes on over marks as over its own characters: no two marks stand together.)
    const run = `[${MARK}${one?.slice(1)}*`;
    if (whole !== undefined) source += whole;
    else if (count === undefined) source += each;
    else if (count === "?") source += `(?:${each})?`;
    else if (count === "*") source += run;
    else source += each.repeat(Number(least)) + (more ? run : "");
  }
  return new RegExp(source, "g");
}
const THROUGH_MARKS = PATTERNS.map(([kind, pattern]): [kind: string, pattern: RegExp] => [kind, throughMarks(pattern)]);

/** The keys known by name in a text, in order of where they are. */
function keys(text: string): SecretFinding[] {
  const found: SecretFinding[] = [];
  for (const [kind, pattern] of PATTERNS) {
    for (const match of text.matchAll(pattern)) found.push({ kind, index: match.index!, length: match[0].length });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** How far back from where a key ends the next may begin, as read through marks: further than the longest of so many characters, and than any's beginning. */
const OVERLAP = 128;

/**
 * The same in a text with marks, each up to the last of its characters. One may begin inside the one before, past a mark in
 * it: what that went on over the mark into is a key of its own (`tp-…`, a mark, `tp-…`).
 */
function keysThroughMarks(text: string): SecretFinding[] {
  const found: SecretFinding[] = [];
  for (const [kind, pattern] of THROUGH_MARKS) {
    const mark = ahead(text, MARK);
    let reached = 0;
    let past = 0;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const end = pattern.lastIndex;
      if (end > reached && (match.index >= reached || match.index > past)) {
        found.push({ kind, index: match.index, length: match[0].length - (match[0].endsWith(MARK) ? 1 : 0) });
        [reached, past] = [end, mark(match.index)];
      }
      pattern.lastIndex = Math.max(match.index + 1, end - OVERLAP);
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

/** What JSON spells in letters after a backslash (a line's end, a control), where nothing of it is a letter of a word. */
const ESCAPED = /\\(?:[bfnrt]|u[0-9A-Fa-f]{4})/;
const ESCAPES = new RegExp(ESCAPED.source, "g");
/** A text with a space for each of those letters: as long, and a word begins after it. */
const edged = (text: string): string => text.replace(ESCAPES, (escape) => `\\${" ".repeat(escape.length - 1)}`);

/*
 * What is scanned here may be anyone's words (a server's answer of half a megabyte), read on the node's own thread: every
 * rule takes time in step with the text's length, whatever the text. A rule that tried again from each character, or
 * trimmed a run's end by a pattern, took minutes on an answer made for it, and one that nested a repeat in a repeat took
 * seconds on 51 characters; so what comes before a name is read back from it, once, and ends are trimmed by a loop. The
 * rules themselves are what they were (secret-scan-linear.test.ts holds them to the scan as it stood before), with two
 * bounds, each of which finds more, never less: SCAN_LIMIT, and LOOKS.
 */

/**
 * The most characters scanned: whole lines, up to here. What comes after (all of it, where the first line alone is longer)
 * is one finding, as if all of it were a secret: refused where a finding refuses, and never shown by redact(). What is
 * found in the lines that are scanned is what a scan of the whole text finds there: only an assignment goes past the line
 * it began on, to a value still to come, or through a literal that a backslash takes over the line's end, so the cut comes
 * after neither a name without its value nor a line that ends in a backslash.
 */
export const SCAN_LIMIT = 4 * 1024 * 1024;
const TOO_LONG = "text too long to scan";

/**
 * How far references are read past (literalAfter), in all, for each character of the text, and besides: past it a
 * reference isn't taken at its word any more: it is found, with the EXPRESSION that could hold a literal beside it. (A
 * text read twice, findSecrets, has this once.)
 */
const LOOKS = { each: 4, besides: 64 * 1024 };

/** The last word of a credential's name, and its `:` or `=`: where a value comes next. */
const NAMED = /(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)\b["']?\s*[:=]\s*/gi;

const isAlnum = (ch: string | undefined): boolean => ch !== undefined && /^[A-Za-z0-9]$/.test(ch);

/** Where the first of `chars` is from a place on, asked from places that only go forward: each character is read once. */
function ahead(text: string, ch: string): (from: number) => number {
  let at = -1;
  return (from) => {
    if (at < from) {
      const found = text.indexOf(ch, from);
      at = found < 0 ? Number.POSITIVE_INFINITY : found;
    }
    return at;
  };
}

/**
 * Where a credential's name starts, read back from its last word (`DB_` before `PASSWORD`, `x-api-` before `token`): the
 * furthest start at a word's beginning. Null: it begins inside a word, so it isn't a name (`mytoken`).
 */
function nameStart(text: string, word: number): number | null {
  let start: number | null = null;
  for (let at = word; ; ) {
    const before = text[at - 1];
    if (!isAlnum(before) && before !== "_") start = at;
    if ((before !== "_" && before !== "-") || !isAlnum(text[at - 2])) return start;
    at -= 2;
    while (isAlnum(text[at - 1])) at--;
  }
}

/**
 * Each assignment in a text: a credential's name (`password`, `DB_PASSWORD`, `api-key`, `access_token`…), `:` or `=`, and
 * its value: quoted, what redact() leaves (`[redacted …]`, with whatever is stuck to it), or up to the next space.
 */
function* assigned(text: string): Generator<{ index: number; end: number; raw: string }> {
  const line = ahead(text, "\n");
  const closing = new Map(['"', "'", "`", "]"].map((ch) => [ch, ahead(text, ch)]));
  /** Where what opened at `from` is closed by `ch` on its own line, or null. */
  const closed = (ch: string, from: number): number | null => {
    const at = closing.get(ch)!(from);
    return at < line(from) ? at + 1 : null;
  };
  const spaced = /\S*/y;
  const word = (from: number): number => ((spaced.lastIndex = from), spaced.exec(text), spaced.lastIndex);
  const named = new RegExp(NAMED);
  for (let match = named.exec(text); match; match = named.exec(text)) {
    const index = nameStart(text, match.index);
    const from = match.index + match[0].length;
    const first = text[from];
    if (index === null || first === undefined) continue;
    let end: number | null = null;
    if (first === '"' || first === "'" || first === "`") end = closed(first, from + 1);
    else if (/^\[redacted$/i.test(text.slice(from, from + 9))) {
      const bracket = closed("]", from + 9);
      end = bracket === null ? null : word(bracket);
    }
    end ??= word(from);
    yield { index, end, raw: text.slice(from, end) };
    named.lastIndex = end;
  }
}

/** A text without the run of `chars` it ends in. */
function trimEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

const DOTTED = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*/;
/** Words a value is named after when it's a variable, not the thing itself. */
const CREDENTIAL_WORD = /(?:password|passwd|secret|key|token|credential|auth)s?$/i;
/** Where a value comes from when it's read in code: the environment, configuration, the caller. */
const CODE_ROOT = /^(?:process|os|env|environ|config|cfg|settings|options|opts|ctx|context|this|self|req|request|args|params|props|import)$/;
/** A call that looks a credential up by name: its first argument is that name, not the value. */
const GETTER = /^(?:get|read|fetch|load|lookup|require|resolve)|(?:env|environ|secret|token|password|credential|key)s?$/i;

/**
 * A name as code spells one: camelCase, snake_case, PascalCase or UPPER_CASE, with digits only at
 * the end of a word (`oauth2Token`, `S3_KEY`). `Tr0ub4dor3x` is a password with a dot before it.
 */
function conventional(name: string): boolean {
  const bare = trimEnd(name, "$_").replace(/^[$_]+/, "");
  return bare
    .split(/[_$]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .every((word) => /^(?:[A-Z]+|[A-Z]?[a-z]+)[0-9]*$/.test(word));
}

/** Whether what follows a name calls it: `(…)`, with calls one deep inside, closed (and no more than `,;)` after it) or open. */
function called(rest: string): "closed" | "open" | null {
  if (rest[0] !== "(") return null;
  let at = 1;
  for (; at < rest.length && rest[at] !== ")"; at++) {
    if (rest[at] !== "(") continue;
    do at++;
    while (at < rest.length && rest[at] !== "(" && rest[at] !== ")");
    if (rest[at] !== ")") return null;
  }
  if (at === rest.length) return "open";
  return trimEnd(rest.slice(at + 1), ",;)") === "" ? "closed" : null;
}

/**
 * What a value is, where a credential would sit. "harmless": a placeholder, a masked value, a
 * word too short to be a key. "reference": it names where the credential is kept, or calls
 * what fetches it (then the rest of its expression is checked for a literal: see literalAfter).
 * Deliberately narrow (when in doubt, it's a secret): a bare word, a number, a literal default,
 * a `$` before a lower-case word, a dotted value that isn't code, all stay "credential".
 */
function judge(value: string): "credential" | "harmless" | "reference" {
  if (value.length < 8) return "harmless"; // too short to be a key (as before)
  if (/^\$\{(?:[A-Za-z_]+[.:])?[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return "reference"; // ${DB_PASSWORD}, ${env:TOKEN}
  if (/^\$[A-Z_][A-Z0-9_]*$/.test(value)) return "reference"; // $GITHUB_TOKEN (environment style only: $uperman1234 is a password)
  if (/^%[A-Za-z_][A-Za-z0-9_]*%$/.test(value)) return "reference"; // %DB_PASSWORD%
  if (/^\{\{\s*[A-Za-z_][\w.]*\s*\}\}$/.test(value)) return "reference"; // {{ api_key }}
  if (/^<[A-Za-z][A-Za-z _-]*>$/.test(value)) return "harmless"; // <your-key-here>
  if (/^(?:\*{4,}|x{4,}|X{4,}|•{4,}|\.{3,}|…)$/.test(value)) return "harmless"; // masked
  if (/^\[redacted(?: [^\]]*)?\]$/i.test(value)) return "harmless"; // exactly what redact() leaves
  if (/^(?:undefined|null|none|nil|true|false)$/i.test(value)) return "harmless";
  if (/^your[a-z_-]*(?:key|token|secret|password)(?:[-_]?here)?$/i.test(value) && !/[-_]{2}/.test(value)) return "harmless"; // your-key-here
  const dotted = DOTTED.exec(value)?.[0];
  if (dotted && !/[\n\r\u2028\u2029]/.test(value)) {
    const rest = value.slice(dotted.length);
    const parts = dotted.split(/\??\./);
    if (!parts.every(conventional)) return "credential";
    const root = parts[0]!;
    const leaf = parts.at(-1)!;
    // A call that fetches it: request.headers.get(…), os.getenv("TOKEN"), getToken(). Closed, with
    // nothing after it, or (a method, cut at a space) open.
    const call = called(rest);
    if (call && (call === "closed" ? parts.length > 1 || /^[a-z_$]/.test(dotted) : parts.length > 1)) return "reference";
    // Read from somewhere: process.env.API_KEY, config.token, creds.password, os.environ["TOKEN"]
    // (a variable is lower-case and has no digits: Summer2024.Secret is a password).
    const read = parts.length > 1 && (CODE_ROOT.test(root) || (CREDENTIAL_WORD.test(leaf) && /^[a-z_$][A-Za-z_$]*$/.test(root)));
    if (read && /^(?:\[\s*["'][A-Za-z0-9_]+["']\s*\])?[,;)]*$/.test(rest)) return "reference";
    if (CODE_ROOT.test(dotted) && /^\[\s*["'][A-Za-z0-9_]+["']\s*\][,;)]*$/.test(rest)) return "reference";
  }
  return "credential";
}

/**
 * Where a quoted literal of 8 or more characters ends in the expression starting at `from`, or
 * -1. A reference with a literal beside it (`os.getenv("PW", "…")`, `process.env.X || "…"`)
 * holds the credential itself. The expression ends at a line break, at a backtick (Markdown
 * around it) or an unclosed quote (prose), and at a `,`, `;` or closing bracket it didn't open.
 * A name being looked up is no literal: a getter's first argument
 * (`request.headers.get("authorization")`) and a key (`os.environ["TOKEN"]`). Looks at most
 * EXPRESSION characters ahead.
 */
const EXPRESSION = 1000;
function literalAfter(text: string, from: number, looked: (chars: number) => void): number {
  const open: { bracket: string; lookup: boolean }[] = [];
  let previous = ""; // the last character that isn't a space
  const stop = Math.min(text.length, from + EXPRESSION);
  let i = from;
  const ended = (end: number, readTo = i): number => (looked(Math.min(readTo, stop) - from + 1), end);
  for (; i < stop; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "`") return ended(-1);
    if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < stop && text[end] !== ch && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
      if (end >= stop || text[end] !== ch) return ended(-1, end);
      const literal = text.slice(i + 1, end);
      let after = end + 1;
      while (after < stop && /\s/.test(text[after]!)) after++;
      const next = text[after] ?? "";
      const top = open.at(-1);
      const looksUp =
        !!top?.lookup &&
        ((top.bracket === "(" && previous === "(" && (next === ")" || next === ",")) || (top.bracket === "[" && previous === "[" && next === "]")) &&
        /^[\w.:/@-]+$/.test(literal);
      if (literal.length >= 8 && !looksUp) return ended(end + 1, end);
      previous = ch;
      i = end;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      let start = i;
      while (start > from && /[\w$.?]/.test(text[start - 1]!)) start--;
      const before = text.slice(start, i);
      const leaf = before.split(/\??\./).at(-1) ?? "";
      open.push({ bracket: ch, lookup: ch === "(" ? GETTER.test(leaf) : ch === "[" && (before !== "" || previous === "]" || previous === ")") });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (!open.length) return ended(-1);
      open.pop();
    } else if ((ch === "," || ch === ";") && !open.length) return ended(-1);
    if (!/\s/.test(ch)) previous = ch;
  }
  return ended(-1);
}

/** How much of a text is scanned (SCAN_LIMIT): all of it, or whole lines, the last of them ended by its newline alone. */
const scannedTo = (text: string): number => (text.length <= SCAN_LIMIT ? text.length : lineCut(text, text.lastIndexOf("\n", SCAN_LIMIT - 1) + 1));

/** The last place from a line's start back where a text may be cut: no assignment goes past it. */
function lineCut(text: string, from: number): number {
  const before = (at: number): number => {
    while (at > 0 && /\s/.test(text[at - 1]!)) at--;
    return at;
  };
  for (let cut = from; ; ) {
    // (Its end is CRLF as well as a newline: as it is shown, a literal goes on past either.)
    if (text[cut - 2] === "\\" || (text[cut - 2] === "\r" && text[cut - 3] === "\\")) {
      cut = text.lastIndexOf("\n", cut - 2) + 1;
      continue;
    }
    let at = before(cut);
    if (text[at - 1] === ":" || text[at - 1] === "=") at = before(at - 1);
    if (text[at - 1] === '"' || text[at - 1] === "'") at--;
    if (!/(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)$/i.test(text.slice(Math.max(0, at - 16), at))) return cut;
    cut = text.lastIndexOf("\n", at - 1) + 1;
  }
}

/** The assignments in a text that hold a credential, and (`unread`) the references past `looks` (LOOKS), found without being read past. */
function assignments(text: string, looks: { left: number }): { out: SecretFinding[]; unread: SecretFinding[] } {
  const out: SecretFinding[] = [];
  const unread: SecretFinding[] = [];
  for (const { index, end: ends, raw } of assigned(text)) {
    const quoted = /^(["'`]).*\1$/s.test(raw);
    // Unquoted, it ends where the sentence or the Markdown does: `export API_KEY=<key>`; …
    const value = quoted ? raw.slice(1, -1) : trimEnd(raw, "`'\".,;:!?");
    const verdict = judge(value);
    if (verdict === "credential") {
      out.push({ kind: "password assignment", index, length: ends - index });
    } else if (verdict === "reference" && !quoted) {
      const from = ends - raw.length;
      if (looks.left <= 0) {
        // (As far as a literal beside it could go: over its line's end too, as one does after a backslash.)
        unread.push({ kind: "password assignment", index, length: Math.max(ends, Math.min(text.length, from + EXPRESSION)) - index });
        continue;
      }
      // The unquoted value was cut at a space: what follows it in the same expression counts too.
      const end = literalAfter(text, from, (chars) => (looks.left -= chars));
      if (end > 0) out.push({ kind: "password assignment", index, length: end - index });
    }
  }
  return { out, unread };
}

/** Subresource integrity (npm's lockfiles, <script integrity>): a hash, exactly its length. */
const INTEGRITY: Record<string, number> = { sha256: 44, sha384: 64, sha512: 88 };
function isIntegrityHash(token: string): boolean {
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(token);
  return !!match && match[2]!.length === INTEGRITY[match[1]!];
}

export interface ScanOptions {
  /** Tokens the caller knows to be public, such as the ids of events in its mind. */
  isPublic?: (token: string) => boolean;
  /** Read as it is written alone: bytes that are no text, which nothing is drawn of. */
  asWritten?: boolean;
}

/** Shannon entropy in bits per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** Standalone, mixed-character, high-entropy tokens (catches keys without a known prefix). */
function highEntropyTokens(text: string, opts: ScanOptions): SecretFinding[] {
  const out: SecretFinding[] = [];
  for (const match of text.matchAll(/(?<![A-Za-z0-9_+/=.-])[A-Za-z0-9_+/=-]{32,200}(?![A-Za-z0-9_+/=.-])/g)) {
    const token = match[0];
    if (/^[nc]_/.test(token)) continue; // Invincible's device ids are public keys
    if (isIntegrityHash(token)) continue;
    if (opts.isPublic?.(token)) continue;
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(token)).length;
    if (classes >= 3 && entropy(token) > 4.2) out.push({ kind: "high-entropy token", index: match.index!, length: token.length });
  }
  return out;
}

/** Where what was found in a reading of a text is in the text (a reading that is none: as it is written). */
const placed = (found: readonly SecretFinding[], from: Uint32Array | null): readonly SecretFinding[] =>
  from === null ? found : found.map(({ kind, index, length }) => ({ kind, index: from[index]!, length: from[index + length - 1]! + 1 - from[index]! }));

/** What one reading of a text finds (its words, and its tokens, each as they are read), in order of where it is in the text. */
function read(words: { text: string; from: Uint32Array | null }, tokensOf: { text: string; from: Uint32Array | null }, opts: ScanOptions, looks: { left: number }): SecretFinding[] {
  const named = keys(words.text);
  const { out, unread } = assignments(words.text, looks);
  for (const finding of out) named.push(finding);
  const findings = [...placed(named, words.from)].sort((a, b) => a.index - b.index);
  // A token inside what was found already is no finding of its own: both in order of where they are, read side by side.
  const tokens: SecretFinding[] = [];
  let next = 0;
  let covered = 0;
  for (const token of placed(highEntropyTokens(tokensOf.text, opts), tokensOf.from)) {
    for (; next < findings.length && findings[next]!.index < token.index + token.length; next++) covered = Math.max(covered, findings[next]!.index + findings[next]!.length);
    if (covered <= token.index) tokens.push(token);
  }
  for (const token of tokens) findings.push(token);
  // (Beside the tokens, never in their place: one that lies partly in what wasn't read is found whole, as ever.)
  for (const finding of placed(unread, words.from)) findings.push(finding);
  return findings.sort((a, b) => a.index - b.index);
}

/** Of some findings, those that lie within none of the others of their kind (each list in order of where they are). */
function outside(some: readonly SecretFinding[], others: readonly SecretFinding[]): SecretFinding[] {
  const ends = new Map<string, number>();
  let next = 0;
  return some.filter((f) => {
    for (let o = others[next]; o && o.index <= f.index; o = others[++next]) ends.set(o.kind, Math.max(ends.get(o.kind) ?? 0, o.index + o.length));
    return (ends.get(f.kind) ?? 0) < f.index + f.length;
  });
}

/** What begins together in one reading's order: the keys known by name (as they are listed), an assignment, a token. */
const ORDER = new Map([...PATTERNS.map(([kind]) => kind), "password assignment", "high-entropy token"].map((kind, at) => [kind, at]));

/** What was found in two readings of a text: each, but one within another of its kind, in the order one reading says them. */
function both(written: readonly SecretFinding[], shown: readonly SecretFinding[]): SecretFinding[] {
  const others = outside(shown, written);
  return [...outside(written, others), ...others].sort((a, b) => a.index - b.index || ORDER.get(a.kind)! - ORDER.get(b.kind)! || b.length - a.length);
}

/**
 * The signed tokens (a JWT, an ID token) in a text, read as findSecrets reads it: `eyJ…`, and two more parts after a dot
 * each, every part of at least so many characters past what it begins with. They have no prefix of a vendor's for the scan
 * to know them by, and are found where a sign-in may be (acp.ts, seats.ts).
 */
export function signedTokens(text: string, least: number, opts: Pick<ScanOptions, "asWritten"> = {}): SecretFinding[] {
  if (opts.asWritten || !holdsRuns(text)) return signed(text, least, false);
  // (Where a word may begin, go on and end at what hid, each that is found as it is written or as it is shown is.)
  const marked = withMarks(text);
  return [...placed(signed(marked.text, least, true), marked.from)];
}

/**
 * Those of one reading: each three parts that follow one another, the first of which begins as one does. A part is a whole
 * run of a token's characters (with what marks are in it), and the first may begin inside one, at a word's beginning: inside
 * a part of the one before, too. Each run is read once, whatever the text: a pattern would read it again from each `eyJ` in it.
 */
function signed(text: string, least: number, marks: boolean): SecretFinding[] {
  const found: SecretFinding[] = [];
  const head = new RegExp(marks ? `\\be${MARK}?y${MARK}?J` : "\\beyJ", "g");
  const holds = (from: number, to: number): boolean => {
    let n = 0;
    for (let at = from; at < to && n < least; at++) if (!marks || text[at] !== MARK) n++;
    return n >= least;
  };
  /** Where a token began whose first part the last run ends, and one whose second part it is. */
  let one: number | null = null;
  let two: number | null = null;
  let last = -1;
  let next = head.exec(text);
  for (const run of text.matchAll(marks ? new RegExp(`[\\w${MARK}-]+`, "g") : /[\w-]+/g)) {
    const [from, to] = [run.index, run.index + run[0].length];
    const follows = last >= 0 && from === last + 1 && text[last] === ".";
    last = to;
    const part: boolean = follows && (one !== null || two !== null) && holds(from, to);
    if (part && two !== null) found.push({ kind: "token", index: two, length: to - (marks && text[to - 1] === MARK ? 1 : 0) - two });
    two = part ? one : null;
    while (next && next.index < from) next = head.exec(text);
    one = next && holds(next.index + next[0].length, to) ? next.index : null;
  }
  return found;
}

/**
 * What in a text looks like a secret, in order of where it is. A text that holds what is never drawn (core's plain.ts) is
 * read twice, as it is written and as it is shown: a key with a zero-width space, a tag or a variation selector between its
 * characters is the key it is shown as, found with what hides in it. What is found as it is written is found still: this
 * finds more, never less. (Of one found both ways, the longer.) And its keys known by name a third time, where what hid may
 * be where one begins or ends: beside a word, or another key, that nothing drawn parts it from. After one of JSON's escapes
 * one may begin, too. The controls alone part tokens of no kind that is known by
 * name still: tools put them between fields that each look like nothing (git's %x00, what ends in a NUL, a form feed).
 */
export function findSecrets(whole: string, opts: ScanOptions = {}): SecretFinding[] {
  const cut = scannedTo(whole);
  const text = whole.slice(0, cut);
  const looks = { left: LOOKS.each * text.length + LOOKS.besides };
  const written = { text, from: null };
  let findings = read(written, written, opts, looks);
  let rest = cut;
  if (!opts.asWritten && holdsHidden(text)) {
    const shown = withoutHidden(text);
    // (Where the text was cut, so is this: an assignment that goes past the cut as it is shown isn't left half read.)
    const end = cut < whole.length ? lineCut(shown.text, shown.text.length) : shown.text.length;
    if (end < shown.text.length) rest = shown.from[end]!;
    const tokensOf: Reading = withControls(text);
    findings = both(findings, read({ text: shown.text.slice(0, end), from: shown.from }, tokensOf, opts, looks));
  }
  // (A key known by name after one of JSON's escapes begins there: JSON that is cut, or stands in other words, as text.)
  const escapes = !opts.asWritten && ESCAPED.test(text);
  if (escapes) findings = both(findings, keys(edged(text)));
  if (!opts.asWritten && holdsRuns(text)) {
    const marked = withMarks(text);
    findings = both(findings, placed(keysThroughMarks(marked.text), marked.from));
    if (escapes) findings = both(findings, placed(keysThroughMarks(edged(marked.text)), marked.from));
  }
  if (rest < whole.length) findings.push({ kind: TOO_LONG, index: rest, length: whole.length - rest });
  return rest < cut ? findings.sort((a, b) => a.index - b.index) : findings;
}

/**
 * A text with what was found in it (findSecrets) replaced by a marker, and what each marker says. One key can match several
 * patterns (an Anthropic key is also an sk-… key): one marker per span. Put together once, however many there are.
 */
export function marked(text: string, findings: readonly SecretFinding[]): { text: string; kinds: string[] } {
  const spans: { index: number; end: number; kind: string }[] = [];
  for (const f of findings) {
    const last = spans.at(-1);
    if (last && f.index < last.end) last.end = Math.max(last.end, f.index + f.length);
    else spans.push({ index: f.index, end: f.index + f.length, kind: f.kind });
  }
  let at = 0;
  const parts: string[] = [];
  for (const s of spans) {
    parts.push(text.slice(at, s.index), `[redacted ${s.kind}]`);
    at = s.end;
  }
  return { text: parts.join("") + text.slice(at), kinds: spans.map((s) => s.kind) };
}

/** Replace known secret values and anything secret-shaped with a marker (what `opts` says is public aside). */
export function redact(text: string, knownValues: (string | null | undefined)[] = [], opts: ScanOptions = {}): string {
  // (Past the limit nothing is shown, so past twice it nothing is read for a known value either: however much is taken out
  // before it, what is left of it isn't shown, nor the last of what was read, where a value may begin that goes on past it.)
  const read = text.slice(0, 2 * SCAN_LIMIT);
  let out = read;
  for (const value of knownValues) if (value && value.length >= 6) out = withoutValue(out, value);
  const findings = findSecrets(out, opts);
  if (read.length < text.length) {
    const from = out.lastIndexOf("\n", Math.max(0, out.length - SCAN_LIMIT / 4)) + 1;
    findings.push({ kind: TOO_LONG, index: from, length: out.length - from });
    findings.sort((a, b) => a.index - b.index);
  }
  return marked(out, findings).text;
}

/** Where each string of a text that is JSON is: its quotes' places. Each character is looked at once or twice. */
function* strings(json: string): Generator<{ from: number; to: number }> {
  for (let from = json.indexOf('"'); from >= 0; ) {
    let to = from;
    for (let odd = true; odd; ) {
      to = json.indexOf('"', to + 1);
      if (to < 0) return;
      let back = to;
      while (json[back - 1] === "\\") back--;
      odd = (to - back) % 2 === 1;
    }
    yield { from, to: to + 1 };
    from = json.indexOf('"', to + 1);
  }
}

/**
 * A text somebody answered with, redacted as redact() does; and where it is JSON, each of its strings (its names too, and
 * JSON in one) as it is: JSON spells a line's end in letters, and a control out. What holds nothing stays as it came.
 */
export function redactAnswer(text: string, knownValues: (string | null | undefined)[] = [], opts: ScanOptions = {}): string {
  return redact(isJson(text) ? stringsOf(text, (said) => redactAnswer(said, knownValues, opts)) : text, knownValues, opts);
}

/** Whether a text is JSON that spells something with a backslash, which its strings are read for (what doesn't is as it is). */
function isJson(text: string): boolean {
  if (text.length > SCAN_LIMIT || !text.includes("\\") || !/^\s*[{["]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** JSON with each of its strings that `clean` changes written as it says, and the rest as it was. */
function stringsOf(json: string, clean: (said: string) => string): string {
  const parts: string[] = [];
  let at = 0;
  for (const { from, to } of strings(json)) {
    const spelled = json.slice(from, to);
    if (!spelled.includes("\\")) continue;
    const said = JSON.parse(spelled) as string;
    const left = clean(said);
    if (left === said) continue;
    parts.push(json.slice(at, from), JSON.stringify(left));
    at = to;
  }
  return parts.join("") + json.slice(at);
}

/** A name in a value and what it names, as JSON of the name as it is shown: where something hides in the name, and what it names is one thing or a list of them. */
function shownPair(name: string, of: unknown): string | null {
  const one = (held: unknown): boolean => held === null || typeof held !== "object";
  if (!holdsRuns(name) || of === undefined || !(one(of) || (Array.isArray(of) && of.every(one)))) return null;
  return `${JSON.stringify(withoutRuns(name).text)}:${JSON.stringify(of)}`;
}

/** Each of those in a value, however deep: what JSON spells a control of hides a credential's name there. */
export function shownPairs(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) shownPairs(item, out);
  else if (value && typeof value === "object") {
    for (const [name, of] of Object.entries(value)) {
      const pair = shownPair(name, of);
      if (pair !== null) out.push(pair);
      shownPairs(of, out);
    }
  }
  return out;
}

/**
 * A value as JSON, with whatever is secret-shaped in its texts and its names, and in the JSON they come to, replaced with a marker. (JSON
 * spells a control character out, and a line's end as two characters, the second a letter: a key with one between its
 * characters, or after one, is no key in it.)
 */
export function redactedJson(value: unknown): string {
  const clean = (held: unknown): unknown => {
    if (typeof held === "string") return redactAnswer(held);
    if (held === null || typeof held !== "object" || Array.isArray(held)) return held;
    return Object.fromEntries(
      Object.entries(held).map(([name, of]) => {
        const pair = shownPair(name, of);
        const credential = pair === null ? undefined : findSecrets(pair).find((f) => f.index <= 1);
        return [redact(name), credential ? `[redacted ${credential.kind}]` : of];
      }),
    );
  };
  return redact(JSON.stringify(value ?? null, (_, held: unknown) => clean(held)));
}

/**
 * A text with a known value taken out (of six characters or more), as either is written, as it is shown, and with no
 * carriage return in it: where two of what is found lie over one another, all that either is.
 */
export function withoutValue(text: string, value: string): string {
  const written = { text, from: null };
  const forms = new Map<string, readonly { text: string; from: Uint32Array | null }[]>([[value, [written]]]);
  const [hides, runs] = [holdsHidden(text), holdsRuns(text)];
  for (const [said, reading] of [[withoutHidden(value).text, hides ? withoutHidden(text) : written], [withoutRuns(value).text, runs ? withoutRuns(text) : written]] as const) {
    if (said.length >= 6 && !forms.get(said)?.includes(reading)) forms.set(said, [...(forms.get(said) ?? []), reading]);
  }
  if (forms.size === 1 && forms.get(value)!.length === 1) return text.split(value).join("[redacted]");
  const spans: [start: number, end: number][] = [];
  for (const [what, readings] of forms) {
    for (const { text: where, from } of readings) {
      for (let at = where.indexOf(what); at >= 0; at = where.indexOf(what, at + what.length)) spans.push(from ? [from[at]!, from[at + what.length - 1]! + 1] : [at, at + what.length]);
    }
  }
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start >= at) parts.push(text.slice(at, start), "[redacted]");
    at = Math.max(at, end);
  }
  return parts.join("") + text.slice(at);
}

export const SECRET_REDIRECT =
  "Secrets never go into chat or memory. Add it to the vault instead: the PWA's Vault page, or `invincible key add` in a terminal.";
