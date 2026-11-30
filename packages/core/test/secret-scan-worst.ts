import { findSecrets, redact, SCAN_LIMIT } from "../src/secret-scan.ts";

/*
 * Run by secret-scan-linear.test.ts, in a process of its own that can be ended (a pattern that backtracks can't be): the
 * scan over half a megabyte of each text made to make it slow, one after another, saying what each cost as it ends.
 */

const SIZE = 512 * 1024;
const run = (unit: string, before = "", after = ""): string => before + unit.repeat(Math.ceil(SIZE / unit.length)).slice(0, SIZE) + after;
const random = (n: number): string => {
  let out = "";
  for (let i = 0; out.length < n; i++) out += Bun.hash(`${n} ${i}`).toString(36) + Bun.hash(`${i} ${n}`).toString(36).toUpperCase();
  return out.slice(0, n);
};

export const WORST: Record<string, string> = {
  // What the old scan took minutes on, or longer.
  "a placeholder that isn't one, 51 characters": `token=your${"a".repeat(40)}!`,
  "a placeholder that isn't one": run("a", "token=your", "!"),
  "a placeholder of many words": run("a-", "token=your", "!"),
  "placeholders that aren't, a line each": run(`token=your${"a".repeat(40)}!\n`),
  "words and dashes": run("a-"),
  "words and dashes, a name at the end": run("a-", "", "token=hunter2hunter2"),
  "words and numbers and dashes": run("ab1-"),
  "a key's prefix, again and again": run("xoxb-"),
  "a value that ends in a run of signs, and doesn't": run("!", "token=", "a"),
  "a value that ends in quotes, and doesn't": run("'", "token=x", "a"),
  "a call that isn't closed": run(",", "token=process.env(", "("),
  "a call closed and gone on": run(",)", "token=f.g(x)", "("),
  "a name of underscores": run("_", "token=a", "b.c"),
  "a name of dots": run("a.", "token=", "!"),
  "a dotted value that a return ends": run("a.", 'token="', '\r"'),
  "what redact() leaves, never closed": run("token=[redacted "),
  "a quote never closed, again and again": run("token=`x "),
  "two quotes never closed": run("token=\"x token='y "),
  "references, again and again": run("token=process.env.A ? "),
  "references and brackets": run("token=a.getB({ "),
  "references and quotes": run("token=process.env.A ? 'x' + "),
  "references before a quote never closed": run('token=$AAAAAAA \\"'),
  "references and literals gone on past their lines": run('token=$AAAAAAA || "abc\\\n'),
  "lines that a backslash carries on": run("token=$AAAAAAA \\\n"),
  "assignments, again and again": run("token=hunter2hunter2 "),
  "keys, again and again": run(`sk-ant-${"FAKE".repeat(8)} `),
  "random words, again and again": Array.from({ length: Math.ceil(SIZE / 41) }, (_, i) => random(40 + (i % 2))).join(" "),
  "random words beside assignments": Array.from({ length: Math.ceil(SIZE / 80) }, (_, i) => `token=${random(30)}x ${random(40 + (i % 2))}`).join("\n"),
  "one random word": random(SIZE),
  // Runs of one character, and of two, that a rule might try again from each.
  ...Object.fromEntries([" ", "\t", "\n", "\r", "=", "/", "_", "-", ".", "'", '"', "`", "(", ")", "[", "$", "a", "0", "A", "é", "​"].map((ch) => [`a run of ${JSON.stringify(ch)}`, run(ch, "x", "x")])),
  ...Object.fromEntries(["token", "token ", "token=", "token:", "token = ", "token\n", "tokeN-", "token_", "api_", "access-", "-----BEGIN ", "-----BEGIN A ", "sk-", "eyJ", "${", "{{ ", "()", "(()", "a?.", "${A}", "token=${A}\n", "token=$A ", "a1B2", "0f", "Aa0+", "password='"].map((unit) => [`${JSON.stringify(unit)}, again and again`, run(unit)])),
};

/** The same for as long as a text may be, and past it: the rules that cost the most, and where the cut is looked for. */
const whole = (unit: string, more = 0): string => unit.repeat(Math.ceil(SCAN_LIMIT / unit.length)).slice(0, SCAN_LIMIT - 1) + (more ? `\n${unit.repeat(more)}` : "");
export const LONGEST: Record<string, string> = {
  "4 Mi: references before a quote never closed": whole('token=$AAAAAAA \\"'),
  "4 Mi: references and brackets": whole("token=a.getB({ "),
  "4 Mi: references and quotes": whole("token=process.env.A ? 'x' + "),
  "4 Mi: assignments": whole("token=hunter2hunter2 "),
  "past it: names without their values": whole("token:\n", 9),
  "past it: lines that a backslash carries on": whole("a \\\n", 9),
  "past it: one name, and spaces": `${"a\n".repeat(9)}token${whole(" ", 9)}`,
};

if (import.meta.main) {
  for (const [name, text] of [...Object.entries(WORST), ...Object.entries(LONGEST)]) {
    const started = process.cpuUsage();
    findSecrets(text);
    redact(text, ["FAKE-known-value"]);
    const spent = process.cpuUsage(started);
    console.log(JSON.stringify({ name, ms: Math.round((spent.user + spent.system) / 1000) }));
  }
}
