import { expect, test } from "bun:test";
import { findSecrets, redact, type SecretFinding } from "../src/index.ts";
import * as before from "./secret-scan-oracle.ts";

/*
 * What ordinary tools print between fields (a NUL, the separators of U+001C–U+001F, a form feed), around words (a terminal's
 * escapes, a progress bar's returns, an overstrike's backspaces) is in no key: nothing is found in their output for it that
 * the scan which reads text as it is written alone doesn't find (secret-scan-oracle.ts). The records are made here, as the
 * tools write them: hashes, names, sentences and paths, the same on every machine, whatever this repository holds. (In its own
 * log, `--format=%H%x00%an%x00%s` had 116 findings where that scan has none.)
 */

/** The same each time: a hash of hex, of a number. */
const sha = (n: number): string => new Bun.CryptoHasher("sha1").update(`record ${n}`).digest("hex");
const pick = <T>(from: readonly T[], n: number): T => from[(n * 7919 + (n >> 3)) % from.length]!;
const NAMES = ["Ada Example", "Noor van Dijk", "build-bot[bot]", "R. O'Neil", "研究員", "J2Smith", "Zoë K"] as const;
const SENTENCES = [
  "A task's thread says who gave it", "Fix parser for RFC9110 ranges (#482)", "Bump CoreScan to 7.2.1", "apps/web: the Inbox counts each ask once", "Merge branch 'feature/OAuth2-PKCE'", "Revert \"Use HTTP2 for SyncV3\"",
  "docs: SHA256SUMS and how they're made", "X509Cert reads PEM and DER", "v1.4.2", "Use Base64Url in JwtHeader2Parser", "The K8sPod's UID is kept", "Rename getTokenV2ForUser to tokenOf", "i18n: PtBR, ZhHant",
] as const;
const FOLDERS = ["packages/core/src", "packages/CoreScan/test", "apps/web/src/views", "apps/apple/Invincible/Core", "apps/android/app/src/main/kotlin/sh/Bot2", "docs", "bench/Fixtures3", ".github/workflows"] as const;
const FILES = ["SecretScan2.test.ts", "plain.ts", "NodeSessionV2Test.kt", "AppIcon60x60@2x.png", "core-vectors.json", "README.md", "OAuth2Client", "Base64Url", "LICENSE", "index.html", "X509CertParser", "mcp-remote.ts", "Makefile"] as const;
const COMMITS = Array.from({ length: 400 }, (_, i) => ({ hash: sha(i), tree: sha(i + 10_000), name: pick(NAMES, i), says: `${pick(SENTENCES, i)}${i % 5 ? "" : ` ${i}`}` }));
const PATHS = Array.from({ length: 600 }, (_, i) => `${pick(FOLDERS, i)}/${i % 3 ? "" : `Part${i}/`}${pick(FILES, i * 3 + (i >> 4))}`);
const fileOf = (path: string): string => path.split("/").at(-1)!;

const same = (name: string, out: string): void => {
  const spans = (found: readonly SecretFinding[]) => found.map((f) => `${f.kind} at ${f.index}: ${JSON.stringify(out.slice(f.index, f.index + f.length))}`);
  const [got, old] = [spans(findSecrets(out)), spans(before.findSecrets(out))];
  expect([name, got.length, got.filter((one) => !old.includes(one)).slice(0, 2), old.filter((one) => !got.includes(one)).slice(0, 2)]).toEqual([name, old.length, [], []]);
  expect([name, redact(out) === before.redact(out)]).toEqual([name, true]);
};

test("fields set apart by a control, whichever: a log, as a format puts it between", () => {
  for (let code = 0; code < 0xa0; code++) {
    const char = String.fromCharCode(code);
    if (/\p{Cc}/u.test(char)) same(`a log, U+${code.toString(16)}`, COMMITS.map((c) => `${[c.hash, c.name, c.says, c.tree].join(char)}\n`).join(""));
  }
});

test("what git ends with a NUL: a tree, an index, changes", () => {
  same("git ls-tree -z", PATHS.map((path, i) => `100644 blob ${sha(i)}\t${path}\u0000`).join(""));
  same("git ls-files -s -z", PATHS.map((path, i) => `100755 ${sha(i)} 0\t${path}\u0000`).join(""));
  same("git log --raw -z", COMMITS.slice(0, 60).map((c, i) => `commit ${c.hash}\nAuthor: ${c.name} <ada@example.test>\n\n    ${c.says}\n\n:100644 100644 ${sha(i)} ${sha(i + 1)} M\u0000${PATHS[i]}\u0000:100644 000000 ${sha(i + 2)} ${"0".repeat(40)} D\u0000${PATHS[i + 9]}\u0000\u0000`).join(""));
  same("git status -z", PATHS.map((path, i) => `${pick([" M", "??", "R "], i)} ${path}\u0000`).join(""));
  same("find -print0", PATHS.map((path) => `./${path}\u0000`).join(""));
});

