import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as signWith } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { brotliCompressSync, createBrotliCompress, gzipSync } from "node:zlib";
import { b64u, newNodeIdentity, utf8 } from "@invincible/core";
import { A2A_LIMITS, cardSigningPayload, type OutsideTaskView } from "@invincible/core/a2a";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { OutsideAgents } from "../src/a2a/outside.ts";
import { call, open } from "../src/a2a/net.ts";
import { chatTools, type ToolApi, TOOLS } from "../src/tools.ts";
import { startWorld } from "./a2a-world.ts";

/*
 * What the security re-review of 30 November 2026 found in the client (N1 to N11, and R6's error path), and what looking
 * for more of the same found: each test fails without its fix.
 */

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

const DAY = 24 * 3600_000;
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-rereview-"));
  ends.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function node(opts: { path?: string; now?: () => number; fetch?: typeof fetch } = {}) {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const vault = new Vault(store, identity);
  const logged: string[] = [];
  const outside = new OutsideAgents({ path: opts.path ?? ":memory:", vault, resolve: async () => ["203.0.113.9"], log: (line) => void logged.push(line), ...(opts.now ? { now: opts.now } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  return { outside, vault, logged };
}

interface Asked {
  id: unknown;
  method: string;
  params: any;
  headers: Headers;
}

/** An agent that answers as each test says: its card (its first words at `card`), and whatever it answers a call with. */
function agent(answer: (asked: Asked) => Response | Promise<Response>, over: Record<string, unknown> | (() => Record<string, unknown>) = {}, opts: { card?: () => Response | undefined | Promise<Response | undefined> } = {}) {
  let origin = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith(".json")) {
        const other = await opts.card?.();
        if (other) return other;
        return Response.json({ name: "Trip Planner", description: "Plans trips.", supportedInterfaces: [{ url: `${origin}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], version: "1", capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "plan", name: "Plan a trip", description: "Plans one.", tags: ["travel"] }], ...(typeof over === "function" ? over() : over) });
      }
      return answer({ ...((await req.json()) as Asked), headers: req.headers });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  ends.push(() => server.stop(true));
  return origin;
}
const rpc = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const line = (id: unknown, event: unknown) => `data: ${JSON.stringify(rpc(id, event))}\n\n`;
const sse = (id: unknown, events: unknown[]) => new Response(events.map((e) => line(id, e)).join(""), { headers: { "content-type": "text/event-stream" } });
/** A stream left open after its events, saying only comments. */
const held = (id: unknown, events: unknown[]) => {
  let beat: ReturnType<typeof setInterval>;
  return new Response(
    new ReadableStream({
      start: (c) => {
        const say = (text: string) => c.enqueue(new TextEncoder().encode(text));
        say(`: hello\n\n${events.map((e) => line(id, e)).join("")}`);
        beat = setInterval(() => {
          try {
            say(": still here\n\n");
          } catch {
            clearInterval(beat);
          }
        }, 50);
      },
      cancel: () => clearInterval(beat),
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
const said = (text: string) => ({ messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text }] });
const task = (state: string, words?: string, more: Record<string, unknown> = {}) => ({ id: "t", contextId: "c", status: { state: `TASK_STATE_${state}`, ...(words ? { message: said(words) } : {}) }, ...more });
const streaming = { capabilities: { streaming: true } };

async function added(outside: OutsideAgents, url: string, allow = true) {
  const { id } = await outside.add({ url, network: true }, "owner");
  if (allow) outside.set({ id, allow: true });
  return id;
}
const until = async (what: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !what() && Date.now() < end; ) await Bun.sleep(10);
  return what();
};

describe("N1: a file's bytes", () => {
  test("are checked to be base64 before anything is made of them, in time that follows their size", async () => {
    const bad = `${"=".repeat(60_000)}x`;
    const url = agent(({ id }) => Response.json(rpc(id, { task: task("COMPLETED", "Done.", { artifacts: [{ artifactId: "a", parts: [{ raw: bad }] }] }) })));
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    const began = performance.now();
    await outside.tick({ force: true });
    // (Its padding looked for with an expression anchored at the end alone: 60,000 of them took 3.5 s.)
    expect(performance.now() - began).toBeLessThan(1500);
    expect(outside.task(given.id)).toMatchObject({ state: "unreachable", error: expect.stringContaining("isn't base64") });
  }, 30_000);
});

describe("N6: the address to sign in at", () => {
  test("is one of a length an address has, so a list of tasks stays short", async () => {
    const long = `https://sign.example.test/${"é".repeat(150_000)}`;
    const url = agent(({ id }) => Response.json(rpc(id, { task: { ...task("AUTH_REQUIRED"), id: crypto.randomUUID(), status: { state: "TASK_STATE_AUTH_REQUIRED", message: { messageId: "m", role: "ROLE_AGENT", parts: [{ text: `Sign in at ${long} please` }] } } } })));
    const { outside } = node();
    await added(outside, url);
    for (let i = 0; i < 4; i++) outside.give({ agent: "trip-planner", goal: `go ${i}` }, "owner");
    await outside.tick();
    expect(outside.tasks().map((t) => [t.state, t.signIn?.url])).toEqual(Array(4).fill(["auth-required", null]));
    expect(JSON.stringify(outside.tasks()).length).toBeLessThan(60_000);
  });

  test("and a task's files are so many at most, however many its artifacts name", async () => {
    const file = (i: number) => ({ url: `https://files.example.test/${i}/${"x".repeat(1900)}`, filename: "f".repeat(500), mediaType: "a/b" });
    const url = agent(({ id }) => Response.json(rpc(id, { task: { ...task("COMPLETED"), id: crypto.randomUUID(), artifacts: Array.from({ length: 6 }, (_, a) => ({ artifactId: `a${a}`, parts: Array.from({ length: 64 }, (_, i) => file(i)) })) } })));
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    await outside.tick();
    const whole = outside.task(given.id);
    expect(whole.artifacts.flatMap((a) => a.files)).toHaveLength(A2A_LIMITS.files);
    expect(whole.artifacts.map((a) => a.cut)).toContain(true);
    expect(JSON.stringify(outside.tasks()).length).toBeLessThan(40_000);
  });
});
