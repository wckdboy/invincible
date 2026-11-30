import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepGaveUp } from "./gave-up.ts";

/* What a page was when a wait on it gave up is kept whole, whatever of it can still answer (measure/gave-up.ts). */

const root = mkdtempSync(join(tmpdir(), "invincible-gave-up-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A browser that answers as told; a method left out never answers. */
function browser(answers: Record<string, (tell: (event: { method: string; params: any }) => void) => unknown>) {
  const listeners = new Set<(event: { method: string; params: any }) => void>();
  return {
    listeners,
    on: (listen: (event: { method: string; params: any }) => void) => void listeners.add(listen),
    off: (listen: (event: { method: string; params: any }) => void) => void listeners.delete(listen),
    send: async (method: string) => (answers[method] ? answers[method]((event) => listeners.forEach((listen) => listen(event))) : new Promise(() => {})),
  };
}
const said = [
  { at: 1, kind: "log", text: "starting" },
  { at: 2, kind: "exception", text: "TypeError: x is not a function at app.js:1" },
];

test("its state, what it printed and threw, the requests, Chrome's next seconds and its picture, each in its file", async () => {
  const b = browser({
    "Tracing.start": () => ({}),
    "Tracing.end": (tell) => (tell({ method: "Tracing.dataCollected", params: { value: [{ name: "RunTask" }] } }), tell({ method: "Tracing.tracingComplete", params: {} }), {}),
    "Page.captureScreenshot": () => ({ data: Buffer.from("a picture").toString("base64") }),
  });
  const kept = await keepGaveUp({ dir: join(root, "whole"), evaluate: async () => ({ ready: "complete", store: "opened in 3 ms" }), page: "p", said, wire: [{ path: "/app.js" }], traceMs: 1, ...b });
  expect(kept).toEqual({ dir: join(root, "whole"), said: "exception: TypeError: x is not a function at app.js:1" });
  expect(JSON.parse(readFileSync(join(kept.dir, "state.json"), "utf8"))).toEqual({ state: { ready: "complete", store: "opened in 3 ms" }, said, wire: [{ path: "/app.js" }] });
  expect(JSON.parse(readFileSync(join(kept.dir, "trace.json"), "utf8"))).toEqual({ traceEvents: [{ name: "RunTask" }] });
  expect(readFileSync(join(kept.dir, "page.png"), "utf8")).toBe("a picture");
  expect(b.listeners.size).toBe(0);
});

test("a page and a browser that answer nothing keep what the harness heard, and are waited for no longer than their parts", async () => {
  const b = browser({});
  const kept = await keepGaveUp({ dir: join(root, "dead"), evaluate: () => new Promise(() => {}), page: "p", said: [], wire: [], partMs: 20, traceMs: 1, ...b });
  expect(kept.said).toBeNull();
  expect(JSON.parse(readFileSync(join(kept.dir, "state.json"), "utf8")).state).toBe("no answer in 20 ms");
  expect([existsSync(join(kept.dir, "trace.json")), existsSync(join(kept.dir, "page.png"))]).toEqual([false, false]);
});
