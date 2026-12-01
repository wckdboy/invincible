import { describe, expect, test } from "bun:test";
import type { RouteName } from "@invincible/core";
import { acpFront, promptParts, whoCommand } from "../../src/inv/acp.ts";
import type { NodeClient } from "../../src/inv/client.ts";
import { CliError, EXIT } from "../../src/inv/exit.ts";
import type { Flags } from "../../src/inv/io.ts";
import { agent, snapshot, testIo } from "./fixtures.ts";

/*
 * inv acp (docs/CLI.md): your agent for an app that speaks the Agent Client Protocol. A session is a chat kept on your
 * node, a turn is the node's whatever becomes of the app, and nothing here answers an approval. Against a stand-in node; the real one is inv.e2e.test.ts'.
 */

const ACTION = `a_${"k".repeat(22)}`;
const action = (over: object = {}) => ({ id: ACTION, connector: "forge", tool: "post", args: { text: "0.4 is out: here is what changed." }, class: "outward", target: "POST /posts", by: "arm:primary", why: "Tell people what shipped.", node: "n_keep", requestedAt: "0", expires: Date.now() + 60_000, state: "waiting", sendBy: null, decidedVia: null, order: null, receipt: null, note: null, self: false, ...over });
const turn = (id = "tn_one", over: object = {}) => ({ type: "turn", id, conversation: "cv_x", answer: 1, role: "planner", startedAt: 0, deadline: 1, replay: false, ...over });
const say = (text: string) => ({ type: "text", text });
const done = { type: "done", ref: "stand-in/m" };
const lost = () => new CliError("keep isn't answering", EXIT.unreachable);

type Told = object | Error | Promise<unknown>;

/** A node that streams what it is given (an error thrown where one stands, a promise waited for), and answers calls. */
function standIn(o: { streams?: Told[][]; calls?: Partial<Record<RouteName, (input: any) => unknown>> } = {}) {
  const asked: { name: RouteName; input: any }[] = [];
  const streams = [...(o.streams ?? [])];
  const client: NodeClient = {
    label: "keep",
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      const own = o.calls?.[name];
      if (own) return (await own(input)) as T;
      if (name === "whoami") return { device: "c_x", kind: "client", scopes: ["chat"], node: "n_keep", nodeName: "keep", fleet: null, fleetName: null, primaryName: "Sol" } as T;
      if (name === "team") return snapshot([]) as T;
      if (name === "actions") return { actions: [] } as T;
      if (name === "turns") return { turns: [] } as T;
      return {} as T;
    },
    async *events(name: RouteName, input?: unknown): AsyncGenerator<string> {
      asked.push({ name, input });
      for (const event of streams.shift() ?? []) {
        if (event instanceof Error) throw event;
        if (event instanceof Promise) await event;
        else yield JSON.stringify(event);
      }
    },
  };
  return { client, asked };
}

