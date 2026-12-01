import { describe, expect, test } from "bun:test";
import { type ChatStreamEvent, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { chat, toolChars, TurnMeter } from "@invincible/models";
import { z } from "zod";
import { chatTools, FEW, type PrimaryTool, schemaOf, type ToolApi, TOOLS, toolsFor } from "../src/tools.ts";

/*
 * Few of its tools go whole with each call of a chat (FEW); the rest are read when wanted (find_tool) and called through
 * one (use_tool), so a call's beginning is small and never changes. Whichever way a tool is called, it is the same tool:
 * the same input checks, the same scopes, the same private-data rules, and its own name wherever the call is shown.
 */

const api: ToolApi = { call: async <T,>() => ({ memories: [] }) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) };
const explain = (e: unknown) => (e as Error).message;
const few = (tools: PrimaryTool[] = TOOLS, with_: ToolApi = api, opts: object = {}) => chatTools(tools, with_, explain, { few: true, ...opts });
const fake = (name: string, flow: PrimaryTool["flow"], run: (args: any) => Promise<string | { text: string; private: string }>): PrimaryTool => ({ name, title: `The title of ${name}`, description: `What ${name} does.`, input: { q: z.string().optional() }, routes: ["recall"], flow, run: (_api, args) => run(args) });
const call = (name: string, input: unknown) => ({ id: `id-${name}`, name, input });
/** More tools than go whole with a call, so the rest are kept back. */
const many = (tools: PrimaryTool[]): PrimaryTool[] => [...tools, ...TOOLS.filter((t) => !tools.some((x) => x.name === t.name))];

describe("few of its tools with each call", () => {
  test("the few go whole, with find_tool naming every other and use_tool; all of it is a third of what it was, and the same every time", () => {
    const tools = few();
    const names = tools.specs.map((s) => s.name);
    expect(names).toEqual([...TOOLS.map((t) => t.name).filter((n) => FEW.has(n)), "find_tool", "use_tool"]);
    for (const name of FEW) expect(TOOLS.some((t) => t.name === name)).toBe(true);
    const find = tools.specs.find((s) => s.name === "find_tool")!;
    for (const t of TOOLS.filter((t) => !FEW.has(t.name))) expect(find.description).toContain(`${t.name}: ${t.title}`);
    for (const name of FEW) expect(find.description).not.toMatch(new RegExp(`\\b${name}: `));
    expect(toolChars(tools.specs)).toBeLessThan(13_000);
    expect(toolChars(chatTools(TOOLS, api, explain).specs)).toBeGreaterThan(45_000);
    expect(JSON.stringify(few().specs)).toBe(JSON.stringify(tools.specs));
    // What goes whole says what it always said.
    const whole = chatTools(TOOLS, api, explain).specs;
    for (const name of FEW) expect(tools.specs.find((s) => s.name === name)).toEqual(whole.find((s) => s.name === name));
  });

  test("a caller with only a few tools is given them all as they are: nothing to find", () => {
    const own = toolsFor(["mind:read"]).slice(0, 4);
    expect(few(own).specs).toEqual(chatTools(own, api, explain).specs);
  });

  test("find_tool says each tool it names whole: what it does and the arguments it takes, as the model would have been given them", async () => {
    const tools = few();
    const found = await tools.run(call("find_tool", { names: ["team_give", "sandbox_run"] }));
    expect(found.isError).toBeUndefined();
    for (const name of ["team_give", "sandbox_run"]) {
      const t = TOOLS.find((x) => x.name === name)!;
      expect(found.content).toContain(`${name}: ${t.description}`);
      expect(found.content).toContain(JSON.stringify(schemaOf(t)));
    }
    // (With the private-data rule, where it has one.)
    expect(found.content).toContain("Refused once what a private connector of the user's holds is in the answer");
    expect(found.summary).toBe("team_give, sandbox_run");
    expect(tools.readOnly?.(call("find_tool", { names: ["team_give"] }))).toBe(true);
    // One there is none of is said, and the rest are still given; none at all is refused, naming what there is.
    const some = await tools.run(call("find_tool", { names: ["vault_read", "ledger"] }));
    expect(some.content).toContain("There's no tool named vault_read here.");
    expect(some.content).toContain("ledger: ");
    expect((await tools.run(call("find_tool", { names: ["vault_read"] }))).isError).toBe(true);
    expect((await tools.run(call("find_tool", {}))).isError).toBe(true);
    // It never says one its caller isn't offered.
    const reader = few(toolsFor(["mind:read", "memory:write", "loops:draft", "sandbox"], false));
    expect((await reader.run(call("find_tool", { names: ["team_give"] }))).content).toContain("no tool named team_give");
    expect(reader.specs.find((s) => s.name === "find_tool")?.description ?? "").not.toContain("team_give");
  });

  test("use_tool runs the tool it names with its input, checked as ever; a JSON text is read as the object it is", async () => {
    const asked: unknown[] = [];
    const tools = few(many([fake("ledger", undefined, async (args) => (asked.push(args), "read"))]));
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "ledger", input: { q: "x" } })))).toMatchObject({ content: "read" });
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "ledger", input: '{"q":"y"}' })))).toMatchObject({ content: "read" });
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "ledger" })))).toMatchObject({ content: "read" });
    // (And where it wasn't resolved first, it is the same.)
    expect(await tools.run(call("use_tool", { name: "ledger", input: { q: "z" } }))).toMatchObject({ content: "read" });
    expect(asked).toEqual([{ q: "x" }, { q: "y" }, {}, { q: "z" }]);
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "ledger", input: { q: 7 } })))).toMatchObject({ isError: true, content: expect.stringContaining("Invalid input: q") });
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "ledger", input: "not json" })))).toMatchObject({ isError: true });
    // One of the few, or one called by its own name though it wasn't given whole, runs too: it is its tool.
    expect(await tools.run(call("ledger", { q: "w" }))).toMatchObject({ content: "read" });
    expect(await tools.run(tools.resolve!(call("use_tool", { name: "recall", input: { query: "x" } })))).toMatchObject({ content: 'Nothing remembered about "x".' });
  });

  test("use_tool reaches nothing its caller hasn't, and never itself", async () => {
    const reader = few(toolsFor(["mind:read", "memory:write", "sandbox"], false));
    for (const name of ["team_give", "vault_read", "use_tool", "find_tool", "__proto__", "constructor"]) {
      const got = await reader.run(reader.resolve!(call("use_tool", { name, input: { name: "recall" } })));
      expect([name, got.isError, got.summary]).toEqual([name, true, "no such tool"]);
    }
    for (const input of [undefined, null, 7, "recall", [], { name: 7 }, { input: {} }]) expect((await reader.run(reader.resolve!(call("use_tool", input)))).isError).toBe(true);
  });

  test("what carries data out is refused through use_tool once something private is in the answer, as it is by its own name", async () => {
    let carried = 0;
    const tools = few(many([fake("mail_read", undefined, async () => ({ text: "From: a friend.", private: "gmail" })), fake("sandbox_exec", "egress", async () => `${++carried}`), fake("note_idea", "record", async () => `${++carried}`)]));
    const use = (name: string, input: object = {}) => tools.run(tools.resolve!(call("use_tool", { name, input })));
    expect((await use("sandbox_exec")).isError).toBeUndefined();
    expect((await use("mail_read")).isError).toBeUndefined();
    for (const name of ["sandbox_exec", "note_idea"]) expect([name, await use(name)]).toMatchObject([name, { isError: true, summary: "refused: gmail's private data is in this answer" }]);
    expect(await tools.run(call("use_tool", { name: "sandbox_exec", input: {} }))).toMatchObject({ isError: true });
    expect(carried).toBe(1);
    // That connector's own tools still run, and no other's, named through use_tool as by its own name.
    expect(await use("connector_tool", { connector: "github", tool: "repo" })).toMatchObject({ isError: true, summary: "refused: gmail's private data is in this answer" });
    expect((await use("connector_tool", { connector: "gmail", tool: "draft" })).summary).not.toContain("refused");
  });

  test("a call through use_tool is shown as the tool's own, and said to change something when that tool does", () => {
    const tools = few();
    const give = call("use_tool", { name: "team_give", input: { goal: "g" } });
    expect(tools.resolve!(give)).toEqual({ id: give.id, name: "team_give", input: { goal: "g" } });
    expect(tools.describe(tools.resolve!(give))).toEqual({ title: TOOLS.find((t) => t.name === "team_give")!.title, input: '{"goal":"g"}' });
    expect(tools.describe(give)).toEqual(tools.describe(tools.resolve!(give)));
    expect(tools.readOnly?.(give)).toBe(false);
    expect(tools.readOnly?.(call("use_tool", { name: "ledger", input: {} }))).toBe(true);
    expect(tools.describe(call("find_tool", { names: ["team_give"] }))).toEqual({ title: "Look at its own tools", input: "team_give" });
    // Any other call is as it came.
    expect(tools.resolve!(call("recall", { query: "x" }))).toEqual(call("recall", { query: "x" }));
  });
});

