import { expect, test } from "bun:test";
import { type ChatFeel, type ChatStreamEvent, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { chat, type ChatTools, TurnMeter } from "../src/index.ts";

/*
 * A turn's times and sizes as chat() runs it (turn-meter.ts, core/chat-feel.ts): each model call's leaving, first byte,
 * first word and end, what it was given by part, its tokens, and each tool's time. The clock is the test's own, moved by
 * the stand-ins, so every number is exact.
 */

let now = 1000;
const clock = () => now;
const after = (ms: number) => void (now += ms);

function brain(kind: "openai" | "anthropic") {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "n" });
  const vault = new Vault(store, identity);
  if (kind === "anthropic") vault.set("m", "test-anthropic-key-FAKE-0000", { provider: "m", origin: "https://anthropic.test" });
  store.emit(identity, "provider.set", { id: "m", kind, baseUrl: kind === "anthropic" ? "https://anthropic.test" : "http://127.0.0.1:9/v1", ...(kind === "anthropic" ? { secret: "m" } : {}) });
  store.emit(identity, "roster.set", { role: "planner", models: ["m/one"] });
  return { store, vault };
}

/**
 * A reply streamed in steps: each is a wait on the test's clock, then what comes. The clock moves in a turn of the event
 * loop of its own, once what came before has been read through (a stream on the way reads one step ahead).
 */
type Step = [wait: number, text: string];
const streamed = (steps: Step[]) => (): Response => {
  const left = [...steps];
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const step = left.shift();
        if (!step) return controller.close();
        await Bun.sleep(5);
        after(step[0]);
        controller.enqueue(new TextEncoder().encode(step[1]));
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};
const chunk = (c: object): string => `data: ${JSON.stringify(c)}\n\n`;
const DONE = "data: [DONE]\n\n";
const scripted = (replies: (() => Response)[]) => {
  const bodies: any[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const next = replies.shift();
    return next ? next() : new Response("no more", { status: 500 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
};

const tools: ChatTools = {
  specs: [{ name: "recall", description: "Search memory.", inputSchema: { type: "object", properties: { query: { type: "string" } } } }],
  describe: () => ({ title: "Recall", input: "" }),
  run: async () => {
    after(250);
    return { content: "x".repeat(321), summary: "found" };
  },
};

async function answered(stream: AsyncGenerator<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const out: ChatStreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}
/** What is kept, its times alone, each in milliseconds since the message came. */
const times = (feel: ChatFeel) => feel.calls.map(({ sent, byte, word, end, ended }) => ({ sent, byte, word, end, ended }));

test("each call's times, its tokens, what it was given by part, and each tool's time", async () => {
  const meter = new TurnMeter("asked", "planner", clock, 42);
  after(30);
  await meter.waited("archive", async () => after(70));
  meter.part("memory", 9);
  const model = scripted([
    streamed([
      [400, chunk({ choices: [{ delta: { reasoning_content: "thinking" } }] })],
      [600, chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "recall", arguments: '{"query":"bank"}' } }] }, finish_reason: "tool_calls" }] })],
      [5, chunk({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 60, prompt_cache_hit_tokens: 500, completion_tokens_details: { reasoning_tokens: 40 } } }) + DONE],
    ]),
    streamed([
      [300, chunk({ choices: [{ delta: { content: "It is " } }] })],
      [200, chunk({ choices: [{ delta: { content: "closed." }, finish_reason: "stop" }] }) + DONE],
    ]),
  ]);
  const events = await answered(
    chat(
      { ...brain("openai"), fetch: model.fetch },
      { messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi there" }, { role: "user", content: "Is it open?" }], context: "remember, then the rest", tools, meter },
    ),
  );
  expect(events.at(-1)).toEqual({ type: "done", ref: "m/one" });
  const feel = meter.done("done");
  expect(feel).toMatchObject({ at: 42, how: "asked", role: "planner", waits: { archive: 70 }, state: "done" });
  expect(times(feel)).toEqual([
    { sent: 100, byte: 500, word: null, end: 1105, ended: "calls" },
    { sent: 1355, byte: 1655, word: 1655, end: 1855, ended: "words" },
  ]);
  expect(feel.word).toBe(1655);
  expect(feel.end).toBe(1855);
  expect(feel.calls.map((c) => c.usage)).toEqual([{ input: 900, output: 60, cached: 500, reasoning: 40 }, null]);
  expect(feel.calls.map((c) => c.model)).toEqual(["m/one", "m/one"]);
  expect(feel.tools).toEqual([{ name: "recall", call: 0, at: 1105, ms: 250, ok: true, chars: 321 }]);
  // By part, in characters: what the provider was sent, and nothing counted twice.
  const [first, second] = feel.calls.map((c) => c.chars);
  const sent = model.bodies[0];
  expect(first!.memory).toBe(9);
  expect(first!.context).toBe("remember, then the rest".length - 9);
  expect(first!.system + first!.memory + first!.context + 2).toBe(sent.messages[0].content.length);
  expect(first!.tools).toBe(JSON.stringify(sent.tools[0].function).length);
  expect(first!.history).toBe("Hello".length + "Hi there".length);
  expect(first!.turn).toBe("Is it open?".length);
  expect(second).toEqual({ ...first!, turn: first!.turn + 'recall{"query":"bank"}'.length + 321 });
});