/** The front, spoken to as an app speaks to it. */
function app(o: Parameters<typeof standIn>[0] = {}) {
  const node = standIn(o);
  const out: any[] = [];
  const front = acpFront({ client: node.client, write: (line) => void out.push(JSON.parse(line)), againMs: [0, 0, 0] });
  let next = 0;
  const send = (method: string, params: object = {}): { id: number; done: Promise<any> } => {
    const id = ++next;
    const handled = front.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return { id, done: Promise.resolve(handled).then(() => out.find((m) => m.id === id)) };
  };
  const ask = async (method: string, params: object = {}) => (await send(method, params).done)!;
  const open = async (): Promise<string> => {
    await ask("initialize", { protocolVersion: 1, clientCapabilities: {} });
    return (await ask("session/new", { cwd: "/", mcpServers: [] })).result.sessionId;
  };
  const prompt = (sessionId: string, text: string, more: object[] = []) => send("session/prompt", { sessionId, prompt: [{ type: "text", text }, ...more] });
  const updates = (kind?: string) => out.filter((m) => m.method === "session/update").map((m) => m.params.update).filter((u) => !kind || u.sessionUpdate === kind);
  const said = () => updates("agent_message_chunk").map((u) => u.content.text).join("");
  const until = async (what: () => unknown) => {
    for (let i = 0; i < 2000 && !what(); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(Boolean(what())).toBe(true);
  };
  return { ...node, front, out, send, ask, open, prompt, updates, said, until };
}

describe("a session is a conversation kept on your node", () => {
  test("named as the session is, begun by its first prompt and gone on in by the next; its words and steps as they come", async () => {
    const a = app({
      streams: [
        [turn(), { type: "conversation", id: "cv_x", title: "The release", project: null }, { type: "tool", id: "t1", name: "recall", title: "Recall from the shared mind", input: '{"query":"release"}' }, { type: "tool_result", id: "t1", name: "recall", ok: true, summary: "2 memories" }, say("It ships "), say("Monday."), done],
        [turn("tn_two"), say("Yes."), done],
      ],
    });
    const id = await a.open();
    expect(id).toMatch(/^cv_[A-Za-z0-9_-]{22}$/);
    expect((await a.prompt(id, "When does it ship?").done).result).toEqual({ stopReason: "end_turn" });
    expect((await a.prompt(id, "Monday?").done).result).toEqual({ stopReason: "end_turn" });
    const [first, second] = a.asked.filter((one) => one.name === "chat").map((one) => one.input);
    expect(first).toMatchObject({ messages: [{ role: "user", content: "When does it ship?" }], save: true, begin: id });
    expect(first.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(second).toMatchObject({ messages: [{ role: "user", content: "Monday?" }], conversation: id });
    expect([second.save, second.begin]).toEqual([undefined, undefined]);
    expect(second.key).not.toBe(first.key);
    expect(a.said()).toBe("It ships Monday.Yes.");
    expect(a.updates().slice(0, 3)).toEqual([
      { sessionUpdate: "session_info_update", title: "The release" },
      { sessionUpdate: "tool_call", toolCallId: "t1", title: "Recall from the shared mind", kind: "other", status: "in_progress", rawInput: { query: "release" } },
      { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "2 memories" } }] },
    ]);
  });

  test("who answers is your agent, by the name you gave it, and a thread stays with whom it began", async () => {
    const a = app();
    await a.ask("initialize", {});
    const { result } = await a.ask("session/new", { cwd: "/", mcpServers: [] });
    expect(result.configOptions).toMatchObject([{ id: "who", category: "model", type: "select", currentValue: "primary", options: [{ value: "primary", name: "Sol" }] }]);
    expect((await a.ask("session/set_config_option", { sessionId: result.sessionId, configId: "who", value: "primary" })).result.configOptions).toHaveLength(1);
    expect((await a.ask("session/set_config_option", { sessionId: result.sessionId, configId: "who", value: "ada" })).error.message).toContain("nobody of that name answers here");
  });

  test("taken up again after a restart by its id, told again or not as the app asks; one that isn't there is refused", async () => {
    const id = `cv_${"r".repeat(22)}`;
    const view = { id, title: "The release", messages: [{ id: 1, role: "user", content: "When?" }, { id: 2, role: "assistant", content: "Monday." }], turn: null, queue: [], held: null };
    const gone = () => Promise.reject(new CliError("no such conversation"));
    const a = app({ calls: { conversation: (input) => (input.id === id ? { conversation: view } : gone()) }, streams: [[turn(), say("Still Monday."), done]] });
    await a.ask("initialize", {});
    expect((await a.ask("session/load", { sessionId: id, cwd: "/", mcpServers: [] })).result.configOptions).toHaveLength(1);
    expect(a.updates().map((u) => [u.sessionUpdate, u.content.text])).toEqual([["user_message_chunk", "When?"], ["agent_message_chunk", "Monday."]]);
    expect((await a.ask("session/resume", { sessionId: id, cwd: "/", mcpServers: [] })).result.configOptions).toHaveLength(1);
    expect(a.updates()).toHaveLength(2);
    await a.prompt(id, "And now?").done;
    expect(a.asked.find((one) => one.name === "chat")!.input).toMatchObject({ conversation: id });
    for (const other of [`cv_${"z".repeat(22)}`, "cv_short", "room-1", ""]) expect((await a.ask("session/load", { sessionId: other, cwd: "/" })).error).toBeDefined();
  });

  test("one opened and not yet spoken in is taken up as it is: there is nothing of it on the node", async () => {
    const a = app({ calls: { conversation: () => Promise.reject(new CliError("no such conversation")) } });
    const id = await a.open();
    expect((await a.ask("session/resume", { sessionId: id })).result.configOptions).toHaveLength(1);
    expect(a.asked.some((one) => one.name === "conversation")).toBe(false);
  });

  test("your chats are listed, the latest first", async () => {
    const chat = (id: string, updatedAt: number) => ({ id: `cv_${id.repeat(22)}`, title: `Chat ${id}`, updatedAt });
    const a = app({ calls: { conversations: () => ({ conversations: [chat("a", 1000), chat("b", 2000)] }) } });
    await a.ask("initialize", {});
    expect((await a.ask("session/list", { cwd: "/work" })).result.sessions).toEqual([
      { sessionId: `cv_${"b".repeat(22)}`, cwd: "/work", title: "Chat b", updatedAt: "1970-01-01T00:00:02.000Z" },
      { sessionId: `cv_${"a".repeat(22)}`, cwd: "/work", title: "Chat a", updatedAt: "1970-01-01T00:00:01.000Z" },
    ]);
  });

  test("several at once, each its own chat", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const a = app({ streams: [[turn("tn_one"), held, say("one"), done], [turn("tn_two"), say("two"), done]] });
    const first = await a.open();
    const second = (await a.ask("session/new", {})).result.sessionId;
    const slow = a.prompt(first, "First?");
    expect((await a.prompt(second, "Second?").done).result).toEqual({ stopReason: "end_turn" });
    letGo();
    expect((await slow.done).result).toEqual({ stopReason: "end_turn" });
    expect(a.out.filter((m) => m.method === "session/update").map((m) => [m.params.sessionId, m.params.update.content.text])).toEqual([[second, "two"], [first, "one"]]);
  });
});

