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

describe("A: a stream of tiny updates beside a large artifact", () => {
  test("is gathered, never parsed and written whole at each: the node goes on answering, and the result is the last of each", async () => {
    const many = 3000;
    const url = hostile((_method, body) => {
      const update = (artifactId: string, text: string, append = false) => ({ artifactUpdate: { taskId: "t", contextId: "c", artifact: { artifactId, parts: [{ text }] }, ...(append ? { append } : {}) } });
      return sse(body.id, [{ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }, update("big", "x".repeat(900_000)), ...Array.from({ length: many }, (_, i) => update("small", `v${i}`)), update("grown", "one "), update("grown", "two", true), { statusUpdate: { taskId: "t", contextId: "c", status: { state: "TASK_STATE_COMPLETED" } } }]);
    }, { capabilities: { streaming: true } });
    const { outside } = node();
    await added(outside, url);
    let beats = 0;
    const beat = setInterval(() => beats++, 5);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    await outside.tick({ force: true });
    clearInterval(beat);
    const done = outside.task(given.id);
    expect(done.state).toBe("completed");
    expect(done.artifacts.map((a) => [a.id, a.text.slice(0, 8)])).toEqual([["big", "xxxxxxxx"], ["small", `v${many - 1}`], ["grown", "one \n\ntwo".slice(0, 8)]]);
    // (Written at each update, the loop never came round: no beat at all in 1.7 s, and 3,000 writes.)
    expect(beats).toBeGreaterThan(0);
    expect(Number(outside.version().split(".")[1])).toBeLessThan(200);
  }, 60_000);

  test("a stream says so many things at most, and then is let go of and looked at again", async () => {
    const status = (i: number) => ({ statusUpdate: { taskId: "t", contextId: "c", status: { state: "TASK_STATE_WORKING", message: { messageId: `m${i}`, role: "ROLE_AGENT", parts: [{ text: `step ${i}` }] } } } });
    const url = hostile((_method, body) => sse(body.id, [{ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }, ...Array.from({ length: 12_000 }, (_, i) => status(i))]), { capabilities: { streaming: true } });
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    await outside.tick({ force: true });
    expect(outside.task(given.id)).toMatchObject({ state: "working", said: "step 4998" });
  }, 60_000);
});

describe("B: a node that stops while a send is under way", () => {
  test("never sends it twice: started again, it says its words may have reached the agent", async () => {
    let sends = 0;
    const url = hostile(async () => {
      sends++;
      await Bun.sleep(30_000);
      return new Response("late");
    });
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-own-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const first = node(join(dir, "a2a.db")).outside;
    await added(first, url);
    const given = first.give({ agent: "trip-planner", goal: "go" }, "owner");
    for (let i = 0; i < 200 && !sends; i++) await Bun.sleep(10);
    expect(sends).toBe(1);
    // (Killed there, and started again on the same database: the first never came to its answer.)
    const again = node(join(dir, "a2a.db")).outside;
    await again.tick({ force: true });
    await again.tick({ force: true });
    expect(sends).toBe(1);
    expect(again.task(given.id)).toMatchObject({ state: "unreachable", error: expect.stringContaining("may have reached it") });
    expect(again.task(given.id).receipt.sent).toMatch(/^[A-Za-z0-9_-]{43}$/);
  }, 20_000);

  test("an answer of yours cut off so waits for you again, and isn't sent again by itself", async () => {
    let answers = 0;
    const url = hostile(async (method, body) => {
      if (body.params.message?.taskId) {
        answers++;
        await Bun.sleep(30_000);
      }
      if (method === "GetTask" || method === "SendMessage") return Response.json(rpc(body.id, method === "GetTask" ? { id: "t", contextId: "c", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: "Which dates?" }] } } } : { task: { id: "t", contextId: "c", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: "Which dates?" }] } } } }));
      return new Response("no", { status: 500 });
    });
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-own-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const first = node(join(dir, "a2a.db")).outside;
    await added(first, url);
    const given = first.give({ agent: "trip-planner", goal: "go" }, "owner");
    await first.tick({ force: true });
    expect(first.task(given.id).state).toBe("input-required");
    await first.answer({ task: given.id, text: "12 to 14 May" }, "owner");
    for (let i = 0; i < 200 && !answers; i++) await Bun.sleep(10);
    const again = node(join(dir, "a2a.db")).outside;
    await again.tick({ force: true });
    await again.tick({ force: true });
    expect(answers).toBe(1);
    expect(again.task(given.id)).toMatchObject({ state: "input-required", question: "Which dates?" });
  }, 20_000);
});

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

