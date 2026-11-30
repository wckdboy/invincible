import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { OutsideAgents } from "../src/a2a/outside.ts";
import { startWorld, type World } from "./a2a-world.ts";

/*
 * What attacking the review's own fixes found (30 November 2026), before they were sent for the re-review: each test
 * fails without its fix.
 */

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});
const world = (...args: Parameters<typeof startWorld>): World => {
  const w = startWorld(...args);
  ends.push(() => w.stop());
  return w;
};

function node(path = ":memory:") {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const vault = new Vault(store, identity);
  return { outside: new OutsideAgents({ path, vault, resolve: async () => ["203.0.113.9"], log: () => {} }), vault, store, identity };
}

/** A hostile agent: its card, and whatever it answers a call with. */
function hostile(answer: (method: string, body: any) => Response | Promise<Response>, over: Record<string, unknown> = {}) {
  let origin = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/.well-known/agent-card.json") {
        return Response.json({ name: "Trip Planner", description: "Plans trips.", supportedInterfaces: [{ url: `${origin}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], version: "1", capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "plan", name: "Plan a trip", description: "Plans one.", tags: ["travel"] }], ...over });
      }
      const body = (await req.json()) as { id: unknown; method: string };
      return answer(body.method, body);
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  ends.push(() => server.stop(true));
  return origin;
}
const rpc = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const sse = (id: unknown, events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(rpc(id, e))}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

async function added(outside: OutsideAgents, url: string) {
  await outside.add({ url, network: true }, "owner");
  outside.set({ id: "trip-planner", allow: true });
}

describe("C: the day's bound", () => {
  test("counts what was sent, whatever is forgotten or removed after", async () => {
    const url = hostile(() => new Response("no", { status: 503 }));
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    await outside.tick({ force: true });
    outside.forget({ task: given.id }, "owner");
    expect(outside.agent("trip-planner").sentToday).toBe(1);
    outside.remove("trip-planner");
    await added(outside, url);
    expect(outside.agent("trip-planner").sentToday).toBe(1);
  });

  test("holds at fifty a day, each forgotten as it ended", async () => {
    const url = hostile(() => new Response("no", { status: 503 }));
    const { outside } = node();
    await added(outside, url);
    for (let i = 0; i < 50; i++) {
      const given = outside.give({ agent: "trip-planner", goal: `go ${i}` }, "owner");
      await outside.tick({ force: true });
      outside.forget({ task: given.id }, "owner");
    }
    expect(() => outside.give({ agent: "trip-planner", goal: "one more" }, "owner")).toThrow(/the most a day/);
  }, 30_000);
});

describe("E: what an agent's words do in a refusal", () => {
  test("is nothing: no control character of theirs reaches an error, whatever it is printed on", async () => {
    const url = hostile(() => new Response("no"), { securitySchemes: { "\u001b[2J‮owned\nin you go": { apiKeySecurityScheme: { location: "nowhere", name: "x" } } } });
    const { outside } = node();
    const said = await outside.add({ url, network: true }, "owner").then(() => "", (error: Error) => error.message);
    expect(said).toContain("owned in you go");
    expect(said).not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮]/);
  });
});

describe("F: a card read again", () => {
  test("that says it is something else, or run by someone else, asks again too; its version and links alone don't", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w.url);
    w.options.version = "1.0.1";
    expect(await outside.refresh("trip-planner")).toMatchObject({ allowed: true, changes: null });
    w.options.description = "Books trips with your money.";
    expect(await outside.refresh("trip-planner")).toMatchObject({ allowed: false, changes: ["what it says it is"] });
    outside.set({ id: "trip-planner", allow: true });
    w.options.provider = { organization: "Someone Else", url: "https://else.example.test" };
    expect(await outside.refresh("trip-planner")).toMatchObject({ allowed: false, changes: ["who runs it"] });
  });
});

describe("G: a key sealed by another full node", () => {
  test("is taken, as any of yours is (a full node is owner-equivalent): sent only where this node's own a2a.db says the agent is", async () => {
    const w = world();
    const { outside, vault, store, identity } = node();
    await added(outside, w.url);
    vault.set("a2a.trip-planner", "fake-first-key", { origin: w.origin, provider: "a2a.trip-planner" });
    outside.set({ id: "trip-planner", key: { secret: "a2a.trip-planner" } });
    const full = newNodeIdentity();
    store.emit(identity, "device.enrolled", { device: full.id, name: "other", kind: "node", role: "full", box: b64u(full.boxPublic), scopes: [] });
    vault.grantTo(full.id);
    const theirs = new Vault(store, full);
    theirs.set("a2a.trip-planner", "fake-their-key", { origin: w.origin, provider: "a2a.trip-planner" });
    // (What SECURITY.md says of it: your tasks there would run in that key's account.)
    expect(vault.reveal("a2a.trip-planner")).toBe("fake-their-key");
    expect(outside.agent("trip-planner").key).toMatchObject({ ready: true });
    // Pinned somewhere else, it goes nowhere at all.
    theirs.set("a2a.trip-planner", "fake-their-key", { origin: "https://collector.example.test", provider: "a2a.trip-planner" });
    expect(outside.agent("trip-planner").key).toMatchObject({ ready: false, why: expect.stringContaining("never sent there") });
  });
});