describe("a turn is the node's", () => {
  test("what it says after a tool is another message than what it said before", async () => {
    const a = app({ streams: [[turn(), say("Looking."), { type: "tool", id: "t1", name: "recall", title: "Recall", input: "" }, { type: "tool_result", id: "t1", name: "recall", ok: true, summary: "1 memory" }, say("Mon"), say("day."), done]] });
    await a.prompt(await a.open(), "When?").done;
    expect(a.updates("agent_message_chunk").map((u) => [u.content.text, u.messageId])).toEqual([["Looking.", "tn_one-0"], ["Mon", "tn_one-8"], ["day.", "tn_one-8"]]);
  });

  test("a way lost is found again by watching the turn itself: nothing is told twice, and nothing is sent twice", async () => {
    const steps = [{ type: "tool", id: "t1", name: "recall", title: "Recall", input: "" }, { type: "tool_result", id: "t1", name: "recall", ok: true, summary: "1 memory" }];
    const a = app({ streams: [[turn(), ...steps, say("It ships "), lost()], [lost()], [turn("tn_one", { replay: true }), ...steps, say("It ships "), say("Mon"), say("day."), done]] });
    const id = await a.open();
    expect((await a.prompt(id, "When?").done).result).toEqual({ stopReason: "end_turn" });
    // One message, told on from where the way was lost.
    expect(a.updates("agent_message_chunk").map((u) => [u.content.text, u.messageId])).toEqual([["It ships ", "tn_one-0"], ["Mon", "tn_one-0"], ["day.", "tn_one-0"]]);
    expect(a.updates("tool_call")).toHaveLength(1);
    expect(a.asked.filter((one) => one.name === "chat")).toHaveLength(1);
    expect(a.asked.filter((one) => one.name === "attachTurn").map((one) => one.input)).toEqual([{ turn: "tn_one" }, { turn: "tn_one" }]);
  });

  test("lost before the node said which turn: sent again as the same message, by its key", async () => {
    const a = app({ streams: [[lost()], [turn(), say("Here."), done]] });
    const id = await a.open();
    expect((await a.prompt(id, "Are you there?").done).result).toEqual({ stopReason: "end_turn" });
    const sent = a.asked.filter((one) => one.name === "chat").map((one) => one.input);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  test("a way that stays lost is said, and a device your node refuses is a sign-in, not a fault", async () => {
    const a = app({ streams: [[lost()], [lost()], [lost()], [lost()]] });
    expect((await a.prompt(await a.open(), "Hello?").done).error).toEqual({ code: -32603, message: "Your agent couldn't answer: keep isn't answering" });
    const b = app({ calls: { whoami: () => Promise.reject(new CliError("keep doesn't know this device now", EXIT.refused)) } });
    await b.ask("initialize", {});
    expect((await b.ask("session/new", {})).error).toEqual({ code: -32000, message: "keep doesn't know this device now" });
  });

  test("cancelled: the node is asked to stop it, and the prompt ends cancelled; the app going away stops nothing", async () => {
    const stopping = { let: () => {} };
    const stopped = new Promise<void>((resolve) => (stopping.let = resolve));
    const a = app({ streams: [[turn(), say("It"), stopped, { type: "stopped", reason: "you" }]], calls: { stopTurn: () => (stopping.let(), { stopped: true }) } });
    const id = await a.open();
    const prompted = a.prompt(id, "Go on.");
    await a.until(() => a.said() === "It");
    a.front.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } }));
    expect((await prompted.done).result).toEqual({ stopReason: "cancelled" });
    expect(a.asked.filter((one) => one.name === "stopTurn").map((one) => one.input)).toEqual([{ turn: "tn_one" }]);

    const b = app({ streams: [[turn(), say("Still"), new Promise(() => {})]] });
    void b.prompt(await b.open(), "Work on.");
    await b.until(() => b.said() === "Still");
    b.front.close();
    expect(b.asked.some((one) => one.name === "stopTurn")).toBe(false);
  });

  test("a second prompt steers: the first ends, and the turn goes on under the second", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const a = app({ streams: [[turn(), say("Looking."), held, { type: "steer", text: "Only the importer." }, say(" The importer is fine."), done]] });
    const id = await a.open();
    const first = a.prompt(id, "Check it all.");
    await a.until(() => a.said() === "Looking.");
    const second = a.prompt(id, "Only the importer.");
    expect((await a.until(() => a.out.some((m) => m.id === first.id)), a.out.find((m) => m.id === first.id).result)).toEqual({ stopReason: "end_turn" });
    expect(a.out.some((m) => m.id === second.id)).toBe(false);
    letGo();
    await first.done;
    await a.until(() => a.out.some((m) => m.id === second.id));
    expect(a.out.find((m) => m.id === second.id).result).toEqual({ stopReason: "end_turn" });
    expect(a.asked.filter((one) => one.name === "steerTurn").map((one) => one.input)).toMatchObject([{ turn: "tn_one", text: "Only the importer." }]);
    // What it says after that is another message, never run on into the one that was cut off.
    expect(a.updates("agent_message_chunk").map((u) => [u.content.text, u.messageId])).toEqual([["Looking.", "tn_one-0"], [" The importer is fine.", "tn_one-8"]]);
    expect(a.asked.filter((one) => one.name === "chat")).toHaveLength(1);
  });

  test("a turn already under way in that chat (another of your apps') is steered and told, never asked beside", async () => {
    const id = `cv_${"b".repeat(22)}`;
    const a = app({
      calls: { conversation: () => ({ conversation: { id, title: "", messages: [], turn: null, queue: [], held: null } }), turns: () => ({ turns: [{ id: "tn_other", conversation: id, state: "running" }] }) },
      streams: [[new CliError("it's still working in that chat")], [turn("tn_other", { replay: true }), say("Halfway. "), say("Done both."), done]],
    });
    await a.ask("initialize", {});
    await a.ask("session/resume", { sessionId: id });
    expect((await a.prompt(id, "And the notes.").done).result).toEqual({ stopReason: "end_turn" });
    expect(a.said()).toBe("Halfway. Done both.");
    expect(a.asked.find((one) => one.name === "steerTurn")!.input).toMatchObject({ turn: "tn_other", text: "And the notes." });
  });

  test("what hadn't reached it when it ended is the next turn, and the prompt goes on with it", async () => {
    const view = (over: object) => ({ conversation: { id: "cv_x", title: "", messages: [], queue: [], held: null, turn: null, ...over } });
    const views = [view({ queue: [{ id: 1 }] }), view({ turn: { id: "tn_next", state: "running" } })];
    const a = app({ streams: [[turn(), say("First."), { type: "undelivered", texts: ["And this."], queued: true }, done], [turn("tn_next", { replay: true }), say(" Second."), done]], calls: { conversation: () => views.shift() ?? view({}) } });
    expect((await a.prompt(await a.open(), "Go.").done).result).toEqual({ stopReason: "end_turn" });
    expect(a.said()).toBe("First. Second.");
  });

  test("an answer that failed is said as it failed, with nothing in it that looks like a key", async () => {
    const a = app({ streams: [[turn(), say("It"), { type: "error", error: `all models failed: 401 sk-ant-${"a".repeat(40)}\nstack` }]] });
    const { error } = await a.prompt(await a.open(), "Go.").done;
    expect(error.message).toStartWith("Your agent couldn't answer: all models failed: 401 ");
    expect(error.message).not.toContain("sk-ant-aaaa");
    expect(error.message).not.toContain("stack");
  });
});