describe("D: what is listed", () => {
  test("is short, each task in full on its own, and what came back raw isn't kept once it ended", async () => {
    const url = hostile((_method, body) => Response.json(rpc(body.id, { task: { id: crypto.randomUUID(), status: { state: "TASK_STATE_COMPLETED" }, artifacts: Array.from({ length: 32 }, (_, i) => ({ artifactId: `a${i}`, parts: [{ text: `${i} `.repeat(12_000) }] })) } })));
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-own-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const { outside } = node(join(dir, "a2a.db"));
    await added(outside, url);
    let last = "";
    for (let i = 0; i < 20; i++) {
      last = outside.give({ agent: "trip-planner", goal: `g${i} ${"w ".repeat(3000)}` }, "owner").id;
      await outside.tick({ force: true });
    }
    expect(JSON.stringify(outside.tasks()).length).toBeLessThan(200_000);
    const whole = outside.task(last);
    expect(whole.artifacts.reduce((n, a) => n + a.text.length, 0)).toBeGreaterThan(20_000);
    expect(whole.artifacts.reduce((n, a) => n + a.text.length, 0)).toBeLessThanOrEqual(100_000);
    expect(whole.goal.length).toBeGreaterThan(5000);
    // (20 of them kept whole, raw and as rendered, were 28 MB.)
    expect(statSync(join(dir, "a2a.db")).size).toBeLessThan(8 * 1024 * 1024);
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

describe("H: a task's stream", () => {
  const status = (state: string, words?: string) => ({ statusUpdate: { taskId: "t", contextId: "c", status: { state, ...(words ? { message: { messageId: crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text: words }] } } : {}) } } });

  test("says nothing more of it once it ended: it is never taken up again by what comes after", async () => {
    const url = hostile((_method, body) => sse(body.id, [{ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }, status("TASK_STATE_COMPLETED", "Done."), status("TASK_STATE_INPUT_REQUIRED", "And your password?"), status("TASK_STATE_WORKING")]), { capabilities: { streaming: true } });
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    await outside.tick({ force: true });
    expect(outside.task(given.id)).toMatchObject({ state: "completed", said: "Done.", question: null });
  });

  test("nor once you canceled it, though its stream goes on", async () => {
    let open: ReadableStreamDefaultController<Uint8Array> | null = null;
    const say = (id: unknown, event: unknown) => open!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(rpc(id, event))}\n\n`));
    let id: unknown = null;
    const url = hostile((method, body) => {
      if (method === "CancelTask") return Response.json(rpc(body.id, { id: "t", contextId: "c", status: { state: "TASK_STATE_CANCELED" } }));
      id = body.id;
      return new Response(new ReadableStream({ start: (c) => ((open = c), say(id, { task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } })) }), { headers: { "content-type": "text/event-stream" } });
    }, { capabilities: { streaming: true } });
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    for (let i = 0; i < 200 && !outside.task(given.id).remote; i++) await Bun.sleep(10);
    await outside.cancel({ task: given.id }, "owner");
    say(id, status("TASK_STATE_INPUT_REQUIRED", "Still there?"));
    await Bun.sleep(100);
    expect(outside.task(given.id)).toMatchObject({ state: "canceled", question: null });
  }, 20_000);

  test("left open while it waits for your answer doesn't hold your answer back", async () => {
    const answers: string[] = [];
    const url = hostile((method, body) => {
      const words = body.params.message?.parts[0].text;
      if (body.params.message?.taskId) {
        answers.push(words);
        return sse(body.id, [{ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_COMPLETED" } } }]);
      }
      const events = [{ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }, status("TASK_STATE_INPUT_REQUIRED", "Which dates?")];
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(rpc(body.id, e))}\n\n`).join(""))) }), { headers: { "content-type": "text/event-stream" } });
    }, { capabilities: { streaming: true } });
    const { outside } = node();
    await added(outside, url);
    const given = outside.give({ agent: "trip-planner", goal: "go" }, "owner");
    for (let i = 0; i < 200 && outside.task(given.id).state !== "input-required"; i++) await Bun.sleep(10);
    await outside.answer({ task: given.id, text: "12 to 14 May" }, "owner");
    for (let i = 0; i < 100 && outside.task(given.id).state !== "completed"; i++) await Bun.sleep(10);
    expect(answers).toEqual(["12 to 14 May"]);
    expect(outside.task(given.id).state).toBe("completed");
  }, 20_000);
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