test("what Linux says of a process: its command line and its environment, each ended by a NUL", () => {
  const environ = [
    "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/agent", "LANG=C.UTF-8", "SHELL=/bin/bash", "PWD=/work/repo", "NODE_VERSION=24.1.0", "npm_config_user_agent=npm/11.3.0 node/v24.1.0 linux x64",
    "BUN_INSTALL_CACHE_DIR=/work/.cache/bun", "XDG_RUNTIME_DIR=/run/user/1000", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus", `GIT_COMMIT=${"0f6a77a3c9".repeat(4)}`, `INVOCATION_ID=${"0F6A77A3C9E1B2D4".repeat(2)}`, "JOURNAL_STREAM=8:31415",
    "HOSTNAME=Build7XQ", "npm_package_resolved=https://registry.example.test/CoreScan-7.2.tgz", "EDITOR=vi", "COLORTERM=truecolor", "TERM=xterm-256color", "VIRTUAL_ENV=/work/Venv311",
  ];
  const cmdline = ["/usr/bin/node", "--require", "/work/repo/.pnp.cjs", "/work/repo/node_modules/.bin/vitest", "run", "packages/CoreScan/test/SecretScan2.test.ts", "--reporter=verbose", "--pool=forks", "--Config7=Release"];
  same("cmdline", `${cmdline.join("\u0000")}\u0000`.repeat(4));
  same("environ", `${environ.join("\u0000")}\u0000`);
});

test("a terminal's colours and links, a progress bar's returns, an overstrike's backspaces, a prompt's marks", () => {
  const some = PATHS.slice(0, 300);
  same("git log -p --color", COMMITS.map((c, i) => `\u001b[33mcommit ${c.hash}\u001b[m\n\u001b[1mdiff --git a/${PATHS[i]} b/${PATHS[i]}\u001b[m\n\u001b[36m@@ -${i},7 +${i},7 @@\u001b[m\n\u001b[31m-const ${fileOf(PATHS[i]!).replace(/\W/g, "")} = \u001b[m\u001b[31m"${c.tree}"\u001b[m;\n\u001b[32m+\u001b[m\u001b[32mconst HashOfFile${i}NameB64x9 = 1;\u001b[m\n`).join(""));
  same("git grep --color", PATHS.map((path, i) => `\u001b[35m${path}\u001b[m\u001b[36m:\u001b[m\u001b[32m${i}\u001b[m\u001b[36m:\u001b[mconst \u001b[1;31msha256\u001b[mOf${fileOf(path).replace(/\W/g, "")} = 1\n`).join(""));
  same("ls --color", PATHS.map((path) => `\u001b[0m\u001b[01;34m${fileOf(path)}\u001b[0m`).join("  "));
  same("ls --hyperlink", PATHS.map((path) => `\u001b]8;;file://host.example.test/work/${path}\u0007${fileOf(path)}\u001b]8;;\u0007`).join("\n"));
  same("a link ended by ESC", PATHS.map((path) => `\u001b]8;;file://host.example.test/work/${path}\u001b\\${path}\u001b]8;;\u001b\\`).join("\n"));
  same("rg --color", PATHS.map((path, i) => `\u001b[0m\u001b[35m${path}\u001b[0m:\u001b[0m\u001b[32m${i}\u001b[0m:const \u001b[0m\u001b[1m\u001b[31mHashOfFile${i}\u001b[0mNameB64x9 = 1`).join("\n"));
  same("a progress bar", Array.from({ length: 200 }, (_, i) => `\r\u001b[KDownloading Bun-Linux-X64-Baseline-Profile${i} [${"=".repeat(i % 40)}] ${i}%`).join(""));
  same("a progress bar, saved and put back", PATHS.map((path, i) => `\u001b7${path}\u001b8\u001b=Step${i}OfTheBuild\u001b>`).join(""));
  same("a bar that backs up", Array.from({ length: 200 }, (_, i) => `${"\b".repeat(4)}${String(i).padStart(3)}%`).join(""));
  same("man, overstruck", some.map((path) => [...path].map((c) => `${c}\b${c}`).join("")).join("\n"));
  same("man, underlined", some.map((path) => [...path].map((c) => `_\b${c}`).join("")).join("\n"));
  same("a prompt's marks", some.map((path) => `\u0001\u001b[32m\u0002${path}\u0001\u001b[0m\u0002$ `).join("\n"));
  same("a window's title", PATHS.map((path) => `\u001b]0;agent@Build7XQ: /work/${path}\u0007${fileOf(path)}`).join("\n"));
  same("UTF-16 read as bytes", Buffer.from(PATHS.join("\r\n"), "utf16le").toString("latin1"));
  same("a file with a mark of its byte order", `\ufeff${PATHS.join("\r\n")}`);
  same("JSON, a record apart from the next", PATHS.map((path, i) => `\u001e${JSON.stringify({ path, i })}\n`).join(""));
  same("pages", PATHS.map((path, i) => (i % 40 ? path : `${path}\f`)).join(""));
});
