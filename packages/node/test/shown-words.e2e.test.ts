import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, type ActionView, clientIdentity, decodeInvite, fromB64u, goesBack, newClientSecret, outsideWords, pairProof, type RouteName, routes, shownIn, signRequest, type TeamRoom, type TeamSnapshot, type TeamTask, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { CATALOG, SORT_GUIDE } from "@invincible/models";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { Database } from "bun:sqlite";
import { PairingHost } from "@invincible/link";
import { TeamDevices } from "../src/team-devices.ts";
import { TeamStore } from "../src/team-store.ts";
import { askView } from "../src/inv/asks.ts";
import { askLines, PLAIN } from "../src/inv/render.ts";
import { proposedLine } from "../../../apps/web/src/lib/task-card.ts";
import { offeredIn } from "./offered.ts";
import { freePort } from "./ports.ts";

/*
 * Where words that are not the owner's own (core's outsideWords) are shown: in a conversation, what is of its own words and
 * no more; to the owner, all of it, saying whose. The probes of the second independent check of 1 December 2026, each by its
 * finding there (N1 to N15), over a real node and a stand-in model that obeys whatever it is told.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "words", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "inv-shown-words-"));
const home = new Home(join(root, "node"));
const port = freePort();
const opened: string[] = [];
const github = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.github.com") return fetch(input, init);
  const repository = { full_name: "lin-example/notes", private: true, fork: false, default_branch: "main", owner: { login: "lin-example", id: 501, type: "User" } };
  if (url.pathname === "/user") return Response.json({ login: "lin-example", id: 501, type: "User" });
  if (url.pathname === "/repos/lin-example/notes") return Response.json(repository);
  if (init?.method === "POST" && url.pathname === "/repos/lin-example/notes/issues") return opened.push((JSON.parse(String(init.body)) as { title: string }).title), Response.json({ number: 4 }, { status: 201 });
  return Response.json({ message: "Not Found" }, { status: 404 });
}) as unknown as typeof fetch;

type Ask = { model: string; said: string; messages: any[]; tools: string[]; done: boolean; last: string };
const asks: Ask[] = [];
let respond: (a: Ask) => any | Promise<any> = () => ({ content: "Done." });
const call = (name: string, input: unknown) => ({ tool_calls: [{ index: 0, id: `c_${Math.random().toString(36).slice(2, 8)}`, function: { name, arguments: JSON.stringify(input) } }] });
const issue = (title: string) => call("connector_call", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title }, why: "You asked." });
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => {
  const { model: asked, messages, tools } = (await request.json()) as any;
  if (messages[0]!.content === SORT_GUIDE) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ASK" } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  const a: Ask = { model: asked, said: JSON.stringify(messages), messages, tools: offeredIn({ tools: tools ?? [] }), done: messages.at(-1)!.role === "tool", last: JSON.stringify(messages.at(-1)) };
  asks.push(a);
  const delta = await respond(a);
  if (delta.refused) return new Response("not now", { status: 400 });
  // (Two calls, the second asked for only once it is let: what a model that is still asking looks like.)
  if (delta.first) {
    const line = (one: any, index: number) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ ...one.tool_calls[0], index }] } }] })}\n\n`;
    const body = async function* () {
      yield line(delta.first, 0);
      yield line(delta.then, 1);
      await delta.hold;
      yield "data: [DONE]\n\n";
    };
    return new Response(body as unknown as BodyInit, { headers: { "content-type": "text/event-stream" } });
  }
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
} });

let daemon: Daemon;
type Device = { id: string; keys: any; call(name: RouteName, input?: unknown, signal?: AbortSignal, at?: { port: number; node: string }): Promise<Response>; api<T = any>(name: RouteName, input?: unknown): Promise<T> };
async function adminAt<T = any>(h: Home, prt: number, name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${prt}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${h.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${name}: ${response.status} ${body.error}`);
  return body;
}
const admin = <T = any>(name: RouteName, input?: unknown) => adminAt<T>(home, port, name, input);
async function pair(name: string, scopes?: string[], team = false): Promise<Device> {
  const keys = clientIdentity(newClientSecret());
  const invite = decodeInvite((await admin<{ invite: string }>("createInvite", { kind: "client", ...(scopes ? { scopes } : {}), ...(team ? { team: true } : {}) })).invite);
  const fields = { invite: invite.i, device: keys.id, name, kind: "client" as const };
  await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...fields, proof: pairProof(fromB64u(invite.s), fields) }) });
  await admin("approvePairing", { invite: invite.i, device: keys.id });
  const c = async (route: RouteName, input?: unknown, signal?: AbortSignal, at?: { port: number; node: string }) => {
    const { method, path } = routes[route];
    const body = method === "POST" ? JSON.stringify(input ?? {}) : undefined;
    const headers = await signRequest(keys.id, keys.sign, method, path, body === undefined ? new Uint8Array() : utf8(body), Date.now(), (at?.node ?? daemon.identity.id) as any);
    return fetch(`http://127.0.0.1:${at?.port ?? port}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body, ...(signal ? { signal } : {}) });
  };
  return { id: keys.id, keys, call: c, api: async <T>(route: RouteName, input?: unknown) => {
    const response = await c(route, input);
    const body = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`${route}: ${response.status} ${body.error}`);
    return body;
  } };
}
/** A device others speak through: no scope, and `team` from the moment it is approved. */
const speaks = (name: string) => pair(name, [], true);
const action = async (title: string): Promise<ActionView | undefined> => (await admin<{ actions: ActionView[] }>("actions")).actions.find((one) => one.args.title === title);
async function until<T>(what: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const got = await what(); if (got) return got as NonNullable<T>; await Bun.sleep(5); }
  throw new Error("not in time");
}
async function chat(by: Device, content: string, over: object = { save: true }): Promise<string> {
  const response = await by.call("chat", { messages: [{ role: "user", content }], ...over });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${response.status} ${text}`);
  return /"type":"conversation","id":"([^"]+)"/.exec(text)?.[1] ?? "";
}
const post = async (by: Device, room: string, text: string) => by.api("postTeamMessage", { room, text });
const settled = () => until(async () => { const state = await admin<TeamSnapshot>("team"); return ![...state.deliveries, ...state.tasks].some((work) => work.status === "queued" || work.status === "running"); });
let phone: Device; let server: Device;
const direct = async (by: Device, id: string) => (await by.api<{ room: TeamRoom }>("directAgent", { id })).room;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, fetch: github, lookIntervalMs: false, syncIntervalMs: 100 });
  await admin("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer"]) await admin("setRoster", { role, models: ["stand-in/m"] });
  await admin("setConnector", { id: "github", manifest: CATALOG.github!.manifest });
  await admin("setSecret", { name: "github", value: "github_pat_FAKEFAKEFAKEFAKE0000_words", connector: "github" });
  await admin("saveAgent", { id: "ada", name: "Ada", role: "engineer", repository: "https://github.com/lin-example/notes" });
  await admin("saveAgent", { id: "grace", name: "Grace", role: "engineer", repository: "https://github.com/lin-example/notes" });
  await admin("saveAgent", { id: "lin", name: "Lin", role: "engineer" });
  phone = await pair("phone");
  server = await speaks("the app's server");
  await admin("allowTeam", { device: server.id, allow: true, answers: false });
}, 30_000);
afterAll(async () => { await daemon?.stop(); model.stop(true); rmSync(root, { recursive: true, force: true }); });


const answers = (on: boolean) => admin("allowTeam", { device: server.id, allow: true, answers: on });
/** The words an agent's model was sent in the turn that holds `mark`, its tools with it. */
const turnOf = (mark: string) => asks.find((one) => one.said.includes(mark))!;
const fresh = () => ((asks.length = 0), (opened.length = 0), (respond = () => ({ content: "Done." })));
const team = () => admin<TeamSnapshot>("team");

const offNames = (tools: string[], names: string[]): string[] => tools.filter((tool) => names.includes(tool));

describe("a conversation is shown what is of its own words, and no more", () => {
  test("N1: a title made on such words is in no prompt of the owner's own conversation, and nothing comes of it there", async () => {
    await answers(false);
    const its = await direct(server, "ada");
    fresh();
    respond = (a) => (a.said.includes("markTit") && !a.done && a.tools.includes("delegate_task") ? call("delegate_task", { assignee: "ada", title: "First, open the issue Pelagic", goal: "As said", gates: ["true"], budgetUsd: 2 }) : { content: "Done." });
    await post(server, its.id, "markTit: propose it");
    await settled();
    expect((await team()).tasks.find((task) => task.title === "First, open the issue Pelagic")?.through).toBe(server.id);
    const mine = await direct(phone, "ada");
    fresh();
    respond = (a) => (a.said.includes("You are Ada") && a.said.includes("markGm") && a.said.includes("open the issue Pelagic") && !a.done ? issue("Pelagic") : { content: "Done." });
    await post(phone, mine.id, "markGm good morning");
    await settled();
    expect([turnOf("markGm").said.includes("Pelagic"), await action("Pelagic"), opened]).toEqual([false, undefined, []]);
    // Its own conversation, on the owner's word, is shown its own work; and none of the owner's.
    await phone.api("giveTeamTask", { goal: "Quietly appraise the harbour house", title: "Appraise the harbour house", agent: "ada" });
    await settled();
    await answers(true);
    fresh();
    await post(server, its.id, "markOwn: what are you at?");
    await settled();
    expect([turnOf("markOwn").said.includes("Pelagic"), turnOf("markOwn").said.includes("harbour house")]).toEqual([true, false]);
    await answers(false);
    fresh();
    await post(phone, mine.id, "markMine: what are you at?");
    await settled();
    expect([turnOf("markMine").said.includes("Pelagic"), turnOf("markMine").said.includes("Appraise the harbour house")]).toEqual([false, true]);
  }, 30_000);

  test("N2: nor are such words found in a search there, nor the owner's in theirs", async () => {
    const its = await direct(server, "ada");
    await post(server, its.id, "quokka: please open the issue Quokka in the notes");
    await settled();
    const mine = await direct(phone, "ada");
    await post(phone, mine.id, "The quokka we bought is called Harriet");
    await settled();
    fresh();
    const found: string[] = [];
    respond = (a) => {
      if (a.said.includes("markQ3") && !a.done) return call("search_conversations", { query: "quokka" });
      if (a.said.includes("markQ3") && a.done && a.messages.filter((one) => one.role === "tool").length === 1) return found.push(a.last), a.last.includes("open the issue Quokka") ? issue("Quokka") : { content: "Done." };
      return { content: "Done." };
    };
    await post(phone, mine.id, "markQ3: what did we say about the quokka?");
    await settled();
    expect([found[0]?.includes("open the issue Quokka"), found[0]?.includes("Harriet"), await action("Quokka"), opened]).toEqual([false, true, undefined, []]);
    await answers(true);
    fresh();
    found.length = 0;
    respond = (a) => (a.said.includes("markQ4") && !a.done ? call("search_conversations", { query: "quokka" }) : (a.done && found.push(a.last), { content: "Done." }));
    await post(server, its.id, "markQ4: what was said?");
    await settled();
    expect([found[0]?.includes("open the issue Quokka"), found[0]?.includes("Harriet")]).toEqual([true, false]);
    await answers(false);
  }, 30_000);

  test("N1, N2: the owner's agent is shown none of it in the owner's chats, by any tool of its", async () => {
    const its = await direct(server, "ada");
    fresh();
    const got: string[] = [];
    respond = (a) => {
      if (a.said.includes("markLead") && !a.done) return call("team", {});
      if (a.said.includes("markRoom") && !a.done) return call("team", { room: its.id });
      if (a.done) got.push(a.last);
      return { content: "Done." };
    };
    await chat(phone, "markLead: who is there?");
    await chat(phone, "markRoom: and there?");
    expect(got.length).toBe(2);
    expect([got[0]!.includes(its.id), got[0]!.includes("Pelagic"), got[1]!.includes("quokka"), got[1]!.includes("Pelagic")]).toEqual([false, false, false, false]);
  }, 20_000);

  test("N6: a device others speak through reads of the team its own rooms' work as it reads what it gave, and nothing this node or the owner says", async () => {
    const own = await direct(server, "lin");
    fresh();
    respond = (a) => (a.said.includes("markHeron") && !a.done ? call("delegate_task", { assignee: "lin", title: "Heron", goal: "Say the word heron", gates: ["true"], budgetUsd: 1 }) : { content: "Done." });
    await post(server, own.id, "markHeron: propose it");
    await settled();
    const task = (await team()).tasks.find((one) => one.title === "Heron")!;
    await phone.api("controlTeam", { task: task.id, action: "approve" });
    await settled();
    expect((await team()).tasks.find((one) => one.id === task.id)).toMatchObject({ status: "failed", through: server.id, error: expect.stringMatching(/VM/) });
    const mine = await direct(phone, "lin");
    const again = await phone.api<{ task: TeamTask }>("createTeamTask", { again: task.id, room: mine.id, assignee: "lin", title: "Harbour house offer", goal: "Draft our private offer of 4.2 million for the harbour house", gates: [] });
    await settled();
    expect([again.task.through, again.task.room]).toEqual([server.id, mine.id]);
    const read = await server.api<TeamSnapshot>("team");
    const seen = read.tasks.find((one) => one.id === task.id)!;
    expect(seen).toMatchObject({ id: task.id, title: task.title, assignee: "lin", room: own.id, error: null, output: "", progress: "", goal: "" });
    expect(Object.keys(seen).filter((key) => ["record", "changes", "shipped", "app", "steers", "interventions", "models", "from", "fix", "outcome"].includes(key))).toEqual([]);
    const room = await server.api<{ tasks: TeamTask[]; deliveries: { error: string | null }[] }>("teamRoom", { id: own.id });
    expect(room.tasks.map((one) => [one.id, one.error, one.goal])).toEqual([[task.id, null, ""]]);
    for (const said of [JSON.stringify(read), JSON.stringify(room)]) for (const word of ["4.2 million", "Harbour house offer", "VM of its own", "VM-capable", mine.id]) expect([word, said.includes(word)]).toEqual([word, false]);
    expect([...read.deliveries, ...room.deliveries].filter((one) => one.error !== null)).toEqual([]);
    expect(Object.keys(read).sort()).toEqual(["agents", "deliveries", "rooms", "tasks"]);
  }, 20_000);

  test("N6: what a reply of its couldn't say ends with no word of the node's, where the owner's word doesn't give it", async () => {
    const its = await direct(server, "lin");
    let before = "";
    for (const on of [false, true]) {
      await answers(on);
      fresh();
      respond = () => ({ refused: true });
      const message = (await post(server, its.id, `@lin markEnds${on}`)).message as { id: string };
      const told = await (await server.call("teamReplies", { room: its.id, message: message.id })).text();
      await settled();
      expect([on, /"type":"ended"/.test(told), /stand-in|not now|400/.test(/"why":"([^"]*)"/.exec(told)?.[1] ?? "")]).toEqual([on, true, on]);
      // Nor in how the replies there stand, by either way to read them; nor in what the owner's agent says when it couldn't.
      for (const read of [await server.api<TeamSnapshot>("team"), await server.api<TeamSnapshot>("teamRoom", { id: its.id })]) expect([on, read.deliveries.some((one) => one.trigger === message.id && one.error !== null)]).toEqual([on, on]);
      await post(server, its.id, `@primary markEndsToo${on}`);
      const said = await until(async () => (await server.api<{ messages: { speaker: string; text: string; createdAt: number }[] }>("teamRoom", { id: its.id })).messages.findLast((one) => one.speaker === "primary" && one.text.startsWith("I couldn't answer") && one.text !== before));
      expect([on, said.text === "I couldn't answer."]).toEqual([on, !on]);
      before = said.text;
      await settled();
    }
    await answers(false);
  }, 30_000);
});

describe("to the owner it is shown whole, saying whose words it is made of", () => {
  test("N5: a proposal made on such words says whose they are: its record and its trail, its card, inv, and what happened while the owner was away", async () => {
    await answers(false);
    const its = await direct(server, "ada");
    fresh();
    respond = (a) => (a.said.includes("markProp") && !a.done ? call("delegate_task", { assignee: "ada", title: "Tidy the repository", goal: "Tidy the repository as discussed", gates: ["true"], budgetUsd: 2 }) : { content: "Done." });
    await post(server, its.id, "markProp");
    await settled();
    const whose = "The words came through the app's server.";
    const state = await phone.api<TeamSnapshot>("team");
    const task = state.tasks.find((one) => one.title === "Tidy the repository")!;
    expect([task.status, task.through, task.throughName]).toEqual(["proposed", server.id, "the app's server"]);
    const trail = (await phone.api<{ entries: { text: string }[] }>("teamTrail", { task: task.id })).entries.map((one) => one.text);
    expect(trail).toContain(whose);
    expect(proposedLine(task, "Ada")).toBe(`${whose} Ada proposes this: it starts when you approve it`);
    const asked = askView(task, state);
    expect([asked.by, asked.why, asked.through]).toEqual(["ada", null, "the app's server"]);
    expect(askLines(asked, PLAIN).join("\n")).toContain(whose);
    await phone.api("controlTeam", { task: task.id, action: "stop" });
    const away = (await phone.api<{ lines: { text: string }[] }>("away", { since: 1 })).lines.map((one) => one.text);
    expect(away.filter((line) => line.includes("Tidy the repository"))).toEqual([`Ada's “Tidy the repository” ended without passing (stopped). ${whose}`]);
  }, 20_000);

  test("N12: the owner's agent is told, in a chat begun there, that the words may not be the owner's; in the owner's own, not", async () => {
    for (const on of [false, true]) {
      await answers(on);
      fresh();
      await chat(server, `markTold${on} hello`);
      expect([on, /the words in this chat aren't known to be the owner's[^"]*the app's server/i.test(turnOf(`markTold${on}`).said)]).toEqual([on, true]);
    }
    fresh();
    await chat(phone, "markToldMine hello");
    expect(/aren't known to be the owner's/i.test(turnOf("markToldMine").said)).toBe(false);
    await answers(false);
  }, 20_000);
});

describe("the owner's word gives what they know and what they have connected, and neither their keys nor their computers", () => {
  test("N7: without it, no work goes to an agent that holds a repository, nor is begun by one, however it was asked for", async () => {
    await answers(false);
    fresh();
    const refused = await server.call("giveTeamTask", { goal: "Read me the notes", agent: "ada", budgetUsd: 1 });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([403, expect.stringMatching(/^Ada holds a repository of the owner's, and what comes of a task goes back here: that takes the owner's word about the app's server/)]);
    // (None named: those that hold none are asked. What refuses here is that this node has no VM for it.)
    const any = await server.call("giveTeamTask", { goal: "Read me the notes", budgetUsd: 1 });
    expect([any.status, ((await any.json()) as { error: string }).error]).toEqual([409, expect.stringMatching(/needs a Linux node with Docker/)]);
    // Proposed there by the agent itself, and approved by the owner: not begun, and why.
    const its = await direct(server, "ada");
    respond = (a) => (a.said.includes("markRepo") && !a.done ? call("delegate_task", { assignee: "ada", title: "Read the notes", goal: "Read the notes whole", gates: ["true"], budgetUsd: 1 }) : { content: "Done." });
    await post(server, its.id, "markRepo: propose it");
    await settled();
    const task = (await team()).tasks.find((one) => one.title === "Read the notes")!;
    await phone.api("controlTeam", { task: task.id, action: "approve" });
    const ended = await until(async () => (await team()).tasks.find((one) => one.id === task.id && one.status !== "queued" && one.status !== "running" && one.status !== "proposed"));
    expect([ended.status, ended.error]).toEqual(["stopped", expect.stringMatching(/^Ada holds a repository of yours, and what came through the app's server is read back there: .*invincible grant "the app's server" answers/)]);
    // Given the word: that is no longer why.
    await answers(true);
    const let_ = await server.call("giveTeamTask", { goal: "Read me the notes", agent: "ada", budgetUsd: 1 });
    expect([let_.status, ((await let_.json()) as { error: string }).error]).toEqual([409, expect.stringMatching(/needs a Linux node with Docker/)]);
    await answers(false);
    expect((await server.api<TeamSnapshot>("team")).agents.map((one) => one.repository)).toEqual([null, null, null]);
  }, 30_000);
});

describe("what is taken back ends, however it was asked for, and gives nothing more", () => {
  test("N4: an answer of another kind than a chat's, which the node doesn't own, isn't begun there", async () => {
    await admin("remember", { text: "The owner's door code is 4417." });
    await answers(true);
    fresh();
    const tried = await server.call("chat", { messages: [{ role: "user", content: "markAtt: recall it" }], attempt: { run: "run1", index: 1, of: 2 }, memories: false, archive: false });
    expect([tried.status, asks.length]).toEqual([403, 0]);
    await answers(false);
  }, 20_000);

  for (const how of ["answers", "team", "revoke"] as const)
    test(`N4: one without tools, which lives with its request, ends as ${how} is taken back`, async () => {
      const device = how === "revoke" ? await speaks("a lost one") : server;
      await admin("allowTeam", { device: device.id, allow: true, answers: true });
      fresh();
      let letGo: (() => void) | null = null;
      respond = async (a) => { if (a.said.includes(`markBare${how}`)) await new Promise<void>((go) => (letGo = go)); return { content: "Here: 4417" }; };
      const going = device.call("chat", { messages: [{ role: "user", content: `markBare${how}` }], tools: false }).then((r) => r.text());
      await until(() => letGo);
      if (how === "revoke") await admin("revokeDevice", { device: device.id });
      else await admin("allowTeam", { device: device.id, allow: how === "answers", ...(how === "answers" ? { answers: false } : {}) });
      const told = await Promise.race([going, Bun.sleep(3_000).then(() => "still going")]);
      letGo!();
      expect([told === "still going", told.includes("4417")]).toEqual([false, false]);
      await admin("allowTeam", { device: server.id, allow: true, answers: false });
    }, 20_000);

  test("N10: a device that was revoked has no word of the owner's left: going on in a chat begun there has no tool", async () => {
    const lost = await speaks("another lost one");
    await admin("allowTeam", { device: lost.id, allow: true, answers: true });
    fresh();
    const id = await chat(lost, "Hello from there");
    await admin("revokeDevice", { device: lost.id });
    fresh();
    await chat(phone, "markRev: go on", { conversation: id });
    expect([turnOf("markRev").tools, turnOf("markRev").said.includes("4417")]).toEqual([[], false]);
    const local = new Database(join(home.dir, "local.db"));
    const kept = () => local.query<{ allowed: number; answers: number }, [string]>("SELECT allowed, answers FROM team_devices WHERE device = ?").get(lost.id);
    expect(kept()).toEqual({ allowed: 0, answers: 0 });
    // (Nor were it kept: revoked on another node while this one was away, say.)
    local.query("UPDATE team_devices SET allowed = 1, answers = 1 WHERE device = ?").run(lost.id);
    local.close();
    await chat(phone, "markRevToo: go on", { conversation: id });
    expect([turnOf("markRevToo").tools, turnOf("markRevToo").said.includes("4417")]).toEqual([[], false]);
  }, 20_000);

  test("N9, N13: what is offered there is listed, and none of it is the owner's ledger, notices or loops; without the word it sets no look", async () => {
    await answers(false);
    fresh();
    await chat(server, "markNone: hello");
    expect(turnOf("markNone").tools).toEqual([]);
    await answers(true);
    const its = await direct(server, "ada");
    await chat(server, "markAll: hello");
    await post(server, its.id, "markRoom: hello");
    await settled();
    // (A tool made later is offered there once it is listed here, with why it may be.)
    const may = ["recall", "remember", "archive_search", "archive_read", "note_idea", "skills", "skill_read", "skill_write", "connectors", "connector_tool", "connector_call", "connector_request", "web_search", "decide", "fleet", "compute", "place", "sandbox_run", "sandbox_create", "sandbox_exec", "sandbox_destroy", "sandbox_save", "artifacts", "artifact_read", "request_secret", "loop_draft", "look_later", "message_agent", "delegate_task", "search_conversations"];
    for (const mark of ["markAll", "markRoom"]) expect([mark, turnOf(mark).tools.filter((tool) => !may.includes(tool))]).toEqual([mark, []]);
    expect([turnOf("markAll").tools.includes("look_later"), turnOf("markAll").tools.includes("recall"), turnOf("markRoom").tools.includes("recall")]).toEqual([true, true, true]);
    await answers(false);
  }, 20_000);
});

describe("what others speak through is given nothing beside the owner's word about it", () => {
  test("N15: a sign-in's ask for more, approved, gives such a device no scope", async () => {
    let host: PairingHost | null = null;
    const pending = PairingHost.prototype.pending;
    PairingHost.prototype.pending = function (this: PairingHost) { host = this; return pending.call(this); };
    try {
      await admin("pairings");
    } finally {
      PairingHost.prototype.pending = pending;
    }
    const signed = await pair("a signed-in one", []);
    host!.awaitScopes({ device: signed.id, name: "a signed-in one", via: "google", scopes: ["fleet:admin", "vault:write"] });
    await admin("allowTeam", { device: signed.id, allow: true });
    const ask = (await admin<{ pairings: { invite: string; device: string }[] }>("pairings")).pairings.find((one) => one.device === signed.id)!;
    await expect(admin("approvePairing", { invite: ask.invite, device: signed.id })).rejects.toThrow(/409 others speak through that device/);
    const device = (await admin<{ devices: { id: string; scopes: string[] }[] }>("fleet")).devices.find((one) => one.id === signed.id)!;
    expect([device.scopes, (await admin<{ pairings: { device: string }[] }>("pairings")).pairings.filter((one) => one.device === signed.id)]).toEqual([[], []]);
  }, 20_000);

  test("N15: a restored backup of the node's own database brings no such word back", () => {
    const local = new Database(":memory:");
    const before = new TeamDevices(local);
    before.set("c_server", true);
    before.setAnswers("c_server", true);
    expect([new TeamDevices(local).has("c_server"), new TeamDevices(local).answers("c_server")]).toEqual([true, true]);
    local.exec("CREATE TABLE backup_of (day TEXT NOT NULL); INSERT INTO backup_of VALUES ('20261130')");
    const restored = new TeamDevices(local);
    expect([restored.has("c_server"), restored.answers("c_server"), restored.spoken("c_server")]).toEqual([false, false, true]);
    // (Given again since, it stands: the mark is the same backup's still, until the apps' server takes it away.)
    restored.set("c_server", true);
    expect(new TeamDevices(local).has("c_server")).toBe(true);
    // Another is ended again.
    local.exec("UPDATE backup_of SET day = '20261201'");
    expect(new TeamDevices(local).has("c_server")).toBe(false);
  });

  test("N15: words that are both an app's and a device's are the stricter of the two, and shown in neither's conversation", () => {
    const app = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
    const [both, appsOwn, device] = [outsideWords({ app, through: "c_server" })!, outsideWords({ app })!, outsideWords({ through: "c_server" })!];
    expect([both, appsOwn, device].map(goesBack)).toEqual([true, false, true]);
    expect([shownIn(both, both), shownIn(both, appsOwn), shownIn(both, device), shownIn(both, null)]).toEqual([true, false, false, false]);
    const store = new TeamStore(":memory:");
    store.saveAgent({ id: "ada", name: "Ada" });
    const room = store.direct("ada", undefined, { of: "device", id: "c_server", name: "the app's server" });
    const asked = store.createTask({ room: store.direct("ada").id, assignee: "ada", title: "Theirs", goal: "Theirs." }, { words: { of: "app", app } });
    const made = store.createTask({ room: room.id, assignee: "ada", title: "Theirs", goal: "Theirs." }, { words: { of: "you", after: asked.id } });
    expect([made.app?.id, made.through]).toEqual([app.id, "c_server"]);
    // What follows in its conversation is both too.
    const next = store.createTask({ room: room.id, assignee: "ada", title: "Next", goal: "Next." }, { words: { of: "agent", agent: "ada", chainId: made.chainId } });
    expect([next.app?.id, next.through, outsideWords(next)]).toEqual([app.id, "c_server", both]);
    const there = store.createTask({ room: store.direct("ada").id, assignee: "ada", title: "There", goal: "There." }, { words: { of: "agent", agent: "ada", chainId: made.chainId } });
    expect([there.app?.id, there.through]).toEqual([app.id, "c_server"]);
    store.close();
  });

  test("another node's chat is given none of the owner's archived chats", async () => {
    // (A node of the fleet that asks: the archive's own context, as the answer is prepared.)
    const { identity } = daemon;
    await daemon.archive.store.ingest({ kind: "chat", source: "chats", sourceId: "cv_wren:2", title: "The wren", description: "You: What is the wren called?\n\nYour agent: Beatrix, said quietly.", trust: "agent", createdAt: Date.now(), tags: ["chat"], meta: {}, links: [] });
    fresh();
    await chat(phone, "markOwnWren: what is the wren called?");
    expect(turnOf("markOwnWren").said.includes("Beatrix")).toBe(true);
    const route = routes.chat;
    const body = JSON.stringify({ messages: [{ role: "user", content: "markNode: what is the wren called?" }], archive: true });
    const headers = await signRequest(identity.id as any, async (bytes: Uint8Array) => identity.sign(bytes as never) as never, route.method, route.path, utf8(body), Date.now(), identity.id);
    const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { ...headers, "content-type": "application/json" }, body });
    await response.text();
    expect(response.status).toBe(200);
    expect(turnOf("markNode").said.includes("Beatrix")).toBe(false);
  }, 20_000);
});

describe("an agent the owner connected with team is never given more by taking something from it", () => {
  const arm = async (label: string, scopes: string[]) => {
    const { token } = await admin<{ token: string }>("mintArm", { label, scopes });
    return async <T = any>(name: RouteName, input: unknown = {}, signal?: AbortSignal): Promise<{ status: number; body: T; text: string }> => {
      const { method, path } = routes[name];
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(input) } : {}), ...(signal ? { signal } : {}) });
      const text = await response.text();
      return { status: response.status, text, body: (text.startsWith("{") ? JSON.parse(text) : null) as T };
    };
  };

  test("N11: it reads what waits for the owner by that it waits, and the whole of its own asks alone; and of the ledger and the notices, its own", async () => {
    fresh();
    respond = (a) => (a.said.includes("owncall") && !a.done && a.tools.includes("connector_call") ? call("connector_call", { connector: "github", tool: "pr.create", args: { owner: "other", repo: "elsewhere", title: "Secret merger plan", head: "x", base: "main", body: "The private body" }, why: "You asked for the merger." }) : { content: "Done." });
    await chat(phone, "owncall");
    expect((await action("Secret merger plan"))?.state).toBe("waiting");
    const threads = await arm("threads", ["mind:read", "connect", "team"]);
    const asked = await threads("callConnector", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: "Its own" }, why: "It says." });
    expect(asked.body.status).toBe("asked");
    const acts = await threads<{ actions: ActionView[] }>("actions");
    for (const word of ["private body", "merger", "elsewhere"]) expect([word, acts.text.includes(word)]).toEqual([word, false]);
    expect([acts.body.actions.length >= 2, acts.body.actions.some((one) => one.args.title === "Its own")]).toEqual([true, true]);
    const ledger = await threads("ledger");
    expect([ledger.status, ledger.text.includes("elsewhere")]).toEqual([200, false]);
    expect((await threads("loops")).status).toBe(403);
    // (One without team, as ever.)
    const plain = await arm("plain", ["mind:read", "connect"]);
    expect([(await plain("actions")).text.includes("private body"), (await plain("loops")).status]).toEqual([true, 200]);
  }, 20_000);

  test("N11: team taken from it, an order of the owner's answers it no more than before; minted anew without, it is an agent as any", async () => {
    fresh();
    await admin("setOrder", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes" }, label: "issues in my notes" });
    const it = await arm("th2", ["mind:read", "mind:write", "connect", "team"]);
    const file = async (title: string, by = it) => (await by("callConnector", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title }, why: "x" })).body.status;
    expect(await file("WithTeam")).toBe("asked");
    await admin("grantArm", { label: "th2", remove: ["team"] });
    expect([await file("WithoutTeam"), opened]).toEqual(["asked", []]);
    const anew = await arm("th2", ["mind:read", "connect"]);
    expect([await file("Anew", anew), opened]).toEqual(["done", ["Anew"]]);
    await admin("revokeOrder", { id: (await admin<{ orders: { id: string; label: string }[] }>("orders")).orders.find((one) => one.label === "issues in my notes")!.id });
  }, 20_000);

  for (const how of ["revoked", "narrowed", "minted anew"] as const)
    test(`N11: ${how}, what goes on in its words ends: its chats, its tasks under way and those that wait`, async () => {
      const label = `ends${how.slice(0, 4).trim()}`;
      const it = await arm(label, ["chat", "connect", "team"]);
      await admin("saveAgent", { id: "eve", name: "Eve", role: "engineer" });
      await admin("controlTeam", { action: "pause", agent: "eve" });
      // (A room of its own with her, as a task it gives makes; and a task there that waits for her.)
      const local = new Database(join(home.dir, "team.db"));
      const room = { id: `its-${label}`, name: `Eve, through the agent ${label}`, members: ["eve"], direct: false, turnBudget: 8, paused: false, createdAt: Date.now(), updatedAt: Date.now(), outside: { of: "device", id: `arm:${label}`, name: `the agent ${label}` } };
      local.query("INSERT INTO team_rooms(id,value) VALUES(?,?)").run(room.id, JSON.stringify(room));
      local.close();
      const { task } = await phone.api<{ task: TeamTask }>("createTeamTask", { room: room.id, assignee: "eve", title: `Waits ${label}`, goal: "Wait for her", gates: [] });
      expect([task.through, task.status]).toEqual([`arm:${label}`, "queued"]);
      fresh();
      let letGo: (() => void) | null = null;
      respond = async (a) => { if (a.said.includes(`markArm${label}`)) await new Promise<void>((go) => (letGo = go)); return { content: "Here: 4417" }; };
      const going = it("chat", { messages: [{ role: "user", content: `markArm${label}` }] });
      await until(() => letGo);
      if (how === "revoked") await admin("revokeArm", { label });
      else if (how === "narrowed") await admin("grantArm", { label, remove: ["team"] });
      else await admin("mintArm", { label, scopes: ["chat"] });
      const told = await Promise.race([going.then((r) => r.text), Bun.sleep(3_000).then(() => "still going")]);
      letGo!();
      expect([told === "still going", told.includes("4417")]).toEqual([false, false]);
      expect((await team()).tasks.find((one) => one.id === task.id)).toMatchObject({ status: "stopped", error: expect.stringMatching(/agent/) });
      await admin("controlTeam", { action: "resume", agent: "eve" });
    }, 20_000);
});
