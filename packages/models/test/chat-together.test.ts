import { expect, test } from "bun:test";
import { type ChatStreamEvent, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { chat, type ChatTools, Steering, type ToolCall, TurnMeter } from "../src/index.ts";

/*
 * The calls of one round that only look run together; one that may change something runs alone, in its place, as it
 * always did. The model is given what each came to in the order it asked, whichever ended first.
 */

function brain() {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "n" });
  store.emit(identity, "provider.set", { id: "m", kind: "openai", baseUrl: "http://127.0.0.1:9/v1" });
  return { store, vault: new Vault(store, identity) };
}
const sse = (...chunks: object[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const toCall = (...names: string[]) => sse({ choices: [{ delta: { tool_calls: names.map((name, index) => ({ index, id: `c${index}`, function: { name: name.split(":")[0], arguments: JSON.stringify({ q: name }) } })) }, finish_reason: "tool_calls" }] });
const say = (text: string) => sse({ choices: [{ delta: { content: text }, finish_reason: "stop" }] });

/** Runs one answer whose first round calls `names` (look… only looks); what ran, in order, and what the model was given. */
async function answered(names: string[], run: (call: ToolCall, log: string[]) => Promise<string>, opts: { steering?: Steering; meter?: TurnMeter } = {}) {
  const log: string[] = [];
  const bodies: any[] = [];
  const replies = [toCall(...names), say("Done.")];
  const fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), replies.shift()!)) as unknown as typeof globalThis.fetch;
  const tools: ChatTools = {
    specs: [...new Set(names.map((n) => n.split(":")[0]!))].map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    describe: (call) => ({ title: call.name, input: String((call.input as { q: string }).q) }),
    readOnly: (call) => call.name.startsWith("look"),
    together: (call) => call.name.startsWith("look"),
    run: async (call) => {
      const q = String((call.input as { q: string }).q);
      log.push(`+${q}`);
      const content = await run(call, log);
      log.push(`-${q}`);
      return { content, summary: content };
    },
  };
  const events: ChatStreamEvent[] = [];
  for await (const event of chat({ ...brain(), fetch }, { model: "m/one", messages: [{ role: "user", content: "Look." }], tools, ...opts })) events.push(event);
  const given = (bodies[1]?.messages ?? []).filter((m: any) => m.role === "tool").map((m: any) => [m.tool_call_id, m.content]);
  return { log, events, given };
}

test("calls that only look run together: each begins before any has ended, and the model is given them in the order it asked", async () => {
  const began = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { log, events, given } = await answered(["look:0", "look:1", "look:2"], async (call) => {
    const i = Number(String((call.input as { q: string }).q).split(":")[1]);
    began[i]!.resolve();
    // (None ends until all have begun: run one after another, this never ends.)
    await Promise.all(began.map((b) => b.promise));
    // The last asked ends first.
    await Bun.sleep((2 - i) * 15);
    return `found ${i}`;
  });
  expect(log.slice(0, 3)).toEqual(["+look:0", "+look:1", "+look:2"]);
  expect(given).toEqual([["c0", "found 0"], ["c1", "found 1"], ["c2", "found 2"]]);
  // Each is shown as it begins and as it ends, under its own id.
  const steps = events.flatMap((e) => (e.type === "tool" || e.type === "tool_result" ? [`${e.type} ${e.id}`] : []));
  expect(steps.slice(0, 3)).toEqual(["tool c0", "tool c1", "tool c2"]);
  expect(steps.slice(3)).toEqual(["tool_result c2", "tool_result c1", "tool_result c0"]);
});

test("one that may change something runs alone and in its place: after all asked before it, before any asked after", async () => {
  const { log, given } = await answered(["look:a", "look:b", "write:c", "look:d", "look:e"], async (call) => {
    await Bun.sleep(call.name === "write" ? 5 : 10);
    return String((call.input as { q: string }).q);
  });
  expect(log.slice(0, 2)).toEqual(["+look:a", "+look:b"]);
  expect(log.slice(4, 6)).toEqual(["+write:c", "-write:c"]);
  expect(log.slice(6, 8)).toEqual(["+look:d", "+look:e"]);
  expect(given.map(([id]: [string]) => id)).toEqual(["c0", "c1", "c2", "c3", "c4"]);
});

test("the same call asked three times in one round isn't run a third time, together or not", async () => {
  let ran = 0;
  const { given } = await answered(["look", "look", "look"], async () => (ran++, await Bun.sleep(5), "the same"));
  expect(ran).toBe(2);
  expect(given.map(([, content]: [string, string]) => content.startsWith("Error: Not run: look was called"))).toEqual([false, false, true]);
});

test("a message of yours that comes while some run: those finish and report, and none asked after them is begun", async () => {
  const steering = new Steering();
  const { log, given } = await answered(["look:a", "look:b", "write:c"], async (call) => {
    if ((call.input as { q: string }).q === "look:b") steering.offer("Stop looking.");
    await Bun.sleep(5);
    return "found";
  }, { steering });
  expect(log.filter((l) => l.startsWith("+"))).toEqual(["+look:a", "+look:b"]);
  expect(given.map(([, content]: [string, string]) => content.slice(0, 14))).toEqual(["found", "found", "Error: Not run"]);
  // One that came as the first of them began: the next isn't begun either.
  const early = new Steering();
  const second = await answered(["look:a", "look:b"], async () => (early.offer("Stop looking."), "found"), { steering: early });
  expect(second.log.filter((l) => l.startsWith("+"))).toEqual(["+look:a"]);
});

test("at most eight run at once, and each one's time is its own", async () => {
  let now = 0;
  let most = 0;
  const meter = new TurnMeter("asked", "planner");
  await answered(Array.from({ length: 11 }, (_, i) => `look:${i}`), async () => {
    most = Math.max(most, ++now);
    await Bun.sleep(5);
    now--;
    return "found";
  }, { meter });
  expect(most).toBe(8);
  expect(meter.done("done").tools).toHaveLength(11);
});
