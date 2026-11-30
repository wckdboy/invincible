import { expect, test } from "bun:test";
import { join } from "node:path";
import { spawned } from "../../../bench/spawned.ts";
import { findSecrets, redact, type SecretFinding } from "../src/index.ts";
import * as before from "./secret-scan-oracle.ts";

/*
 * What ordinary tools print between fields (a NUL, the separators of U+001C–U+001F, a form feed), around words (a terminal's
 * escapes, a progress bar's returns, an overstrike's backspaces) is in no key: nothing is found in their output for it that
 * the scan which reads text as it is written alone doesn't find (secret-scan-oracle.ts). Over this repository's own log, tree
 * and files, so the output is real; what a Linux machine says of a process is made here, the same on every machine.
 */

const ROOT = join(import.meta.dir, "../../..");
const git = async (...args: string[]): Promise<string> => {
  const out = await spawned(["git", "-C", ROOT, ...args]);
  expect([args[0], out.exitCode]).toEqual([args[0], 0]);
  return out.stdout.toString();
};
const same = (name: string, out: string): void => {
  expect([name, out.length > 500]).toEqual([name, true]);
  const spans = (found: readonly SecretFinding[]) => found.map((f) => `${f.kind} at ${f.index}: ${JSON.stringify(out.slice(f.index, f.index + f.length))}`);
  const [got, old] = [spans(findSecrets(out)), spans(before.findSecrets(out))];
  expect([name, got.length, got.filter((one) => !old.includes(one)).slice(0, 2), old.filter((one) => !got.includes(one)).slice(0, 2)]).toEqual([name, old.length, [], []]);
  expect([name, redact(out) === before.redact(out)]).toEqual([name, true]);
};
const hex = (code: number): string => code.toString(16).padStart(2, "0");
const ENVIRON = [
  "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/agent", "LANG=C.UTF-8", "SHELL=/bin/bash", "PWD=/work/repo", "NODE_VERSION=24.1.0", "npm_config_user_agent=npm/11.3.0 node/v24.1.0 linux x64",
  "BUN_INSTALL_CACHE_DIR=/work/.cache/bun", "XDG_RUNTIME_DIR=/run/user/1000", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus", `GIT_COMMIT=${"0f6a77a3c9".repeat(4)}`, `INVOCATION_ID=${"0F6A77A3C9E1B2D4".repeat(2)}`, "JOURNAL_STREAM=8:31415",
  "HOSTNAME=Build7XQ", "npm_package_resolved=https://registry.example.test/CoreScan-7.2.tgz", "EDITOR=vi", "COLORTERM=truecolor", "TERM=xterm-256color", "VIRTUAL_ENV=/work/Venv311",
];
const CMDLINE = ["/usr/bin/node", "--require", "/work/repo/.pnp.cjs", "/work/repo/node_modules/.bin/vitest", "run", "packages/CoreScan/test/SecretScan2.test.ts", "--reporter=verbose", "--pool=forks", "--Config7=Release"];

test("fields set apart by a control, whichever: git's log, as a format puts it between", async () => {
  for (const code of Array.from({ length: 0xa0 }, (_, i) => i)) {
    const char = String.fromCharCode(code);
    if (!/\p{Cc}/u.test(char)) continue;
    // (The C1 controls, two bytes each, are put where the NUL was.)
    const out = await (code < 0x80 ? log(hex(code)) : log("00").then((text) => text.replaceAll("\u0000", char)));
    same(`git log, U+${hex(code)}`, out);
  }
}, 120_000);
const logs = new Map<string, Promise<string>>();
const log = (code: string): Promise<string> => logs.get(code) ?? logs.set(code, git("log", "-n", "400", `--format=%H%x${code}%an%x${code}%s%x${code}%T`)).get(code)!;

test("what git ends with a NUL: its tree, its index, its changes", async () => {
  same("git ls-tree -z", await git("ls-tree", "-r", "-z", "HEAD"));
  same("git ls-files -z", await git("ls-files", "-s", "-z"));
  same("git log --raw -z", await git("log", "-n", "40", "--raw", "--no-abbrev", "-z"));
});

test("what Linux says of a process: its command line and its environment, each ended by a NUL", () => {
  same("cmdline", `${CMDLINE.join("\u0000")}\u0000`.repeat(4));
  same("environ", `${ENVIRON.join("\u0000")}\u0000`);
});

test("a terminal's colours and links, a progress bar's returns, an overstrike's backspaces, a prompt's marks", async () => {
  const files = (await git("ls-files")).trim().split("\n").slice(0, 600);
  const name = (file: string): string => file.split("/").at(-1)!;
  same("git diff --color", await git("log", "-n", "20", "-p", "--color=always", "--word-diff=color", "--", "packages/core/src", "docs"));
  same("git grep --color", await git("grep", "--color=always", "-n", "sha256", "--", "packages"));
  same("ls --color", files.map((f) => `\u001b[0m\u001b[01;34m${name(f)}\u001b[0m`).join("  "));
  same("ls --hyperlink", files.map((f) => `\u001b]8;;file://host.example.test/work/${f}\u0007${name(f)}\u001b]8;;\u0007`).join("\n"));
  same("a link ended by ESC", files.map((f) => `\u001b]8;;file://host.example.test/work/${f}\u001b\\${f}\u001b]8;;\u001b\\`).join("\n"));
  same("rg --color", files.map((f, i) => `\u001b[0m\u001b[35m${f}\u001b[0m:\u001b[0m\u001b[32m${i}\u001b[0m:const \u001b[0m\u001b[1m\u001b[31mHashOfFile${i}\u001b[0mNameB64x9 = 1`).join("\n"));
  same("a progress bar", Array.from({ length: 200 }, (_, i) => `\r\u001b[KDownloading Bun-Linux-X64-Baseline-Profile${i} [${"=".repeat(i % 40)}] ${i}%`).join(""));
  same("a progress bar, saved and put back", files.map((f, i) => `\u001b7${f}\u001b8\u001b=Step${i}OfTheBuild\u001b>`).join(""));
  same("a bar that backs up", Array.from({ length: 200 }, (_, i) => `${"\b".repeat(4)}${String(i).padStart(3)}%`).join(""));
  same("man, overstruck", files.slice(0, 200).map((f) => [...f].map((c) => `${c}\b${c}`).join("")).join("\n"));
  same("man, underlined", files.slice(0, 200).map((f) => [...f].map((c) => `_\b${c}`).join("")).join("\n"));
  same("a prompt's marks", files.slice(0, 200).map((f) => `\u0001\u001b[32m\u0002${f}\u0001\u001b[0m\u0002$ `).join("\n"));
  same("a window's title", files.map((f) => `\u001b]0;agent@Build7XQ: /work/${f}\u0007${name(f)}`).join("\n"));
  same("UTF-16 read as bytes", Buffer.from(files.join("\r\n"), "utf16le").toString("latin1"));
  same("a file with a mark of its byte order", `\ufeff${files.join("\r\n")}`);
  same("JSON, a record apart from the next", files.map((f, i) => `\u001e${JSON.stringify({ f, i })}\n`).join(""));
  same("pages", files.map((f, i) => (i % 40 ? f : `${f}\f`)).join(""));
});
