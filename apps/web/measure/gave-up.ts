import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/*
 * What a page was when a wait on it gave up, kept whole: "waited 45 s for #/team to be usable; the page showed no shell …
 * every request it made answered" (1 December 2026, one load of some four hundred) couldn't say whether the app had thrown,
 * stood at its key store, or never ran. Kept then, in a folder of its own: what the page is and has loaded (state.json:
 * its document, its boot's markup, its resources and marks from the `performance` timeline, its service worker, whether
 * its key store opens, what it printed and threw, the requests the harness saw), the next seconds of Chrome's own trace
 * (trace.json), and its picture. Each part is asked for a few seconds at most and goes without saying where the page
 * can't answer, so a give-up is never waited on.
 */

/** One thing the page printed or threw. */
export interface PageSaid {
  at: number;
  kind: string;
  text: string;
}

export interface GaveUpOn {
  /** A folder for it, made here. */
  dir: string;
  evaluate: (expression: string) => Promise<unknown>;
  send: (method: string, params: object, session?: string) => Promise<any>;
  on: (listen: (event: { method: string; params: any }) => void) => void;
  off: (listen: (event: { method: string; params: any }) => void) => void;
  /** The page's own session. */
  page: string;
  said: readonly PageSaid[];
  wire: unknown;
  /** How long one part is waited for, and how long Chrome is traced, in ms. */
  partMs?: number;
  traceMs?: number;
}

/** What the page says of itself. The key store is opened as the app opens it, and given three seconds. */
const STATE = `(async () => {
  const within = (promise, ms) => Promise.race([promise.catch((error) => "failed: " + error.message), new Promise((done) => setTimeout(() => done("no answer in " + ms + " ms"), ms))]);
  const began = performance.now();
  const store = await within(new Promise((resolve) => {
    const request = indexedDB.open("invincible", 1);
    request.onsuccess = () => { request.result.close(); resolve("opened in " + Math.round(performance.now() - began) + " ms"); };
    request.onerror = () => resolve("failed: " + request.error);
    request.onblocked = () => resolve("blocked");
  }), 3000);
  const worker = await within(navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then((all) => all.map((r) => ({ active: r.active?.state, waiting: r.waiting?.state, installing: r.installing?.state }))) : Promise.resolve("none"), 2000);
  return {
    href: location.href, ready: document.readyState, hidden: document.hidden, now: performance.now(), secure: isSecureContext,
    body: document.body ? document.body.outerHTML.slice(0, 4000) : null,
    store, worker, controlled: Boolean(navigator.serviceWorker?.controller), measure: window.__measure ?? null,
    entries: performance.getEntries().map((e) => ({ type: e.entryType, name: e.name, start: Math.round(e.startTime), ms: Math.round(e.duration), status: e.responseStatus, bytes: e.transferSize })).slice(0, 300),
  };
})()`;

/** What it was, kept; where, and what it printed and threw in a line (null: nothing). */
export async function keepGaveUp(o: GaveUpOn): Promise<{ dir: string; said: string | null }> {
  const partMs = o.partMs ?? 8000;
  const within = async <T>(part: () => Promise<T>): Promise<T | string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([part(), new Promise<string>((done) => (timer = setTimeout(() => done(`no answer in ${partMs} ms`), partMs)))]);
    } catch (error) {
      return `failed: ${(error as Error).message}`;
    } finally {
      clearTimeout(timer);
    }
  };
  mkdirSync(o.dir, { recursive: true });
  const state = await within(() => o.evaluate(STATE));
  writeFileSync(join(o.dir, "state.json"), `${JSON.stringify({ state, said: o.said, wire: o.wire }, null, 2)}\n`);
  const events: unknown[] = [];
  await within(async () => {
    let complete = () => {};
    const done = new Promise<void>((resolve) => (complete = resolve));
    const listen = ({ method, params }: { method: string; params: any }) => {
      if (method === "Tracing.dataCollected") events.push(...params.value);
      else if (method === "Tracing.tracingComplete") complete();
    };
    o.on(listen);
    try {
      await o.send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline", "v8", "blink.user_timing", "loading"] } });
      await new Promise((resolve) => setTimeout(resolve, o.traceMs ?? 2000));
      await o.send("Tracing.end", {});
      await done;
    } finally {
      o.off(listen);
    }
  });
  if (events.length) writeFileSync(join(o.dir, "trace.json"), JSON.stringify({ traceEvents: events }));
  const shot = await within(() => o.send("Page.captureScreenshot", { format: "png" }, o.page));
  if (typeof shot === "object" && shot && "data" in shot) writeFileSync(join(o.dir, "page.png"), Buffer.from((shot as { data: string }).data, "base64"));
  const loud = o.said.filter((one) => one.kind !== "log").map((one) => `${one.kind}: ${one.text}`);
  return { dir: o.dir, said: loud.length ? loud.slice(-4).join(" | ").slice(0, 600) : null };
}
