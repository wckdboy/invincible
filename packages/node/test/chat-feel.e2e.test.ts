import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatFeelView, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { ChatFeelStore, FEEL_KEEP } from "../src/chat-feel.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { doctorCommand } from "../src/doctor-cli.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * How a turn of the owner's felt, kept by the node that ran it (core/chat-feel.ts), end to end over real HTTP on a real
 * node with a stand-in model: each turn once, with its model calls, what they were given by part, and its tools' times;
 * through a restart; never a word of it; and the table `invincible doctor --chat` prints.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "feel", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "invincible-feel-"));
const home = new Home(join(root, "node"));
const port = freePort();
const started = { capabilities: caps, proxyPort: freePort(), log: () => {}, sandboxNetworks: false, backups: false } as const;
let daemon: Daemon;

const QUESTION = "is-the-harbour-quiet-tonight";
const ANSWER = "as-quiet-as-it-was-in-autumn";
const REMEMBERED = "the-harbour-is-where-the-boat-is";
let script: (() => Response)[] = [];
const frame = (c: object): string => `data: ${JSON.stringify(c)}\n\n`;
const sse = (...chunks: object[]) => () => new Response(chunks.map(frame).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const usage = { choices: [], usage: { prompt_tokens: 12_000, completion_tokens: 80, prompt_cache_hit_tokens: 9_000, completion_tokens_details: { reasoning_tokens: 20 } } };
const say = (text: string) => sse({ choices: [{ delta: { content: text }, finish_reason: "stop" }] }, usage);
const look = () => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "recall", arguments: JSON.stringify({ query: "harbour" }) } }] }, finish_reason: "tool_calls" }] }, usage);
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => (script.shift() ?? say("No more."))() });

const call = async (name: RouteName, input?: unknown, token = home.adminToken()): Promise<Response> => {
  const route = routes[name];
  return fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(route.method === "POST" ? { body: JSON.stringify(input ?? {}) } : {}) });
};
const feel = async (input: object = {}): Promise<ChatFeelView> => (await (await call("chatFeel", input)).json()) as ChatFeelView;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "scratch", nodeName: "feel" });
  store.close();
  home.writeConfig({ v: 1, name: "feel", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, started);
  await call("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  await call("setRoster", { role: "planner", models: ["stand-in/m"] });
  daemon.store.remember(daemon.identity, REMEMBERED, { tags: [], prov: { trust: "owner" } });
});
afterAll(async () => {
  await daemon.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("a turn is kept once, as it ends: its model calls by part, its tool, its times in order; the newest first", async () => {
  expect(await feel()).toEqual({ node: "feel", turns: [] });
  script = [look(), say(ANSWER)];
  expect(await (await call("chat", { messages: [{ role: "user", content: `${QUESTION} harbour boat` }], save: true })).text()).toContain(ANSWER);
  script = [say(ANSWER)];
  await (await call("chat", { messages: [{ role: "user", content: "And again" }] })).text();

  const { turns } = await feel();
  expect(turns).toHaveLength(2);
  const [again, first] = turns;
  expect(again).toMatchObject({ how: "asked", role: "planner", state: "done", tools: [] });
  expect(again!.calls).toHaveLength(1);
  expect(first).toMatchObject({ how: "asked", role: "planner", state: "done" });
  expect(first!.calls.map((c) => [c.model, c.ended, c.usage])).toEqual([
    ["stand-in/m", "calls", { input: 12_000, output: 80, cached: 9_000, reasoning: 20 }],
    ["stand-in/m", "words", { input: 12_000, output: 80, cached: 9_000, reasoning: 20 }],
  ]);
  expect(first!.tools.map((t) => [t.name, t.call, t.ok])).toEqual([["recall", 0, true]]);
  // Its memory is counted as memory, and the rest by part; what the call came to is this turn's.
  const [before, after] = first!.calls.map((c) => c.chars);
  expect(before!.memory).toBeGreaterThan(REMEMBERED.length);
  expect(before!.tools).toBeGreaterThan(1000);
  expect(before!.system).toBeGreaterThan(1000);
  expect(before!.turn).toBe(`${QUESTION} harbour boat`.length);
  expect(after).toEqual({ ...before!, turn: after!.turn });
  expect(after!.turn).toBe(before!.turn + 'recall{"query":"harbour"}'.length + first!.tools[0]!.chars);
  // Its times are in order, from the message.
  const [one, two] = first!.calls;
  const order = [0, one!.sent, one!.byte!, one!.end, first!.tools[0]!.at, first!.tools[0]!.at + first!.tools[0]!.ms, two!.sent, two!.byte!, two!.word!, two!.end, first!.end];
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(first!.word).toBe(two!.word);
  // (What it waited for before a model was asked is said, each of it.)
  expect(Object.keys(first!.waits).sort()).toEqual(["archive", "skills", "slot"]);
  expect((await feel({ limit: 1 })).turns).toEqual([again!]);
});

test("a turn that failed is kept as failed, and one that was stopped as stopped", async () => {
  const before = (await feel()).turns.length;
  script = [() => new Response("the stand-in is down", { status: 500 })];
  await (await call("chat", { messages: [{ role: "user", content: "Is anyone there?" }] })).text();
  const [failed] = (await feel()).turns;
  expect(failed).toMatchObject({ state: "error", word: null });
  expect(failed!.calls.map((c) => c.ended)).toEqual(["failed"]);

  // One the owner stops while the model says nothing yet.
  const held = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  script = [
    () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            // (It had begun to answer.)
            controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "Let me" } }] })));
            asked.resolve();
            await held.promise;
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  ];
  const answer = await call("chat", { messages: [{ role: "user", content: "Take your time" }], save: true });
  const read = answer.text();
  await asked.promise;
  for (let i = 0; i < 200 && !daemon.turns.running()[0]?.spec.conversation; i++) await Bun.sleep(5);
  await Bun.sleep(50);
  const { turns: running } = (await (await call("turns")).json()) as { turns: { id: string; state: string }[] };
  expect((await call("stopTurn", { turn: running.find((t) => t.state === "running")!.id })).status).toBe(200);
  await read;
  held.resolve();
  const { turns } = await feel();
  expect(turns).toHaveLength(before + 2);
  expect(turns[0]).toMatchObject({ state: "stopped" });
  expect(turns[0]!.word).toBeGreaterThanOrEqual(0);
});

