/**
 * The gate before invincible.sh goes out, run on the built site (dist/, from `astro build`). Fails (non-zero) if it
 * would:
 *  - run an inline script, or use an inline style or handler, that the CSP forbids, or load anything from elsewhere;
 *  - link to a page or file that does not exist;
 *  - say something private: a tailnet's name or address, a private address, an email address, a path on the machine
 *    that built it (the owner's own list is the forge's secret sweep, in CI);
 *  - hand `curl … | bash` anything but the notice that the installer is retired (src/install-retired.sh), or a notice
 *    that does more than say so and exit 1;
 *  - leave out a page the apps' store listings link to (/privacy, /support);
 *  - serve feeds other than the ones committed, or an orb that could run or fetch anything;
 *  - draw an image without its width and height, so the page would move when it arrives;
 *  - weigh more than its budget: what a first visit fetches, as brotli (BUDGET).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../dist");
/** Paths the Worker answers (src/worker.ts), which no file in dist/ stands for. */
const WORKER_ROUTES = new Set(["/install"]);
/** What a first visit to the home page may fetch, as brotli (a font and an image as they are). Measured at 46 KB on 26
 * November 2026, with a budget of 64 KB; a page that grows past this says so here, on purpose, in its own change. It did
 * on 13 December 2026: the glass I-beam became the first screen's centrepiece, the largest file of it a screen of 2x or
 * 3x fetches 32 KB as AVIF, and the bar's I 3.3 KB. With them a first visit measured 79.8 KB (44.5 KB without), so the
 * budget is 96 KB. */
const BUDGET = 96 * 1024;

if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
  console.error("site check: no dist/ to check: run `astro build` first");
  process.exit(1);
}

const files = (function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
})(root);