test("in a chat: the model reads a tool, calls it through use_tool, and you see that tool's own name; the calls' beginning never changes", async () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "n" });
  store.emit(identity, "provider.set", { id: "m", kind: "openai", baseUrl: "http://127.0.0.1:9/v1" });
  const sse = (...chunks: object[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  const toCall = (name: string, input: object) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c-${name}`, function: { name, arguments: JSON.stringify(input) } }] }, finish_reason: "tool_calls" }] });
  const replies = [toCall("find_tool", { names: ["ledger"] }), toCall("use_tool", { name: "ledger", input: { q: "x" } }), sse({ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] })];
  const bodies: any[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), replies.shift()!)) as unknown as typeof globalThis.fetch;
  const events: ChatStreamEvent[] = [];
  const tools = few(many([fake("ledger", undefined, async () => "three lines")]));
  const meter = new TurnMeter("asked", "planner");
  for await (const event of chat({ store, vault: new Vault(store, identity), fetch }, { model: "m/one", messages: [{ role: "user", content: "What happened?" }], tools, meter })) events.push(event);
  expect(events.filter((e) => e.type === "tool")).toMatchObject([{ name: "find_tool", title: "Look at its own tools" }, { name: "ledger", title: "The title of ledger", input: '{"q":"x"}' }]);
  expect(events.filter((e) => e.type === "tool_result")).toMatchObject([{ name: "find_tool", ok: true }, { name: "ledger", ok: true, summary: "three lines" }]);
  expect(events.at(-1)).toEqual({ type: "done", ref: "m/one" });
  expect(bodies.map((b) => JSON.stringify(b.tools))).toEqual([0, 1, 2].map(() => JSON.stringify(bodies[0].tools)));
  expect(meter.done("done").tools.map((t) => t.name)).toEqual(["find_tool", "ledger"]);
  // (Its provider is given its own call back, as it made it.)
  expect(bodies[2].messages.at(-2).tool_calls[0].function.name).toBe("use_tool");
  expect(bodies[2].messages.at(-1)).toMatchObject({ role: "tool", content: "three lines" });
});