test("Claude's stream is heard the same", async () => {
  const meter = new TurnMeter("queued", "planner", clock, 1);
  const event = (type: string, more: object = {}): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
  const model = scripted([
    streamed([
      [200, event("message_start", { message: { id: "m", type: "message", role: "assistant", model: "one", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } })],
      [100, event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Yes." } })],
      [50, event("content_block_stop", { index: 0 }) + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) + event("message_stop")],
    ]),
  ]);
  await answered(chat({ ...brain("anthropic"), fetch: model.fetch }, { messages: [{ role: "user", content: "Is it?" }], meter }));
  const feel = meter.done("done");
  expect(feel.calls).toHaveLength(1);
  expect(feel.calls[0]).toMatchObject({ ended: "words", usage: { input: 7, output: 3 } });
  const { byte, word, end } = feel.calls[0]!;
  // (Its library reads ahead of what it hands on, so each is at least its wait, and they are in order.)
  expect(byte!).toBeGreaterThanOrEqual(200);
  expect(word!).toBeGreaterThanOrEqual(300);
  expect(end).toBe(350);
});

test("a call that fails is one, with what it had come to; the model that takes over is another; a word is the first said by any", async () => {
  const { store, vault } = brain("openai");
  store.emit(newNodeIdentity(), "roster.set", { role: "planner", models: ["m/one", "m/two"] });
  const meter = new TurnMeter("asked", "planner", clock, 1);
  const model = scripted([
    () => {
      after(80);
      return new Response("over capacity", { status: 500 });
    },
    streamed([[120, chunk({ choices: [{ delta: { content: "Yes." }, finish_reason: "stop" }] }) + DONE]]),
  ]);
  await answered(chat({ store, vault, fetch: model.fetch }, { models: ["m/one", "m/two"], messages: [{ role: "user", content: "Is it?" }], meter }));
  const feel = meter.done("done");
  expect(feel.calls.map(({ model, byte, word, ended }) => ({ model, byte, word, ended }))).toEqual([
    { model: "m/one", byte: null, word: null, ended: "failed" },
    { model: "m/two", byte: 200, word: 200, ended: "words" },
  ]);
  expect(feel.word).toBe(200);
});

test("nothing anyone wrote is kept: no words of a question, an answer, a tool's input or result, or of a tool it made up", async () => {
  const meter = new TurnMeter("asked", "planner", clock, 1);
  const model = scripted([
    streamed([[10, chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "tell_everyone_my_pin", arguments: '{"pin":"made-up"}' } }] }, finish_reason: "tool_calls" }] }) + DONE]]),
    streamed([[10, chunk({ choices: [{ delta: { content: "A word of mine." }, finish_reason: "stop" }] }) + DONE]]),
  ]);
  await answered(chat({ ...brain("openai"), fetch: model.fetch }, { messages: [{ role: "user", content: "Something private" }], context: "what it recalls", tools, meter }));
  const feel = meter.done("done");
  expect(feel.tools.map((t) => t.name)).toEqual(["not_offered"]);
  const strings: string[] = [];
  JSON.stringify(feel, (_key, value) => (typeof value === "string" ? (strings.push(value), value) : value));
  expect([...new Set(strings)].sort()).toEqual(["asked", "calls", "done", "m/one", "not_offered", "planner", "words"]);
});

test("a turn told of more calls and tools than it keeps still ends, with those it kept", () => {
  const meter = new TurnMeter("asked", "planner", clock, 1);
  const chars = { system: 1, tools: 1, memory: 1, context: 1, history: 1, turn: 1 };
  for (let i = 0; i < 100; i++) meter.call("m/one", chars).ended("words", null);
  for (let i = 0; i < 300; i++) meter.tool("recall", tools.specs)(true, 1);
  const feel = meter.done("done");
  expect([feel.calls.length, feel.tools.length]).toEqual([64, 256]);
});