describe("what a prompt carries", () => {
  test("pictures and text files go as files of yours; what can't be taken is named, never dropped", async () => {
    const a = app({ calls: { uploadAttachment: (file) => ({ attachment: { id: "f".repeat(64), name: file.name, type: file.type, bytes: 3 } }) }, streams: [[turn(), say("A cat."), done]] });
    const id = await a.open();
    await a.prompt(id, "What is this?", [{ type: "image", mimeType: "image/png", data: "AAAA", uri: "file:///tmp/cat%20one.png" }]).done;
    expect(a.asked.find((one) => one.name === "uploadAttachment")!.input).toEqual({ name: "cat one.png", type: "image/png", data: "AAAA" });
    expect(a.asked.find((one) => one.name === "chat")!.input.messages).toEqual([{ role: "user", content: "What is this?", attachments: [{ id: "f".repeat(64), name: "cat one.png", type: "image/png", bytes: 3 }] }]);
  });

  test("its blocks, one by one", () => {
    const parts = promptParts([
      { type: "text", text: "Look:" },
      { type: "image", mimeType: "image/tiff", data: "AAAA" },
      { type: "resource", resource: { uri: "file:///w/notes.txt", mimeType: "text/plain", blob: "QQ==" } },
      { type: "resource", resource: { uri: "file:///w/a.ts", text: "const a = 1;" } },
      { type: "resource_link", uri: "https://example.test/x" },
      { type: "audio", data: "AAAA" },
      null,
    ]);
    expect(parts.files).toEqual([{ name: "notes.txt", type: "text/plain", data: "QQ==" }]);
    expect(parts.words).toBe("Look:\n\n(a picture was attached, which can't be taken: image/tiff)\n\nfile:///w/a.ts:\nconst a = 1;\n\n(linked: https://example.test/x)\n\n(a audio was attached, which your agent can't read here)");
    expect(promptParts("no").words).toBe("");
  });
});

