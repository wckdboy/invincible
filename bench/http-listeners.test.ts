import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * No listener of the product's answers Bun's development error page (the final review of A2A's server, M3, 30 November
 * 2026: the lines of source around a failure and the paths of the files, to anyone who can connect). Bun.serve answers it
 * unless it is told `development: false` and given an `error` of its own, so one place of the product's code calls it,
 * http-listener.ts, with both (http-listener.test.ts holds what it answers), and every HTTP listener is served through it.
 * A listener of another kind is below, with why it may be; a new one needs its own line here, and a reason a reviewer
 * accepts.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SERVES = "packages/node/src/http-listener.ts";
/** The product's other listeners, by path: what each is, and why it needs none of it. */
const OTHERS: Record<string, string> = {
  "packages/sandbox/src/mcp-server.ts": "the packages' proxy, a Unix socket's: node:net, which answers a fixed 403 of its own with no words, or nothing",
  "packages/sandbox/src/registry-proxy.ts": "the install cache's proxy, a Unix socket's: node:net, which answers a fixed 403 of its own with no words",
};
/** What isn't the product: no one but whoever runs it is served by it. */
const NOT_THE_PRODUCT = /^(?:bench|scripts|apps\/(?:site|web\/measure|apple\/scripts|android)|packages\/[^/]+\/test)\/|\.test\.[cm]?[jt]sx?$/;

const CODE = /\.(?:[cm]?[jt]sx?)$/;
/** A listener made, as code makes one; a type that names Bun.serve makes none, nor does a line of a comment. */
const LISTENS = /(?<!typeof )\bBun\s*(?:\.\s*|\[\s*["'`])(?:serve|listen)\b|(?<!typeof )\bBun\s*\[(?!\s*["'`])|=\s*Bun\s*[;,)]|from\s+["'`]bun["'`]|import\(\s*["'`]bun["'`]|\bcreate(?:Secure)?Server\s*\(|\bnew\s+(?:\w+\.)?Server\s*\(/;
const listens = (text: string): string[] => text.split("\n").filter((line) => LISTENS.test(line) && !/^\s*(?:\/\/|\/?\*)/.test(line));

/** The product's code files: what git has here, in a checkout, or every one of a tree with no git (a deployed one's). */
async function productFiles(): Promise<string[]> {
  let files: string[] | null = null;
  try {
    const listed = Bun.spawn(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const text = await new Response(listed.stdout).text();
    if ((await listed.exited) === 0) files = text.split("\0");
  } catch {
    // (No git here at all.)
  }
  if (!files) {
    files = [];
    for await (const path of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true })) files.push(path);
  }
  return files.filter((path) => CODE.test(path) && !/(?:^|\/)node_modules\//.test(path) && !NOT_THE_PRODUCT.test(path));
}

test("every listener of the product's is http-listener.ts's, or one named here with why", async () => {
  const files = await productFiles();
  expect(files.length).toBeGreaterThan(300);
  const found: string[] = [];
  for (const path of files) {
    if (path === SERVES || path in OTHERS) continue;
    let text: string;
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    for (const line of listens(text)) found.push(`${path}: ${line.trim().slice(0, 120)}`);
  }
  expect(found).toEqual([]);
});

test("the one that serves calls Bun.serve once, told it isn't in development, that its port is its own, and what it answers where it failed", () => {
  const text = readFileSync(join(root, SERVES), "utf8");
  expect(listens(text)).toHaveLength(1);
  const call = text.slice(text.indexOf("Bun.serve({"));
  expect(call).toMatch(/^ {4}\.\.\.\(listener [^\n]*\n {4}development: false,$/m);
  expect(call).toMatch(/^ {4}reusePort: false,$/m);
  expect(call).toMatch(/^ {4}error\(error\) \{$/m);
});

test("each other is still there and still listens", () => {
  for (const path of Object.keys(OTHERS)) expect([path, listens(readFileSync(join(root, path), "utf8")).length]).toEqual([path, 1]);
});

test("what listens is found however it is written, and nothing else is", () => {
  for (const line of [
    "const server = Bun.serve({ port: 0, fetch });",
    "  (unix) => Bun.serve({ unix }),",
    "const serve = Bun.serve;",
    'Bun["serve"]({ fetch });',
    "Bun[how]({ fetch });",
    "Bun .serve({ fetch });",
    "const { serve } = Bun;",
    'import { serve } from "bun";',
    'const { serve } = await import("bun");',
    "Bun.listen({ hostname, port, socket });",
    "const server = createServer((client) => {});",
    "createSecureServer({ key }, on);",
    "http2.createSecureServer({ key }, on);",
    "const server = new Server((client) => {});",
    "const server = new net.Server();",
  ]) expect([line, listens(line).length]).toEqual([line, 1]);
  for (const line of ["export type HttpServer = ReturnType<typeof Bun.serve>;", " * Bun.serve decodes none", "// (Bun.serve's own)", "const left = await Bun.file(path).text();", "new McpServer({ name });", "Bun.spawn([argv])", "await Bun.udpSocket({ hostname, port });"]) {
    expect([line, listens(line).length]).toEqual([line, 0]);
  }
});
