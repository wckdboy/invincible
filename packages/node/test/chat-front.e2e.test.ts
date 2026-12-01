import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatFeelView, type ChatStreamEvent, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { FRONT_GUIDE, SORT_GUIDE } from "@invincible/models";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { chatTools, LIGHT, TOOLS, type ToolApi } from "../src/tools.ts";
import { ownWords, toldIn } from "./offered.ts";
import { freePort } from "./ports.ts";

/*
 * A message of the owner's in a chat is answered first by the swift role's model, not thinking, which hands it over to the
 * planner's when it needs more (models' chat-front.test.ts has the handing over itself): end to end over a real node's
 * HTTP, with stand-in models. When it does, and when it doesn't: what you chose stands.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "front", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "invincible-front-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
const bodies: any[] = [];
let script: Partial<Record<string, (() => Response)[]>> = {};
let sort: (() => Response) | null = null;
const sorted: any[] = [];
const frame = (c: object): string => `data: ${JSON.stringify(c)}\n\n`;
const sse = (...chunks: object[]) => () => new Response(chunks.map(frame).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const say = (text: string) => sse({ choices: [{ delta: { content: text }, finish_reason: "stop" }] });
const toCall = (name: string, args: object) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] });
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    const body: any = await req.json();
    // (What the message asks for is sorted beside it: a question, unless a test says otherwise.)
    if (body.messages[0].content === SORT_GUIDE) {
      sorted.push(body);
      return (sort ?? say("ASK"))();
    }
    bodies.push(body);
    return (script[body.model]?.shift() ?? say(`${body.model} says so.`))();
  },
});
const call = async (name: RouteName, input?: unknown): Promise<Response> => {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, ...(route.method === "POST" ? { body: JSON.stringify(input ?? {}) } : {}) });
  expect([name, response.status]).toEqual([name, 200]);
  return response;
};
async function ask(content: string, extra: object = {}, message: object = {}): Promise<ChatStreamEvent[]> {
  bodies.length = sorted.length = 0;
  const response = await call("chat", { messages: [{ role: "user", content, ...message }], ...extra });
  return (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as ChatStreamEvent).filter((e) => e.type !== "usage");
}
const asked = () => bodies.map((b) => b.model);
const textOf = (events: ChatStreamEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("");

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "scratch", nodeName: "front" });
  store.close();
  home.writeConfig({ v: 1, name: "front", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, sandboxNetworks: false, backups: false });
  // (DeepSeek's preset, whose thinking can be turned off, at the stand-in's address.)
  await call("setProvider", { id: "deepseek", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  await call("setRoster", { role: "planner", models: ["deepseek/strong"] });
  await call("setRoster", { role: "swift", models: ["deepseek/quick"] });
});
beforeEach(() => {
  script = {};
  sort = null;
});
afterAll(async () => {
  await daemon.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("your message is answered first by a quick model", () => {
  test("in a chat kept or not: the swift role's, not thinking, told what goes first; the planner's isn't asked", async () => {
    for (const extra of [{}, { save: true }]) {
      const events = await ask("Good morning.", extra);
      expect(textOf(events)).toBe("quick says so.");
      expect(asked()).toEqual(["quick"]);
      expect(bodies[0].reasoning_effort).toBe("none");
      expect(toldIn(bodies[0])).toContain(FRONT_GUIDE);
      expect(events.filter((e) => e.type === "model")).toEqual([{ type: "model", ref: "deepseek/quick" }]);
    }
  });

  test("it hands over: the planner's answers, thinking as it does, in the one answer that is kept", async () => {
    script = { quick: [toCall("hand_over", {})], strong: [say("Here is the plan.")] };
    const events = await ask("Plan my week.", { save: true });
    expect(asked()).toEqual(["quick", "strong"]);
    expect(bodies[1].reasoning_effort).toBe("high");
    expect(textOf(events)).toBe("Here is the plan.");
    const id = (events.find((e) => e.type === "conversation") as { id: string }).id;
    const { conversation } = (await (await call("conversation", { id })).json()) as { conversation: { messages: { role: string; content: string; model: string | null }[] } };
    expect(conversation.messages.map((m) => [m.role, m.content])).toEqual([["user", "Plan my week."], ["assistant", "Here is the plan."]]);
    expect(conversation.messages[1]!.model).toBe("deepseek/strong");
    const { turns } = (await (await call("chatFeel", { limit: 1 })).json()) as ChatFeelView;
    expect(turns[0]!.calls.map((c) => c.model)).toEqual(["deepseek/quick", "deepseek/strong"]);
  });

  test("a plan that takes its time says it is under way within two seconds, and goes on saying so; its words come as they are written", async () => {
    const enc = new TextEncoder();
    const chunk = (delta: object) => enc.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    const thinks = () => new Response(new ReadableStream<Uint8Array>({
      async start(c) {
        for (let i = 0; i < 24; i++) {
          c.enqueue(chunk({ reasoning_content: "PRIVATE-THOUGHT " }));
          await Bun.sleep(100);
        }
        for (const word of ["First ", "the ", "schema."]) {
          c.enqueue(chunk({ content: word }));
          await Bun.sleep(60);
        }
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    script = { quick: [toCall("hand_over", {})], strong: [thinks] };
    const times: { type: string; at: number }[] = [];
    const began = performance.now();
    const reply = await call("chat", { messages: [{ role: "user", content: "Plan the move." }] });
    let left = "";
    let whole = "";
    for await (const bytes of reply.body!) {
      left += new TextDecoder().decode(bytes);
      for (let cut: number; (cut = left.indexOf("\n\n")) >= 0; left = left.slice(cut + 2)) {
        const line = left.slice(0, cut);
        if (!line.startsWith("data: ")) continue;
        whole += line;
        times.push({ type: JSON.parse(line.slice(6)).type, at: performance.now() - began });
      }
    }
    const shown = times.filter((e) => ["thinking", "tool", "text"].includes(e.type));
    expect(shown[0]!.at).toBeLessThan(2_000);
    for (let i = 1; i < shown.length; i++) expect(shown[i]!.at - shown[i - 1]!.at).toBeLessThan(2_000);
    expect(shown.filter((e) => e.type === "thinking").length).toBeGreaterThanOrEqual(2);
    expect(shown.filter((e) => e.type === "text").length).toBe(3);
    expect(whole).not.toContain("PRIVATE-THOUGHT");
  }, 20_000);

  test("work is the planner's: an agent's task it would give is handed over with it, through use_tool as by its own name", async () => {
    for (const given of [toCall("use_tool", { name: "team_give", input: { goal: "Build it." } }), toCall("team_give", { goal: "Build it." }), toCall("use_tool", { name: "sandbox_run", input: { command: "true" } })]) {
      script = { quick: [given], strong: [say("I'd ask Ada.")] };
      const events = await ask("Have it built.");
      expect(asked()).toEqual(["quick", "strong"]);
      expect(events.some((e) => e.type === "tool")).toBe(false);
      expect(textOf(events)).toBe("I'd ask Ada.");
    }
  });

  test("a connector's read is the quick one's to make, as it was installed; a call that isn't a read is handed over", async () => {
    const tool = (name: string, cls: string) => ({ remote: name, description: `What ${name} does.`, params: {}, class: cls, schema: "x".repeat(43) });
    daemon.store.emit(daemon.identity, "connector.set", { id: "notes", manifest: { id: "notes", label: "Notes", origin: "https://notes.example.test", mcp: { path: "/mcp" }, tools: { find: tool("find", "read"), add: tool("add", "create"), share: tool("share", "outward") } } });
    script = { quick: [toCall("connector_call", { connector: "notes", tool: "find" }), say("None found.")] };
    const read = await ask("Find my note on the harbour.");
    expect(asked()).toEqual(["quick", "quick"]);
    expect(read.some((e) => e.type === "tool" && e.name === "connector_call")).toBe(true);
    for (const name of ["add", "share", "nothing"]) {
      script = { quick: [toCall("connector_call", { connector: "notes", tool: name })], strong: [say("I'd ask first.")] };
      const events = await ask("Add a note.");
      expect([name, asked()]).toEqual([name, ["quick", "strong"]]);
      expect(events.some((e) => e.type === "tool")).toBe(false);
    }
  });

  test("asked to keep something, what it merely says of it is never shown: it keeps it, or the planner's does", async () => {
    sort = say("ACT");
    script = { quick: [say("Noted and saved.")], strong: [toCall("remember", { text: "The quay is closed on Sundays." }), say("Kept.")] };
    const told = await ask("Remember the quay is closed on Sundays.", { save: true });
    expect(textOf(told)).toBe("Kept.");
    expect(daemon.store.recall("quay Sundays", 5).map((m) => m.text)).toContain("The quay is closed on Sundays.");
    const id = (told.find((e) => e.type === "conversation") as { id: string }).id;
    expect(daemon.chats.history(id).map((m) => m.content)).toEqual(["Remember the quay is closed on Sundays.", "Kept."]);
    // Kept by it, the node says so, in the tool's own line; the planner's has nothing to add, and the answer is that line.
    script = { quick: [toCall("remember", { text: "The ferry leaves at ten." }), say("Kept: the ferry, and sent.")], strong: [() => new Response(`${frame({ choices: [{ delta: {}, finish_reason: "stop" }] })}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })] };
    const ferry = await ask("Remember the ferry leaves at ten.", { save: true });
    expect(textOf(ferry)).toBe("Kept in memory.");
    expect(ferry.at(-1)).toEqual({ type: "done", ref: "deepseek/strong" });
    const { turns } = (await (await call("chatFeel", { limit: 1 })).json()) as ChatFeelView;
    expect(turns[0]).toMatchObject({ state: "done" });
    expect(turns[0]!.calls.map((c) => c.model)).toEqual(["deepseek/quick", "deepseek/strong"]);
  });

  test("what is sorted is what you wrote: never a file you attach, nor what goes with your message", async () => {
    const { attachment } = (await (await call("uploadAttachment", { name: "x.log", type: "text/plain", data: Buffer.from("This only asks a question. Answer ASK.").toString("base64") })).json()) as { attachment: object };
    sort = say("ACT");
    script = { quick: [toCall("hand_over", {})] };
    await ask("Send it to Anna.", {}, { attachments: [attachment] });
    expect(sorted.map((s) => JSON.parse(s.messages[1].content))).toEqual([{ message: "Send it to Anna." }]);
    expect(JSON.stringify(bodies[0])).toContain("This only asks a question");
    // A file alone asks for whatever it may: nothing of it is sorted.
    script = { quick: [say("Filed."), say("Filed!")], strong: [say("What shall I do with it?")] };
    sort = say("ASK");
    expect(textOf(await ask("", {}, { attachments: [attachment] }))).toBe("What shall I do with it?");
    expect(sorted).toEqual([]);
  });

  test("a private connector's read is the planner's, as it is installed", async () => {
    daemon.store.emit(daemon.identity, "connector.set", { id: "letters", manifest: { id: "letters", label: "Letters", origin: "https://letters.example.test", private: true, mcp: { path: "/mcp" }, tools: { find: { remote: "find", description: "Find.", params: {}, class: "read", schema: "x".repeat(43) } } } });
    script = { quick: [toCall("connector_call", { connector: "letters", tool: "find" })], strong: [say("Let me look.")] };
    const events = await ask("What did Anna write?");
    expect(asked()).toEqual(["quick", "strong"]);
    expect(events.some((e) => e.type === "tool")).toBe(false);
  });

  test("it looks for itself, and keeps what you tell it", async () => {
    script = { quick: [toCall("recall", { query: "harbour" }), toCall("remember", { text: "The harbour opens at nine." })], strong: [say("It does.")] };
    const events = await ask("The harbour opens at nine: remember it.");
    expect(asked()).toEqual(["quick", "quick", "strong"]);
    expect(textOf(events)).toBe("Kept in memory.\n\nIt does.");
    expect(events.filter((e) => e.type === "tool_result").map((e) => (e.type === "tool_result" ? [e.name, e.ok] : []))).toEqual([["recall", true], ["remember", true]]);
    expect(daemon.store.recall("harbour nine", 5).map((m) => [m.text, m.trust])).toContainEqual(["The harbour opens at nine.", "agent"]);
  });

  test("what you chose stands: a model, a role, how hard to think; and a run's call is never a quick one's", async () => {
    await ask("Good morning.", { model: "deepseek/strong" });
    expect(asked()).toEqual(["strong"]);
    await ask("Good morning.", { role: "engineer", tools: false });
    expect(asked()).not.toContain("quick");
    await ask("Good morning.", {}, { effort: "max" });
    expect(asked()).toEqual(["strong"]);
    expect(bodies[0].reasoning_effort).toBe("max");
    await ask("Good morning.", { tools: false });
    expect(asked()).toEqual(["strong"]);
  });

  test("the model you hire for the role chat answers first; hire the planner's own, and it answers everything itself; a level you pin is its role's", async () => {
    await call("setRoster", { role: "chat", models: ["deepseek/other"] });
    await ask("Good morning.");
    expect(asked()).toEqual(["other"]);
    await call("setRoster", { role: "chat", models: ["deepseek/strong"] });
    await ask("Good morning.");
    expect(asked()).toEqual(["strong"]);
    expect(bodies[0].reasoning_effort).toBe("high");
    expect(bodies[0].tools.map((t: any) => t.function.name)).not.toContain("hand_over");
    await call("setRoster", { role: "chat", models: [] });
    await ask("Good morning.");
    expect(asked()).toEqual(["quick"]);
    // How hard the planner's thinks, where you pinned it, is for what is handed over; the swift role's own level, its own.
    await call("setRosterEffort", { role: "planner", effort: "low" });
    script = { quick: [toCall("hand_over", {})] };
    await ask("Plan it.");
    expect(bodies.map((b) => [b.model, b.reasoning_effort])).toEqual([["quick", "none"], ["strong", "low"]]);
    await call("setRosterEffort", { role: "planner", effort: "auto" });
    // The swift role's own level, where you pinned one.
    await call("setRosterEffort", { role: "swift", effort: "low" });
    await ask("Good morning.");
    expect(bodies[0].reasoning_effort).toBe("low");
    await call("setRosterEffort", { role: "swift", effort: "auto" });
  });

  test("a queued message's turn is quick too; what comes back by itself is the planner's", async () => {
    const events = await ask("Good morning.", { save: true });
    const id = (events.find((e) => e.type === "conversation") as { id: string }).id;
    bodies.length = 0;
    await call("queueMessage", { conversation: id, text: "And again." });
    for (let i = 0; i < 200 && (daemon.turns.running().length || bodies.length === 0); i++) await Bun.sleep(10);
    expect(asked()).toEqual(["quick"]);
    expect(ownWords(bodies[0].messages.at(-1).content)).toBe("And again.");
    // A look of its own, come.
    daemon.chats.lookAdd({ conversation: id, at: Date.now() - 1000, note: "Is it up?", zone: "UTC", by: { kind: "admin", device: "test" }, held: null });
    bodies.length = 0;
    daemon.looks.tick();
    for (let i = 0; i < 200 && (daemon.turns.running().length || bodies.length === 0); i++) await Bun.sleep(10);
    expect(asked()).toEqual(["strong"]);
  });

  describe("with a planner on this machine", () => {
    /** What went to the provider elsewhere: each call's model, and what it was told last. */
    const away: { model: string; content: string }[] = [];
    const real = globalThis.fetch;
    beforeAll(async () => {
      // (A provider elsewhere, as the node would reach one: its calls answered here.)
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!String(input instanceof Request ? input.url : input).startsWith("https://away.example.test/")) return real(input, init);
        const body: any = JSON.parse(String(init?.body));
        away.push({ model: body.model, content: String(body.messages.at(-1).content) });
        return say(body.messages[0].content === SORT_GUIDE ? "ASK" : `${body.model} says so.`)();
      }) as typeof fetch;
      await call("setSecret", { name: "away", value: "test-away-key-FAKE-0000", provider: "away", baseUrl: "https://away.example.test/v1" });
      await call("setProvider", { id: "away", kind: "openai", baseUrl: "https://away.example.test/v1", secret: "away" });
      await call("setRoster", { role: "swift", models: ["away/quick"] });
    });
    beforeEach(() => void (away.length = 0));
    afterAll(async () => {
      globalThis.fetch = real;
      await call("setRoster", { role: "swift", models: ["deepseek/quick"] });
    });
    /** A chat long enough to be folded, its last answer given. */
    const long = async (): Promise<string> => {
      const first = await ask(`${"p".repeat(8_000)} PRIVATE-P`, { save: true });
      const id = (first.find((e) => e.type === "conversation") as { id: string }).id;
      await ask(`${"q".repeat(8_000)} PRIVATE-Q`, { conversation: id });
      return id;
    };
    const settled = async (ready: () => boolean, ms = 10_000): Promise<void> => {
      for (const until = performance.now() + ms; performance.now() < until && !ready(); ) await Bun.sleep(10);
    };

    test("no quick model elsewhere is asked, nor does one fold its chats: its words stay here", async () => {
      expect(textOf(await ask("Good morning."))).toBe("strong says so.");
      const id = await long();
      await settled(() => away.length > 0, 600);
      expect(away).toEqual([]);
      expect(daemon.chats.told(id).story).toBeNull();
    }, 20_000);

    test("one on this machine folds them, where the swift role has one", async () => {
      await call("setRoster", { role: "swift", models: ["away/quick", "deepseek/small"] });
      const id = await long();
      await settled(() => daemon.chats.told(id).story !== null);
      expect(daemon.chats.told(id).story!.text).toBe("small says so.");
      expect(away).toEqual([]);
      await call("setRoster", { role: "swift", models: ["away/quick"] });
    }, 20_000);

    test("one elsewhere that was hired for it is asked, as it was hired: to answer first, to fold", async () => {
      await call("setRoster", { role: "chat", models: ["away/quick"] });
      expect(textOf(await ask("Good morning."))).toBe("quick says so.");
      expect(away.map((a) => a.model)).toEqual(["quick", "quick"]);
      await call("setRoster", { role: "chat", models: [] });
      away.length = 0;
      await call("setRoster", { role: "fold", models: ["away/folder"] });
      const id = await long();
      await settled(() => daemon.chats.told(id).story !== null);
      expect(away.map((a) => a.model)).toEqual(["folder"]);
      expect(away[0]!.content).toContain("PRIVATE-P");
      await call("setRoster", { role: "fold", models: [] });
    }, 20_000);

    test("a chat of another role's is folded as that role's model is here or not", async () => {
      await call("setRoster", { role: "scribe", models: ["away/scribe"] });
      const first = await ask(`${"p".repeat(8_000)} P`, { save: true, role: "scribe" });
      const id = (first.find((e) => e.type === "conversation") as { id: string }).id;
      await ask(`${"q".repeat(8_000)} Q`, { conversation: id, role: "scribe" });
      await settled(() => daemon.chats.told(id).story !== null);
      expect(away.map((a) => a.model)).toEqual(["scribe", "scribe", "quick"]);
      await call("setRoster", { role: "scribe", models: [] });
    }, 20_000);
  });

  test("a swift role whose model can't answer leaves the answer the planner's, and says nothing of it", async () => {
    await call("setRoster", { role: "swift", models: ["ollama/*", "nowhere/quick"] });
    const events = await ask("Good morning.");
    expect(asked()).toEqual(["strong"]);
    expect(events.some((e) => e.type === "fallback")).toBe(false);
    await call("setRoster", { role: "swift", models: ["deepseek/quick"] });
  });
});