const problems: string[] = [];
const PRIVATE = [
  [/\btail[0-9a-f]{4,}\b/i, "a tailnet's name"],
  [/\.ts\.net\b/i, "a tailnet's DNS name"],
  [/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/, "a tailnet address"],
  [/\b(10|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(\.\d{1,3})?\b/, "a private address"],
  [/[A-Za-z0-9._%+-]+@(?!\d+x\.)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "an email address"],
  [/(\/Users\/|\/home\/)[A-Za-z0-9._-]+\//, "a path on the machine that built it"],
] as const;

for (const file of files) {
  const rel = relative(root, file).replaceAll("\\", "/");
  if (!/\.(html|css|js|txt|svg|sh|xml|json)$/.test(file) && !rel.endsWith("_headers")) continue;
  const text = readFileSync(file, "utf8");
  for (const [pattern, what] of PRIVATE) if (pattern.test(text)) problems.push(`${rel}: contains ${what} (${text.match(pattern)![0]})`);
  if (rel.startsWith("orbs/") && /<script|<foreignObject|\bhref=|url\((?!#)|@import/i.test(text)) problems.push(`${rel}: an orb may draw and nothing else (no script, no link, nothing fetched)`);
  if (!file.endsWith(".html")) continue;
  for (const [tag, attrs] of text.matchAll(/<script\b([^>]*)>/gi)) {
    const src = /\ssrc="([^"]*)"/i.exec(attrs!)?.[1];
    if (!src) problems.push(`${rel}: an inline <script> is not allowed (CSP: script-src 'self')`);
    else if (!src.startsWith("/")) problems.push(`${rel}: a script from elsewhere (${src}) is not allowed: ${tag}`);
  }
  if (/<style\b/i.test(text)) problems.push(`${rel}: an inline <style> is blocked by the CSP`);
  if (/\sstyle=/i.test(text)) problems.push(`${rel}: inline style attributes are blocked by the CSP`);
  if (/\son[a-z]+=/i.test(text)) problems.push(`${rel}: inline event handlers are not allowed`);
  if (/\s(?:src|srcset)="data:/i.test(text)) problems.push(`${rel}: a data: image is blocked by the CSP (img-src 'self')`);
  for (const [, link] of text.matchAll(/<link\b[^>]*\shref="(https?:)?\/\/(?!invincible\.sh\/)[^"]*"[^>]*>/gi)) problems.push(`${rel}: a stylesheet, font or icon from elsewhere (${link})`);
  for (const [img] of text.matchAll(/<img\b[^>]*>/gi)) {
    if (!/\swidth="\d+"/.test(img!) || !/\sheight="\d+"/.test(img!)) problems.push(`${rel}: an image without its width and height moves the page when it arrives: ${img}`);
  }
  // Every address a page names, every candidate of a srcset included.
  const named = [...text.matchAll(/\s(?:href|src)="(\/[^"#?\s]*)/g)].map((m) => m[1]!);
  for (const [, set] of text.matchAll(/\ssrcset="([^"]*)"/g)) named.push(...set!.split(",").map((c) => c.trim().split(/\s+/)[0]!).filter((u) => u.startsWith("/")));
  for (const href of named) {
    if (WORKER_ROUTES.has(href)) continue;
    const target = join(root, href);
    const candidates = [target, join(target, "index.html"), `${target}.html`];
    if (!candidates.some((c) => statSync(c, { throwIfNoEntry: false })?.isFile())) problems.push(`${rel}: broken link ${href}`);
  }
}

// What `curl -fsSL https://invincible.sh | bash` runs: the notice that the installer is retired, exactly as
// src/install-retired.sh has it, and nothing but its words to stderr and `exit 1`: it fetches, runs and writes nothing.
const served = statSync(join(root, "install.sh"), { throwIfNoEntry: false }) ? readFileSync(join(root, "install.sh")) : null;
const notice = readFileSync(resolve(here, "../src/install-retired.sh"));
if (!served) problems.push("install.sh: missing (src/pages/install.sh.ts)");
else if (!served.equals(notice)) problems.push("install.sh: differs from src/install-retired.sh");
const said = notice.toString("utf8").split("\n").filter((line) => line.trim() !== "" && !line.startsWith("#"));
for (const line of said) if (!/^echo "[^"$`\\]*" >&2$/.test(line) && line !== "exit 1") problems.push(`install-retired.sh: does more than say so and exit 1: ${line}`);
if (said.at(-1) !== "exit 1") problems.push("install-retired.sh: doesn't end in `exit 1`");
const home = readFileSync(join(root, "index.html"), "utf8");

// The pages the apps' store listings link to: the privacy policy and where to get help.
for (const page of ["privacy/index.html", "support/index.html", "404.html"]) {
  if (!statSync(join(root, page), { throwIfNoEntry: false })?.isFile()) problems.push(`${page}: missing`);
}

// The apps' feeds, served as committed: the Mac app and the Android app read them for updates.
for (const feed of ["mac/appcast.xml", "android/latest.json"]) {
  const built = statSync(join(root, feed), { throwIfNoEntry: false }) ? readFileSync(join(root, feed)) : null;
  if (!built || !built.equals(readFileSync(resolve(here, "../public", feed)))) problems.push(`${feed}: not served as public/${feed} has it`);
}
const headers = readFileSync(join(root, "_headers"), "utf8");
if (!/^\/\*\n(?:[ \t]+.*\n)*?[ \t]+Content-Security-Policy: default-src 'none';/m.test(headers)) problems.push("_headers: the site's Content-Security-Policy is missing");

// Its weight: what a first visit fetches. The page has one theme (graphite), so one count: the page, its stylesheet, font
// and script, every orb, and of each picture the largest file its AVIF source offers (the most a screen of 3x fetches),
// or its <img> where it offers no AVIF.
const referenced = (pattern: RegExp) => [...home.matchAll(pattern)].map((m) => m[1]!);
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const shared = [...referenced(/<link\b[^>]*\brel="(?:stylesheet|preload)"[^>]*\bhref="(\/[^"]+)"/g), ...referenced(/<script\b[^>]*\bsrc="(\/[^"]+)"/g)];
const orbs = referenced(/<img\b[^>]*\bsrc="(\/orbs\/[^"]+)"/g);
if (orbs.length === 0) problems.push("index.html: no orbs");
const weigh = (path: string) => {
  const bytes = readFileSync(path === "/" ? join(root, "index.html") : join(root, path));
  return /\.(woff2|png|avif|webp)$/.test(path) ? bytes.length : brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
};
const pictured: string[] = [];
for (const [, inner] of home.matchAll(/<picture\b[^>]*>([\s\S]*?)<\/picture>/g)) {
  const avif = [...inner!.matchAll(/<source\b[^>]*>/g)].map(([tag]) => tag!).find((tag) => attr(tag, "type") === "image/avif");
  const files = avif ? attr(avif, "srcset")!.split(",").map((c) => c.trim().split(/\s+/)[0]!) : [attr(/<img\b[^>]*>/.exec(inner!)?.[0] ?? "", "src") ?? ""];
  const heaviest = files.filter((f) => f.startsWith("/")).sort((a, b) => weigh(b) - weigh(a))[0];
  if (heaviest) pictured.push(heaviest);
}
const visit = ["/", ...new Set([...shared, ...orbs, ...pictured])];
const total = visit.reduce((sum, path) => sum + weigh(path), 0);
const weights = [`${(total / 1024).toFixed(1)} KB in ${visit.length} files`];
if (total > BUDGET) problems.push(`index.html: a first visit is ${(total / 1024).toFixed(1)} KB as brotli, over its budget of ${BUDGET / 1024} KB (${visit.map((p) => `${p} ${(weigh(p) / 1024).toFixed(1)}`).join(", ")})`);

if (problems.length) {
  console.error(`site check failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`site check passed (${files.length} files; /install.sh is the retired installer's notice, ${said.length - 1} lines said and exit 1; a first visit: ${weights.join(", ")} as brotli)`);
