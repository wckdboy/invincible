import { describe, expect, test } from "bun:test";
import { type ChatStreamEvent, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { chat, type ChatRequest, type ChatTools, type ModelsContext, Steering, type ToolCall, TurnMeter } from "../src/index.ts";

/*
 * An answer someone watches (ChatRequest.live): the looks it asks for begin as soon as each is asked for, while it goes on
 * asking, not when it has ended.
 */

function brain(kind: "openai" | "anthropic" | "responses" = "openai") {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "n" });
  const vault = new Vault(store, identity);
  const baseUrl = kind === "anthropic" ? "https://anthropic.test" : kind === "responses" ? "https://api.openai.com/v1" : "http://127.0.0.1:9/v1";
  if (kind !== "openai") vault.set("m", "test-key-FAKE-0000", { provider: "m", origin: new URL(baseUrl).origin });
  store.emit(identity, "provider.set", { id: "m", kind: kind === "anthropic" ? "anthropic" : "openai", baseUrl, ...(kind !== "openai" ? { secret: "m" } : {}) });
  store.emit(identity, "roster.set", { role: "planner", models: ["m/one", "m/two"] });
  return { store, vault };
}
const enc = new TextEncoder();
/** A reply streamed as `put` is told: what it waits for between is the test's. */
const streamed = (write: (put: (o: object | string) => void) => Promise<void>, sse = true) => (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      async start(c) {
        try {
          await write((o) => c.enqueue(enc.encode(typeof o === "string" ? o : `data: ${JSON.stringify(o)}\n\n`)));
          if (sse) c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        } catch (error) {
          c.error(error);
        }
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
const say = (text: string) => streamed(async (put) => put({ choices: [{ delta: { content: text }, finish_reason: "stop" }] }));
const part = (index: number, name: string, args: string) => ({ choices: [{ delta: { tool_calls: [{ index, id: `c${index}`, function: { name, arguments: args } }] } }] });
const END = { choices: [{ delta: {}, finish_reason: "tool_calls" }] };

/** One answer: its replies in turn, what ran and when, what was seen. */
async function answered(replies: (() => Response)[], opts: { live?: boolean; slow?: number; ctx?: Partial<ModelsContext>; request?: Partial<ChatRequest>; kind?: "openai" | "anthropic" | "responses"; run?: (call: ToolCall) => Promise<string>; resolve?: ChatTools["resolve"] } = {}) {
  const bodies: any[] = [];
  const left = [...replies];
  const fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), (left.shift() ?? (() => new Response("no more", { status: 500 })))())) as unknown as typeof globalThis.fetch;
  const ran: string[] = [];
  const tools: ChatTools = {
    specs: ["look", "find", "write"].map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    describe: (call) => ({ title: call.name, input: "" }),
    readOnly: (call) => call.name !== "write",
    together: (call) => call.name !== "write",
    ...(opts.resolve ? { resolve: opts.resolve } : {}),
    run: async (call) => {
      ran.push(call.name);
      const content = (await opts.run?.(call)) ?? `what ${call.name} came to`;
      return { content, summary: "found" };
    },
  };
  const events: ChatStreamEvent[] = [];
  for await (const event of chat({ ...brain(opts.kind), fetch, ...opts.ctx }, { messages: [{ role: "user", content: "Look." }], tools, ...(opts.live === false ? {} : { live: true }), ...opts.request })) {
    if (event.type !== "usage") events.push(event);
    if (opts.slow) await Bun.sleep(opts.slow);
  }
  return { bodies, ran, events, kinds: events.map((e) => (e.type === "tool" || e.type === "tool_result" ? `${e.type} ${e.name}` : e.type === "text" ? `text ${e.text}` : e.type)) };
}