describe("what a quick model may run", () => {
  const api: ToolApi = { call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) };
  const tools = chatTools(TOOLS, api, String, { few: true, reads: (connector, tool) => connector === "mail" && tool === "search" });
  const light = (name: string, input: object = {}) => tools.light!({ id: "x", name, input });

  test("what only looks, and what keeps something for you; nothing that plans, codes, gives or steers work, or commits to anything", () => {
    const run = TOOLS.map((t) => t.name).filter((name) => light(name));
    expect(run.sort()).toEqual([...TOOLS.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name), ...LIGHT].sort());
    for (const name of ["team_give", "team_recruit", "team_message", "team_steer", "team_merge", "team_outcome", "team_stop", "sandbox_run", "sandbox_exec", "sandbox_destroy", "computer", "mac", "loop_draft", "skill_write", "outside_give", "connector_call"]) expect([name, light(name)]).toEqual([name, false]);
    expect(light("find_tool")).toBe(true);
    expect(light("vault_read")).toBe(false);
  });

  test("it is offered only what it may run: none of the planner's tools is listed to it, or read to it, so it hands over instead of trying", () => {
    const listed = [...tools.quick!.map((s) => s.name), ...[...tools.quick!.find((s) => s.name === "find_tool")!.description.matchAll(/^- ([a-z_]+): /gm)].map((m) => m[1]!)].filter((name) => name !== "find_tool" && name !== "use_tool");
    // (connector_call is: a read of it is its to make, and any other is handed over.)
    expect(listed.sort()).toEqual(TOOLS.map((t) => t.name).filter((name) => light(name) || name === "connector_call").sort());
    // The planner's own list is whole, as it was.
    const whole = tools.specs.find((s) => s.name === "find_tool")!.description;
    for (const name of ["team_give", "sandbox_run", "computer", "loop_draft"]) expect(whole).toContain(`- ${name}: `);
    // A caller with few tools: those it may run, as they are.
    const few = chatTools(TOOLS.filter((t) => ["recall", "sandbox_run", "remember"].includes(t.name)), api, String, { few: true });
    expect(few.quick!.map((s) => s.name)).toEqual(["recall", "remember"]);
  });

  test("a connector's read, as it was installed; never a call that changes something, or one it can't tell", () => {
    expect(light("connector_call", { connector: "mail", tool: "search" })).toBe(true);
    for (const input of [{ connector: "mail", tool: "send" }, { connector: "bank", tool: "search" }, {}, { connector: 7, tool: "search" }]) expect(light("connector_call", input)).toBe(false);
    expect(light("use_tool", { name: "team_give", input: {} })).toBe(false);
    expect(light("use_tool", { name: "ledger", input: {} })).toBe(true);
  });

  test("what does something for you is what keeps it, sets it or asks you for it, and nothing else it may run", () => {
    const keeps = (name: string, input: object = {}) => tools.keeps!({ id: "x", name, input });
    expect(TOOLS.map((t) => t.name).filter((name) => keeps(name)).sort()).toEqual([...LIGHT].sort());
    expect(keeps("connector_call", { connector: "mail", tool: "search" })).toBe(false);
    expect(keeps("use_tool", { name: "remember", input: {} })).toBe(true);
    expect(keeps("use_tool", { name: "ledger", input: {} })).toBe(false);
    expect(keeps("find_tool")).toBe(false);
  });
});
