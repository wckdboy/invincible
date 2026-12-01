#!/usr/bin/env bun
import { spawned } from "../../../bench/spawned.ts";
/*
 * What does opening the PWA cost? One measurement, the same for any checkout, so a change to the
 * app is shown with its number before and after.
 *
 *   bun apps/web/measure/first-load.ts                     this checkout
 *   bun apps/web/measure/first-load.ts --repo <checkout>   another one, measured the same way
 *     --runs 9      loads per page, profile and kind (the median is reported, with the fastest and slowest);
 *                   0 measures nothing and only takes the screenshots
 *     --json <file> everything measured, as JSON
 *     --moves 5     also times moving between places in the app already open, as a person does (a look at the page,
 *                   a press, the tap; each place twice, so a revisit shows), this many times over on each profile;
 *                   with --runs 0, only that
 *     --shots <dir> also screenshots, 390 and 1280 px, light and dark: the agents (as a board, as a list),
 *                   the primary's timeline (and a message of yours that
 *                   carried files, and the message box with two waiting to go), an agent's
 *                   with a task running, one whose task kept its changes, one whose task failed, a room's work, a
 *                   agent's Workspace with its desktop, a task's own thread (at work, verified, failed), a task
 *                   given to the agents (where the app can), every
 *                   place the app has (its lib/nav.ts), each as far down as it goes too ("-full"), the sheets and
 *                   forms its places open, and the gallery of its components (apps/web/design/gallery.ts, where the
 *                   checkout has one). The same addresses on any checkout, so an older app is shown at the same places
 *                   (a mode it doesn't have is said, and not shot). A screenshot that doesn't come in 30 s is asked
 *                   for once more, and one that doesn't come again is said and not taken (screenshot.ts), and counted
 *                   at the end.
 *     --widths 390,1280,1600  the screenshots' widths instead (under 640 is a phone held upright)
 *     --gallery <dir> only the gallery's screenshots: no node is started
 *     --shifts      also what moves on screen once it is there: each place (and the primary's, an agent's and a room's
 *                   timeline) opened as a returning visit opens it, on each profile (both, and a tablet's and a phone's
 *                   under a notch: below), watched from its first frame
 *                   until 3 s after it is usable; every layout shift is summed (the place's
 *                   cumulative layout shift), with what moved. --shift-runs n opens each that many times (default 3);
 *                   --shift-profiles a,b watches on those profiles alone (laptop, phone, tablet, notched; default all).
 *     --places a,b  only these places (their names as the report gives them: overview, agent, sheet-add-key…), for
 *                   --shots and --shifts
 *     --hold <path>=<ms>  every request to that path (as /api/away) held that long before it goes, by the page or its
 *                   service worker: what comes late, as on a Mac under load, comes late every time (a shift that only a
 *                   slow answer shows, shown on purpose)
 *     --rest        only what Chat and the agents cost at rest, and what they and a task's thread ask the node for
 *                   (below): no page loads are measured
 *     --desktop-frames <file>  Rio's desktop live: a recording of a desktop's stream (core's desktop-frames.ts) replayed
 *                   as its VM's encoder while it is watched, beside a stand-in for deskd's sessions (your take-over);
 *                   --shots then also shoots it live, and taken over. Without it, as on a checkout that has no
 *                   stream, it is a picture every two seconds.
 *
 * It starts a throwaway node on loopback (a temp home, the file keystore, a stand-in Docker and
 * stand-in models: nothing leaves this machine, and ~/.invincible is never touched), fills it with a
 * few agents (one with a desktop in its VM), a room, tasks (running, waiting, verified with kept
 * changes, failed) and evals, a kept chat, a run in hand and one thing that needs you, pairs a
 * headless Chrome with it through the real pairing page, and then opens pages the way a browser does:
 *
 *   cold   nothing cached and no service worker: the first visit after pairing
 *   warm   the service worker holds the shell: every visit after that
 *
 * on two profiles: "laptop" (1280×800, this machine as it is) and "phone" (390×844, the processor
 * slowed 4×, 9 Mbit/s down, 1.5 up and 60 ms a request: an emulation, not a phone). What moves (--shifts) is also
 * watched on two more: "tablet" (820×1180, an iPad held upright, by touch: the list beside the chat) and "notched" (the
 * phone with a 47 px top inset and a 34 px bottom one, as an iPhone's home-screen app draws under).
 *
 * What it reports, per page:
 *   paint    first contentful paint (the browser's own mark; the boot emblem, before any script)
 *   shell    the app's shell is in the page (the device key is read and the node has answered)
 *   usable   the page's own content has replaced every loading placeholder, and a frame was drawn
 *   blocked  time the main thread was held past 50 ms at a stretch, up to "usable"
 *   nodes    elements in the page at "usable"
 * and for the first visit: every request, with its bytes on the wire, each of the app's files as
 * the node sends it (raw, gzip, brotli), and where the main thread's time went (script, style,
 * layout, paint, parsing), from Chrome's own trace. For Chat and the agents it also says what the page
 * costs while nothing changes, over ten seconds: the page's main thread's time a second, and the processor time a
 * second of the page's whole renderer (its main thread, compositor, raster and workers) and of every process of the
 * browser (its GPU process drawing the frames among them); and, over a minute, every request each asks the node
 * for meanwhile, by path, as a task's thread at work and an ended one do too, each said to be on a timer where it
 * read what the live stream did not say moved (the rule the phones are held to, apps/android/scripts/perf.ts).
 *
 * Timings move with the machine's load: compare two checkouts measured one after the other, and
 * trust a difference only when the ranges don't overlap. Bytes, requests and nodes don't move.
 *
 * A known cause of stalled frames on the MacBook: an iOS simulator booting beside a run, on the GPU Chrome draws with,
 * came with a page never usable in 45 s and a screenshot that never came (28 November 2026; a wait then says so).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { offeredIn } from "../../../packages/node/test/offered.ts";
import { freePort } from "../../../packages/node/test/ports.ts";
import { keepGaveUp, type PageSaid } from "./gave-up.ts";
import { NoScreenshot, SCREENSHOT_MS, screenshot } from "./screenshot.ts";
import { primaryActionsShown } from "./accents.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const REPO = resolve(flag("repo") ?? join(dirname(fileURLToPath(import.meta.url)), "../../.."));
const RUNS = Math.max(0, Number(flag("runs") ?? 9));
const JSON_OUT = flag("json");
const SHOTS = flag("shots");
/** The widths the screenshots are taken at: a phone's (under 640, upright) and any wider screen's. */
const WIDTHS = (flag("widths") ?? "390,1280").split(",").map((width) => Math.round(Number(width))).filter((width) => width >= 320 && width <= 3840);
const GALLERY = flag("gallery");
const SHIFTS = process.argv.includes("--shifts");
const SHIFT_RUNS = Math.max(1, Number(flag("shift-runs") ?? 3));
const ONLY = flag("places")?.split(",").map((name) => name.trim());
/** --shift-profiles a,b: the profiles shifts are watched on (default every one). */
const SHIFT_PROFILES = flag("shift-profiles")?.split(",").map((name) => name.trim());
/** --hold <path>=<ms>: requests to a path held that long before they go (CDP's Fetch, on the page and its workers). */
const HOLD = ((given) => (given && /^\/\S+=\d+$/.test(given) ? { path: given.slice(0, given.lastIndexOf("=")), ms: Number(given.slice(given.lastIndexOf("=") + 1)) } : null))(flag("hold"));
if (flag("hold") && !HOLD) throw new Error("--hold: a path and how long, as /api/away=1500");
/** Whether a place named so is to be shot or watched (--places). */
const wanted = (name: string): boolean => !ONLY || ONLY.includes(name);
const MOVES = Math.max(0, Number(flag("moves") ?? 0));
/** Only the cost at rest (--rest): no loads. */
const REST = process.argv.includes("--rest");
/** A recording of a desktop's stream, replayed as Rio's (--desktop-frames). */
const DESKTOP_FRAMES = flag("desktop-frames");
/** Chrome, wherever this machine keeps it (CHROME names another). */
const CHROME =
  process.env.CHROME ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((name) => Bun.which(name) ?? "")].find((path) => path && existsSync(path)) ??
  "";
if (!existsSync(CHROME)) throw new Error(`No Chrome found. Set CHROME to a Chrome or Chromium binary.`);

// The node's key goes to a file in the temp home, never to the OS keychain.
process.env.INVINCIBLE_KEYSTORE = "file";
const tmp = mkdtempSync(join(tmpdir(), "invincible-web-measure-"));
/** A package's server's proxy sockets: short, as a unix socket's path is at most 100 bytes and a Mac's temp folder is long. */
const mcpRoot = mkdtempSync("/tmp/inv-mcp-");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** How long a call to Chrome goes unanswered before that is said (and again each time as long again). */
const STILL_WAITING_MS = 60_000;

// ---------- the browser, over the DevTools protocol (one connection, a session per target) ----------
interface CdpEvent {
  method: string;
  params: any;
  sessionId?: string;
}
class Chrome {
  private next = 0;
  private readonly waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private constructor(
    private readonly ws: WebSocket,
    private readonly proc: ReturnType<typeof Bun.spawn>,
    /** What it has said on stderr: its last few thousand characters, and how many it has said in all. */
    private readonly heard: { said: string; total: number },
  ) {
    ws.addEventListener("message", (message) => {
      const m = JSON.parse(String(message.data));
      if (m.id === undefined) {
        for (const listener of this.listeners) listener(m);
        return;
      }
      const asked = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error) asked?.reject(new Error(m.error.message));
      else asked?.resolve(m.result);
    });
  }
  static async launch(profile: string): Promise<Chrome> {
    const proc = Bun.spawn(
      [
        CHROME,
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        // Never the macOS keychain: Chrome's own storage key comes from a mock one.
        "--use-mock-keychain",
        "--password-store=basic",
        "--hide-scrollbars",
        "--mute-audio",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        // No name but this machine's resolves: the browser can reach nothing else.
        "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost",
        // Inside a container that can't make Chrome's sandbox (sovware.io's CI runner), on its word alone: it loads
        // nothing but this machine's own app (the line above).
        ...(process.env.INVINCIBLE_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    // What it says is kept only while it runs (its last few thousand characters), and read all along, so a full pipe
    // never stalls it: if it doesn't start, its last lines say why.
    const heard = { said: "", total: 0 };
    void (async () => {
      const text = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        const words = text.decode(chunk, { stream: true });
        heard.said = (heard.said + words).slice(-4000);
        heard.total += words.length;
      }
    })().catch(() => {});
    const ended = { code: null as number | null };
    void proc.exited.then((code) => (ended.code = code));
    // A cold machine's first start can be slow (a CI runner builds Chrome's font cache then): it is waited for while it
    // runs, up to a minute. One that exits fails at once, with what it said.
    const portFile = join(profile, "DevToolsActivePort");
    for (let i = 0; i < 600 && !existsSync(portFile) && ended.code === null; i++) await sleep(100);
    if (!existsSync(portFile)) {
      proc.kill();
      const last = heard.said.trim().split("\n").slice(-6).join("\n");
      throw new Error(`${ended.code === null ? "Chrome never wrote down its DevTools port in a minute" : `Chrome exited (${ended.code}) before it wrote down its DevTools port`}${last ? `:\n${last}` : ""}`);
    }
    const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise<void>((done, fail) => {
      ws.addEventListener("open", () => done(), { once: true });
      ws.addEventListener("error", () => fail(new Error("no DevTools connection")), { once: true });
    });
    return new Chrome(ws, proc, heard);
  }
  /**
   * One call to Chrome. Nothing waits on it silently: a call it hasn't answered in a minute is said, every minute until it
   * is (with its frames stopped, Chrome left an emulation's resize, a navigation and a screenshot unanswered as long as
   * they stayed stopped, 28 November 2026). One its caller gives up on (`signal`) is forgotten.
   */
  send(method: string, params: object = {}, sessionId?: string, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.next;
      const asked = Date.now();
      const still = setInterval(() => console.error(`Chrome hasn't answered ${method} in ${Math.round((Date.now() - asked) / 1000)} s; still waiting`), STILL_WAITING_MS);
      // (Saying so never keeps the run from ending.)
      still.unref();
      const end = () => {
        clearInterval(still);
        this.waiting.delete(id);
      };
      this.waiting.set(id, {
        resolve: (value) => (end(), resolve(value)),
        reject: (error) => (end(), reject(error)),
      });
      signal?.addEventListener("abort", () => (end(), reject(signal.reason)), { once: true });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  /** Where its words on stderr have got to, to ask later what it said since (`saidSince`). */
  mark(): number {
    return this.heard.total;
  }
  /** What it said on stderr since `mark`: its last 300 characters at most, on one line. */
  saidSince(mark: number): string {
    const since = Math.min(this.heard.total - mark, this.heard.said.length, 300);
    return since > 0 ? this.heard.said.slice(-since).replace(/\s+/g, " ").trim() : "";
  }
  on(listener: (event: CdpEvent) => void): void {
    this.listeners.add(listener);
  }
  off(listener: (event: CdpEvent) => void): void {
    this.listeners.delete(listener);
  }
  /** Asked to close; ended by its own pid if it hasn't gone. */
  async close(): Promise<void> {
    await Promise.race([this.send("Browser.close").catch(() => {}), sleep(3000)]);
    if (!(await Promise.race([this.proc.exited.then(() => true), sleep(5000).then(() => false)]))) this.proc.kill();
  }
}

/** What Rio's desktop shows: a plain stand-in page in a browser's frame (no real site, nothing fetched). */
const DESKTOP_PAGE = `<!doctype html><html><body style="margin:0;font:15px/1.5 -apple-system,system-ui,sans-serif;color:#1d1d1f;background:#fff">
<div style="height:44px;background:#dfe1e5;display:flex;align-items:center;gap:10px;padding:0 14px"><span style="width:12px;height:12px;border-radius:50%;background:#bbb"></span><span style="width:12px;height:12px;border-radius:50%;background:#bbb"></span>
<div style="flex:1;background:#fff;border-radius:16px;padding:5px 16px;color:#444">https://dashboard.example/exports</div></div>
<div style="display:flex;height:756px"><aside style="width:220px;background:#f3f4f6;padding:28px 20px;color:#555"><b style="color:#111">Example dashboard</b><p>Overview</p><p>Customers</p><p style="color:#111;font-weight:600">Exports</p><p>Settings</p></aside>
<main style="flex:1;padding:36px 48px"><h1 style="margin:0 0 8px;font-size:28px">Exports</h1><p style="color:#555;margin:0 0 28px">Monthly exports are kept for twelve months.</p>
<table style="border-collapse:collapse;width:100%;font-size:15px"><tr style="text-align:left;color:#666"><th style="padding:10px 0">Month</th><th>Rows</th><th>Size</th><th></th></tr>
<tr style="border-top:1px solid #e5e7eb"><td style="padding:14px 0">November 2026</td><td>18,204</td><td>2.1 MB</td><td><span style="background:#111;color:#fff;border-radius:8px;padding:8px 14px">Download CSV</span></td></tr>
<tr style="border-top:1px solid #e5e7eb"><td style="padding:14px 0">October 2026</td><td>17,880</td><td>2.0 MB</td><td><span style="border:1px solid #ccc;border-radius:8px;padding:8px 14px">Download CSV</span></td></tr>
<tr style="border-top:1px solid #e5e7eb"><td style="padding:14px 0">September 2026</td><td>16,951</td><td>1.9 MB</td><td><span style="border:1px solid #ccc;border-radius:8px;padding:8px 14px">Download CSV</span></td></tr></table></main></div></body></html>`;

// ---------- what is measured ----------
// (The first visit to the first one is the one whose requests and files are listed. A wide screen opens on Chat,
// with the roster beside it; a phone, since 30 November 2026, on its list (#/list, a place: shot and watched as every
// place is). A room is a timeline.)
// (A kept chat, at its own address, is the same page on any checkout; it is added once the node holds one.)
const PAGES: { name: string; hash: string }[] = [
  { name: "Chat", hash: "#/chat" },
  { name: "Agents", hash: "#/team" },
  { name: "Room", hash: "#/team?room=forge" },
  { name: "Overview", hash: "#/overview" },
  // (What a phone opens on; on the laptop profile #/list opens the chat, the list its sidebar.)
  { name: "List", hash: "#/list" },
];
/** Two files given to the message box through its own file input, as a person's choice gives them, and words to go with them. */
const ATTACHING = `(async () => {
  const input = document.querySelector(".composer input[type=file]");
  if (!input) throw new Error("this app takes no files with a message");
  const picture = await (await fetch("/icon-192.png")).blob();
  const files = new DataTransfer();
  files.items.add(new File([picture], "icon.png", { type: "image/png" }));
  files.items.add(new File(["FAIL db.test.ts\\n  connect ECONNREFUSED 127.0.0.1:5432\\n"], "test.log", { type: "text/plain" }));
  input.files = files.files;
  input.dispatchEvent(new Event("change"));
  const box = document.querySelector(".composer textarea");
  box.value = "Why does this fail?";
  box.dispatchEvent(new Event("input"));
})()`;
const PHONE_LINE = { latency: 60, downloadThroughput: 9e6 / 8, uploadThroughput: 1.5e6 / 8 };
const PROFILES = {
  laptop: { width: 1280, height: 800, scale: 2, mobile: false, cpu: 1, network: null, inset: null },
  phone: { width: 390, height: 844, scale: 3, mobile: true, cpu: 4, network: PHONE_LINE, inset: null },
  // (Watched for what moves alone: a tablet held upright, the list beside the chat; and the phone under a notch, whose
  // inset a bar that holds its place must count, 28 November 2026. Loads and moves keep a laptop and a phone.)
  tablet: { width: 820, height: 1180, scale: 2, mobile: true, cpu: 1, network: null, inset: null },
  notched: { width: 390, height: 844, scale: 3, mobile: true, cpu: 4, network: PHONE_LINE, inset: { top: 47, bottom: 34 } },
} as const;
type Profile = keyof typeof PROFILES;
/** The profiles loads and moves are measured on. */
const LOADED: Profile[] = ["laptop", "phone"];

/*
 * Runs in every page before its own scripts: when the shell arrives, when the page is usable,
 * and how long the main thread was held on the way. "Usable" is the first frame after the page's
 * own content is there with no loading placeholder left in it.
 */
function watchPage(): void {
  if (!location.protocol.startsWith("http")) return;
  const m = { shell: null as number | null, usable: null as number | null, blocked: 0, shifts: [] as { at: number; value: number; moved: string[] }[] };
  (window as unknown as { __measure: typeof m }).__measure = m;
  try {
    new PerformanceObserver((list) => {
      if (m.usable === null) for (const entry of list.getEntries()) m.blocked += Math.max(0, entry.duration - 50);
    }).observe({ type: "longtask", buffered: true });
  } catch {
    /* no long-task timing here: blocked stays 0 */
  }
  // What moved on screen while nobody touched it: each layout shift, with what moved (a short path to it) and how.
  type Rect = { x: number; y: number; width: number; height: number };
  type Shift = PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node: Node | null; previousRect: Rect; currentRect: Rect }[] };
  const describe = (node: Node | null, from: Rect, to: Rect): string => {
    const path: string[] = [];
    for (let el = node instanceof Element ? node : (node?.parentElement ?? null); el && el !== document.body && path.length < 3; el = el.parentElement) {
      path.unshift(`${el.tagName.toLowerCase()}${[...el.classList].slice(0, 2).map((name) => `.${name}`).join("")}`);
    }
    const move = (a: number, b: number) => (Math.round(a) === Math.round(b) ? "" : ` ${Math.round(a)}→${Math.round(b)}`);
    return `${path.join(" > ") || "#text"}${move(from.y, to.y) ? ` y${move(from.y, to.y)}` : ""}${move(from.x, to.x) ? ` x${move(from.x, to.x)}` : ""}${move(from.height, to.height) ? ` h${move(from.height, to.height)}` : ""}`;
  };
  try {
    // Every shift counts, whatever hadRecentInput says: nothing touches the page while it is watched, and Chrome marks
    // every shift as following input when it emulates a phone (mobile: true), so heeding it would see none there.
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Shift[]) {
        m.shifts.push({ at: Math.round(entry.startTime), value: entry.value, moved: (entry.sources ?? []).map((source) => describe(source.node, source.previousRect, source.currentRect)) });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    /* no layout-shift timing here: none is seen */
  }
  const there = (): boolean => {
    // (Allowing an app: its own page outside the shell, there once its choices, or why it can't be, are drawn.)
    if (document.querySelector(".solo-card.consent .consent-scope, .solo-card.consent .callout")) return true;
    const main = document.querySelector(".shell main");
    if (!main || main.querySelector(".skeleton")) return false;
    // (A new chat holds a place for your recent chats until the node has said which they are.)
    // (A kept chat, once its answer is drawn.)
    if (location.hash.startsWith("#/chat")) return Boolean(main.querySelector(".chat .composer")) && (!location.hash.includes("c=") || Boolean(main.querySelector(".turn.assistant")));
    // (A phone's list, its home since 30 November 2026: once its rows have come, whole, with Everything else under them.)
    if (location.hash.startsWith("#/list")) return Boolean(main.querySelector(".list-page .roster-more:not(:empty)"));
    if (!location.hash.startsWith("#/team")) return Boolean(main.querySelector(".page-head h1"));
    // (An agent's Workspace: the panel, or on an older app its tab.)
    if (location.hash.includes("tab=workspace")) return Boolean(main.querySelector(".team-panel"));
    if (location.hash.includes("room=")) return Boolean(main.querySelector(".team-message, .team-task"));
    // (The agents' rows: in the page's own list, in the roster that was the sidebar and a phone's first screen, or, since
    // 26 November 2026, on the agents' own page, its cards or its list.)
    return Boolean(document.querySelector(".team-nav-row[data-key], .roster-row[data-key^='person:'], main [data-key^='person:']"));
  };
  // (For timing a move in the app already open: whether the page now on screen is there.)
  (window as unknown as { __there: () => boolean }).__there = there;
  let seen = false;
  const watch = new MutationObserver(() => {
    if (m.shell === null && document.querySelector(".shell")) m.shell = performance.now();
    if (seen || !there()) return;
    seen = true;
    watch.disconnect();
    requestAnimationFrame(() => setTimeout(() => (m.usable = performance.now())));
  });
  watch.observe(document, { childList: true, subtree: true, attributes: true });
}