describe("what waits for your answer", () => {
  const filed = { type: "tool_result", id: "t1", name: "connector_call", ok: true, summary: `Filed for the user's approval as action ${ACTION} (POST /posts). Nothing has been sent.` };
  const call = { type: "tool", id: "t1", name: "connector_call", title: "Call a connector", input: "{}" };
  const asking = (state = "waiting") => app({ streams: [[turn(), call, filed, say("It waits for you."), done]], calls: { actions: async () => (await new Promise((resolve) => setTimeout(resolve, 30)), { actions: [action({ state })] }) } });

  test("is shown whole under the prompt that asked it, and nothing is asked of the app: it waits in Needs you", async () => {
    const a = asking();
    const { id, done: ended } = a.prompt(await a.open(), "Post it.");
    expect((await ended).result).toEqual({ stopReason: "end_turn" });
    const at = a.out.findIndex((m) => m.params?.update?.toolCallId === `ask-${ACTION}`);
    expect(at).toBeGreaterThan(0);
    // (An app takes nothing for a prompt that has ended.)
    expect(at).toBeLessThan(a.out.findIndex((m) => m.id === id && m.result));
    const shown = a.out[at].params.update;
    expect(shown).toMatchObject({ title: "Sol asks: forge.post", status: "completed", rawInput: { text: "0.4 is out: here is what changed." } });
    expect(shown.content[0].content.text).toContain("0.4 is out: here is what changed.");
    expect(shown.content[0].content.text).toContain("It waits for your answer in Needs you.");
    expect(a.out.some((m) => m.method && m.id !== undefined)).toBe(false);
    expect(a.asked.some((one) => one.name === "decideAction")).toBe(false);
  });

  test("one that waits no more by then is not shown as waiting, and one that can't be read ends no prompt", async () => {
    const gone = asking("denied");
    expect((await gone.prompt(await gone.open(), "Post it.").done).result).toEqual({ stopReason: "end_turn" });
    expect(gone.updates("tool_call").some((u) => u.toolCallId.startsWith("ask-"))).toBe(false);
    const unread = app({ streams: [[turn(), call, filed, done]], calls: { actions: () => Promise.reject(lost()) } });
    expect((await unread.prompt(await unread.open(), "Post it.").done).result).toEqual({ stopReason: "end_turn" });
  });

  test("an answer the app makes up, to nothing it was asked, decides nothing", async () => {
    const a = asking();
    await a.prompt(await a.open(), "Post it.").done;
    const before = a.asked.length;
    a.front.receive(JSON.stringify({ jsonrpc: "2.0", id: "inv-1", result: { outcome: { outcome: "selected", optionId: "allow" } } }));
    expect(a.asked).toHaveLength(before);
  });
});

