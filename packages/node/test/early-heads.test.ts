import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATE, readsLate, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { HEAD_WITHIN_MS } from "../src/server.ts";
import { freePort } from "./ports.ts";

/*
 * A route's answer begins within a second whatever its work takes, so a client's deadline for an answer to begin never
 * trips on healthy work, with no list of what is slow: the dispatcher sends the head (server.ts, the early head). Over
 * real HTTP, each route's work stood in for.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "heads-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "invincible-heads-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
const logged: string[] = [];
/** What a route's work is in a test: absent, its own. */
let work: ((name: RouteName) => Promise<unknown> | undefined) | null = null;

const names = Object.keys(routes) as RouteName[];
const raw = (name: RouteName) => "raw" in routes[name];
const jsonRoutes = names.filter((name) => !raw(name));

function ask(name: RouteName, opts: { late?: boolean; signal?: AbortSignal; headers?: Record<string, string>; token?: string } = {}): Promise<Response> {
  const route = routes[name];
  const path = route.method === "GET" && opts.late !== false ? readsLate(route.path) : route.path;
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${opts.token ?? home.adminToken()}`, "content-type": "application/json", ...opts.headers },
    ...(route.method === "POST" ? { body: "{}" } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: (line) => void logged.push(line), shutdownGraceMs: 100, routeWork: (name) => work?.(name) });
});
afterAll(async () => {
  work = null;
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** The longest this process stood still while `doing` ran (a loaded machine): what no measure taken in it can tell from the node's. */
async function still<T>(doing: () => Promise<T>): Promise<{ value: T; stood: number }> {
  let stood = 0;
  let last = performance.now();
  const tick = setInterval(() => {
    const now = performance.now();
    stood = Math.max(stood, now - last - 10);
    last = now;
  }, 10);
  try {
    return { value: await doing(), stood };
  } finally {
    clearInterval(tick);
  }
}

describe("an answer's head", () => {
  test("comes within a second from every route that answers JSON, whatever its work takes", async () => {
    expect(HEAD_WITHIN_MS).toBeLessThan(1_000);
    expect(jsonRoutes.length).toBeGreaterThan(200);
    work = () => new Promise(() => {}); // (Work that never ends.)
    const late: string[] = [];
    for (let at = 0; at < jsonRoutes.length; at += 120) {
      const part = jsonRoutes.slice(at, at + 120);
      const stop = new AbortController();
      const { value, stood } = await still(() =>
        Promise.all(
          part.map(async (name) => {
            const from = performance.now();
            const response = await Promise.race([ask(name, { signal: stop.signal }).catch((e: Error) => e), Bun.sleep(3_000).then(() => null)]);
            return { name, ms: performance.now() - from, status: response instanceof Response ? response.status : String(response) };
          }),
        ),
      );
      for (const { name, ms, status } of value) if (status !== 200 || ms > 1_000 + stood) late.push(`${name}: ${status} after ${Math.round(ms)} ms (stood still ${Math.round(stood)} ms)`);
      stop.abort();
    }
    expect(late).toEqual([]);
  }, 60_000);

  test("is followed by its answer as it comes, and by a space now and then until it does", async () => {
    work = () => Bun.sleep(HEAD_WITHIN_MS + 200).then(() => ({ slow: true }));
    const [text, read] = await Promise.all([ask("setLoop").then((answer) => answer.text()), ask("fleet").then((answer) => answer.json())]);
    expect(text).toMatch(/^ +\{"slow":true\}$/);
    expect(read).toEqual({ slow: true });
  });

  test("a failure after it is said as { error, status }, and nothing else, as every client reads a late one", async () => {
    const { HttpError } = await import("../src/server.ts");
    work = () => Bun.sleep(HEAD_WITHIN_MS + 200).then(() => Promise.reject(new HttpError(409, "the room is closed")));
    await Promise.all(
      (["postTeamMessage", "fleet"] as const).map(async (name) => {
        const response = await ask(name);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ error: "the room is closed", status: 409 });
      }),
    );
    // (One nobody expected keeps its inside to the node's log, as a quick one does.)
    work = () => Bun.sleep(HEAD_WITHIN_MS + 200).then(() => Promise.reject(new Error("an inside word")));
    logged.length = 0;
    expect(await (await ask("setLoop")).json()).toEqual({ error: "internal error", status: 500 });
    expect(logged.join("\n")).toContain("an inside word");
  });

  test("an unexpected failure's inside is its node's log's alone, however late it comes and whoever is still there to hear", async () => {
    // (A route that had an early head of its own, and so said the inside of a failure past 0.3 s, at 200, logged nowhere.)
    work = null;
    const verify = daemon.archive.verify;
    try {
      for (const ms of [50, 500, 1_200]) {
        logged.length = 0;
        daemon.archive.verify = (() => Bun.sleep(ms).then(() => Promise.reject(new Error(`an inside word at ${ms}`)))) as never;
        const response = await ask("verifyArchive");
        const body = (await response.json()) as { error: string };
        expect([ms, body.error, logged.filter((line) => line.includes(`an inside word at ${ms}`)).length]).toEqual([ms, "internal error", 1]);
        expect(response.status).toBe(ms < HEAD_WITHIN_MS ? 500 : 200);
      }
      logged.length = 0;
      daemon.archive.verify = (() => Bun.sleep(HEAD_WITHIN_MS + 600).then(() => Promise.reject(new Error("an inside word, heard by nobody")))) as never;
      const gone = new AbortController();
      const asked = ask("verifyArchive", { signal: gone.signal }).then((response) => response.text()).catch(() => null);
      await Bun.sleep(HEAD_WITHIN_MS + 200);
      gone.abort();
      await asked;
      for (let n = 0; n < 200 && !logged.some((line) => line.includes("heard by nobody")); n++) await Bun.sleep(10);
      expect(logged.filter((line) => line.includes("heard by nobody"))).toHaveLength(1);
    } finally {
      daemon.archive.verify = verify;
    }
  });

  test("no handler begins its own answer: the dispatcher alone does, so there is one way a late failure is said", async () => {
    const source = await Bun.file(new URL("../src/server.ts", import.meta.url)).text();
    expect(source.match(/\blongRunning\(/g)).toHaveLength(1);
  });

  test("a late failure says no more than { error, status } to one that reads no more; to one that says it does, what a quick one would", async () => {
    const { HttpError } = await import("../src/server.ts");
    work = () => Bun.sleep(HEAD_WITHIN_MS + 100).then(() => Promise.reject(new HttpError(502, "rack stopped answering", true)));
    const post = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: "{}" });
    const [reads, readsMore] = await Promise.all([post("/api/loops/run").then((answer) => answer.json()), post(readsLate("/api/loops/run")).then((answer) => answer.json())]);
    expect(reads).toEqual({ error: "rack stopped answering", status: 502 });
    expect(readsMore).toEqual({ error: "rack stopped answering", status: 502, unknown: true });
  });

  test("nothing on the way holds it back: a proxy is told neither to change it nor to gather it", async () => {
    work = () => Bun.sleep(HEAD_WITHIN_MS + 100).then(() => ({ slow: true }));
    const response = await ask("setLoop");
    expect([response.headers.get("cache-control"), response.headers.get("x-accel-buffering")]).toEqual(["no-store, no-transform", "no"]);
    await response.text();
  });

  test("quick work keeps its own status, answer and words", async () => {
    const { HttpError } = await import("../src/server.ts");
    work = async () => ({ quick: true });
    expect(await (await ask("setLoop")).text()).toBe('{"quick":true}');
    work = async () => Promise.reject(new HttpError(424, "no host"));
    for (const name of ["setLoop", "fleet"] as const) {
      const response = await ask(name);
      expect([response.status, await response.json()]).toEqual([424, { error: "no host" }]);
    }
  });

  test("a GET whose asker doesn't say it reads a late failure keeps its status, however slow", async () => {
    // (An app from before, whose GETs read a status alone: core's LATE.)
    const { HttpError } = await import("../src/server.ts");
    work = () => Bun.sleep(HEAD_WITHIN_MS + 200).then(() => Promise.reject(new HttpError(409, "not now")));
    const response = await ask("fleet", { late: false });
    expect([response.status, await response.json()]).toEqual([409, { error: "not now" }]);
    expect(readsLate("/api/fleet")).toBe(`/api/fleet?${LATE}=1`);
    expect(readsLate("/api/x?a=b")).toBe(`/api/x?a=b&${LATE}=1`);
  });

  test("a slow read is compressed as a quick one is, its head and its spaces sent on at once", async () => {
    const long = { text: "the same words again ".repeat(400) };
    work = () => Bun.sleep(HEAD_WITHIN_MS + 300).then(() => long);
    const reads = ["br", "gzip"].map(async (encoding) => {
      const from = performance.now();
      const { value: response, stood } = await still(() => ask("fleet", { headers: { "accept-encoding": encoding } }));
      expect(response.headers.get("content-encoding")).toBe(encoding);
      expect(performance.now() - from).toBeLessThan(1_000 + stood);
      expect(await response.json()).toEqual(long);
    });
    // (What may carry a credential never is: an answer to a change.)
    const change = ask("setLoop", { headers: { "accept-encoding": "br, gzip" } }).then(async (answer) => {
      expect(answer.headers.get("content-encoding")).toBeNull();
      expect(await answer.json()).toEqual(long);
    });
    await Promise.all([...reads, change]);
  });

  test("an answer that isn't JSON from a route that doesn't say so is refused: it could have no head before it", async () => {
    work = async () => new Response("bytes", { headers: { "content-type": "application/octet-stream" } });
    logged.length = 0;
    expect((await ask("fleet")).status).toBe(500);
    expect(logged.join("\n")).toContain("fleet");
    expect(await (await ask("archiveFile")).text()).toBe("bytes");
  });

  test("what a caller may not do is refused at once, with its status", async () => {
    work = () => new Promise(() => {});
    expect((await ask("fleet", { token: "adm_no-such-token" })).status).toBe(401);
  });
});