describe("the looks it asks for", () => {
  test("begin as each is asked for, while it goes on asking; each is run once, and the model is given them in its order", async () => {
    const began = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const seen: string[] = [];
    const { ran, kinds, bodies } = await answered(
      [
        streamed(async (put) => {
          put(part(0, "look", '{"q":'));
          put(part(0, "", '"a"}'));
          put(part(1, "find", '{"q":"b"}'));
          // (It asks no more until the first has begun: one that began only at the end never would.)
          await began[0]!.promise;
          seen.push("asked on");
          put(part(2, "look", '{"q":"c"}'));
          await began[1]!.promise;
          put(END);
        }),
        say("Done."),
      ],
      {
        run: async (call) => {
          const q = (call.input as { q: string }).q;
          if (q === "a") began[0]!.resolve();
          if (q === "b") began[1]!.resolve();
          await Bun.sleep(q === "a" ? 30 : 5);
          return q;
        },
      },
    );
    expect(seen).toEqual(["asked on"]);
    expect(ran).toEqual(["look", "find", "look"]);
    expect(kinds.filter((k) => k.startsWith("tool "))).toEqual(["tool look", "tool find", "tool look"]);
    expect(kinds.filter((k) => k.startsWith("tool_result"))).toHaveLength(3);
    expect(bodies[1].messages.filter((m: any) => m.role === "tool").map((m: any) => [m.tool_call_id, m.content])).toEqual([["c0", "a"], ["c1", "b"], ["c2", "c"]]);
  });

  test("are shown as they begin: before the model has ended asking", async () => {
    const shown = Promise.withResolvers<void>();
    const steps: string[] = [];
    const fetch = (async () => streamed(async (put) => {
      put(part(0, "look", "{}"));
      put(part(1, "find", "{}"));
      await shown.promise;
      put(END);
    })()) as unknown as typeof globalThis.fetch;
    const tools: ChatTools = { specs: [{ name: "look", description: "l", inputSchema: { type: "object" } }, { name: "find", description: "f", inputSchema: { type: "object" } }], describe: (call) => ({ title: call.name, input: "" }), readOnly: () => true, together: () => true, run: async () => ({ content: "x", summary: "x" }) };
    for await (const e of chat({ ...brain(), fetch }, { model: "m/one", messages: [{ role: "user", content: "Look." }], tools, live: true })) {
      if (e.type === "tool") {
        steps.push(e.name);
        shown.resolve();
      }
      if (steps.length > 1) break;
    }
    expect(steps[0]).toBe("look");
  });

  test("only those that come before anything that may change something: the rest wait for their place", async () => {
    let ended = false;
    const order: string[] = [];
    const { ran } = await answered(
      [
        streamed(async (put) => {
          for (const [i, name] of ["look", "write", "find", "look"].entries()) put(part(i, name, `{"i":${i}}`));
          await Bun.sleep(40);
          ended = true;
          put(END);
        }),
        say("Done."),
      ],
      { run: async (call) => (order.push(`${call.name}${ended ? " after" : " before"}`), "x") },
    );
    expect(ran).toEqual(["look", "write", "find", "look"]);
    expect(order).toEqual(["look before", "write after", "find after", "look after"]);
  });

  test("the same asked again isn't begun early, and not at all a third time", async () => {
    const { ran, bodies } = await answered([streamed(async (put) => {
      for (let i = 0; i < 4; i++) put(part(i, "look", '{"q":1}'));
      put(END);
    }), say("Done.")], { run: async () => (await Bun.sleep(30), "the same") });
    expect(ran).toEqual(["look", "look"]);
    expect(bodies[1].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content.startsWith("Error: Not run"))).toEqual([false, false, true, true]);
  });

  test("each reports once, however slowly what watches it takes what it is told", async () => {
    for (let slow = 0; slow <= 20; slow += 2) {
      const { events } = await answered([streamed(async (put) => {
        for (let i = 0; i < 7; i++) put(part(i, "look", `{"i":${i}}`));
        await Bun.sleep(8);
        put(END);
      }), say("Done.")], { slow, run: async (call) => (await Bun.sleep((call.input as { i: number }).i * 6), "x") });
      const ids = (type: string) => events.flatMap((e) => (e.type === type && "id" in e ? [e.id] : [])).sort();
      expect([slow, ids("tool_result")]).toEqual([slow, ["c0", "c1", "c2", "c3", "c4", "c5", "c6"]]);
      expect(ids("tool")).toEqual(ids("tool_result"));
    }
  });

  test("one its provider hasn't sent whole as it begins the next isn't begun, nor any after it: each in its place, with all it was given", async () => {
    let ended = false;
    const order: string[] = [];
    const apart = (first: string, said: string) => streamed(async (put) => {
      ended = false;
      put(part(0, first, said));
      put(part(1, "find", '{"q":"b"}'));
      put(part(2, "look", '{"q":"c"}'));
      put(part(0, "", '{"q":"a"}'.slice(said.length)));
      put(part(3, "look", '{"q":"d"}'));
      await Bun.sleep(40);
      ended = true;
      put(END);
    });
    for (const [first, sent] of [["look", '{"q":'], ["write", '{"q":'], ["look", ""]] as const) {
      order.length = 0;
      await answered([apart(first, sent), say("Done.")], { run: async (call) => (order.push(`${call.name} ${(call.input as { q: string }).q}${ended ? "" : " early"}`), "x") });
      expect(order).toEqual([`${first} a`, "find b", "look c", "look d"]);
    }
  });

  test("two a provider gave one id are two: each is given what its own came to", async () => {
    const alike = (index: number, q: string) => ({ choices: [{ delta: { tool_calls: [{ index, id: "same", function: { name: "look", arguments: JSON.stringify({ q }) } }] } }] });
    const { ran, bodies } = await answered([streamed(async (put) => {
      for (const [i, q] of ["a", "b", "c"].entries()) put(alike(i, q));
      put(END);
    }), say("Done.")], { run: async (call) => (call.input as { q: string }).q });
    expect(ran).toHaveLength(3);
    expect(bodies[1].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content)).toEqual(["a", "b", "c"]);
  });

  test("not more than eight at once; and none begins early for an answer nobody watches", async () => {
    let now = 0;
    let most = 0;
    const many = streamed(async (put) => {
      for (let i = 0; i < 12; i++) put(part(i, "look", `{"i":${i}}`));
      await Bun.sleep(60);
      put(END);
    });
    await answered([many, say("Done.")], { run: async () => ((most = Math.max(most, ++now)), await Bun.sleep(90), now--, "x") });
    expect(most).toBe(8);
    let ended = false;
    const before: boolean[] = [];
    await answered([streamed(async (put) => {
      put(part(0, "look", "{}"));
      put(part(1, "find", "{}"));
      await Bun.sleep(40);
      ended = true;
      put(END);
    }), say("Done.")], { live: false, run: async () => (before.push(!ended), "x") });
    expect(before).toEqual([false, false]);
  });

  test("one named through use_tool is begun and shown as the tool it stands for", async () => {
    const { kinds } = await answered([streamed(async (put) => {
      put(part(0, "use_tool", '{"name":"find"}'));
      put(part(1, "look", "{}"));
      await Bun.sleep(20);
      put(END);
    }), say("Done.")], { resolve: (call) => (call.name === "use_tool" ? { id: call.id, name: (call.input as { name: string }).name, input: {} } : call) });
    expect(kinds.slice(1, 3).sort()).toEqual(["tool find", "tool_result find"].sort());
  });

  test("where its call then fails, what was begun reports, and nothing is run again for nothing: the next model is asked", async () => {
    for (const slow of [0, 40]) {
      const meter = new TurnMeter("asked", "planner");
      const { kinds, ran } = await answered([streamed(async (put) => {
        put(part(0, "look", "{}"));
        put(part(1, "find", "{}"));
        await Bun.sleep(30);
        throw new Error("the line dropped");
      }), say("Done.")], { slow, request: { meter }, run: async () => (await Bun.sleep(80), "x") });
      expect(ran).toEqual(["look"]);
      expect(kinds.filter((k) => k.startsWith("tool"))).toEqual(["tool look", "tool_result look"]);
      expect(kinds.slice(-2)).toEqual(["text Done.", "done"]);
      expect(meter.done("done").tools).toHaveLength(1);
    }
  });

  test("a message of yours that comes while one runs waits for it to report, then is told", async () => {
    const steering = new Steering();
    const { kinds } = await answered([streamed(async (put) => {
      put(part(0, "look", "{}"));
      put(part(1, "find", "{}"));
      await Bun.sleep(400);
      put(END);
    }), say("On Mondays.")], { request: { steering }, run: async (call) => (call.name === "look" && steering.offer("Only Mondays."), await Bun.sleep(20), "x") });
    const at = (k: string) => kinds.indexOf(k);
    expect(at("tool_result look")).toBeGreaterThan(at("tool look"));
    expect(at("steer")).toBeGreaterThan(at("tool_result look"));
    expect(kinds.slice(-2)).toEqual(["text On Mondays.", "done"]);
    expect(kinds.filter((k) => k.startsWith("tool ")).length).toBe(kinds.filter((k) => k.startsWith("tool_result")).length);
  });

  test("Claude's and OpenAI's begin early too", async () => {
    const event = (type: string, more: object = {}): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`;
    const began = Promise.withResolvers<void>();
    const block = (index: number, name: string) =>
      event("content_block_start", { index, content_block: { type: "tool_use", id: `t${index}`, name, input: {} } }) + event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: "{}" } }) + event("content_block_stop", { index });
    const claude = streamed(async (put) => {
      put(event("message_start", { message: { id: "m", type: "message", role: "assistant", model: "one", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } }));
      put(block(0, "look"));
      await began.promise;
      put(block(1, "find") + event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } }) + event("message_stop"));
    }, false);
    const ok = streamed(async (put) => {
      put(event("message_start", { message: { id: "m", type: "message", role: "assistant", model: "one", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } } }) + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Yes." } }) + event("content_block_stop", { index: 0 }) + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }) + event("message_stop"));
    }, false);
    const one = await answered([claude, ok], { kind: "anthropic", run: async () => (began.resolve(), "x") });
    expect(one.ran).toEqual(["look", "find"]);
    const again = Promise.withResolvers<void>();
    const call = (i: number, name: string) => ({ type: "response.output_item.done", output_index: i, item: { type: "function_call", id: `f${i}`, call_id: `c${i}`, name, arguments: "{}" } });
    const openai = streamed(async (put) => {
      put(call(0, "look"));
      await again.promise;
      put(call(1, "find"));
      put({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 7, output_tokens: 3 } } });
    });
    const done = streamed(async (put) => {
      put({ type: "response.output_text.delta", delta: "Yes." });
      put({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 7, output_tokens: 3 } } });
    });
    const two = await answered([openai, done], { kind: "responses", run: async () => (again.resolve(), "x") });
    expect(two.ran).toEqual(["look", "find"]);
  });
});