/**
 * The gallery of the app's components (apps/web/design/gallery.ts), served on loopback as the app is: its stylesheet
 * (the head of index.html), its font and its pictures, with the gallery's own script in place of the app's. Null when
 * the checkout has none.
 */
async function serveGallery(repo: string): Promise<{ url: string; stop(): void } | null> {
  const entry = join(repo, "apps/web/design/gallery.ts");
  if (!existsSync(entry)) return null;
  const built = await Bun.build({ entrypoints: [entry], target: "browser", minify: true });
  if (!built.success) throw new Error(built.logs.map(String).join("\n"));
  const script = await built.outputs[0]!.text();
  const index = readFileSync(join(repo, "apps/web/src/index.html"), "utf8");
  const page = `${index.slice(0, index.indexOf("<body>"))}<body><div id="gallery"></div><script type="module" src="/gallery.js"></script></body></html>`;
  const src = join(repo, "apps/web/src");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/") return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/gallery.js") return new Response(script, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      if (/^\/fonts\/[a-z-]+\.woff2$/.test(path) && existsSync(join(src, path))) return new Response(Bun.file(join(src, path)));
      return new Response("", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

/** Shots of the gallery, top to bottom, at each size in each theme: `gallery-<width>-<theme>.png`. */
async function shootGallery(browser: Chrome, page: string, dir: string, repo: string): Promise<string[]> {
  const gallery = await serveGallery(repo);
  if (!gallery) {
    console.error("this checkout has no gallery (apps/web/design/gallery.ts): no screenshots of it");
    return [];
  }
  const files: string[] = [];
  try {
    for (const theme of ["light", "dark"]) {
      for (const [width, height, mobile] of [[390, 844, true], [1280, 800, false]] as const) {
        await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] }, page);
        await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile }, page);
        await browser.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }, page);
        await browser.send("Page.navigate", { url: gallery.url }, page);
        for (let i = 0; i < 100; i++) {
          const { result } = await browser.send("Runtime.evaluate", { expression: `Boolean(document.querySelector("#gallery [data-ready]"))`, returnByValue: true }, page);
          if (result.value) break;
          await sleep(100);
        }
        await sleep(600);
        const { cssContentSize } = await browser.send("Page.getLayoutMetrics", {}, page);
        const name = `gallery-${width}-${theme}`;
        const data = await screenshot((signal) => browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.ceil(cssContentSize.height), scale: 1 } }, page, signal), name).catch(notTaken(name));
        if (data === null) continue;
        const file = join(dir, `${name}.png`);
        writeFileSync(file, Buffer.from(data, "base64"));
        files.push(file);
      }
    }
  } finally {
    gallery.stop();
  }
  return files;
}

interface Wire {
  path: string;
  status: number;
  bytes: number;
  encoding: string;
  by: "page" | "service worker";
  from: "network" | "service worker" | "cache";
  /** An answer that stays open (server-sent events): it is never waited for to end. */
  stream?: boolean;
}
interface Load {
  paint: number;
  shell: number;
  usable: number;
  blocked: number;
  nodes: number;
  wire: Wire[];
}
interface Spread {
  median: number;
  min: number;
  max: number;
}
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
};
const spread = (values: number[]): Spread => ({ median: Math.round(median(values)), min: Math.round(Math.min(...values)), max: Math.round(Math.max(...values)) });
/** A page's loads in one line: its times as median and range; what doesn't move from load to load, from the first. */
const summary = (loads: Load[]) => ({
  paint: spread(loads.map((l) => l.paint)),
  shell: spread(loads.map((l) => l.shell)),
  usable: spread(loads.map((l) => l.usable)),
  blocked: spread(loads.map((l) => l.blocked)),
  nodes: loads[0]!.nodes,
  requests: loads[0]!.wire.length,
  bytes: loads[0]!.wire.reduce((sum, w) => sum + w.bytes, 0),
});
type Summary = ReturnType<typeof summary>;

let chrome: Chrome | null = null;
let daemon: { stop(): Promise<void> } | null = null;
let model: ReturnType<typeof Bun.serve> | null = null;
const held: (() => void)[] = [];
/** The screenshots that never came, asked for twice: each said where it was missed, and all of them at the end. */
const missed: string[] = [];
/** A screenshot's failure, where the screenshots go on without it: one that never came is said and counted; anything
 * else (Chrome's own refusal) is what it was. */
const notTaken =
  (name: string) =>
  (error: unknown): null => {
    if (!(error instanceof NoScreenshot)) throw error;
    console.error(error.message);
    missed.push(name);
    return null;
  };