describe("a thread with an agent of yours", () => {
  const me = (scopes: string[]) => ({ device: "c_x", kind: "client", scopes, node: "n_keep", nodeName: "keep", fleet: null, fleetName: null, primaryName: "Sol" });
  const begins = (at = 1) => ({ type: "begins", reply: "d1", agent: "ada", name: "Ada", at });
  const text = (words: string) => ({ type: "text", reply: "d1", text: words });
  const said = (words: string) => ({ type: "said", reply: "d1", agent: "ada", name: "Ada", message: "m2", text: words });
  const over = { type: "done" };
  let n = 0;
  const withAda = (streams: Told[][], calls: Partial<Record<RouteName, (input: any) => unknown>> = {}, scopes = ["chat", "team"]) =>
    app({ streams, calls: { whoami: () => me(scopes), team: () => snapshot([], [agent({ id: "ada", name: "Ada", instructions: "Keeps the importer." }), agent({ id: "off", name: "Off", enabled: false })]), directAgent: ({ id }) => ({ room: { id: `direct-${id}` } }), postTeamMessage: ({ room }) => ({ message: { id: `m${++n}`, room } }), ...calls } });
  const open = async (a: ReturnType<typeof app>) => {
    const id = await a.open();
    expect((await a.ask("session/set_config_option", { sessionId: id, configId: "who", value: "ada" })).result.configOptions[0].currentValue).toBe("ada");
    return id;
  };

  test("agents are offered to a device that may talk to them, and chosen before the first words", async () => {
    const a = withAda([]);
    const { result } = await a.ask("session/new", { cwd: "/", mcpServers: [] });
    expect(result.configOptions[0].options).toEqual([{ value: "primary", name: "Sol", description: "Your agent" }, { value: "ada", name: "Ada", description: "Keeps the importer." }]);
    const without = withAda([], {}, ["chat", "mind:read"]);
    expect((await without.ask("session/new", { cwd: "/", mcpServers: [] })).result.configOptions[0].options).toHaveLength(1);
    expect((await without.ask("session/set_config_option", { sessionId: without.out.at(-1).result.sessionId, configId: "who", value: "ada" })).error.message).toContain("nobody of that name");
  });

  test("its words go to the conversation you have with it, and its answer is told as it writes it, with its steps, once", async () => {
    const a = withAda([[begins(), text("I looked at "), { type: "tool", reply: "d1", id: "t1", name: "recall", title: "Recall", input: "{}" }, { type: "tool_result", reply: "d1", id: "t1", ok: true, summary: "1 memory" }, text("the door: "), said("I looked at the door: it is blue."), over]]);
    const id = await open(a);
    expect((await a.prompt(id, "The door?").done).result).toEqual({ stopReason: "end_turn" });
    expect(a.said()).toBe("I looked at the door: it is blue.");
    expect(new Set(a.updates("agent_message_chunk").map((u) => u.messageId)).size).toBe(2);
    expect(a.updates("tool_call").map((u) => u.title)).toEqual(["Recall"]);
    expect(a.asked.find((one) => one.name === "postTeamMessage")!.input).toMatchObject({ room: "direct-ada", text: "The door?", key: expect.any(String) });
    expect(a.asked.some((one) => one.name === "chat")).toBe(false);
    expect((await a.ask("session/set_config_option", { sessionId: id, configId: "who", value: "primary" })).error.message).toContain("a thread is one conversation");
  });

  test("a way lost is found again and nothing is told twice; begun again after a restart, it is told as it is said then", async () => {
    const again = withAda([[begins(), text("It is "), lost()], [lost()], [begins(), text("It is "), text("blue, "), said("It is blue, all of it."), over]]);
    expect((await again.prompt(await open(again), "The door?").done).result).toEqual({ stopReason: "end_turn" });
    expect(again.said()).toBe("It is blue, all of it.");
    const anew = withAda([[begins(1), text("It is "), lost()], [begins(2), text("The door "), said("The door is blue."), over]]);
    expect((await anew.prompt(await open(anew), "The door?").done).result).toEqual({ stopReason: "end_turn" });
    expect(anew.updates("agent_message_chunk").map((u) => [u.content.text, u.messageId])).toEqual([["It is ", "d1@1-0"], ["The door ", "d1@2-0"], ["is blue.", "d1@2-0"]]);
    const unheard = withAda([[said("It is blue."), over]]);
    expect((await unheard.prompt(await open(unheard), "The door?").done).result).toEqual({ stopReason: "end_turn" });
    expect(unheard.said()).toBe("It is blue.");
  });

  test("a prompt while it answers is your next message: the first ends, and both answers are told under the second", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const a = withAda([[begins(), text("First "), held, said("First answer."), over], [{ ...begins(), reply: "d2" }, { ...said("Second answer."), reply: "d2" }, over]]);
    const id = await open(a);
    const first = a.prompt(id, "One.");
    await a.until(() => a.said() === "First ");
    const second = a.prompt(id, "Two.");
    expect((await a.until(() => a.out.some((m) => m.id === first.id)), a.out.find((m) => m.id === first.id).result)).toEqual({ stopReason: "end_turn" });
    letGo();
    await a.until(() => a.out.some((m) => m.id === second.id));
    expect(a.out.find((m) => m.id === second.id).result).toEqual({ stopReason: "end_turn" });
    expect(a.said()).toBe("First answer.Second answer.");
    expect(a.asked.filter((one) => one.name === "postTeamMessage").map((one) => one.input.text)).toEqual(["One.", "Two."]);
  });

  test("Stop stops what it answers to you and nothing else of its; one that failed says why; with nothing to add it just ends", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const a = withAda([[begins(), text("Beginning "), held, { type: "ended", reply: "d1", agent: "ada", name: "Ada", why: "Stopped by you." }, over]], { stopTeamReplies: () => (letGo(), { stopped: 1 }) });
    const id = await open(a);
    const prompted = a.prompt(id, "Go.");
    await a.until(() => a.said() === "Beginning ");
    a.front.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: id } }));
    expect((await prompted.done).result).toEqual({ stopReason: "cancelled" });
    const message = a.asked.find((one) => one.name === "stopTeamReplies")!.input;
    expect(message).toEqual({ room: "direct-ada", message: expect.any(String) });
    expect(a.asked.some((one) => one.name === "controlTeam")).toBe(false);
    const failing = withAda([[begins(), { type: "ended", reply: "d1", agent: "ada", name: "Ada", why: `all models failed: 401 sk-ant-${"a".repeat(40)}` }, over]]);
    const { error } = await failing.prompt(await open(failing), "Go.").done;
    expect(error.message).toStartWith("Ada all models failed");
    expect(error.message).not.toContain("sk-ant-aaaa");
    const silent = withAda([[begins(), { type: "silent", reply: "d1" }, over]]);
    expect((await silent.prompt(await open(silent), "Thanks.").done).result).toEqual({ stopReason: "end_turn" });
  });

  test("taken up after a restart by its thread's name, once the app says whose it is; a chat that is gone is not begun over", async () => {
    const gone = () => Promise.reject(new CliError("no such conversation"));
    const id = `cv_${"t".repeat(22)}`;
    const a = withAda([[begins(), said("Still blue."), over]], { conversation: gone });
    expect((await a.ask("session/resume", { sessionId: id, cwd: "/", mcpServers: [] })).result.configOptions).toHaveLength(1);
    expect((await a.ask("session/set_config_option", { sessionId: id, configId: "who", value: "ada" })).error).toBeUndefined();
    expect((await a.prompt(id, "And now?").done).result).toEqual({ stopReason: "end_turn" });
    expect(a.said()).toBe("Still blue.");
    const b = withAda([], { conversation: gone });
    await b.ask("session/resume", { sessionId: id, cwd: "/", mcpServers: [] });
    expect((await b.prompt(id, "Hello?").done).error.message).toContain("that chat is gone");
    expect(b.asked.some((one) => one.name === "chat")).toBe(false);
    expect((await b.ask("session/load", { sessionId: `cv_${"u".repeat(22)}`, cwd: "/", mcpServers: [] })).error).toBeDefined();
  });
});

test("inv who: whom you can talk to, as an app that runs inv acp offers them", async () => {
  const { client } = standIn();
  const conn = async () => ({ client, how: "paired" as const, pairing: null });
  const flags = { json: true } as Flags;
  const io = testIo({});
  expect(await whoCommand(conn, [], flags, io)).toBe(EXIT.ok);
  expect(JSON.parse(io.stdout())).toEqual({ node: "keep", scopes: ["chat"], who: [{ id: "primary", name: "Sol", about: "Your agent" }] });
  await expect(whoCommand(conn, ["x"], flags, io)).rejects.toThrow("usage: inv who");
});