test("the doctor's table is drawn from it, and --json is it", async () => {
  const api = { call: async <T>(name: RouteName, input?: unknown) => (await (await call(name, input)).json()) as T };
  const printed: string[] = [];
  expect(await doctorCommand(api, { chat: true }, () => { throw new Error("it is running"); }, (line) => void printed.push(line))).toBe(0);
  expect(printed[0]).toContain("Your last 4 turns on feel");
  expect(printed.join("\n")).toContain("recall 0.");
  printed.length = 0;
  await doctorCommand(api, { chat: true, json: true }, () => { throw new Error("it is running"); }, (line) => void printed.push(line));
  expect(JSON.parse(printed.join("\n"))).toEqual(await feel({ limit: 20 }));
  // `doctor --chat --json`, as the command line is read: what follows --chat is its value.
  printed.length = 0;
  await doctorCommand(api, { chat: "--json" }, () => { throw new Error("it is running"); }, (line) => void printed.push(line));
  expect(JSON.parse(printed.join("\n"))).toEqual(await feel({ limit: 20 }));
});

test("a run's call, or yours without its tools, is no turn of yours: it isn't counted", async () => {
  const before = (await feel()).turns.length;
  script = [say(ANSWER)];
  await (await call("chat", { tools: false, messages: [{ role: "user", content: "Not a turn" }] })).text();
  expect((await feel()).turns).toHaveLength(before);
});

test("only who may read the mind reads it", async () => {
  expect((await call("chatFeel", {}, "not-a-token")).status).toBe(401);
  expect(routes.chatFeel.scope).toBe("mind:read");
});

test("through a restart, and no word of a chat is in what is kept", async () => {
  const before = await feel({ limit: 200 });
  await daemon.stop();
  const db = new Database(home.localPath, { readonly: true });
  const rows = db.query<{ feel: string }, []>("SELECT feel FROM chat_feel").all();
  db.close();
  expect(rows).toHaveLength(before.turns.length);
  for (const { feel } of rows) for (const word of [QUESTION, ANSWER, REMEMBERED, "harbour", "Take your time"]) expect(feel).not.toContain(word);
  // (And nowhere else in that file: the table is the only thing of a turn there.)
  expect(readFileSync(home.localPath).includes("is-the-harbour-quiet")).toBe(false);
  daemon = await startDaemon(home, started);
  expect(await feel({ limit: 200 })).toEqual(before);
});

test("so many turns are kept, the oldest dropped; one this version can't read is left out, never the rest", () => {
  const db = new Database(":memory:", { strict: true });
  const store = new ChatFeelStore(db);
  const turn = (at: number) => ({ at, how: "asked" as const, role: "planner", calls: [], tools: [], waits: {}, word: null, end: 1, state: "done" as const });
  for (let i = 1; i <= FEEL_KEEP + 25; i++) store.keep(turn(i));
  expect(store.last(FEEL_KEEP * 2).map((t) => t.at)).toEqual(Array.from({ length: FEEL_KEEP }, (_, i) => FEEL_KEEP + 25 - i));
  db.query("INSERT INTO chat_feel (at, feel) VALUES (0, '{\"at\":0,\"state\":\"later\"}'), (0, 'not json')").run();
  expect(store.last(3).map((t) => t.at)).toEqual([FEEL_KEEP + 25]);
});