/** The last word on the screenshots that never came, where any didn't. */
const sayMissed = (): void => {
  if (missed.length) console.log(`${missed.length} not taken: no screenshot came in ${SCREENSHOT_MS / 1000} s, twice (${missed.join(", ")}).`);
};
async function tidy(): Promise<void> {
  for (const release of held.splice(0)) release();
  await chrome?.close().catch(() => {});
  await daemon?.stop().catch(() => {});
  model?.stop(true);
  rmSync(tmp, { recursive: true, force: true });
  rmSync(mcpRoot, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void tidy().finally(() => process.exit(130)));

// Only the gallery: a browser and the gallery's page, no node.
if (GALLERY) {
  try {
    mkdirSync(GALLERY, { recursive: true });
    chrome = await Chrome.launch(join(tmp, "chrome"));
    const { targetInfos } = await chrome.send("Target.getTargets");
    const { sessionId } = await chrome.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    await chrome.send("Page.enable", {}, sessionId);
    const files = await shootGallery(chrome, sessionId, GALLERY, REPO);
    console.log(`${files.length} screenshots of the gallery in ${resolve(GALLERY)}`);
    sayMissed();
  } finally {
    await tidy();
  }
  process.exit(0);
}

try {
  const from = (path: string): Promise<any> => import(join(REPO, path));
  const core = await from("packages/core/src/index.ts");
  const { foundFleet, LedgerStore } = await from("packages/ledger/src/index.ts");
  const { startDaemon } = await from("packages/node/src/daemon.ts");
  const { Home } = await from("packages/node/src/home.ts");
  const { buildAssets } = await from("packages/node/src/assets.ts");
  const { fakeDocker } = await from("packages/node/test/fake-docker.ts");
  // The app's places, by its own list: every one is shot and watched for shifts.
  const places = (await from("apps/web/src/lib/nav.ts")).PLACES as readonly { id: string; label: string }[];
  const routes = core.routes as Record<string, { method: string; path: string }>;
  const revision = new TextDecoder().decode((await spawned(["git", "-C", REPO, "rev-parse", "--short", "HEAD"])).stdout).trim() || "not a git checkout";
  const dirty = new TextDecoder().decode((await spawned(["git", "-C", REPO, "status", "--porcelain", "--", "apps/web/src", "packages"])).stdout).trim() ? " + uncommitted changes" : "";

  // ---------- a throwaway node ----------
  const home = new Home(join(tmp, "home"));
  const port = freePort();
  const { identity, keystore } = await home.createIdentity("file");
  if (keystore !== "file") throw new Error(`the node's key went to the ${keystore} keystore, not a file`);
  const mind = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(mind, identity, { fleetName: "measure", nodeName: "keep" });
  mind.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  const caps = { os: "linux", arch: "x64", hostname: "keep", cores: 16, cpu: "stand-in", memoryGb: 32, hasBattery: false, gpu: [], docker: true, vm: { kvm: true, tools: ["kata"] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true, vm: true } };
  // Ada's task stays at its first command until the run ends, so one agent is always working; so does a task given to
  // the agents here. Max's gate can't run in its VM. Rio's VM has a desktop, whose picture is drawn below.
  const docker = fakeDocker();
  // An MCP server shipped as a package (core's mcp-packages.ts), where the checkout has them: the MCP Registry and npm
  // stood in for (nothing leaves this machine), its install's check answered by a stand-in Docker of its own, and its
  // sandbox a notes server over its stdio (models' fixtures/stdio-server.ts), so its review and its card are real.
  const sandboxLib = await from("packages/sandbox/src/index.ts");
  let notesLatest = "1.0.0";
  const notesEntry = (version: string) => ({
    server: { name: "io.github.example-org/notes", title: "Notes", description: "Notes, kept and found: search, read and write them.", version, repository: { url: "https://github.com/example-org/notes", source: "github" }, packages: [{ registryType: "npm", identifier: "@example/notes-mcp", version, transport: { type: "stdio" }, environmentVariables: [{ name: "NOTES_TOKEN", isSecret: true, isRequired: true, description: "Its token" }] }] },
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, publishedAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z", statusChangedAt: "2026-11-01T00:00:00Z" } },
  });
  const weatherEntry = { server: { name: "com.example/weather", title: "Weather", description: "Forecasts and alerts for anywhere.", version: "2.1.0", remotes: [{ type: "streamable-http", url: "https://mcp.example.test/weather" }] }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, publishedAt: "2026-10-01T00:00:00Z", statusChangedAt: "2026-10-01T00:00:00Z" } } };
  const notesTrackerEntry = { server: { name: "io.github.example-tools/notes-tracker", title: "Notes tracker", description: "Track reading notes across books.", version: "0.4.2", packages: [{ registryType: "pypi", identifier: "notes-tracker-mcp", version: "0.4.2", transport: { type: "stdio" } }] }, _meta: { "io.modelcontextprotocol.registry/official": { status: "deprecated", isLatest: true, publishedAt: "2026-09-01T00:00:00Z", statusChangedAt: "2026-10-01T00:00:00Z" } } };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const packagesFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (url.host === "registry.modelcontextprotocol.io") return url.pathname === "/v0.1/servers" ? json({ servers: [notesEntry(notesLatest), notesTrackerEntry, weatherEntry], metadata: { count: 3 } }) : json(notesEntry(notesLatest));
    if (url.host === "registry.npmjs.org") {
      const [name, version] = url.pathname.slice(1).split("/").map(decodeURIComponent);
      if (!version) return json({ "dist-tags": { latest: notesLatest } });
      return json({ name, version, dist: { integrity: `sha512-${(version === "1.0.0" ? "A" : "B").repeat(86)}==` }, bin: { "notes-mcp": "dist/index.js" }, maintainers: [{ name: "example-maintainer" }] });
    }
    return fetch(input, init);
  }) as typeof fetch;
  const mcpHost = sandboxLib.McpServerHost
    ? new sandboxLib.McpServerHost({
        node: identity.id,
        root: mcpRoot,
        bin: "/usr/bin/docker",
        pause: async () => {},
        runner: async (args: string[]) => {
          const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
          if (args[0] === "info") return ok("linux\n");
          if (args[0] === "volume" && args[1] === "inspect") return ok(args.at(-1));
          if (args[0] === "run" && args.includes("/bin/bash")) return ok(`${JSON.stringify({ lock: { digest: (args.find((a) => a.startsWith("DIGEST=sha512-A")) ? "L" : "M").repeat(43), packages: 38 }, command: "notes-mcp" })}\n`);
          return ok();
        },
        spawn: (_argv: string[], env: Record<string, string>) => {
          const proc = Bun.spawn([process.execPath, join(REPO, "packages/models/test/fixtures/stdio-server.ts"), "notes"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", ...(env.NOTES_TOKEN ? { FIXTURE_KEY: env.NOTES_TOKEN } : {}) } });
          return { stdin: proc.stdin, stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: (signal?: number) => proc.kill(signal) };
        },
      })
    : undefined;
  let adaAtWork = false;
  let desktopShot = "";
  const hold = new Promise<void>((release) => held.push(release));
  // On a checkout that can steer a task, Noa's first command waits until her task is steered (below), so its steer
  // reaches the work at a step, and its review judges with it, every time. An older checkout's runs straight through.
  const steering = Boolean(routes.steerTeamTask);
  let noaAtWork = false;
  let steeredNoa: () => void = () => {};
  const noaHold = new Promise<void>((release) => (steeredNoa = release));
  // Noa's kept task, once it is given, and what a look into its VM finds it changed (the stand-in has no repository).
  let keptTask = "";
  const keptDiff = [
    "diff --git a/src/importer.ts b/src/importer.ts",
    "index 3b18e51..a9c4f02 100644",
    "--- a/src/importer.ts",
    "+++ b/src/importer.ts",
    "@@ -9,5 +9,10 @@ export function parseDate(text: string): Date {",
    "   const trimmed = text.trim();",
    "   if (!trimmed) throw new Error(\"empty date\");",
    "-  const [d, m, y] = trimmed.split(\"/\");",
    "+  // ISO 8601 first (2026-11-28, with or without a time), then the day-first form last year's exports use.",
    "+  if (/^\\d{4}-\\d{2}-\\d{2}/.test(trimmed)) {",
    "+    const date = new Date(trimmed);",
    "+    if (!Number.isNaN(date.getTime())) return date;",
    "+  }",
    "+  const [d, m, y] = trimmed.split(\"/\");",
    "   return new Date(Number(y), Number(m) - 1, Number(d));",
    " }",
    "diff --git a/test/importer.test.ts b/test/importer.test.ts",
    "index 8c0e2d4..f1a7b39 100644",
    "--- a/test/importer.test.ts",
    "+++ b/test/importer.test.ts",
    "@@ -1,6 +1,15 @@",
    " import { expect, test } from \"bun:test\";",
    " import { parseDate } from \"../src/importer.ts\";",
    " ",
    " test(\"reads the day-first form\", () => {",
    "   expect(parseDate(\"28/11/2026\").getDate()).toBe(28);",
    " });",
    "+",
    "+test(\"reads ISO 8601 dates\", () => {",
    "+  expect(parseDate(\"2026-11-28\").toISOString()).toBe(\"2026-11-28T00:00:00.000Z\");",
    "+  expect(parseDate(\"2026-11-28T09:30:00Z\").getUTCHours()).toBe(9);",
    "+});",
    "+",
    "+test(\"an ISO date that isn't one falls back to the day-first form\", () => {",
    "+  expect(() => parseDate(\"2026-13-45\")).not.toThrow();",
    "+});",
    "diff --git a/CHANGELOG.md b/CHANGELOG.md",
    "index 1d2e3f4..5a6b7c8 100644",
    "--- a/CHANGELOG.md",
    "+++ b/CHANGELOG.md",
    "@@ -1,3 +1,4 @@",
    " # Changelog",
    " ",
    "+- The importer reads ISO 8601 dates as well as the day-first form.",
    " - Exports name their columns.",
    "",
  ].join("\n");
  const keptLook = JSON.stringify({
    base: "4f7a1c2e9b8d0a1f2e3c4b5a69788796a5b4c3d2",
    head: "4f7a1c2e9b8d0a1f2e3c4b5a69788796a5b4c3d2",
    names: "M\tsrc/importer.ts\nM\ttest/importer.test.ts\nM\tCHANGELOG.md",
    numstat: "6\t1\tsrc/importer.ts\n9\t0\ttest/importer.test.ts\n1\t0\tCHANGELOG.md",
    untracked: [],
    diff: keptDiff,
    cut: false,
  });
  docker.onExec = async (_container: string, command: string[]) => {
    const text = command.join("\n");
    if (text.includes("write-sync")) {
      adaAtWork = true;
      await hold;
    }
    if (steering && text.includes("write-keep")) {
      noaAtWork = true;
      await noaHold;
    }
    if (text.includes("write-give")) await hold;
    if (text.includes("desktop shot")) return { code: 0, stdout: desktopShot };
    // A look at what Noa's kept task changed (its Changes, beside its thread on a desk): git's words, as the look prints them.
    if (keptTask && text.includes("numstat") && text.includes(`/work/tasks/${keptTask}`)) return { code: 0, stdout: keptLook };
    if (text.includes("gate-fail")) return { code: 1, stdout: "", stderr: "error: connect ECONNREFUSED 127.0.0.1:5432" };
    return { code: 0, stdout: text.includes("gate-") ? "required gate passed" : "command completed" };
  };
  // Rio's desktop live (--desktop-frames): the recording replayed at its own pace while it is watched, from its first
  // keyframe again whenever a watcher asks for one (or it ends), each frame stamped with the time it is sent; and deskd's
  // two sessions stood in for, yours keeping your take-over as deskd does (your input takes it if it is free).
  const live = DESKTOP_FRAMES && core.DesktopFrames && routes.teamDesktopStream ? (new core.DesktopFrames().push(new Uint8Array(readFileSync(DESKTOP_FRAMES))) as { kind: number; time: number; bytes: Uint8Array }[]) : null;
  if (DESKTOP_FRAMES && !live) console.error("--desktop-frames: this checkout streams no desktop, so Rio's is a picture");
  const spawnFrames = () => {
    let next = 0;
    let ended = false;
    const queue: Uint8Array[] = [];
    let wake: (() => void) | null = null;
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (exit = resolve));
    let tick: ReturnType<typeof setTimeout>;
    const send = (): void => {
      if (ended) return;
      const frame = live![next]!;
      const out = frame.bytes.slice();
      new DataView(out.buffer).setBigUint64(5, BigInt(Date.now()));
      queue.push(out);
      wake?.();
      const after = live![next + 1];
      next = after ? next + 1 : 0;
      tick = setTimeout(send, after ? Math.max(10, after.time - frame.time) : 100);
    };
    tick = setTimeout(send, 0);
    const end = (code: number): void => {
      ended = true;
      clearTimeout(tick);
      wake?.();
      exit(code);
    };
    async function* chunks(): AsyncIterable<Uint8Array> {
      for (;;) {
        if (queue.length) yield queue.shift()!;
        else if (ended) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    }
    return { chunks: chunks(), write: (text: string) => void (text.includes("key") && (next = 0)), close: () => end(0), kill: () => end(137), exited };
  };
  let rioHold: { since: number; last: number } | null = null;
  const spawnSession = (args: string[]) => {
    const yours = args.includes("--owner-session");
    let take: ((line: string) => void) | null = null;
    let ended!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (ended = resolve));
    const holdNow = () => (rioHold ? { since: rioHold.since / 1000, idle: 120, most: 900, ends_in: Math.max(0, Math.min(rioHold.last + 120_000, rioHold.since + 900_000) - Date.now()) / 1000 } : null);
    return {
      write: (text: string) => {
        for (const line of text.trim().split("\n")) {
          const q = JSON.parse(line);
          const answer: Record<string, unknown> = { id: q.id, ok: true };
          if (yours && q.name === "take") rioHold = { since: Date.now(), last: Date.now() };
          else if (yours && q.name === "release") {
            answer.released = rioHold !== null;
            rioHold = null;
          } else if (q.argv) {
            if (yours && !["status", "help"].includes(q.argv[0])) {
              if (!rioHold) answer.took = true;
              rioHold = { since: rioHold?.since ?? Date.now(), last: Date.now() };
            }
            Object.assign(answer, { code: 0, stdout: "", stderr: "" });
          } else if (q.name === "screenshot") Object.assign(answer, { action: "screenshot", image: { media_type: "image/jpeg", data: desktopShot, width: 1280, height: 800, settled: null } });
          if (yours) answer.hold = holdNow();
          queueMicrotask(() => take?.(JSON.stringify(answer)));
        }
      },
      onLine: (fn: (line: string) => void) => void (take = fn),
      kill: () => ended(-15),
      exited,
    };
  };
  // A shell in a VM's terminal, stood in for (the stand-in Docker runs none): a prompt, the last thing run there, and what
  // is typed echoed, so a terminal (a desk's drawer under a thread, the sheet) has something of its own to show.
  const spawnTerminal = (_argv: string[], _size: { cols: number; rows: number }, onData: (bytes: Uint8Array) => void) => {
    const say = (text: string) => onData(new TextEncoder().encode(text));
    const prompt = "\x1b[1;32mada@vm\x1b[0m:\x1b[1;34m/work\x1b[0m$ ";
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (exit = resolve));
    const ran = ["bun test sync", "bun test v1.4.2", "", "sync/resume.test.ts:", "\x1b[32m✓\x1b[0m resumes after a dropped connection \x1b[2m[12.41ms]\x1b[0m", "\x1b[32m✓\x1b[0m keeps the old reconnect path \x1b[2m[3.02ms]\x1b[0m", "", " \x1b[32m2 pass\x1b[0m", " 0 fail", "Ran 2 tests across 1 file. \x1b[2m[41.00ms]\x1b[0m", ""];
    setTimeout(() => say(prompt + ran.join("\r\n") + prompt), 20);
    return { write: (data: string) => say(data.replace(/\r/g, `\r\n${prompt}`)), resize: () => {}, kill: () => exit(0), exited };
  };
  // The browser comes in as a phone does behind `tailscale serve`: through the proxied port.
  const proxyPort = freePort();
  const started = await startDaemon(home, {
    ...(live ? { spawnFrames, spawnSession } : {}),
    spawnTerminal,
    capabilities: caps,
    proxyPort,
    log: () => {},
    docker: docker.runner,
    ...(mcpHost ? { mcpHost, fetch: packagesFetch } : {}),
    measure: async (reason: string, body: unknown, limit: unknown) => {
      const threads = core.ceilingThreads(body, limit);
      return { at: Date.now(), tookMs: 1, reason, body: core.bodyFingerprint(body, limit), cpu: { single: core.REFERENCE_SINGLE, multi: core.REFERENCE_SINGLE * threads, threads, kernel: core.KERNEL } };
    },
    loopIntervalMs: 3_600_000,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
    shutdownGraceMs: 100,
  });
  daemon = started;
  const origin = `http://127.0.0.1:${proxyPort}`;
  const admin = async (name: string, input?: unknown): Promise<any> => {
    const route = routes[name];
    if (!route) throw new Error(`this checkout has no route named ${name}`);
    const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
      method: route.method,
      headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
      body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${name}: ${response.status} ${JSON.stringify(body)}`);
    return body;
  };
  /**
   * Until `probe` holds, for `timeoutMs` at most. A wait on the page says, when it gives up, what the page showed
   * (`shown`): "waited 45 s for #/sandboxes to be usable" (the bench, at a loaded machine, 28 November 2026) said nothing
   * of whether its answer never came, or came and no frame was drawn. A probe the page doesn't answer (its frames
   * stopped, it can't run a script) is waited for until the wait's end, never past it.
   */
  const until = async (what: string, probe: () => unknown | Promise<unknown>, timeoutMs = 20_000, shown?: () => Promise<string>): Promise<void> => {
    const end = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<false>((done) => (timer = setTimeout(() => done(false), timeoutMs)));
    let trouble = "";
    try {
      while (Date.now() < end) {
        try {
          if (await Promise.race([probe(), over])) return;
        } catch (error) {
          // A page between two documents can't be asked: asked again.
          trouble = `: ${(error as Error).message}`;
        }
        await sleep(50);
      }
    } finally {
      clearTimeout(timer);
    }
    throw new Error(`waited ${timeoutMs / 1000} s for ${what}${trouble}${shown ? `; ${await shown()}` : ""}`);
  };

  // ---------- stand-in models, and what the pages show ----------
  // Ivo's answer never comes while the run lasts, so one agent is always thinking.
  model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    fetch: async (request) => {
      const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string; content: unknown }[] };
      const turns = body.messages.filter((message) => message.role !== "system");
      if (JSON.stringify(turns).includes("Take your time")) await hold;
      // Your agent, asked in a chat with its tools to give two tasks to the agents: it gives them (team_give), one that
      // ends verified and one that stays at work, then says who has them (the chat's card of what it gave, lib/given.ts).
      // (Offered whole, or among those it finds: a chat's call carries few of its tools.)
      const offered = (name: string) => offeredIn(body as Parameters<typeof offeredIn>[0]).includes(name);
      // (Only as it answers that ask: when a task it gave ends, it writes first in the same chat, and gives nothing more.)
      const last = turns.at(-1);
      const asked = [...turns].reverse().find((message) => message.role === "user");
      // (And asked to give outside agents work, it gives them three tasks with outside_give: one ends, one asks you a
      // question, one waits for your yes to go: the card of what it gave, and Needs you, where the checkout has them.)
      if (JSON.stringify(asked ?? "").includes("DELEGATE_OUTSIDE") && (last?.role === "user" || last?.role === "tool") && offered("outside_give")) {
        const said = (data: unknown) => new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
        if (last?.role === "tool") return said({ choices: [{ delta: { content: "Trip Planner has the plan and asks you which dates suit; the table at Booking Desk waits for your yes before it goes." } }] });
        const give = (index: number, agent: string, title: string, goal: string) => ({ index, id: `call_outside_${index}`, function: { name: "outside_give", arguments: JSON.stringify({ agent, title, goal }) } });
        return said({ choices: [{ delta: { tool_calls: [give(0, "trip-planner", "Three days in Lisbon", "Three days in Lisbon in May: a plan, day by day, on foot and by tram."), give(1, "trip-planner", "Book the hotel", "ask which dates suit before booking a hotel in Alfama"), give(2, "booking-desk", "A table for four", "A table for four at eight on Friday, somewhere quiet near the river.")] } }] });
      }
      if (JSON.stringify(asked ?? "").includes("DELEGATE_TWO") && (last?.role === "user" || last?.role === "tool") && offered("team_give")) {
        const said = (data: unknown) => new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
        if (last?.role === "tool") return said({ choices: [{ delta: { content: "Two of the agents have it: one restores the workspace, the other checks the missing-file case. I'll say when each is proven." } }] });
        const give = (index: number, title: string, goal: string) => ({ index, id: `call_give_${index}`, function: { name: "team_give", arguments: JSON.stringify({ title, goal, gates: ["test -f result.txt # gate-given"] }) } });
        return said({ choices: [{ delta: { tool_calls: [give(0, "Restore the last workspace", "TASK_KEEP: reopen the last workspace at startup, with a regression test."), give(1, "Check the missing-file case", "TASK_GIVE: replay the missing-file case and check the fallback.")] } }] });
      }
      let text = "Understood. I will take the part that is mine and say when it is done.";
      const goal = JSON.stringify(turns[0] ?? "");
      if (goal.includes("TASK_")) {
        text = "1. Make the change.\n2. Run the required gate.\nDone when: the gate and independent review pass.";
        const write = goal.includes("TASK_KEEP") ? "write-keep" : goal.includes("TASK_GIVE") ? "write-give" : "write-sync";
        // A turn of an agent's work is offered the work's own tools, whatever role's models answer it: Noa's (a planner's)
        // is worked as an engineer's is, so her task ends verified, as the place that shows it says.
        const working = body.model === "engineer" || (body.tools ?? []).some((tool) => (tool as { function?: { name?: string } }).function?.name === "bash");
        if (working) {
          if (goal.includes("TASK_FAIL")) text = "GIVE UP\nThe gate needs a Postgres this VM does not have: `bun test db/` exits 1 before any work, with ECONNREFUSED on 127.0.0.1:5432. Nothing in the workspace can start one; a task that brings the database up first would.";
          else if (goal.includes("TASK_KEEP") && turns.some((message) => message.role === "assistant")) text = "DONE\nThe importer reads ISO 8601 dates and the old day-first form; four new tests cover both, and the gate passes.";
          else if (turns.some((message) => message.role === "assistant")) text = "DONE\nVerified.";
          // Offered its own tools (an agent on the roster's models: run.ts tools), it calls bash, as a real one does.
          else if (body.tools?.length) {
            const call = { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_stand_in", function: { name: "bash", arguments: JSON.stringify({ command: `printf done > result.txt # ${write}` }) } }] } }] };
            return new Response(`data: ${JSON.stringify(call)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
          } else text = `\`\`\`sh\nprintf done > result.txt # ${write}\n\`\`\``;
        } else if (body.model === "reviewer") text = "PASS\nThe required gate passed and execution evidence supports the result.";
      }
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  await until("the node's calibration", () => started.store.lww(`calibration:${started.identity.id}`) !== null);
  await admin("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer", "reviewer", "swift"]) await admin("setRoster", { role, models: [`stand-in/${role}`] });
  // A package's MCP server, reviewed and installed, its token sealed, its sandbox running (it was called), and its next
  // version waiting for your review: its card, as Connectors shows it.
  if (mcpHost && routes.reviewPackage) {
    const { review } = await admin("reviewPackage", { id: "notes", server: { name: "io.github.example-org/notes" } });
    // (Its claims taken, as Use its claims does: the card then has tools that run freely and tools that ask.)
    const claims = Object.fromEntries(review.tools.flatMap((t: { name: string; claims?: string }) => (t.claims ? [[t.name, t.claims]] : [])));
    await admin("approvePackage", { id: "notes", review: review.review, ...(Object.keys(claims).length ? { classes: claims } : {}) });
    await admin("setSecret", { name: "notes.NOTES_TOKEN", value: "measure_stand_in_token_0000000000", connector: "notes" });
    await admin("callConnector", { connector: "notes", tool: "search_notes", args: { query: "invoices" } });
    notesLatest = "1.1.0";
    await admin("updatePackage", { id: "notes" });
  }
  const agents = [
    { id: "ada", name: "Ada", role: "engineer", instructions: "Builds the sync engine and keeps its tests green." },
    { id: "lin", name: "Lin", role: "engineer", instructions: "Owns the PWA: fast, plain and legible." },
    { id: "noa", name: "Noa", role: "planner", instructions: "Breaks large work into tasks that can be checked." },
    { id: "eli", name: "Eli", role: "reviewer", instructions: "Reviews what the others ship, independently.", enabled: false },
    { id: "ivo", name: "Ivo", role: "planner", instructions: "Researches the questions the others park." },
    { id: "max", name: "Max", role: "engineer", instructions: "Keeps the database layer and its migrations honest." },
    { id: "rio", name: "Rio", role: "engineer", instructions: "Works the web through a browser: signs in, downloads, checks pages." },
  ];
  for (const agent of agents) await admin("saveAgent", agent);
  // Seats of yours, for the seats page and its agents' sheet: one serving Ada, one Ada and Lin share, one serving none
  // yet. (An older checkout without seats, or without agents for them, skips what it lacks.)
  const addSeat = async (input: Record<string, unknown>) => ((await admin("addSeat", input).catch(() => null)) as { seat?: { id: string } } | null)?.seat;
  const firstSeat = await addSeat({ kind: "claude-subscription", label: "Claude 1", agent: "ada" });
  // Its meter: two windows of its plan, as the node that holds its home says them as a run goes (an older checkout
  // without seats' windows skips them).
  if (firstSeat) {
    for (const [window, usedPercent, hours] of [["five_hour", 42, 3], ["seven_day", 12, 50]] as const) {
      try {
        started.store.emit(started.identity, "seat.window" as never, { id: firstSeat.id, window, status: "allowed", usedPercent, resetsAt: Date.now() + hours * 3_600_000 } as never);
      } catch {
        /* an older checkout's node: no seat windows */
      }
    }
  }
  const sharedSeat = await addSeat({ kind: "claude-subscription", label: "Claude 2", agent: "lin" });
  if (sharedSeat) await admin("setSeatServes", { id: sharedSeat.id, agents: ["ada", "lin"], shared: true }).catch(() => null);
  await addSeat({ kind: "chatgpt-codex", label: "ChatGPT 1" });
  // Room for every agent's VM at once: by default the stand-in machine's ceiling (half of it) allows two sandboxes.
  await admin("setComputeLimit", { node: started.identity.id, cores: 16, memoryGb: 32, sandboxes: 6 });
  const idle = async () => !(await admin("team")).deliveries.some((d: { status: string; agent: string }) => !["ivo", "ada"].includes(d.agent) && (d.status === "queued" || d.status === "running"));
  const ended = (id: string) => async () => !["queued", "running"].includes((await admin("team")).tasks.find((t: { id: string }) => t.id === id)?.status ?? "queued");
  await admin("saveTeamRoom", { id: "forge", name: "Forge", members: ["ada", "lin", "noa"], turnBudget: 3 });
  await admin("postTeamMessage", { room: "forge", text: "Plan the release together: who takes the sync engine, who takes the app, and what proves each is done?" });
  await until("the room's conversation", idle);
  const first = (await admin("createTeamTask", { room: "forge", assignee: "ada", title: "Sync survives a dropped connection", goal: "TASK_SYNC: make sync resume after a dropped connection, with a test that drops it.", dependsOn: [], gates: ["test -f result.txt # gate-sync"] })).task;
  await until("Ada's task to start", () => adaAtWork);
  // Told something as she works: on its way to her, at her next safe point (her command is held while the run lasts).
  if (steering) await admin("steerTeamTask", { task: first.id, text: "Keep the old reconnect path working while you add the new one: the phones still use it." });
  await admin("createTeamTask", { room: "forge", assignee: "lin", title: "The app says when sync resumed", goal: "TASK_APP: show a quiet line when sync resumes.", dependsOn: [first.id], gates: ["test -f result.txt # gate-app"] });
  const { room: direct } = await admin("directAgent", { id: "ivo" });
  await admin("postTeamMessage", { room: direct.id, text: "Take your time: what do other agents do about context rot?" });
  await until("Ivo to start thinking", async () => (await admin("team")).deliveries.some((d: { status: string; agent: string }) => d.agent === "ivo" && d.status === "running"));
  // Each agent's own conversation with you, and in it: Ada asked while she works (her task is in the Forge), Noa's task
  // verified with its changes kept, Max's given up, Rio's VM made with a desktop.
  const own: Record<string, string> = {};
  for (const id of ["ada", "noa", "max", "rio"]) own[id] = (await admin("directAgent", { id })).room.id;
  await admin("postTeamMessage", { room: own.ada, text: "How is the sync fix going? Say what the gate prints when you have it." });
  await admin("postTeamMessage", { room: own.rio, text: "Once your VM has its desktop, can you fetch this month's export from the dashboard?" });
  await until("Rio's reply", idle);
  const kept = (await admin("createTeamTask", { room: own.noa, assignee: "noa", title: "The importer reads ISO dates", goal: "TASK_KEEP: make the importer read ISO 8601 dates as well as the day-first form, with tests.", dependsOn: [], gates: ["bun test importer # gate-keep"] })).task;
  keptTask = kept.id;
  // Steered as its first command runs: the run takes it after that command, and its review judges the work against it.
  if (steering) {
    await until("Noa's first command", () => noaAtWork);
    await admin("steerTeamTask", { task: kept.id, text: "Keep reading the day-first dates too: last year's exports still use them." });
    steeredNoa();
  }
  await until("Noa's task to end", ended(kept.id), 45_000);
  const failing = (await admin("createTeamTask", { room: own.max, assignee: "max", title: "Migrations run on a fresh database", goal: "TASK_FAIL: make every migration run on a fresh database, with a test.", dependsOn: [], gates: ["bun test db/ # gate-fail"] })).task;
  await until("Max's task to end", ended(failing.id), 45_000);
  await admin("provisionAgent", { id: "rio", desktop: true });
  // Noa's task kept what it changed: a real artifact on this node (its patch), named on the task as the runner names it
  // when a repository's changes are kept. (The stand-in Docker has no repository to diff.)
  const patch = "diff --git a/src/importer.ts b/src/importer.ts\n--- a/src/importer.ts\n+++ b/src/importer.ts\n@@ -12,3 +12,6 @@\n-  const [d, m, y] = text.split(\"/\");\n+  if (/^\\d{4}-\\d{2}-\\d{2}/.test(text)) return new Date(text);\n+  const [d, m, y] = text.split(\"/\");\n";
  const { artifact } = await started.artifacts.save(async (_sandbox: string, _from: string, dest: string) => {
    writeFileSync(join(dest, "changes.patch"), patch);
    return { files: [{ path: "changes.patch", size: patch.length, sha256: new Bun.CryptoHasher("sha256").update(patch).digest("hex") }], bytes: patch.length, skipped: [] };
  }, { sandbox: (await admin("team")).agents.find((agent: { id: string }) => agent.id === "noa").workspace.id, path: `/work/out/tasks/${kept.id}`, label: `${kept.title} · noa · verified` });
  const { Database } = await import("bun:sqlite");
  const teamDb = new Database(join(home.dir, "team.db"));
  teamDb.query("UPDATE team_jobs SET data = json_set(data, '$.changes', json(?)) WHERE id = ?").run(JSON.stringify({ artifact: artifact.id, files: 3, base: "4f7a1c2e9b8d0a1f2e3c4b5a69788796a5b4c3d2" }), kept.id);
  teamDb.close();
  const problems = [
    { problem: "rlc-step", title: "Step response of a series RLC circuit", domain: "electrical" },
    { problem: "beam-deflection", title: "Deflection of a loaded cantilever", domain: "mechanical" },
    { problem: "orbit-transfer", title: "Delta-v of a Hohmann transfer", domain: "orbital" },
    { problem: "heat-fin", title: "Heat lost by a straight fin", domain: "thermal" },
  ];
  for (const [n, run] of ["r-one", "r-two"].entries()) {
    await admin("startEvalRun", { run, suite: "engineering", effort: 1 });
    for (const [i, problem] of problems.entries()) {
      const ok = i <= n + 1;
      await admin("recordEval", {
        run,
        suite: "engineering",
        ...problem,
        seed: 7 + i,
        status: "scored",
        score: ok ? 1 : 0.5,
        answers: [
          { key: "first", units: "1", expected: 0.25, got: 0.2501, tolerance: 0.00075, ok: true },
          { key: "second", units: "s", expected: 560.9, got: ok ? 560.8 : 600, tolerance: 1.68, ok },
        ],
        outcome: { status: "done", steps: 4 + i, revisions: ok ? 0 : 1 },
        models: ["stand-in/engineer"],
        version: "abc1234",
        seconds: 90 + 20 * i,
      });
    }
  }
  // A kept chat where your agent gave two tasks to the agents, with its tools (the stand-in above calls team_give twice):
  // under its answer, the card of what it gave (where the checkout draws one). Made before the kept chat below, so Chat
  // opens that one as it always did; and its agent doesn't write first in it as they end (where the node has the switch).
  if (routes.teamFirst) await admin("teamFirst", { on: false });
  // Connected apps (where the checkout has them): apps on at the origin the browser comes in at, two allowed (one waiting
  // for a wider scope), so Settings shows them; a third's request to connect is made as the screenshots begin.
  const appAt = async (name: string, redirect: string, scope: string): Promise<{ client: string; request: string }> => {
    const registered = (await (await fetch(`${origin}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) })).json()) as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: redirect, code_challenge: createHash("sha256").update("m".repeat(43)).digest("base64url"), code_challenge_method: "S256", resource: `${origin}/mcp`, scope, state: "measure" });
    const sent = await fetch(`${origin}/oauth/authorize?${query}`, { redirect: "manual" });
    return { client: registered.client_id, request: sent.headers.get("location")?.split("/#/apps/allow/")[1] ?? "" };
  };
  const allowApp = async (request: string, choice: Record<string, unknown>) => {
    const answered = await fetch(`http://127.0.0.1:${port}${routes.appConsent!.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json", origin }, body: JSON.stringify({ request, allow: true, ...choice }) });
    if (!answered.ok) throw new Error(`allowing an app: ${answered.status} ${await answered.text()}`);
    return (await answered.json()) as { redirect: string; grant: { id: string } };
  };
  /** What an app asks, as the app does it: its code exchanged, then each tool called at the MCP endpoint. */
  const askAsApp = async (client: string, redirect: string, allowed: { redirect: string; grant: { id: string } }, calls: { name: string; arguments: Record<string, unknown> }[]) => {
    await admin("approveApp", { id: allowed.grant.id, approve: true });
    const token = (await (await fetch(`${origin}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: client, redirect_uri: redirect, code: new URL(allowed.redirect).searchParams.get("code")!, code_verifier: "m".repeat(43) }).toString() })).json()) as { access_token: string };
    for (const params of calls) {
      const said = await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
      const body = (await said.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
      if (!said.ok || body.result?.isError) throw new Error(`an app's ${params.name}: ${said.status} ${body.result?.content?.[0]?.text ?? ""}`);
    }
  };
  let declinedAsk: string | null = null;
  if (routes.switchApps && routes.appConsent) {
    await admin("setPublicOrigin", { origin });
    await admin("switchApps", { on: true, asks: 1 });
    const claudeAt = "https://claude.example.test/api/mcp/auth_callback";
    const claude = await appAt("Claude", claudeAt, "mind:read chat connect");
    const claudes = await allowApp(claude.request, { scopes: ["mind:read", "chat", "connect"], agents: ["ada"], dailyUsd: 5, days: 30 });
    // Its asks, so Needs you and a task's thread show a connected app's beside your agents'.
    await admin("setConnector", { id: "notes", manifest: { id: "notes", label: "Notes", origin: "https://notes.example.test", tools: { post: { description: "Post a note.", method: "POST", path: "/notes", params: { text: { type: "string", required: true } }, class: "outward" } } } });
    await askAsApp(claude.client, claudeAt, claudes, [
      // (Declined below, where pictures are taken: its work given again says whose it is.)
      ...(SHOTS && !SHIFTS ? [{ name: "team_ask", arguments: { agent: "ada", title: "Tidy the importer's fixtures", goal: "Remove the fixtures no test reads any more, and say which.", budgetUsd: 0.5 } }] : []),
      { name: "team_ask", arguments: { agent: "ada", title: "Summarise the importer's open questions", goal: "Read the importer's notes and list what is still open, with who it waits on.\n\nFor each one, say where it was raised, what has been tried since, and what would settle it. Leave out what a later note already answers.\n\nKeep it to a page, grouped by who it waits on, the oldest first.", budgetUsd: 1 } },
      { name: "connector_call", arguments: { connector: "notes", tool: "post", args: { text: "Draft for the team" }, why: "The user asked me to share this." } },
    ]);
    await allowApp((await appAt("Cursor", "http://localhost:8787/callback", "mind:read sandbox")).request, { scopes: ["mind:read", "sandbox"], reads: "ledger", days: 7 });
    declinedAsk = ((await admin("team")).tasks as { id: string; title: string }[]).find((task) => task.title === "Tidy the importer's fixtures")?.id ?? null;
    if (declinedAsk) await admin("controlTeam", { task: declinedAsk, action: "stop" });
  }
  const gaveIn = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ role: "planner", save: true, messages: [{ role: "user", content: "DELEGATE_TWO: have the agents restore the last workspace and check the missing-file case." }] }),
  });
  let shippedTask: string | null = null;
  const givenChat = /"(cv_[A-Za-z0-9_-]{22})"/.exec(await gaveIn.text())?.[1] ?? null;
  if (!gaveIn.ok || !givenChat) throw new Error(`the chat that gives work wasn't made: ${gaveIn.status}`);
  await until("the chat that gives work to be answered", async () => (await admin("turns")).turns.length === 0);
  // Outside agents (A2A, where the checkout has them): two of someone else's, reference agents built from the spec
  // (packages/node/test/a2a-world.ts) on loopback, added as on your network: Trip Planner signed and allowed, Booking Desk
  // unsigned, asking before each task. A chat where your agent gives them three tasks.
  let outsideChat: string | null = null;
  if (routes.addOutsideAgent) {
    const { startWorld } = await from("packages/node/test/a2a-world.ts");
    const planner = startWorld({ name: "Trip Planner", signed: true, streaming: true });
    const desk = startWorld({ name: "Booking Desk" });
    held.push(() => planner.stop(), () => desk.stop());
    await admin("addOutsideAgent", { url: planner.url, network: true });
    await admin("setOutsideAgent", { id: "trip-planner", allow: true });
    await admin("addOutsideAgent", { url: desk.url, network: true });
    const outsideIn = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "planner", save: true, messages: [{ role: "user", content: "DELEGATE_OUTSIDE: plan three days in Lisbon with Trip Planner, and ask Booking Desk for a table on Friday." }] }),
    });
    outsideChat = /"(cv_[A-Za-z0-9_-]{22})"/.exec(await outsideIn.text())?.[1] ?? null;
    if (!outsideIn.ok || !outsideChat) throw new Error(`the chat that gives outside agents work wasn't made: ${outsideIn.status}`);
    await until("the chat that gives outside agents work to be answered", async () => (await admin("turns")).turns.length === 0);
    await until("the outside agents' tasks to rest", async () => ((await admin("outsideTasks")).tasks as { state: string }[]).every((task) => !["sending", "submitted", "working"].includes(task.state)));
  }
  // One of the tasks it gave, shipped once it ended (as your word on it does: its pull request), and one approval of
  // yours sent, with its receipt (as a connector writes one): their receipts, in its thread, under the card of what it
  // gave and in Needs you's recent decisions (where the checkout draws them).
  const restore = ((await admin("team")).tasks as { id: string; title: string }[]).find((task) => task.title === "Restore the last workspace");
  if (restore) {
    await until("the task it gave to end", ended(restore.id), 45_000).catch((error) => console.error((error as Error).message));
    // (As the node's markShipped writes it: its pull request on the task's own record, in team.db.)
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(home.dir, "team.db"));
    db.query("UPDATE team_jobs SET data = json_set(data, '$.shipped', json(?)) WHERE id = ?").run(JSON.stringify({ url: "https://github.com/acme/polykrom/pull/128", pr: 128 }), restore.id);
    db.close();
    shippedTask = restore.id;
  }
  // (Only where pictures are taken: Needs you's recent decisions, read after its parts, would otherwise move the place
  // the shifts watch; that is the page's own, and said apart.)
  const sent = `a_${"S".repeat(22)}`;
  if (SHOTS && !SHIFTS) started.store.emit(started.identity, "action.requested", { id: sent, connector: "github", tool: "create_pull_request", args: { title: "Restore the last workspace", base: "main" }, class: "outward", target: "acme/polykrom", by: "loop:release", why: "Open the pull request for the workspace restore.", expires: Date.now() + 3_600_000 });
  if (SHOTS && !SHIFTS) started.store.emit(started.identity, "action.decided", { id: sent, verdict: "approved", note: "Draft only, please." }, { trust: "owner" });
  if (SHOTS && !SHIFTS) started.store.emit(started.identity, "action.done", { id: sent, ok: true, status: 201, receipt: "201 Created\nhttps://github.com/acme/polykrom/pull/128" });
  // A kept chat (asked through the real chat route, answered by the stand-in), a run in hand and a key it asked for.
  const asked = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ role: "planner", save: true, tools: false, messages: [{ role: "user", content: "What is left before the release, in order?" }] }),
  });
  const conversation = /"(cv_[A-Za-z0-9_-]{22})"/.exec(await asked.text())?.[1];
  if (!asked.ok || !conversation) throw new Error(`the kept chat wasn't made: ${asked.status}`);
  await until("the kept chat's turn to end", async () => (await admin("turns")).turns.length === 0);
  PAGES.push({ name: "Kept chat", hash: `#/chat?c=${conversation}` });
  // A kept chat whose message carried a picture and a text (where the node takes files with a message): the app's icon,
  // and notes on it.
  let attachedChat: string | null = null;
  if (routes.uploadAttachment) {
    const up = async (name: string, type: string, bytes: Uint8Array) => (await admin("uploadAttachment", { name, type, data: Buffer.from(bytes).toString("base64") })).attachment;
    const drawing = await up("icon.png", "image/png", new Uint8Array(readFileSync(join(REPO, "apps/web/src/icon-192.png"))));
    const notes = await up("icon-notes.md", "text/plain", new TextEncoder().encode("# The icon\n\nThe app's icon, as the home screen shows it: 192 pixels square.\n"));
    const sent = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "planner", save: true, tools: false, messages: [{ role: "user", content: "Is this how the icon should look on a phone?", attachments: [drawing, notes] }] }),
    });
    attachedChat = /"(cv_[A-Za-z0-9_-]{22})"/.exec(await sent.text())?.[1] ?? null;
    if (!sent.ok || !attachedChat) throw new Error(`the kept chat with files wasn't made: ${sent.status}`);
    await until("the kept chat with files to be answered", async () => (await admin("turns")).turns.length === 0);
  }
  // Projects as T3 Code holds them, where the checkout has them (the projects page of 28 November 2026): one on your
  // Forgejo with its GitHub mirror, one pinned, one with no repository; an account of yours on each forge, written into
  // the node's log as a node of its own writes it (never added through addAccount, which asks the real forge whose a
  // token is); and a chat in one with a worktree of its own. An older checkout makes what its node takes.
  let projectChat: string | null = null;
  if (routes.accounts) {
    await admin("setProject", { id: "invincible", name: "Invincible", remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }, { name: "github", url: "https://github.com/wckdboy/invincible.git" }] });
    await admin("setProject", { id: "site", name: "Site", remotes: [{ name: "origin", url: "https://github.com/wckdboy/site.git" }], pinned: true });
    await admin("setProject", { id: "notes", name: "Notes", mode: "local" });
    const account = (id: string, kind: string, url: string, scopes: string[]) => started.store.emit(started.identity, "account.set" as never, { id, kind, url, login: "wckdboy", scopes, via: "token" } as never, { trust: "owner" } as never);
    account("ac_measureForgejoAccount0", "forgejo", "https://sovware.io", ["read:user", "write:repository"]);
    account("ac_measureGitHubAccount00", "github", "https://github.com", []);
  } else {
    await admin("setProject", { id: "invincible", name: "Invincible", repo: "https://sovware.io/wckdboy/invincible.git" });
    await admin("setProject", { id: "site", name: "Site", repo: "https://github.com/wckdboy/site.git" });
    await admin("setProject", { id: "notes", name: "Notes" });
  }
  {
    const sent = await fetch(`http://127.0.0.1:${port}${routes.chat!.path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "planner", save: true, tools: false, project: "invincible", messages: [{ role: "user", content: "Make sync resume after a dropped connection." }] }),
    });
    projectChat = /"(cv_[A-Za-z0-9_-]{22})"/.exec(await sent.text())?.[1] ?? null;
    await until("the project's chat to be answered", async () => (await admin("turns")).turns.length === 0);
    // (Its worktree, as a turn of its makes one on your agent's computer, where the node keeps a chat's.)
    const chats = started.chats as unknown as { setWorktree?: (id: string, worktree: unknown) => void; setPulls?: (id: string, pulls: unknown[]) => void };
    if (projectChat && chats.setWorktree) chats.setWorktree(projectChat, { environment: `vm:${started.identity.id}:0123456789`, path: "/work/worktrees/invincible/k3j9x2mq7wte", branch: "invincible/k3j9x2mq7wte", base: "origin/main", at: Date.now() });
    // (Its pull request, found from its branch, as its forge last said it: kept beside it. This node holds no account's
    // token, so it reads no forge.)
    if (projectChat && chats.setPulls) chats.setPulls(projectChat, [{ number: 12, state: "open", url: "https://sovware.io/wckdboy/invincible/pulls/12", title: "Make sync quicker under load", source: "branch", at: Date.now() }]);
  }
  await admin("runProgress", { run: "measure-1", goal: "Make sync resume after a dropped connection", state: "working", plan: "1. Reproduce the drop.\n2. Resume from the last acknowledged entry.\n3. Run the gate.", step: 3, maxSteps: 30, doing: "bun test packages/link", revisions: 0, gates: [{ command: "bun test packages/link", by: "owner", exitCode: null }] });
  await admin("requestSecret", { name: "github-token", purpose: "To open the pull request for the sync fix." });
  // What it knows of you (with routes any checkout has): a fact you kept, and one it noticed, waiting for you.
  await admin("remember", { text: "Short answers, the command first.", tags: ["about-you"] });
  const { token: noticer } = await admin("mintArm", { label: "measure-noticer" });
  await fetch(`http://127.0.0.1:${port}${routes.remember!.path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${noticer}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Writes in British English.", tags: ["about-you"] }),
  });
  // Your tripwires, where the checkout has them (an older one's Loops page has none to show).
  if (routes.setRule) {
    await admin("setRule", { name: "no-lockfiles", does: "refuse", words: ["*.lock", "package-lock.json"] });
    await admin("setRule", { name: "no-env-files", does: "halt", words: [".env*"] });
  }
  // A hosted MCP server from the library, added and waiting for your sign-in, where the checkout has the library (nothing
  // is asked of it over the network until you sign in).
  if (core.MCP_LIBRARY) await admin("setConnector", { id: "linear" });
  const team = await admin("team");
  const faces = Object.fromEntries(team.agents.map((member: { id: string }) => [member.id, core.avatarExpression(member, team, Date.now())]));

  // ---------- the app's files as the node sends them ----------
  const assets = await buildAssets();
  const sizeOf = async (path: string) => {
    const size = async (accept: string | null) => (await assets.serve(path, new Request(`${origin}${path}`, { headers: accept ? { "accept-encoding": accept } : {} })).arrayBuffer()).byteLength;
    return { path, raw: await size(null), gzip: await size("gzip"), brotli: await size("br") };
  };

  // ---------- a paired browser ----------
  chrome = await Chrome.launch(join(tmp, "chrome"));
  const browser = chrome;
  const { targetInfos } = await browser.send("Target.getTargets");
  const { sessionId: page } = await browser.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
  const wire = new Map<string, Wire & { done: boolean }>();
  const workers = new Set<string>();
  /** When each request of the page's was asked, until it is answered; and when each service worker began to wait to be
   * let run, until it is: what a wait that gives up says is still outstanding. */
  const askedAt = new Map<string, number>();
  const starting = new Map<string, number>();
  let profile: Profile = "laptop";
  let lastTraffic = Date.now();
  const line = (name: Profile) => ({ offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, ...(PROFILES[name].network ?? {}) });
  /** How many requests --hold held: said at the end, so a hold that caught nothing is never taken for one that did. */
  let holds = 0;
  browser.on(({ method, params, sessionId }) => {
    if (method === "Target.attachedToTarget" && params.targetInfo.type === "service_worker") {
      // A service worker waits for us at its start, so none of its requests are missed, and it is on the same line as the page.
      workers.add(params.sessionId);
      starting.set(params.sessionId, Date.now());
      void browser
        .send("Network.enable", {}, params.sessionId)
        .then(() => (HOLD ? browser.send("Fetch.enable", { patterns: [{ urlPattern: `*${HOLD.path}*` }] }, params.sessionId) : undefined))
        .then(() => browser.send("Network.emulateNetworkConditions", line(profile), params.sessionId))
        .then(() => browser.send("Runtime.runIfWaitingForDebugger", {}, params.sessionId))
        .then(() => void starting.delete(params.sessionId))
        .catch(() => {});
      return;
    }
    if (method === "Target.detachedFromTarget") {
      workers.delete(params.sessionId);
      starting.delete(params.sessionId);
    }
    // (--hold: a held request goes once its time is up.)
    if (method === "Fetch.requestPaused" && HOLD) {
      holds++;
      setTimeout(() => void browser.send("Fetch.continueRequest", { requestId: params.requestId }, sessionId).catch(() => {}), HOLD.ms);
      return;
    }
    if (!method.startsWith("Network.") || (sessionId !== page && !workers.has(sessionId ?? ""))) return;
    const key = `${sessionId}:${params.requestId}`;
    // (What comes on a stream the page keeps open is not the page loading.)
    if (!(method === "Network.dataReceived" && wire.get(key)?.stream)) lastTraffic = Date.now();
    if (method === "Network.requestWillBeSent" && params.request.url.startsWith(origin)) {
      wire.set(key, { path: new URL(params.request.url).pathname, status: 0, bytes: 0, encoding: "", by: sessionId === page ? "page" : "service worker", from: "network", done: false });
      askedAt.set(key, Date.now());
    } else if (method === "Network.responseReceived" && wire.has(key)) {
      const entry = wire.get(key)!;
      entry.status = params.response.status;
      entry.encoding = params.response.headers["content-encoding"] ?? params.response.headers["Content-Encoding"] ?? "";
      entry.from = params.response.fromServiceWorker ? "service worker" : params.response.fromDiskCache || params.response.fromPrefetchCache ? "cache" : "network";
      if (params.response.mimeType === "text/event-stream") entry.stream = true;
    } else if ((method === "Network.loadingFinished" || method === "Network.loadingFailed") && wire.has(key)) {
      Object.assign(wire.get(key)!, { bytes: params.encodedDataLength ?? 0, done: true });
      askedAt.delete(key);
    }
  });
  await browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "service_worker" }] });
  for (const domain of ["Page", "Runtime", "Network", "Performance", "Log"]) await browser.send(`${domain}.enable`, {}, page);
  // What the page prints and throws, since it was last opened: kept if a wait on it gives up (gave-up.ts).
  const pageSaid: PageSaid[] = [];
  browser.on(({ method, params, sessionId }) => {
    if (sessionId !== page) return;
    const one = (kind: string, text: string) => void (pageSaid.length < 200 && pageSaid.push({ at: Date.now(), kind, text: text.slice(0, 600) }));
    if (method === "Runtime.exceptionThrown") one("exception", params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    else if (method === "Runtime.consoleAPICalled") one(params.type === "error" || params.type === "warning" ? params.type : "log", params.args.map((arg: { value?: unknown; description?: string }) => String(arg.value ?? arg.description ?? "")).join(" "));
    else if (method === "Log.entryAdded") one(params.entry.level === "error" ? "error" : "log", `${params.entry.source}: ${params.entry.text}`);
  });
  if (HOLD) await browser.send("Fetch.enable", { patterns: [{ urlPattern: `*${HOLD.path}*` }] }, page);
  await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${watchPage.toString()})()` }, page);
  const evaluate = async <T = any>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await browser.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, page);
    if (exceptionDetails) throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value as T;
  };
  const navigate = async (url: string): Promise<void> => {
    await browser.send("Page.navigate", { url }, page);
  };
  // (A stream the page keeps open, the node's live stream among them, is quiet when nothing comes on it.)
  const quiet = (ms: number) => until("the network to go quiet", () => Date.now() - lastTraffic > ms && [...wire.values()].every((entry) => entry.done || entry.stream), 30_000);

  // Rio's desktop shows a stand-in page, drawn here once at the desktop's own size (1280×800) as the JPEG its VM sends.
  await browser.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, page);
  await navigate(`data:text/html;charset=utf-8,${encodeURIComponent(DESKTOP_PAGE)}`);
  await sleep(400);
  desktopShot = await screenshot((signal) => browser.send("Page.captureScreenshot", { format: "jpeg", quality: 72 }, page, signal), "Rio's desktop's stand-in page");

  // The real pairing page: the code it shows is compared with the node's before anything is approved.
  const invite = await admin("createInvite", { kind: "client", origin, scopes: core.CLIENT_DEFAULT_SCOPES });
  await navigate(invite.url);
  await until("the pairing page", () => evaluate(`Boolean(document.querySelector("form.card button[type=submit]"))`));
  await evaluate(`document.querySelector("form.card button[type=submit]").click()`);
  await until("the page's code", () => evaluate(`Boolean(document.querySelector(".sas"))`));
  const pageCode = await evaluate<string>(`[...document.querySelectorAll(".sas span")].map((s) => s.textContent).join("")`);
  await until("the node's pending pairing", async () => (await admin("pairings")).pairings.length === 1);
  const [pending] = (await admin("pairings")).pairings;
  if (String(pending.sas).replace(/\s+/g, "") !== pageCode) throw new Error("the page's code and the node's differ: nothing approved");
  await admin("approvePairing", { invite: pending.invite, device: pending.device });
  await until("the app after pairing", () => evaluate(`Boolean(document.querySelector(".shell"))`));

  // ---------- loading a page ----------
  let inset = false;
  const setProfile = async (name: Profile): Promise<void> => {
    profile = name;
    const p = PROFILES[name];
    await browser.send("Emulation.setDeviceMetricsOverride", { width: p.width, height: p.height, deviceScaleFactor: p.scale, mobile: p.mobile }, page);
    await browser.send("Emulation.setTouchEmulationEnabled", { enabled: p.mobile }, page);
    await browser.send("Emulation.setCPUThrottlingRate", { rate: p.cpu }, page);
    // A screen's inset where the profile has one (a notch), and none again after it. A Chrome that can't emulate one
    // can't measure that profile, and stops saying so.
    if (p.inset) {
      await browser.send("Emulation.setSafeAreaInsetsOverride", { insets: p.inset }, page).catch((error: Error) => {
        throw new Error(`this Chrome can't give a screen an inset (Emulation.setSafeAreaInsetsOverride), which the ${name} profile needs: ${error.message}`);
      });
      inset = true;
    } else if (inset) {
      await browser.send("Emulation.setSafeAreaInsetsOverride", { insets: {} }, page);
      inset = false;
    }
    for (const session of [page, ...workers]) await browser.send("Network.emulateNetworkConditions", line(name), session).catch(() => {});
  };
  const forget = async (): Promise<void> => {
    await navigate("about:blank");
    await sleep(100);
    await browser.send("Network.clearBrowserCache", {}, page);
    // The device key (IndexedDB) stays: this is a paired browser that has never opened the app.
    await browser.send("Storage.clearDataForOrigin", { origin, storageTypes: "service_workers,cache_storage" }, page);
    await sleep(200);
  };
  /**
   * What the page showed when a wait on it gave up, and what it still waited for: the app's shell, the page's heading and
   * its loading placeholders, whether it had painted and still drew frames, its words; every request it made that wasn't
   * answered, and for how long; a service worker not yet let run; what Chrome said on stderr since the wait began
   * (`since`, its mark); the machine's load. So a wait that ends tells an answer that never came from frames that
   * stopped, a page that never started, or a machine too loaded to say. (The page is asked for 5 s at most: one that
   * can't answer is said to be so.)
   */
  const showing = async (since: number): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const seen = await Promise.race([
      evaluate<{ shell: boolean; heading: string | null; placeholders: number; painted: boolean; drawing: boolean; words: string }>(`(async () => {
        const main = document.querySelector(".shell main");
        const drawing = await new Promise((done) => { requestAnimationFrame(() => done(true)); setTimeout(() => done(false), 1000); });
        return {
          shell: Boolean(document.querySelector(".shell")),
          heading: main?.querySelector(".page-head h1")?.textContent?.trim() || null,
          placeholders: main ? main.querySelectorAll(".skeleton").length : 0,
          painted: performance.getEntriesByName("first-contentful-paint").length > 0,
          drawing,
          words: ((main ?? document.body)?.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, 200),
        };
      })()`).catch((error: Error) => `couldn't be asked: ${error.message}`),
      new Promise<string>((done) => (timer = setTimeout(() => done("couldn't be asked in 5 s"), 5000))),
    ]);
    clearTimeout(timer);
    const now = Date.now();
    const seenAs =
      typeof seen === "string"
        ? `the page ${seen}`
        : `the page showed ${[seen.shell ? "the app's shell" : "no shell", seen.heading ? `its heading "${seen.heading}"` : "no heading", `${seen.placeholders} loading placeholder${seen.placeholders === 1 ? "" : "s"}`, seen.painted ? "painted" : "nothing painted", seen.drawing ? "frames drawn" : "no frame drawn in 1 s"].join(", ")}${seen.words ? `, saying "${seen.words}"` : ""}`;
    const unanswered = [...wire].filter(([, w]) => !w.done && !w.stream).map(([key, w]) => `${w.path} (${w.by}, ${((now - (askedAt.get(key) ?? now)) / 1000).toFixed(1)} s)`);
    const paused = [...starting.values()].map((at) => `a service worker not yet let run, ${((now - at) / 1000).toFixed(1)} s`);
    const said = browser.saidSince(since);
    // (Kept whole, beside the words: what it is, what it printed and threw, Chrome's next seconds, its picture.)
    const kept = await keepGaveUp({
      dir: mkdtempSync(join(tmpdir(), "invincible-web-gave-up-")),
      evaluate,
      send: (method, params, session) => browser.send(method, params, session),
      on: browser.on.bind(browser),
      off: browser.off.bind(browser),
      page,
      said: pageSaid,
      wire: [...wire.entries()],
    }).catch((error: Error) => ({ dir: `nowhere: ${error.message}`, said: null }));
    return [seenAs, `the page said ${kept.said ? `"${kept.said}"` : "nothing"}`, `kept in ${kept.dir}`, unanswered.length ? `unanswered: ${unanswered.join(", ")}` : "every request it made answered", ...paused, `Chrome said ${said ? `"${said}"` : "nothing"} meanwhile`, `the machine's load ${loadavg()[0]!.toFixed(0)}`].join("; ");
  };
  const usable = (hash: string) => {
    const since = browser.mark();
    return until(`${hash} to be usable`, () => evaluate(`window.__measure?.usable != null && performance.getEntriesByName("first-contentful-paint").length > 0`), 45_000, () => showing(since));
  };
  const open = async (hash: string, settle: boolean): Promise<Load> => {
    await navigate("about:blank");
    await sleep(100);
    wire.clear();
    pageSaid.length = 0;
    await navigate(`${origin}/${hash}`);
    await usable(hash);
    const marks = await evaluate<Omit<Load, "wire">>(`({ ...window.__measure, paint: performance.getEntriesByName("first-contentful-paint")[0].startTime, nodes: document.querySelectorAll("*").length })`);
    // A first visit goes on after the page is usable: the service worker installs and fetches the shell again.
    if (settle) {
      await until("the service worker", () => evaluate(`navigator.serviceWorker.getRegistration().then((r) => r?.active?.state === "activated")`), 30_000);
      await quiet(700);
    }
    return { ...marks, wire: [...wire.values()].map(({ done: _done, ...entry }) => entry) };
  };

  /*
   * Where the main thread's time goes on a first visit, up to "usable": one load with Chrome's own
   * trace on, each stretch of work counted once under what it was (its own time, without what it called).
   */
  const WORK: [string, RegExp][] = [
    ["script", /^(v8\.|V8\.|EvaluateScript|FunctionCall|RunMicrotasks|TimerFire|EventDispatch|XHR|FireAnimationFrame|MinorGC|MajorGC)/],
    ["style", /^(UpdateLayoutTree|ScheduleStyleRecalculation)/],
    ["layout", /^Layout$/],
    ["paint", /^(Paint|PrePaint|Layerize|Commit|UpdateLayer|CompositeLayers|RasterTask|Decode)/],
    ["parsing", /^(ParseHTML|ParseAuthorStyleSheet|DecodedDataDocumentParser)/],
  ];
  const traced = async (hash: string): Promise<Record<string, number>> => {
    await forget();
    const events: any[] = [];
    let complete = () => {};
    const done = new Promise<void>((resolve) => (complete = resolve));
    const listen = ({ method, params }: CdpEvent) => {
      if (method === "Tracing.dataCollected") events.push(...params.value);
      else if (method === "Tracing.tracingComplete") complete();
    };
    browser.on(listen);
    await browser.send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline", "v8", "blink.user_timing", "loading"] } });
    await navigate(`${origin}/${hash}`);
    await usable(hash);
    const at = await evaluate<number>(`window.__measure.usable`);
    await browser.send("Tracing.end");
    await done;
    browser.off(listen);
    // The page's own main thread: the one its navigation started on.
    const start = events.findLast((e) => e.name === "navigationStart" && String(e.args?.data?.documentLoaderURL ?? "").startsWith(origin));
    if (!start) throw new Error("the trace has no navigation start for the page");
    const main = events.filter((e) => e.ph === "X" && e.pid === start.pid && e.tid === start.tid && e.ts >= start.ts && e.ts <= start.ts + at * 1000).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    const own = new Map<any, number>(main.map((e) => [e, e.dur]));
    const open: any[] = [];
    for (const e of main) {
      while (open.length && open.at(-1).ts + open.at(-1).dur <= e.ts) open.pop();
      if (open.length) own.set(open.at(-1), own.get(open.at(-1))! - e.dur);
      open.push(e);
    }
    const spent: Record<string, number> = Object.fromEntries([...WORK.map(([kind]) => [kind, 0]), ["other", 0]]);
    for (const [e, micros] of own) spent[WORK.find(([, names]) => names.test(e.name))?.[0] ?? "other"]! += Math.max(0, micros) / 1000;
    return spent;
  };

  const results: Record<string, { cold: Summary; warm: Summary; work: Record<string, number> }> = {};
  let firstVisit: Wire[] = [];
  for (const name of LOADED) {
    await setProfile(name);
    for (const target of PAGES) {
      const cold: Load[] = [];
      const warm: Load[] = [];
      if (!RUNS || REST) continue;
      for (let run = 0; run < RUNS; run++) {
        await forget();
        cold.push(await open(target.hash, true));
        warm.push(await open(target.hash, false));
      }
      if (name === "laptop" && target === PAGES[0]) firstVisit = cold[0]!.wire;
      const traces = [await traced(target.hash), await traced(target.hash), await traced(target.hash)];
      const work = Object.fromEntries(Object.keys(traces[0]!).map((kind) => [kind, Math.round(median(traces.map((t) => t[kind]!)) * 10) / 10]));
      results[`${target.name} · ${name}`] = { cold: summary(cold), warm: summary(warm), work };
      console.error(`measured ${target.name} on the ${name} profile`);
    }
  }

  // ---------- what Chat and the agents cost while nothing changes ----------
  // (On this machine as it is: a slowed processor drops frames, and so hides the work an animation asks for.)
  await setProfile("laptop");
  const work = async (): Promise<Record<string, number>> => Object.fromEntries((await browser.send("Performance.getMetrics", {}, page)).metrics.map((metric: { name: string; value: number }) => [metric.name, metric.value]));
  /** Processor seconds so far: of the renderers (the page's, and any other open) and of every process. */
  const processors = async (): Promise<{ renderer: number; all: number }> => {
    const { processInfo } = (await browser.send("SystemInfo.getProcessInfo")) as { processInfo: { type: string; cpuTime: number }[] };
    const sum = (list: { cpuTime: number }[]) => list.reduce((total, process) => total + process.cpuTime, 0);
    return { renderer: sum(processInfo.filter((process) => process.type === "renderer")), all: sum(processInfo) };
  };
  const rest = async (hash: string) => {
    await open(hash, false);
    await sleep(1500);
    const before = await work();
    const cpuBefore = await processors();
    await sleep(10_000);
    const after = await work();
    const cpuAfter = await processors();
    const perSecond = (metric: string) => Math.round((after[metric]! - before[metric]!) * 1000) / 10;
    return {
      animations: await evaluate<number>(`document.getAnimations().filter((a) => a.playState === "running").length`),
      mainThread: perSecond("TaskDuration"),
      script: perSecond("ScriptDuration"),
      style: perSecond("RecalcStyleDuration"),
      layout: perSecond("LayoutDuration"),
      // (Processor seconds over ten seconds, as ms a second.)
      renderer: Math.round((cpuAfter.renderer - cpuBefore.renderer) * 1000) / 10,
      browser: Math.round((cpuAfter.all - cpuBefore.all) * 1000) / 10,
    };
  };
  const chatAtRest = RUNS || REST ? await rest("#/chat") : null;
  const atRest = RUNS || REST
    ? {
        ...(await rest("#/team")),
        avatars: await evaluate<number>(`document.querySelectorAll(".worker-avatar").length`),
        avatarElements: await evaluate<number>(`document.querySelectorAll(".worker-avatar, .worker-avatar *").length`),
      }
    : null;
  /**
   * What a page asks the node for while it stays open and nobody touches it: every request in a minute (the page's and
   * its service worker's), by path, from a second and a half after it is usable. A stream it keeps open counts once,
   * when it is opened (or opened again) within that minute.
   */
  const askedAtRest = async (hash: string) => {
    await open(hash, false);
    await sleep(1500);
    wire.clear();
    await sleep(60_000);
    const paths = new Map<string, number>();
    for (const entry of wire.values()) paths.set(entry.path, (paths.get(entry.path) ?? 0) + 1);
    return { requests: wire.size, paths: Object.fromEntries([...paths].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) };
  };
  const chatAsked = RUNS || REST ? await askedAtRest("#/chat") : null;
  const agentsAsked = RUNS || REST ? await askedAtRest("#/team") : null;
  // A task's own thread: Ada's at work (held at its first command), and Noa's ended, verified.
  const taskAsked = RUNS || REST ? await askedAtRest(`#/task/${first.id}`) : null;
  const endedAsked = RUNS || REST ? await askedAtRest(`#/task/${kept.id}`) : null;
  /**
   * Whether a page at rest read only as the live stream said its topics moved, by the rule the phones are held to
   * (apps/android/scripts/perf.ts): its room, and a task's trail (the node writes each line with its task's entry in the
   * team), no oftener than the team is read; what is under way in a chat no oftener than the team and the chats are (each
   * one more: a move just before the minute began). Empty: it did.
   */
  const onATimer = (paths: Record<string, number>): string[] => {
    const n = (path: string) => paths[path] ?? 0;
    const why: string[] = [];
    if (n("/api/team/room") > n("/api/team") + 1) why.push(`its room read ${n("/api/team/room")} times, the team ${n("/api/team")}`);
    if (n("/api/team/trail") > n("/api/team") + 1) why.push(`a trail read ${n("/api/team/trail")} times, the team ${n("/api/team")}`);
    if (n("/api/conversations/underway") > n("/api/team") + n("/api/turns") + 1) why.push(`what is under way read ${n("/api/conversations/underway")} times, the team and the chats ${n("/api/team") + n("/api/turns")}`);
    return why;
  };

  // ---------- what moves on screen once it is there ----------
  // Each place, and the primary's, an agent's and a room's timeline, opened as a returning visit opens it (the service worker
  // holds the shell), on each profile, SHIFT_RUNS times; watched from its first frame until SETTLE_MS after it is usable.
  // A place's score is the sum of every layout shift (its cumulative layout shift; nothing touches it meanwhile); what moved is said
  // with it, the most first. Before the screenshots, which give an agent work: every checkout is seen in the same state.
  const SETTLE_MS = 3000;
  const shiftPlaces = [
    ...places.map((place) => ({ name: place.id, hash: `#/${place.id}` })),
    { name: "primary", hash: `#/chat?c=${conversation}` },
    { name: "agent", hash: `#/team?room=${own.ada}` },
    { name: "room", hash: "#/team?room=forge" },
  ].filter((place) => wanted(place.name));
  // Settings' groups that read the node, each at its own address (the lead's ask of 29 November 2026: every route Settings
  // reads held in turn): watched only when --places names them, so the scorecard's places stay what they are.
  for (const group of ["projects", "accounts", "environments", "keys", "providers", "permissions", "notifications", "appearance", "device", "about"]) {
    if (ONLY?.includes(`settings-${group}`)) shiftPlaces.push({ name: `settings-${group}`, hash: `#/settings/${group}` });
  }
  // A chat in a project, its own branch and pull request in its bar and its thread marked on the desk (the projects
  // page's polish, 29 November 2026): watched when --places names it.
  if (projectChat && ONLY?.includes("project-chat")) shiftPlaces.push({ name: "project-chat", hash: `#/chat?c=${projectChat}` });
  interface Shifted {
    /** The place's score on each load. */
    scores: number[];
    median: number;
    max: number;
    /** What moved, with its share of the score summed over the loads, the most first. */
    moved: { what: string; score: number }[];
  }
  const shifted: Record<string, Partial<Record<Profile, Shifted>>> = {};
  /** The profiles watched (--shift-profiles; every one by default), in their order. */
  const watched = (Object.keys(PROFILES) as Profile[]).filter((profile) => !SHIFT_PROFILES || SHIFT_PROFILES.includes(profile));
  for (const name of SHIFTS ? watched : []) {
    await setProfile(name);
    await open("#/team", false);
    for (const place of shiftPlaces) {
      const scores: number[] = [];
      const moved = new Map<string, number>();
      for (let run = 0; run < SHIFT_RUNS; run++) {
        // (A new chat at #/chat, not the kept one a load before left open.)
        await evaluate(`try { localStorage.removeItem("invincible:open-chat") } catch {}`);
        await open(place.hash, false);
        await sleep(SETTLE_MS);
        const seen = await evaluate<{ value: number; moved: string[] }[]>(`window.__measure.shifts`);
        scores.push(seen.reduce((sum, shift) => sum + shift.value, 0));
        for (const shift of seen) for (const what of shift.moved) moved.set(what, (moved.get(what) ?? 0) + shift.value / shift.moved.length);
      }
      const round = (n: number) => Math.round(n * 10_000) / 10_000;
      (shifted[place.name] ??= {})[name] = {
        scores: scores.map(round),
        median: round(median(scores)),
        max: round(Math.max(...scores)),
        moved: [...moved].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([what, score]) => ({ what, score: round(score) })),
      };
    }
    console.error(`watched every place for shifts on the ${name} profile`);
  }
  if (SHIFTS) {
    const rows = [["place", ...watched.map((name) => `${name} (median, max)`), "what moved most"]];
    for (const [place, profiles] of Object.entries(shifted)) {
      const most = Object.values(profiles).flatMap((p) => p!.moved).sort((a, b) => b.score - a.score)[0];
      rows.push([place, ...watched.map((name) => { const p = profiles[name]!; return `${p.median.toFixed(4)}  ${p.max.toFixed(4)}`; }), most ? `${most.what} (${most.score})` : ""]);
    }
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
    console.log(`\nLayout shift per place, ${SHIFT_RUNS} returning visits each, watched until ${SETTLE_MS / 1000} s after usable (the sum of every shift):`);
    console.log(rows.map((row) => row.map((cell, column) => (column && column < row.length - 1 ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join("  ")).join("\n"));
  }

  // ---------- where a list's search and + sit ----------
  // (The owner's word of 28 November 2026: a phone's and a tablet's list has its search and + at the bottom right, within a
  // thumb's reach. On each screen that shows that list, a phone's (its home, #/list, since 30 November 2026; a drawer
  // before) and a tablet's sidebar (#/list opens the chat beside it there), where the top of each is, as a share of the
  // screen's height: how many of the two sit above the bottom quarter, or aren't there, is the screen's number. 0: both
  // within.)
  const reach: Partial<Record<Profile, { out: number; top: { search: number | null; plus: number | null } }>> = {};
  for (const name of SHIFTS ? (["phone", "tablet", "notched"] as const) : []) {
    await setProfile(name);
    await open("#/list", false);
    const shown = `[...document.querySelectorAll(".list-search, .list-plus")].filter((el) => el.getClientRects().length).length === 2`;
    await until(`the list's search and + on the ${name} profile`, () => evaluate(shown), 10_000).catch(() => {});
    const top = await evaluate<{ search: number | null; plus: number | null }>(
      `(() => { const top = (selector) => { const el = [...document.querySelectorAll(selector)].find((one) => one.getClientRects().length); return el ? Math.round((el.getBoundingClientRect().top / innerHeight) * 1000) / 1000 : null; }; return { search: top(".list-search"), plus: top(".list-plus") }; })()`,
    );
    reach[name] = { out: Object.values(top).filter((at) => at === null || at < 0.75).length, top };
  }
  if (SHIFTS) console.log(`\nA list's search and + (top, as a share of the screen's height; the bottom quarter from 0.75): ${Object.entries(reach).map(([name, r]) => `${name} search ${r!.top.search ?? "none"}, + ${r!.top.plus ?? "none"}`).join("; ")}.`);

  // ---------- screenshots ----------
  // (The same addresses on any checkout: an older app is shown at the same places. Each waits for what it is there to show.)
  const shots: string[] = [];
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await setProfile("laptop");
    // The sheets and forms the places open, and the modes a place has: what opens each (a button's words, or a script).
    const press = (...labels: string[]) =>
      `(() => { const all = [...document.querySelectorAll("button, a.btn, [role=option]")].filter((el) => el.getClientRects().length); const el = ${JSON.stringify(labels)}.map((label) => all.find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label)).find(Boolean); if (!el) throw new Error("nothing to press: " + ${JSON.stringify(labels.join(" / "))}); el.click(); })()`;
    // A task's proof line pressed once its thread has drawn it (since 29 November 2026 a button that opens its summary:
    // a phone's sheet, a desk's panel on Proof); an older checkout's line is a fold, opened by the step before it.
    // The card of what it gave, its run's timeline opened (since 29 November 2026), once the card is drawn.
    const RUN_TIMELINE = `new Promise((done) => { const at = Date.now(); const look = () => { const fold = document.querySelector(".turn.assistant .given-more"); if (fold) { fold.open = true; done(true); } else if (Date.now() - at > 15000) done(false); else setTimeout(look, 100); }; look(); })`;
    const PROOF_SEAL = `new Promise((done) => { const at = Date.now(); const look = () => { const seal = document.querySelector("button.proof-seal"); if (seal) { seal.click(); done(true); } else if (Date.now() - at > 15000) done(false); else setTimeout(look, 100); }; look(); })`;
    /** The same, among what's inside `within` alone: a page's own button, where the desk beside it has one of the same words. */
    const pressIn = (within: string, ...labels: string[]) =>
      `(() => { const all = [...document.querySelectorAll(${JSON.stringify(["button", "a.btn", "[role=option]"].map((what) => `${within} ${what}`).join(", "))})].filter((el) => el.getClientRects().length); const el = ${JSON.stringify(labels)}.map((label) => all.find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label)).find(Boolean); if (!el) throw new Error("nothing to press in ${within}: " + ${JSON.stringify(labels.join(" / "))}); el.click(); })()`;
    // (⌘ on a Mac, Ctrl elsewhere, as the app reads them: lib/keys.ts. Both at once is neither, a Mac's ⌃⌘ the system's.)
    const key = (k: string, meta = false) =>
      `(() => { const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent); document.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, code: ${JSON.stringify(/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : /^[0-9]$/.test(k) ? `Digit${k}` : "")}, metaKey: ${meta} && mac, ctrlKey: ${meta} && !mac, bubbles: true })); })()`;
    /** A view: where, what it waits for, this device's choices it is shot with (localStorage, cleared after), what is
     * pressed once it is there, and what the node is told before it and after (a route an older node lacks skips it). */
    interface View {
      name: string;
      hash: string;
      /** Its address made anew each time it is opened, where one is used up by it. */
      request?: () => Promise<string>;
      wait?: string;
      prefs?: Record<string, string>;
      steps?: string[];
      around?: { route: string; before: unknown; after: unknown };
    }
    /** A button in Settings' open group, by its words (in the row that names `row`, where one is named). */
    const inPanel = (label: string, row?: string) =>
      `(() => { const rows = [...document.querySelectorAll(".settings-panel .item")].filter((one) => ${JSON.stringify(row ?? "")} === "" || one.querySelector(".item-title")?.textContent.trim() === ${JSON.stringify(row ?? "")}); const el = (rows.length ? rows : [document.querySelector(".settings-panel")]).flatMap((one) => one ? [...one.querySelectorAll("button")] : []).find((b) => b.textContent.trim() === ${JSON.stringify(label)} || b.getAttribute("aria-label") === ${JSON.stringify(label)}) ?? [...document.querySelectorAll(".settings-panel button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)}); if (!el) throw new Error("nothing to press in Settings: " + ${JSON.stringify(label)}); el.click(); })()`;
    // A request to connect made now, so it is still waiting (ten minutes) when its page is shot.
    const asking = routes.switchApps ? (await appAt("ChatGPT", "https://chatgpt.example.test/connector/oauth_callback", "mind:read chat connect")).request : "";
    /** A connected app's row in Needs you, opened once its list has loaded (a phone's sheet opens before it has). */
    const openApps = (kind: string) =>
      `new Promise((done) => { const until = performance.now() + 15000; const look = () => { const row = document.querySelector(".decision[data-app][data-kind=${kind}] .decision-open"); if (row) { row.click(); done(); } else if (performance.now() > until) done(); else setTimeout(look, 50); }; look(); })`;
    /** Its one answer pressed there, the same. */
    const answerApps = (kind: string) => openApps(kind).replace(".decision-open", ".answer");
    /** Waits until something of this selector begins or ends with these words (an app's name is quoted text, with no mark of its own). */
    const saying = (selector: string, words: string) =>
      `new Promise((done) => { const until = performance.now() + 15000; const look = () => { if ([...document.querySelectorAll(${JSON.stringify(selector)})].some((el) => el.textContent.trim().startsWith(${JSON.stringify(words)}) || el.textContent.trim().endsWith(${JSON.stringify(words)})) || performance.now() > until) done(); else setTimeout(look, 50); }; look(); })`;
    const views: View[] = [
      // Connected apps (views/apps.ts): the consent page an app sends your browser to, and the apps in Settings → Permissions.
      ...(asking
        ? [
            { name: "apps-consent", hash: `#/apps/allow/${asking}`, wait: ".solo-card.consent .consent-scope" },
            // (Allowed, from a device that may approve what it asked for too: that step, a request of its own each time.)
            { name: "apps-approve", hash: "", request: () => appAt("ChatGPT", "https://chatgpt.example.test/connector/oauth_callback", "mind:read chat connect sandbox").then((one) => `#/apps/allow/${one.request}`), steps: ["new Promise((done) => setTimeout(done, 1200))", press("Allow"), saying(".consent-head h1", "is allowed")], wait: ".solo-card.consent .consent-head" },
            { name: "settings-apps", hash: "#/settings/permissions", steps: [saying(".settings-panel .item-title", "“")], wait: ".settings-panel .item-title" },
            // (An app's ask: its task's thread, the whole of it before a yes, and its call's whole card; and its work given again.)
            { name: "apps-ask-task", hash: "#/inbox", steps: [openApps("proposal")], wait: ".thread-ask .callout" },
            { name: "apps-ask-whole", hash: "#/inbox", steps: [answerApps("proposal")], wait: "dialog .ask-whole" },
            { name: "apps-ask-call", hash: "#/inbox", steps: [openApps("action")], wait: "dialog .quote" },
            ...(declinedAsk ? [{ name: "apps-again", hash: `#/task/${declinedAsk}`, steps: ["new Promise((done) => setTimeout(done, 1200))", press("Give again…")], wait: "dialog .callout" }] : []),
          ]
        : []),
      { name: "agents", hash: "#/team" },
      // Settings' ten groups and what its new ones hold, and the sheets they open (the projects page of 28 November 2026),
      // where the checkout has them: at the same addresses an older one shows its own Settings at.
      // (A group's rows are the kit's .item, in the page or, on a tablet, in Settings' sheet over the chat.)
      { name: "settings-projects", hash: "#/settings/projects", wait: ".settings-panel .item, .settings-panel .empty" },
      { name: "settings-accounts", hash: "#/settings/accounts", wait: ".settings-panel .item" },
      { name: "settings-environments", hash: "#/settings/environments", wait: ".settings-panel .item" },
      ...(routes.accounts
        ? [
            { name: "sheet-add-account", hash: "#/settings/accounts", steps: [press("Add an account")], wait: "dialog[open] .segmented" },
            { name: "sheet-add-account-github-sign-in", hash: "#/settings/accounts", steps: [press("Add an account"), press("Sign in with GitHub")], wait: "dialog[open] .callout" },
            // (Invincible's: two remotes, the one that stands for it marked.)
            { name: "sheet-project-remotes", hash: "#/settings/projects", steps: [inPanel("Edit", "Invincible")], wait: "dialog[open] .remote-row + .remote-row" },
            {
              name: "sheet-project-refused",
              hash: "#/settings/projects",
              steps: [
                inPanel("New project"),
                // (The sheet opened last: on a tablet, Settings is a sheet itself, under it.)
                `(() => { const sheet = [...document.querySelectorAll("dialog[open]")].at(-1); const set = (el, value) => { el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); }; set(sheet.querySelector("input.input:not(.remote-name):not(.remote-url)"), "Wiki"); set(sheet.querySelector(".remote-url"), "https://wckdboy:FAKE-measure-token-0000@sovware.io/wckdboy/wiki.git"); })()`,
                press("Make project"),
              ],
              wait: "dialog[open] .field-error:not(:empty)",
            },
          ]
        : []),
      ...(projectChat
        ? [
            { name: "project-chat", hash: `#/chat?c=${projectChat}`, wait: ".turn.assistant" },
            { name: "mac-project-chat", hash: `#/chat?c=${projectChat}`, steps: [`document.documentElement.dataset.shell = "mac"`], wait: ".desk-composer-context .tech:not([hidden])" },
            // (Its branch pressed: its worktree said under the bar.)
            { name: "project-chat-worktree", hash: `#/chat?c=${projectChat}`, steps: [press("invincible/k3j9x2mq7wte")], wait: ".chat-sub-details:not([hidden])" },
          ]
        : []),
      // The agents as a list (this device's choice).
      { name: "agents-list", hash: "#/team", prefs: { "invincible:agents-view": "list" } },
      { name: "primary", hash: `#/chat?c=${conversation}`, wait: ".turn.assistant" },
      // A new chat with it: its orb, large, and what it asks you under it (where the checkout has it).
      { name: "primary-welcome", hash: "#/chat", steps: [press("Chat options"), press("New chat")], wait: ".chat-hero" },
      // Your agent's mark in pearl glass (this device's choice, Settings): its welcome's, large, and its row among the agents.
      { name: "primary-pearl", hash: "#/chat", prefs: { "invincible.guardian-mark": "pearl" }, steps: [press("Chat options"), press("New chat")], wait: ".chat-hero" },
      { name: "agents-pearl", hash: "#/team", prefs: { "invincible.guardian-mark": "pearl" } },
      // Files with a message: a kept one that carried a picture and a text, and the message box with two waiting to go.
      ...(attachedChat ? [{ name: "primary-attached", hash: `#/chat?c=${attachedChat}`, wait: ".attached-picture img[src]" }] : []),
      { name: "primary-given", hash: `#/chat?c=${givenChat}`, wait: ".turn.assistant .given-row" },
      // Its card's row of a task at work, its ⋯ opened: Stop, which the strip above the message box no longer repeats.
      { name: "primary-given-stop", hash: `#/chat?c=${givenChat}`, steps: [`(async () => { for (let i = 0; i < 100 && !document.querySelector(".given-item .task-more"); i++) await new Promise((done) => setTimeout(done, 100)); document.querySelector(".given-item .task-more")?.click(); })()`], wait: "dialog.selector-pop[open], dialog.selector-sheet[open]" },
      // Tasks your agent gave outside agents (A2A): the same card, each row marked outside with its host; and the agents'
      // page with them beside yours.
      ...(outsideChat
        ? [
            { name: "primary-given-outside", hash: `#/chat?c=${outsideChat}`, wait: ".turn.assistant .given-outside" },
            { name: "agents-outside", hash: "#/team", wait: '[data-key="outside:trip-planner"]', steps: [`document.querySelector('[data-key="outside:trip-planner"]')?.scrollIntoView({ block: "center" })`] },
            // (Your agents over A2A: the A2A server's switch, why it serves nothing here, and whom it offers.)
            { name: "agents-serving", hash: "#/team", wait: '[data-key="expose:ada"]', steps: [`document.querySelector('[data-key="expose:ada"]')?.scrollIntoView({ block: "center" })`] },
          ]
        : []),
      ...(shippedTask ? [{ name: "task-shipped", hash: `#/task/${shippedTask}`, wait: ".thread-page .proof" }] : []),
      { name: "primary-given-timeline", hash: `#/chat?c=${givenChat}`, steps: [RUN_TIMELINE], wait: ".given-more[open] .rt" },
      { name: "chat-attaching", hash: "#/chat", steps: [ATTACHING], wait: ".composer-file.up ~ .composer-file.up" },
      { name: "ada-running-task", hash: `#/team?room=${own.ada}` },
      { name: "noa-kept-changes", hash: `#/team?room=${own.noa}&tab=work`, wait: ".team-task" },
      { name: "max-failed-task", hash: `#/team?room=${own.max}&tab=work`, wait: ".team-task" },
      { name: "forge-work", hash: "#/team?room=forge&tab=work", wait: ".team-task" },
      { name: "rio-workspace-desktop", hash: `#/team?room=${own.rio}&tab=workspace`, wait: ".team-panel .card, .desktop-shot img[data-shown], .desktop-shot canvas[data-shown]" },
      // Live (--desktop-frames): the recording drawn as it comes; then taken over, Give back in place of Take over.
      ...(live
        ? [
            { name: "rio-desktop-live", hash: `#/team?room=${own.rio}&tab=workspace`, wait: ".desktop-shot canvas[data-shown]" },
            { name: "rio-desktop-held", hash: `#/team?room=${own.rio}&tab=workspace`, steps: [press("Take over")], wait: ".desktop-hold button[hidden] + button:not([hidden])", around: { route: "teamDesktopRelease", before: { id: "rio" }, after: { id: "rio" } } },
          ]
        : []),
      // A task as a thread of its own (since 26 November 2026): at work, verified with its changes kept, and given up.
      { name: "task-running", hash: `#/task/${first.id}`, wait: ".thread-page .thread-steps" },
      { name: "task-verified", hash: `#/task/${kept.id}`, wait: ".thread-page .proof" },
      // Its work opened: each step, and where a steer reached it (where the checkout steers), in whose words.
      { name: "task-verified-steps", hash: `#/task/${kept.id}`, wait: ".thread-page .proof", steps: [`document.querySelector(".thread-worked")?.setAttribute("open", "")`] },
      // Its proof opened (since 27 November 2026 one line with its verdict, opened for its gates, its reviewer and its cost;
      // since 29 November its line opens its summary: a phone's sheet, a desk's panel on Proof).
      { name: "task-verified-proof", hash: `#/task/${kept.id}`, wait: ".thread-page .proof", steps: [`document.querySelector(".proof-fold")?.setAttribute("open", "")`, PROOF_SEAL] },
      { name: "task-failed", hash: `#/task/${failing.id}`, wait: ".thread-page .proof" },
      { name: "task-failed-proof", hash: `#/task/${failing.id}`, wait: ".thread-page .proof", steps: [`document.querySelector(".proof-fold")?.setAttribute("open", "")`, PROOF_SEAL] },
      // A desk's (from 1024 px, since 28 November 2026): its details docked beside it, on what it changed with a file's
      // diff opened, on its proof, and at work on the rest. (Narrower, its details are the card or the sheet, as ever.)
      { name: "task-verified-panel", hash: `#/task/${kept.id}`, wait: ".thread-page .dp-changes", prefs: { "invincible:task-details": "shown", "invincible:task-panel": "changes" }, steps: [`document.querySelector("details.dp-file")?.setAttribute("open", "")`] },
      { name: "task-verified-panel-proof", hash: `#/task/${kept.id}`, wait: ".thread-page .proof", prefs: { "invincible:task-details": "shown", "invincible:task-panel": "proof" } },
      { name: "task-running-panel", hash: `#/task/${first.id}`, wait: ".thread-page .thread-steps", prefs: { "invincible:task-details": "shown", "invincible:task-panel": "details" } },
      { name: "task-running-panel-proof", hash: `#/task/${first.id}`, wait: ".thread-page .thread-steps", prefs: { "invincible:task-details": "shown", "invincible:task-panel": "proof" } },
      { name: "task-failed-panel-proof", hash: `#/task/${failing.id}`, wait: ".thread-page .proof", prefs: { "invincible:task-details": "shown", "invincible:task-panel": "proof" } },
      // In the Mac app's window (data-shell="mac", which its shell sets): its own buttons over the sidebar's head, the
      // sidebar shown and folded away. (The buttons themselves are the window's: here the place they are kept clear of.)
      { name: "mac-task-running", hash: `#/task/${first.id}`, wait: ".thread-page .thread-steps", steps: [`document.documentElement.dataset.shell = "mac"`] },
      { name: "mac-task-running-folded", hash: `#/task/${first.id}`, wait: ".thread-page .thread-steps", prefs: { "invincible:sidebar": "collapsed" }, steps: [`document.documentElement.dataset.shell = "mac"`] },
      { name: "mac-primary", hash: `#/chat?c=${conversation}`, wait: ".turn.assistant", steps: [`document.documentElement.dataset.shell = "mac"`] },
      // T3 Code's keys (since 28 November 2026): ⌘D its details, ⌘J its terminal; in the Mac app's window (a browser keeps
      // its tabs' keys), ⌘1 the sidebar's first thread.
      { name: "keys-task-panel-terminal", hash: `#/task/${first.id}`, wait: ".thread-drawer .xterm-screen", steps: [key("d", true), key("j", true)] },
      { name: "mac-keys-first-thread", hash: "#/inbox", steps: [`document.documentElement.dataset.shell = "mac"`, key("1", true)], wait: ".thread-page .thread-steps, .chat-head, .thread-page .proof" },
      // Its terminal (a desk's, T3 Code's ⌘J): a drawer under the thread, a shell in its agent's VM.
      { name: "task-running-terminal", hash: `#/task/${first.id}`, steps: [press("Show the terminal")], wait: ".thread-drawer .xterm-screen" },
      { name: "inbox", hash: "#/inbox" },
      // Its recent decisions opened: an approval sent is a receipt there (since 29 November 2026).
      { name: "inbox-decided", hash: "#/inbox", steps: [`[...document.querySelectorAll("details")].find((fold) => fold.textContent.includes("Recent decisions"))?.setAttribute("open", "")`], wait: ".receipt, details[open] .list-row, details[open] li" },
      { name: "memory", hash: "#/memory", wait: "#memory-results .item" },
      { name: "more", hash: "#/more" },
      // Every other place the app has, by its own list, each as far down as it goes too.
      ...places.filter((place) => !["team", "inbox", "memory", "more"].includes(place.id)).map((place) => ({ name: place.id, hash: `#/${place.id}` })),
    ];
    /** Words typed into Add a connector's search of the MCP Registry, once its sheet is open. */
    const TYPE_REGISTRY = (words: string) => `new Promise((done) => { const at = Date.now(); const look = () => { const field = document.querySelector("dialog.sheet[open] input[type=search]"); if (field) { field.value = ${JSON.stringify(words)}; field.dispatchEvent(new Event("input", { bubbles: true })); done(true); } else if (Date.now() - at > 8000) done(false); else setTimeout(look, 100); }; look(); })`;
    const sheets: { name: string; hash: string; open: string[]; wait?: string }[] = [
      // Outside agents (A2A, where the checkout has them): adding one, one's page (its card as checked), a task given one
      // (opened from the chat's card), and its question in Needs you.
      ...(outsideChat
        ? [
            { name: "sheet-outside-add", hash: "#/team", open: [press("Add an outside agent")], wait: 'dialog[open] input[type="url"]' },
            { name: "sheet-outside-agent", hash: "#/team", open: [press("Outside agent “Trip Planner”")], wait: "dialog[open] .outside-head" },
            { name: "sheet-outside-task", hash: `#/chat?c=${outsideChat}`, open: [`new Promise((done) => { const at = Date.now(); const look = () => { const row = document.querySelector(".given-outside"); if (row) { row.click(); done(true); } else if (Date.now() - at > 15000) done(false); else setTimeout(look, 100); }; look(); })`], wait: "dialog[open] .outside-head" },
            { name: "sheet-outside-question", hash: `#/chat?c=${outsideChat}`, open: [`new Promise((done) => { const at = Date.now(); const look = () => { const row = [...document.querySelectorAll(".given-outside")].find((one) => one.textContent.includes("Book the hotel")); if (row) { row.click(); done(true); } else if (Date.now() - at > 15000) done(false); else setTimeout(look, 100); }; look(); })`], wait: "dialog[open] .outside-ask textarea" },
          ]
        : []),
      { name: "sheet-palette", hash: "#/overview", open: [key("k", true)], wait: "dialog.palette[open]" },
      // (A phone's list is a place since 30 November 2026, its home: shot as every place is, "list". It was a drawer, the
      // roster's, "sheet-roster", from 27 November.)
      // A list's search, from its pill at the bottom (a phone's on its list; a tablet's in its sidebar): the palette at the
      // bottom, its field there.
      { name: "sheet-search", hash: "#/list", open: [press("Search")], wait: "dialog.palette.at-bottom[open]" },
      // A list's +, from its bottom: its menu, New chat, New agent and New room.
      { name: "sheet-list-new", hash: "#/list", open: [`[...document.querySelectorAll(".list-plus")].find((one) => one.getClientRects().length)?.click()`], wait: "dialog.selector-pop[open], dialog.selector-sheet[open]" },
      // (And a word typed in its search: what it finds, the agents, the rooms, the chats and the pages that hold it.)
      {
        name: "sheet-search-typed",
        hash: "#/list",
        open: [
          press("Search"),
          `(() => { const field = document.querySelector("dialog.palette[open] input"); field.value = "sync"; field.dispatchEvent(new Event("input", { bubbles: true })); })()`,
        ],
        wait: "dialog.palette.at-bottom[open] .palette-item",
      },
      { name: "sheet-shortcuts", hash: "#/overview", open: [key("?")] },
      // (In the Mac app's window: the keys a browser keeps for itself are the app's there.)
      { name: "mac-sheet-shortcuts", hash: "#/overview", open: [`document.documentElement.dataset.shell = "mac"`, key("?")] },
      // A terminal in a VM, as a sheet (everywhere but a desk's thread, which has its drawer): a shell, the stand-in's.
      { name: "sheet-terminal", hash: "#/sandboxes", open: [press("Terminal")], wait: "dialog.terminal-sheet .xterm-screen" },
      { name: "sheet-chat-menu", hash: "#/chat", open: [press("Chat options")], wait: "dialog.selector-pop[open], dialog.selector-sheet[open]" },
      { name: "sheet-all-chats", hash: "#/chat", open: [press("Chat options"), press("All chats…", "All chats")] },
      { name: "sheet-new-agent", hash: "#/team", open: [press("New agent", "Add an agent")] },
      // Rio's VM made again: its desktop chosen, and on it the hardware tools (C1 step 11). (Its provisioning shows the
      // same choice, on an agent with no VM yet: here every agent has one.)
      { name: "sheet-remake-vm", hash: `#/team?room=${own.rio}&tab=workspace`, open: [press("Make VM again")] },
      // (The page's own: on a desk, the sidebar's Projects has a + of the same words, which opens the page.)
      { name: "sheet-new-project", hash: "#/projects", open: [pressIn("main", "New project")] },
      { name: "sheet-add-loop", hash: "#/loops", open: [press("Add loop", "Add a loop")] },
      { name: "sheet-add-tripwire", hash: "#/loops", open: [press("Add rule")] },
      { name: "sheet-remember", hash: "#/memory", open: [press("Remember something", "Remember")] },
      { name: "sheet-write-skill", hash: "#/skills", open: [press("Write a skill")] },
      { name: "sheet-new-idea", hash: "#/archive", open: [press("New idea")] },
      { name: "sheet-pair-device", hash: "#/fleet", open: [press("Pair a device")] },
      { name: "sheet-create-sandbox", hash: "#/sandboxes", open: [press("Create sandbox")] },
      { name: "sheet-add-key", hash: "#/vault", open: [press("Add a key", "Add key")] },
      { name: "sheet-add-provider", hash: "#/models", open: [press("Add provider")] },
      { name: "sheet-add-mcp", hash: "#/connectors", open: [press("Add a connector", "Add an MCP server")] },
      // The MCP Registry searched from Add a connector, and a package found there prepared for your review (where the
      // checkout has them): installed and listed in its sandbox, its pin, publisher, reach, env and tools shown.
      { name: "sheet-registry-search", hash: "#/connectors", open: [press("Add a connector"), TYPE_REGISTRY("notes")], wait: "dialog.sheet[open] [data-registry-results] .item" },
      { name: "sheet-package-review", hash: "#/connectors", open: [press("Add a connector"), TYPE_REGISTRY("notes"), `new Promise((done) => { const at = Date.now(); const look = () => { const review = document.querySelector('dialog.sheet[open] button[aria-label="Review Notes, sandboxed"]'); if (review) { review.click(); done(true); } else if (Date.now() - at > 8000) done(false); else setTimeout(look, 100); }; look(); })`], wait: "dialog.sheet[open] [data-review]" },
      { name: "sheet-seat-agents", hash: "#/seats", open: [press("The agents Claude 2 serves")] },
      // Words for Ada's running task, from its card (a checkout that can't steer has no Steer…, and is said to have none).
      { name: "sheet-steer", hash: "#/team?room=forge&tab=work", open: [press("Steer…")] },
    ];
    // A phone held upright, and screens as wide as asked (--widths), each as tall as a laptop's is for its width.
    const sizes = WIDTHS.map((width) => (width < 640 ? ([width, 844, true] as const) : ([width, Math.round(width * 0.625), false] as const)));
    /** The places that showed more than one primary action at once (one accent a screen). */
    const accents: string[] = [];
    const shoot = async (name: string, width: number, theme: string, whole = false): Promise<void> => {
      // As far down as it goes: the page's whole height, at one pixel a point (it can be long).
      const { cssContentSize } = whole ? await browser.send("Page.getLayoutMetrics", {}, page) : { cssContentSize: null };
      const shot = `${name}-${width}-${theme}${whole ? "-full" : ""}`;
      const data = await screenshot((signal) => browser.send("Page.captureScreenshot", cssContentSize ? { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(Math.ceil(cssContentSize.height), 12_000), scale: 0.5 } } : { format: "png" }, page, signal), shot).catch(notTaken(shot));
      if (data === null) return;
      const file = join(SHOTS, `${shot}.png`);
      writeFileSync(file, Buffer.from(data, "base64"));
      shots.push(file);
    };
    const look = async (theme: string, width: number, height: number, mobile: boolean): Promise<void> => {
      // (Motion reduced, so a sheet is shot where it rests, not on its way there.)
      await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] }, page);
      await browser.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile }, page);
      await browser.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }, page);
    };
    for (const theme of ["light", "dark"]) {
      for (const [width, height, mobile] of sizes) {
        await look(theme, width, height, mobile);
        for (const view of views.filter((v) => wanted(v.name))) {
          if (view.around && !routes[view.around.route]) {
            console.error(`${view.name}: this node has no route named ${view.around.route}: no screenshot of it`);
            continue;
          }
          // A new chat, not the kept one the last round left open (the app comes back to that one).
          await evaluate(`try { localStorage.removeItem("invincible:open-chat"); ${Object.entries(view.prefs ?? {}).map(([name, value]) => `localStorage.setItem(${JSON.stringify(name)}, ${JSON.stringify(value)});`).join(" ")} } catch {}`);
          try {
            if (view.around) await admin(view.around.route, view.around.before);
            await open(view.request ? await view.request() : view.hash, false).catch((error) => console.error(`${view.name}: ${(error as Error).message}`));
            if (view.steps) {
              await sleep(500);
              for (const step of view.steps) {
                await evaluate(step);
                await sleep(350);
              }
            }
            const since = browser.mark();
            if (view.wait) await until(`${view.name} to show`, () => evaluate(`Boolean(document.querySelector(${JSON.stringify(view.wait)}))`), 20_000, () => showing(since)).catch((error) => console.error(`${view.name}: ${(error as Error).message}`));
            // (A running task's lines, and a desktop's picture, arrive a moment after the page.)
            await sleep(view.name.includes("running") || view.name.includes("desktop") ? 2500 : 500);
            await shoot(view.name, width, theme);
            if (await evaluate<boolean>(`document.documentElement.scrollHeight > innerHeight + 8`)) await shoot(view.name, width, theme, true);
            // One accent a screen (DESIGN.md: one primary action in ink): a place that shows more than one is said, by
            // their words, and counted at the end. (A disabled one is drawn muted, no accent: an empty message box's Send.)
            // (Only the top modal sheet's, while one is open: accents.ts.)
            const inks = await evaluate<string[]>(`(${primaryActionsShown.toString()})(document, window)`);
            if (inks.length > 1) {
              accents.push(`${view.name} ${width} ${theme}`);
              console.error(`${view.name} (${width}, ${theme}): ${inks.length} primary actions on screen at once: ${inks.map((words) => `“${words}”`).join(", ")}`);
            }
          } catch (error) {
            // (A mode this app doesn't have, such as a button it has no such word for: said, and not shot.)
            console.error(`${view.name}: ${(error as Error).message}`);
          } finally {
            if (view.around) await admin(view.around.route, view.around.after).catch(() => {});
            if (view.prefs) await evaluate(`try { ${Object.keys(view.prefs).map((name) => `localStorage.removeItem(${JSON.stringify(name)});`).join(" ")} } catch {}`).catch(() => {});
          }
        }
        for (const sheet of sheets.filter((v) => wanted(v.name))) {
          await evaluate(`try { localStorage.removeItem("invincible:open-chat") } catch {}`);
          try {
            await open(sheet.hash, false);
            await sleep(300);
            for (const step of sheet.open) {
              await evaluate(step);
              await sleep(350);
            }
            await until(`${sheet.name} to open`, () => evaluate(`Boolean(document.querySelector(${JSON.stringify(sheet.wait ?? "dialog.sheet[open]")}))`), 8_000);
            await sleep(400);
            await shoot(sheet.name, width, theme);
          } catch (error) {
            console.error(`${sheet.name}: ${(error as Error).message}`);
          }
        }
      }
    }
    if (wanted("gallery")) shots.push(...(await shootGallery(browser, page, SHOTS, REPO)));
    // A task given to the agents, through the page's own form, where the app has one: who took it and why. Last, as it
    // gives Rio work; stopped again after each, so each is given to the same Agents.
    giving: for (const theme of wanted("give-to-the-agents") ? ["light", "dark"] : []) {
      for (const [width, height, mobile] of sizes) {
        await look(theme, width, height, mobile);
        await open("#/team", false);
        if (!(await evaluate<boolean>(`Boolean(document.querySelector("[data-give]"))`))) {
          console.error("this app has no way to give a task to the agents: no screenshot of it");
          break giving;
        }
        await evaluate(`document.querySelector("[data-give]").click()`);
        await until("the give sheet", () => evaluate(`Boolean(document.querySelector("dialog[open] textarea[name=goal]"))`));
        await evaluate(`(() => {
          const sheet = document.querySelector("dialog[open]");
          const set = (field, value) => { field.value = value; field.dispatchEvent(new Event("input", { bubbles: true })); };
          set(sheet.querySelector("textarea[name=goal]"), "TASK_GIVE: open the dashboard and download this month's export as CSV, then say how many rows it has.");
          set(sheet.querySelector("input[name=title]"), "This month's export");
          set(sheet.querySelector("textarea[name=gates]"), "test -s export.csv");
          const desktop = sheet.querySelector("input[name=desktop]");
          if (desktop && !desktop.checked) desktop.click();
          sheet.querySelector("button[type=submit]").click();
        })()`);
        await until("who took it", () => evaluate(`Boolean(document.querySelector("dialog[open] .give-result"))`));
        await sleep(400);
        await shoot("give-to-the-agents", width, theme);
        await evaluate(`document.querySelector("dialog[open]")?.close()`);
        for (const given of (await admin("team")).tasks.filter((task: { givenBy?: string; status: string }) => task.givenBy && (task.status === "queued" || task.status === "running"))) {
          await admin("controlTeam", { task: given.id, action: "stop" }).catch(() => {});
        }
      }
    }
    // One accent a screen, across every place shot (DESIGN.md: one primary action in ink, a disabled one none).
    if (accents.length) console.error(`${accents.length} shots showed more than one primary action at once: ${accents.join(", ")}`);
    else console.error("One accent a screen: no place shot showed more than one primary action at once.");
  }

  // ---------- moving between places, as a tap does ----------
  // In the app already open, as a person moves: a look at the page first (DWELL_MS), then a press on a link to the next
  // place and the tap a finger's moment later (PRESS_MS; an app may start reading on the press). Timed from the tap to
  // the place's own content drawn (the page that was there gone, every loading placeholder replaced, a frame drawn).
  // Each place twice, so what a revisit costs shows.
  const PATH = ["#/chat", "#/inbox", "#/loops", "#/overview", "#/inbox", "#/team", "#/team?room=forge", "#/team"];
  const DWELL_MS = 800;
  const PRESS_MS = 100;
  const move = async (hash: string) => {
    await sleep(DWELL_MS);
    return evaluate<number>(`new Promise((done) => {
      const link = document.createElement("a");
      link.setAttribute("href", ${JSON.stringify(hash)});
      link.hidden = true;
      document.body.append(link);
      link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      link.remove();
      setTimeout(() => {
        const main = document.querySelector(".shell main");
        const was = main && main.firstElementChild;
        const start = performance.now();
        location.hash = ${JSON.stringify(hash)};
        const look = () => ((!was || !was.isConnected) && window.__there() ? requestAnimationFrame(() => setTimeout(() => done(performance.now() - start))) : requestAnimationFrame(look));
        requestAnimationFrame(look);
      }, ${PRESS_MS});
    })`);
  };
  const moves: Record<string, Spread[]> = {};
  for (const name of MOVES ? LOADED : []) {
    await setProfile(name);
    const times: number[][] = PATH.map(() => []);
    for (let round = 0; round < MOVES; round++) {
      await open("#/team", false);
      for (const [i, hash] of PATH.entries()) times[i]!.push(await move(hash));
    }
    moves[name] = times.map(spread);
    console.error(`measured moving between places on the ${name} profile`);
  }
  if (MOVES) {
    const from = ["#/team", ...PATH];
    const rows = [["move", ...Object.keys(moves)]];
    for (const [i, hash] of PATH.entries()) rows.push([`${from[i]} → ${hash}${PATH.indexOf(hash) < i ? " (again)" : ""}`, ...Object.values(moves).map((spreads) => `${spreads[i]!.median} ms (${spreads[i]!.min}–${spreads[i]!.max})`)]);
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
    console.log(`\nMoving between places in the app already open, ${MOVES} times over (median, fastest–slowest):`);
    console.log(rows.map((row) => row.map((cell, column) => (column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join("  ")).join("\n"));
  }
  // (With nothing loaded, what was measured instead: the moves, the shifts.)
  if (JSON_OUT && !RUNS && (MOVES || SHIFTS)) {
    const movesJson = Object.fromEntries(Object.entries(moves).map(([name, spreads]) => [name, Object.fromEntries(PATH.map((hash, i) => [`${i} ${hash}`, spreads[i]]))]));
    writeFileSync(JSON_OUT, `${JSON.stringify({ revision: `${revision}${dirty}`, ...(MOVES ? { moves: movesJson } : {}), ...(SHIFTS ? { shifts: shifted, reach } : {}) }, null, 2)}\n`);
  }

  // ---------- the report ----------
  const restLines = () => [
    `The agents at rest (laptop, ten seconds): ${atRest!.avatars} avatars of ${atRest!.avatarElements} elements, ${atRest!.animations} animations running;`,
    `the main thread works ${atRest!.mainThread} ms a second (script ${atRest!.script}, style ${atRest!.style}, layout ${atRest!.layout}); the page's renderer ${atRest!.renderer} ms, the whole browser ${atRest!.browser} ms of processor a second.`,
    `Chat at rest: ${chatAtRest!.animations} animations running; the main thread works ${chatAtRest!.mainThread} ms a second (script ${chatAtRest!.script}, style ${chatAtRest!.style}, layout ${chatAtRest!.layout}); the page's renderer ${chatAtRest!.renderer} ms, the whole browser ${chatAtRest!.browser} ms of processor a second.`,
    ...(
      [
        ["Chat", chatAsked!],
        ["The agents", agentsAsked!],
        ["A task at work", taskAsked!],
        ["An ended task", endedAsked!],
      ] as const
    ).map(([name, asked]) => {
      const why = onATimer(asked.paths);
      return `${name} asks the node ${asked.requests} times a minute at rest${asked.requests ? `: ${Object.entries(asked.paths).map(([path, n]) => `${path} ${n}`).join(", ")}` : ""}${why.length ? ` (on a timer: ${why.join("; ")})` : ""}.`;
    }),
  ];
  if (HOLD) console.log(`--hold: ${holds} request${holds === 1 ? "" : "s"} to ${HOLD.path} held ${HOLD.ms} ms each.`);
  if (REST) {
    console.log(`\nThe PWA at ${revision}${dirty} (${REPO}), in ${(await browser.send("Browser.getVersion")).product}.`);
    console.log(restLines().join("\n"));
    if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify({ revision: `${revision}${dirty}`, chatAtRest, agentsAtRest: atRest, chatAsked, agentsAsked, taskAsked, endedAsked }, null, 2)}\n`);
  } else if (!RUNS) console.log(`${shots.length} screenshots in ${resolve(SHOTS ?? ".")}, nothing measured${MOVES || SHIFTS ? ` but ${[MOVES ? "the moves" : "", SHIFTS ? "the shifts" : ""].filter(Boolean).join(" and ")}` : ""} (--runs 0).`);
  else {
  // (The browser fetches /sw.js itself, outside what the protocol shows of the page and the worker: it is counted here.)
  const files = await Promise.all([...new Set([...firstVisit.filter((w) => !w.path.startsWith("/api/") && !w.path.startsWith("/link/")).map((w) => w.path), "/sw.js"])].map(sizeOf));
  const total = (key: "raw" | "gzip" | "brotli") => files.reduce((sum, file) => sum + file[key], 0);
  const report = {
    revision: `${revision}${dirty}`,
    repo: REPO,
    chrome: (await browser.send("Browser.getVersion")).product,
    runs: RUNS,
    faces,
    firstVisit: { requests: firstVisit.length, api: firstVisit.filter((w) => w.path.startsWith("/api/")).length, bytesOnTheWire: firstVisit.reduce((sum, w) => sum + w.bytes, 0), wire: firstVisit },
    files: [...files, { path: "all of them", raw: total("raw"), gzip: total("gzip"), brotli: total("brotli") }],
    pages: results,
    chatAtRest,
    agentsAtRest: atRest,
    chatAsked,
    agentsAsked,
    taskAsked,
    endedAsked,
    ...(MOVES ? { moves } : {}),
    ...(SHIFTS ? { shifts: shifted, reach } : {}),
    shots,
  };
  if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`);

  const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;
  const ms = (s: Spread) => `${s.median} ms (${s.min}–${s.max})`;
  const table = (rows: string[][]) => {
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
    return rows.map((row) => row.map((cell, column) => (column ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join("  ")).join("\n");
  };
  console.log(`\nThe PWA at ${report.revision} (${REPO}), in ${report.chrome}, ${RUNS} loads each.`);
  console.log(`The agents' faces while it was measured: ${Object.entries(faces).map(([id, face]) => `${id} ${face}`).join(", ")}.\n`);
  console.log("The app's files on a first visit, as the node sends them:");
  console.log(table([["file", "raw", "gzip", "brotli"], ...report.files.map((f) => [f.path, kb(f.raw), kb(f.gzip), kb(f.brotli)])]));
  console.log(`\nA first visit to ${PAGES[0]!.name}: ${report.firstVisit.requests} requests seen, and /sw.js (${firstVisit.filter((w) => w.by === "page").length} by the page, ${firstVisit.filter((w) => w.by === "service worker").length} by the service worker; ${report.firstVisit.api} of them to the API),`);
  console.log(`${kb(report.firstVisit.bytesOnTheWire)} on the wire with their headers (this Chrome was sent: ${[...new Set(firstVisit.filter((w) => w.encoding).map((w) => w.encoding))].join(", ") || "nothing compressed"}).\n`);
  const rows = [["page · profile · visit", "paint", "shell", "usable", "blocked", "elements", "requests", "on the wire"]];
  for (const [name, kinds] of Object.entries(results)) {
    for (const kind of ["cold", "warm"] as const) {
      const s = kinds[kind];
      rows.push([`${name} · ${kind}`, ms(s.paint), ms(s.shell), ms(s.usable), ms(s.blocked), String(s.nodes), String(s.requests), kb(s.bytes)]);
    }
  }
  console.log(table(rows));
  console.log("\nThe main thread's work on a first visit, up to usable (ms, the median of three traced loads):");
  console.log(table([["page · profile", ...Object.keys(Object.values(results)[0]!.work)], ...Object.entries(results).map(([name, r]) => [name, ...Object.values(r.work).map((n) => n.toFixed(1))])]));
  console.log(`\n${restLines().join("\n")}`);
  if (shots.length) console.log(`\n${shots.length} screenshots in ${resolve(SHOTS!)}`);
  if (JSON_OUT) console.log(`Everything measured: ${resolve(JSON_OUT)}`);
  }
  sayMissed();
} finally {
  await tidy();
}
