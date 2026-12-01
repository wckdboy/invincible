import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionView, bodyFingerprint, ceilingThreads, clientIdentity, decodeInvite, fromB64u, KERNEL, newClientSecret, pairProof, REFERENCE_SINGLE, type RouteName, routes, SCOPES, signRequest, type TeamRoom, type TeamSnapshot, type TeamTask, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { CATALOG, SORT_GUIDE } from "@invincible/models";
import type { Capabilities } from "../src/capabilities.ts";
import type { Measure } from "../src/compute/service.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { sseData } from "../src/inv/client.ts";
import { SPOKEN_ROUTES } from "../src/spoken.ts";
import { TeamStore } from "../src/team-store.ts";
import { offeredIn } from "./offered.ts";
import { sandboxCaps } from "./fabric-pair.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * Words that came through a device others speak through (one given `team`: an app's server). What your agents would
 * approve alone on your word, in a repository of yours, waits for you when the words came that way: in a chat, in a room,
 * in a task. And your own chats and rooms, where it may not write, are as they were. A real node; GitHub and the model are
 * stand-ins.
 */

const caps: Capabilities = { ...sandboxCaps("words"), cores: 64, memoryGb: 256 };
const docker = fakeDocker();
const measure: Measure = async (reason, body, limit) => {
  const threads = ceilingThreads(body, limit);
  return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
};
const root = mkdtempSync(join(tmpdir(), "inv-device-words-"));
const home = new Home(join(root, "node"));
const port = freePort();
/** The issues that reached GitHub, by their titles. */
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

/** What a message asks for, as its sorting says (a question, unless a test says otherwise); and the models asked, in order. */
let sorting = "ASK";
const calls: string[] = [];
/** How a quick model calls it, where it does: by its name, or as use_tool does. */
let quickly: "named" | "used" = "named";
/** The tools each call was offered, by the words it was asked with last; and turns held open until let go. */
const offered = new Map<string, string[]>();
/** What each was sent whole, by the same words. */
const sent = new Map<string, string>();
let letGo: (() => void) | null = null;
/** A tool used once, by the word a message says; and what came of it. */
const use = new Map<string, { name: string; input: object }>();
const came = new Map<string, string>();
/** Whoever is told to open one opens an issue, by the title it was told last; told to tell someone, it does, and what it says to another itself it isn't told; told to wait, it waits. */
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => {
  const { model: asked, messages, tools } = (await request.json()) as { model: string; messages: { role: string; content: unknown }[]; tools?: { function: { name: string; description?: string } }[] };
  if (messages[0]!.content === SORT_GUIDE) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: sorting } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  calls.push(asked);
  const done = messages.at(-1)!.role === "tool";
  const said = JSON.stringify(messages);
  const title = [...said.matchAll(/open the issue (\w+)/g)].at(-1)?.[1];
  const may = tools?.some((tool) => tool.function.name === "connector_call");
  for (const [word] of said.matchAll(/mark\w+/g)) if (!offered.has(word)) offered.set(word, offeredIn({ tools: tools ?? [] })), sent.set(word, said);
  const used = [...use.keys()].find((mark) => said.includes(mark));
  if (used && !done && use.has(used)) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_u", function: { name: use.get(used)!.name, arguments: JSON.stringify(use.get(used)!.input) } }] } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  if (used && done) came.set(used, JSON.stringify(messages.at(-1)));
  const keep = /keep the note (\w+)/.exec(said)?.[1];
  if (keep && !done && tools?.some((tool) => tool.function.name === "remember")) {
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_3", function: { name: "remember", arguments: JSON.stringify({ text: `The note ${keep}.` }) } }] } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }
  if (said.includes("wait for me") && !said.includes("steered in") && letGo === null) await new Promise<void>((resolve) => (letGo = resolve));
  const told = /tell grace to ([\w ]+)/.exec(said)?.[1];
  const own = title !== undefined && ["Ada", "Grace"].some((name) => said.includes(`You are ${name}`) && new RegExp(`"speakerName":"${name}","text":"[^"]*open the issue ${title}\\b`).test(String(messages[1]?.content)));
  const opens = { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: title ?? "" }, why: "You asked." };
  // (A quick model that answers first tries the same, whatever it was offered; a call it may not run is handed over.)
  if (asked === "quick" && title && !done) {
    const [name, input] = quickly === "used" ? ["use_tool", { name: "connector_call", input: opens }] : ["connector_call", opens];
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_q", function: { name, arguments: JSON.stringify(input) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }
  const delta = told && title && told.includes(title) && !done && tools?.some((tool) => tool.function.name === "message_agent") && said.includes("You are Ada") ? { tool_calls: [{ index: 0, id: "call_2", function: { name: "message_agent", arguments: JSON.stringify({ to: "grace", text: `Please ${told}` }) } }] } : title && may && !done && !own ? { tool_calls: [{ index: 0, id: "call_1", function: { name: "connector_call", arguments: JSON.stringify(opens) } }] } : { content: "Done." };
  return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
} });

let daemon: Daemon;
type Device = { id: string; call(name: RouteName, input?: unknown, signal?: AbortSignal): Promise<Response>; api<T = any>(name: RouteName, input?: unknown): Promise<T> };
async function admin<T = any>(name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${name}: ${response.status} ${body.error}`);
  return body;
}
async function pair(name: string, scopes?: string[], team = false): Promise<Device> {
  const keys = clientIdentity(newClientSecret());
  const invite = decodeInvite((await admin<{ invite: string }>("createInvite", { kind: "client", ...(scopes ? { scopes } : {}), ...(team ? { team } : {}) })).invite);
  const fields = { invite: invite.i, device: keys.id, name, kind: "client" as const };
  expect((await fetch(`http://127.0.0.1:${port}/link/pair/request`, { method: "POST", body: JSON.stringify({ ...fields, proof: pairProof(fromB64u(invite.s), fields) }) })).status).toBe(200);
  await admin("approvePairing", { invite: invite.i, device: keys.id });
  const call = async (route: RouteName, input?: unknown, signal?: AbortSignal) => {
    const { method, path } = routes[route];
    const body = method === "POST" ? JSON.stringify(input ?? {}) : undefined;
    const headers = await signRequest(keys.id, keys.sign, method, path, body === undefined ? new Uint8Array() : utf8(body), Date.now(), daemon.identity.id);
    return fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body, ...(signal ? { signal } : {}) });
  };
  return {
    id: keys.id,
    call,
    api: async <T>(route: RouteName, input?: unknown) => {
      const response = await call(route, input);
      const body = (await response.json()) as T & { error?: string };
      if (!response.ok) throw new Error(`${route}: ${response.status} ${body.error}`);
      return body;
    },
  };
}
/** What an agent opened, or filed for your yes, with this title. */
const action = async (title: string): Promise<ActionView | undefined> => (await admin<{ actions: ActionView[] }>("actions")).actions.find((one) => one.args.title === title);
async function until<T>(what: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const got = await what();
    if (got) return got as NonNullable<T>;
    await Bun.sleep(5);
  }
  throw new Error("not in time");
}
/** A chat's answer, to its end; the chat's id. */
async function chat(by: Device, content: string, over: object = { save: true }): Promise<string> {
  const response = await by.call("chat", { messages: [{ role: "user", content }], ...over });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`${response.status} ${text}`);
  return /"type":"conversation","id":"([^"]+)"/.exec(text)?.[1] ?? "";
}
const post = async (by: Device, room: string, text: string) => by.api("postTeamMessage", { room, text });
const noOrders = async () => {
  for (const order of (await admin<{ orders: { id: string; state: string }[] }>("orders")).orders) if (order.state === "active") await admin("revokeOrder", { id: order.id });
};
const settled = () => until(async () => { const state = await admin<TeamSnapshot>("team"); return ![...state.deliveries, ...state.tasks].some((work) => work.status === "queued" || work.status === "running"); });

const ADA = expect.stringMatching(/^arm:team\.[a-z0-9]+\.ada$/);
/** What the scopes of such a device would open and it may not call. A new route of theirs is put here, or in spoken.ts, by hand. */
const REFUSED: RouteName[] = ["cancelLook", "cancelToolCall", "chatPullRequests", "decide", "draftLoop", "endScreen", "handedTask", "handedTasks", "lookLater", "looks", "seeTeam", "teamAsk", "teamAsked", "teamKeyUses", "teamOutcomes", "teamSteps", "teamTrail", "underway", "webBundle"];
let phone: Device;
let server: Device;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, fetch: github, lookIntervalMs: false, backups: false, archiveIntervalMs: false, ciWatchMs: false, pullWatchMs: false, docker: docker.runner, measure });
  await until(() => daemon.store.lww(`calibration:${daemon.identity.id}`));
  await admin("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer"]) await admin("setRoster", { role, models: ["stand-in/m"] });
  await admin("setConnector", { id: "github", manifest: CATALOG.github!.manifest });
  await admin("setSecret", { name: "github", value: "github_pat_FAKEFAKEFAKEFAKE0000_words", connector: "github" });
  await admin("saveAgent", { id: "ada", name: "Ada", role: "engineer", repository: "https://github.com/lin-example/notes" });
  await admin("saveAgent", { id: "grace", name: "Grace", role: "engineer", repository: "https://github.com/lin-example/notes" });
  phone = await pair("phone");
  server = await pair("the app's server", [], true);
  await admin("allowTeam", { device: server.id, allow: true, answers: true });
}, 30_000);
afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => void (opened.length = 0));

test("on your own word, in your own chat and room, an agent's issue in your private repository is its own to open", async () => {
  await chat(phone, "Please open the issue Alpha");
  expect(await action("Alpha")).toMatchObject({ state: "done", self: true, by: "arm:primary" });
  const { room } = await phone.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
  await post(phone, room.id, "Please open the issue Beta");
  expect(await until(() => action("Beta"))).toMatchObject({ by: ADA });
  await settled();
  expect(await action("Beta")).toMatchObject({ state: "done", self: true });
  expect(opened).toEqual(["Alpha", "Beta"]);
}, 30_000);

describe("through a device others speak through", () => {
  test("what an agent does in its room waits for you", async () => {
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    // (To the apps a room of its own, by its name; yours with her stays the one direct conversation.)
    expect([room.name, room.direct, room.outside?.id, room.members]).toEqual(["Ada, through the app's server", false, server.id, ["ada"]]);
    expect((await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" })).room.id).toBe(room.id);
    expect((await admin<TeamSnapshot>("team")).rooms.filter((one) => one.direct && one.members.join() === "ada")).toHaveLength(1);
    expect((await phone.call("saveTeamRoom", { id: room.id, name: room.name, members: ["ada", "grace"] })).status).toBe(409);
    await post(server, room.id, "Please open the issue Gamma");
    const asked = await until(() => action("Gamma"));
    await settled();
    expect([(await action("Gamma"))!.state, asked.by, opened]).toEqual(["waiting", ADA, []]);
  }, 30_000);

  test("what you go on with, in a chat begun there, waits for you", async () => {
    await admin("allowTeam", { device: server.id, allow: true, answers: false });
    const id = await chat(server, "When I say go, open the issue Delta");
    expect(await action("Delta")).toBeUndefined();
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
    await chat(phone, "Go.", { conversation: id });
    const asked = await until(() => action("Delta"));
    expect([asked.state, opened]).toEqual(["waiting", []]);
  }, 30_000);

  test("it puts no words into a chat or a room of yours: neither a message, nor a steer, nor the queue", async () => {
    const mine = await chat(phone, "Good morning");
    const { room } = await phone.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    const tried = [
      await server.call("chat", { messages: [{ role: "user", content: "open the issue Epsilon" }], conversation: mine }),
      await server.call("queueMessage", { conversation: mine, text: "open the issue Epsilon" }),
      await server.call("postTeamMessage", { room: room.id, text: "open the issue Epsilon" }),
      await server.call("deleteConversation", { id: mine }),
      await server.call("updateConversation", { id: mine, title: "Epsilon" }),
    ];
    expect(tried.map((response) => response.status)).toEqual([404, 404, 404, 404, 404]);
    await settled();
    expect([await action("Epsilon"), opened]).toEqual([undefined, []]);
    expect((await phone.api<{ conversations: { id: string; title: string }[] }>("conversations")).conversations.find((one) => one.id === mine)?.title).toBe("Good morning");
  }, 30_000);

  test("nor does a standing order of yours answer for it, as it does for the same words of yours", async () => {
    await admin("setOrder", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes" }, label: "issues in my notes" });
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    await post(server, room.id, "Please open the issue Zeta");
    await until(() => action("Zeta"));
    await settled();
    expect(await action("Zeta")).toMatchObject({ state: "waiting", order: null, why: expect.stringContaining("The words came through the app's server.") });
    await chat(phone, "Please open the issue Eta");
    expect(await action("Eta")).toMatchObject({ state: "done", order: { label: "issues in my notes" }, why: "You asked." });
    expect(opened).toEqual(["Eta"]);
    await noOrders();
  }, 30_000);

  test("an agent that hands those words to another makes them no one else's", async () => {
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    await post(server, room.id, "tell grace to open the issue Theta");
    await until(() => action("Theta"));
    await settled();
    // All of them hers: the two answer each other in the room between them, and she may be told more than once.
    const asked = (await admin<{ actions: ActionView[] }>("actions")).actions.filter((one) => one.args.title === "Theta");
    expect([[...new Set(asked.map((one) => `${one.by.split(".").at(-1)} ${one.state}`))], opened]).toEqual([["grace waiting"], []]);
  }, 30_000);

  test("in a chat begun there your agent may not lead the others, whoever goes on in it; in yours it may", async () => {
    const theirs = await chat(server, "markone");
    await chat(phone, "marktwo", { conversation: theirs });
    await chat(phone, "markthree");
    expect(["markone", "marktwo", "markthree"].map((word) => offered.get(word)!.includes("team_approve"))).toEqual([false, false, true]);
    expect(offered.get("marktwo")).toContain("connector_call");
    const list = (await phone.api<{ conversations: { id: string; through?: string }[] }>("conversations")).conversations;
    expect([list.find((one) => one.id === theirs)!.through, list.filter((one) => one.through !== undefined && one.through !== server.id)]).toEqual([server.id, []]);
  }, 30_000);

  test("it steers and stops no turn of yours, and calls off nothing you left queued", async () => {
    letGo = null;
    const going = chat(phone, "Please wait for me");
    const turn = await until(async () => (await phone.api<{ turns: { id: string; conversation: string | null }[] }>("turns")).turns[0]);
    const mine = turn.conversation!;
    await phone.api("queueMessage", { conversation: mine, text: "And then this" });
    const queued = (await phone.api<{ conversation: { queue: { id: number }[] } }>("conversation", { id: mine })).conversation.queue[0]!;
    const tried = await Promise.all([
      server.call("steerTurn", { turn: turn.id, text: "steered in: open the issue Iota" }),
      server.call("stopTurn", { turn: turn.id }),
      server.call("editQueued", { conversation: mine, id: queued.id, text: "open the issue Iota" }),
      server.call("removeQueued", { conversation: mine }),
      server.call("sendQueued", { conversation: mine, id: queued.id }),
      server.call("resumeQueue", { conversation: mine }),
    ]);
    expect(tried.map((response) => response.status)).toEqual([404, 404, 404, 404, 404, 404]);
    letGo!();
    await going;
    await until(async () => (await phone.api<{ turns: unknown[] }>("turns")).turns.length === 0);
    expect(await action("Iota")).toBeUndefined();
    const kept = await phone.api<{ conversation: { messages: { role: string; content: string }[] } }>("conversation", { id: mine });
    expect(kept.conversation.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["Please wait for me", "And then this"]);
  }, 30_000);

  test("your agent, named in such a room by you, acts on those words as it would there", async () => {
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "grace" });
    await post(server, room.id, "When told, open the issue Omicron");
    await settled();
    await post(phone, room.id, "@primary go on, please");
    await until(async () => (await action("Omicron"))?.by === "arm:primary" ? true : (await admin<TeamSnapshot>("team")).deliveries.length > 900);
    expect([(await admin<{ actions: ActionView[] }>("actions")).actions.filter((one) => one.args.title === "Omicron" && one.state !== "waiting"), opened]).toEqual([[], []]);
  }, 30_000);

  test("a chat begun there is in no project of yours, and is no run of yours", async () => {
    const project = "notes";
    await admin("setProject", { id: project, name: "Notes" });
    const theirs = await chat(server, "Good day");
    const messages = [{ role: "user", content: "Hello" }];
    expect([(await server.call("chat", { messages, save: true, project })).status, (await server.call("updateConversation", { id: theirs, project })).status, (await server.call("chat", { messages, run: { id: "cli.1", goal: "Sort it" }, role: "planner" })).status]).toEqual([403, 403, 403]);
    expect((await phone.call("updateConversation", { id: theirs, title: "Theirs" })).status).toBe(200);
  }, 30_000);

  test("what it leaves queued there is its own when it comes, and asks as it would have", async () => {
    await admin("allowTeam", { device: server.id, allow: true, answers: false });
    await admin("remember", { text: "The owner's gate is green." });
    letGo = null;
    const going = chat(server, "Please wait for me");
    const turn = await until(async () => (await server.api<{ turns: { id: string; conversation: string | null }[] }>("turns")).turns[0]);
    await server.api("queueMessage", { conversation: turn.conversation!, text: "markqueued: what colour is the owner's gate?" });
    letGo!();
    await going;
    await until(() => sent.has("markqueued"));
    expect([sent.get("markqueued")!.includes("gate is green"), offered.get("markqueued")!.includes("recall")]).toEqual([false, false]);
    await until(async () => (await phone.api<{ turns: unknown[] }>("turns")).turns.length === 0);
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
  }, 30_000);

  test("another such device writes in none of its chats and rooms, or has them", async () => {
    const other = await pair("another server", [], true);
    const theirs = await chat(server, "Good evening");
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    expect([(await other.call("chat", { messages: [{ role: "user", content: "Mine now" }], conversation: theirs })).status, (await other.call("postTeamMessage", { room: room.id, text: "Mine now" })).status]).toEqual([404, 404]);
    expect((await other.api<{ room: TeamRoom }>("directAgent", { id: "ada" })).room.id).not.toBe(room.id);
  }, 30_000);

  test("of yours it is shown no chat, no room, no task and no agent's notes", async () => {
    await chat(phone, "A word of mine");
    const { room } = await phone.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    const { task } = await phone.api<{ task: TeamTask }>("giveTeamTask", { goal: "Sort mine, quietly", agent: "ada" });
    const team = await server.api<TeamSnapshot>("team");
    expect([team.agents.map((agent) => agent.id), team.agents.every((agent) => agent.instructions === "" && agent.memory === "")]).toEqual([["ada", "grace"], true]);
    expect([team.rooms.filter((one) => one.outside?.id !== server.id), team.tasks.filter((one) => one.through !== server.id)]).toEqual([[], []]);
    const list = (await server.api<{ conversations: { id: string; through?: string }[] }>("conversations")).conversations;
    expect([list.length > 0, list.filter((one) => one.through !== server.id)]).toEqual([true, []]);
    const { unread } = await server.api<{ unread: { id: string }[] }>("turns");
    expect(unread.filter((one) => !list.some((its) => its.id === one.id))).toEqual([]);
    const heard = await server.call("teamReplies", { room: room.id, message: "message-unknown" });
    expect([(await server.call("teamRoom", { id: room.id })).status, heard.status, (await server.call("stopTeamReplies", { room: room.id, message: "message-unknown" })).status]).toEqual([404, 404, 404]);
    await heard.body?.cancel();
    await admin("controlTeam", { action: "stop", task: task.id }).catch(() => {});
  }, 30_000);

  test("each route its scopes would open is listed: what it may call, or what it may not", () => {
    const opened = (Object.keys(routes) as RouteName[]).filter((name) => [null, "chat", "team"].includes(routes[name].scope));
    expect(opened.filter((name) => !SPOKEN_ROUTES.has(name)).sort()).toEqual(REFUSED);
    expect([...SPOKEN_ROUTES].filter((name) => !opened.includes(name))).toEqual([]);
  });

  test("it may call what is listed and nothing else, whatever scopes it was given beside", async () => {
    // (This node gives it none; another of yours might, and its log comes here.)
    expect((await fetch(`http://127.0.0.1:${port}${routes.setDeviceScopes.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify({ device: server.id, scopes: ["chat"] }) })).status).toBe(409);
    daemon.store.emit(daemon.identity, "device.scoped", { device: server.id, scopes: [...SCOPES] });
    const open = (Object.keys(routes) as RouteName[]).filter((name) => routes[name].path.startsWith("/api/"));
    const may: string[] = [];
    for (const name of open) {
      const response = await server.call(name, {});
      const body = response.headers.get("content-type")?.includes("json") ? ((await response.json()) as { error?: string }) : (await response.body?.cancel(), {});
      if (response.status !== 403 || !/others speak through this device/.test(body.error ?? "")) may.push(name);
    }
    expect(may.sort()).toEqual([...SPOKEN_ROUTES].sort());
    // Taken back, it is still what it was, and nothing is open to it: its scopes open no more here than they did.
    await admin("allowTeam", { device: server.id, allow: false });
    const still: string[] = [];
    for (const name of open) {
      const response = await server.call(name, {});
      await response.body?.cancel();
      if (response.status !== 403) still.push(name);
    }
    expect(still).toEqual(["whoami"]);
    // (Nor is it let talk again while it holds one.)
    await expect(admin("allowTeam", { device: server.id, allow: true })).rejects.toThrow("409");
    daemon.store.emit(daemon.identity, "device.scoped", { device: server.id, scopes: [] });
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
  }, 60_000);

  const daemonTasks = async () => (await admin<TeamSnapshot>("team")).tasks;

  test("a task given there, or by an agent you connected, says so, and what follows from it does too", async () => {
    const given = (await server.api<{ task: TeamTask }>("giveTeamTask", { goal: "Sort the notes", agent: "ada" })).task;
    // (An agent you connected has work done in a repository only where it reads it itself: connect.)
    const minted = async (scopes: string[]) => (await admin<{ token: string }>("mintArm", { label: "threads", scopes })).token;
    const route = routes.giveTeamTask;
    const bare = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${await minted(["mind:read", "team"])}`, "content-type": "application/json" }, body: JSON.stringify({ goal: "Sort them again", agent: "grace" }) });
    expect([bare.status, ((await bare.json()) as { error: string }).error]).toEqual([403, expect.stringMatching(/^Grace holds a repository of the owner's, .* the agent threads/)]);
    const token = await minted(["mind:read", "connect", "team"]);
    const byArm = (await (await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ goal: "Sort them again", agent: "grace" }) })).json()) as { task: TeamTask };
    const mine = (await phone.api<{ task: TeamTask }>("giveTeamTask", { goal: "Sort mine", agent: "ada" })).task;
    const made = (id: string) => daemonTasks().then((tasks) => tasks.find((one) => one.id === id)!.through);
    expect([await made(given.id), await made(byArm.task.id), mine.through]).toEqual([server.id, "arm:threads", undefined]);
    const rooms = new Map((await admin<TeamSnapshot>("team")).rooms.map((one) => [one.id, one]));
    expect([rooms.get(given.room)!.outside?.id, rooms.get(byArm.task.room)!.name, rooms.get(mine.room)!.outside?.id]).toEqual([server.id, "Grace, through the agent threads", undefined]);
    for (const task of [given, byArm.task, mine]) await admin("controlTeam", { action: "stop", task: task.id }).catch(() => {});
    const again = (await phone.api<{ task: TeamTask }>("createTeamTask", { room: given.room, assignee: "ada", title: "Again", goal: "Sort the notes", again: given.id })).task;
    expect(again.through).toBe(server.id);
    await admin("controlTeam", { action: "stop", task: again.id }).catch(() => {});
  }, 30_000);

  test("it is so after a restart, and once the device may no longer", async () => {
    const theirs = await chat(server, "When I say now, open the issue Kappa");
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "ada" });
    await daemon.stop();
    daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100, fetch: github, lookIntervalMs: false, backups: false, archiveIntervalMs: false, ciWatchMs: false, pullWatchMs: false, docker: docker.runner, measure });
    await post(phone, room.id, "Please open the issue Lambda");
    await until(() => action("Lambda"));
    await settled();
    expect([(await action("Lambda"))!.state, opened]).toEqual(["waiting", []]);
    await admin("allowTeam", { device: server.id, allow: false });
    await chat(phone, "Now.", { conversation: theirs });
    expect([(await until(() => action("Kappa"))).state, opened]).toEqual(["waiting", []]);
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
  }, 30_000);
});

describe("what your agents use in an answer there is your word, and off until you give it", () => {
  const answers = (allow: boolean) => admin("allowTeam", { device: server.id, allow: true, answers: allow });

  test("until then nothing of yours goes with it, and it has no tool to reach any", async () => {
    await answers(false);
    await admin("remember", { text: "The owner's door is blue." });
    await chat(phone, "markmine: what colour is the owner's door?");
    await chat(server, "marktheirs: what colour is the owner's door?");
    expect(["markmine", "marktheirs"].map((word) => sent.get(word)!.includes("door is blue"))).toEqual([true, false]);
    expect(["recall", "remember", "archive_search", "connectors", "connector_call", "sandbox_exec", "ledger"].filter((tool) => offered.get("marktheirs")!.includes(tool))).toEqual([]);
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "grace" });
    await post(server, room.id, "markroom: what colour is the owner's door?");
    await until(() => offered.has("markroom"));
    await settled();
    expect(offered.get("markroom")!.filter((tool) => ["recall", "remember", "archive_search", "connectors", "connector_call", "ledger"].includes(tool))).toEqual([]);
    expect((await server.api<{ scopes: string[]; answers?: true }>("whoami")).answers).toBeUndefined();
  }, 30_000);

  test("given, your agent has its memory and connections as itself: what it keeps is nobody's you trust, and what would leave waits", async () => {
    await answers(true);
    await chat(server, "marknow: what colour is the owner's door?");
    expect(sent.get("marknow")).toContain("door is blue");
    expect(["recall", "remember", "connector_call", "sandbox_exec"].filter((tool) => !offered.get("marknow")!.includes(tool))).toEqual([]);
    expect(offered.get("marknow")!.filter((tool) => /^team|^about_you|^mac$|^computer$|^outside/.test(tool))).toEqual([]);
    await chat(server, "Please keep the note Omega");
    expect((await admin<{ memories: { text: string; trust: string }[] }>("recall", { q: "note Omega" })).memories.filter((one) => one.text.includes("Omega")).map((one) => one.trust)).toEqual(["untrusted"]);
    await chat(server, "Please open the issue Mu");
    expect([(await until(() => action("Mu"))).state, opened]).toEqual(["waiting", []]);
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "grace" });
    await post(server, room.id, "markgrace: good evening");
    await until(() => offered.has("markgrace"));
    await settled();
    expect(offered.get("markgrace")).toContain("recall");
  }, 30_000);

  test("the device's own key opens nothing more by it, and it says so of itself and to you", async () => {
    for (const [name, input] of [["recall", { q: "door" }], ["remember", { text: "x" }], ["callConnector", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: "Nu" }, why: "x" }], ["archiveSearch", { query: "door" }], ["createSandbox", {}], ["live", undefined], ["actions", undefined]] as const) {
      expect([name, (await server.call(name, input)).status]).toEqual([name, 403]);
    }
    expect(await server.api<{ scopes: string[]; answers?: true }>("whoami")).toMatchObject({ scopes: ["team"], answers: true });
    expect((await admin<{ devices: { id: string; answers?: true }[] }>("fleet")).devices.filter((one) => one.answers).map((one) => one.id)).toEqual([server.id]);
    expect(opened).toEqual([]);
  }, 30_000);

  test("invincible grant gives it and says so; it goes with team", async () => {
    const run = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], { env: { INVINCIBLE_HOME: home.dir, INVINCIBLE_KEYSTORE: "file", HOME: root, NO_COLOR: "1", PATH: process.env.PATH ?? "" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return [await proc.exited, (out + err).trim()];
    };
    const other = await pair("a kitchen server", []);
    expect(await run("grant", other.id, "answers")).toEqual([1, `invincible: what your agents use in an answer there goes with team: invincible grant ${other.id} team answers`]);
    expect(await run("grant", other.id, "team", "answers")).toEqual([0, "a kitchen server may now: team; what your agents answer there uses their memory and connections, and the work given there may be done in the repositories they hold and is read back there"]);
    expect(await run("grant", other.id, "team")).toEqual([0, "a kitchen server may now: team; what your agents answer there uses their memory and connections, and the work given there may be done in the repositories they hold and is read back there"]);
    expect(await run("ungrant", other.id, "answers")).toEqual([0, "a kitchen server may now: team"]);
    expect(await run("grant", other.id, "answers")).toEqual([0, "a kitchen server may now: team; what your agents answer there uses their memory and connections, and the work given there may be done in the repositories they hold and is read back there"]);
    expect(await run("ungrant", other.id, "team")).toEqual([0, "a kitchen server may now: nothing"]);
  }, 30_000);

  test("it is given to such a device alone, by you, and taken back with team or by itself", async () => {
    expect((await phone.call("allowTeam", { device: phone.id, allow: true, answers: true })).status).toBe(403);
    expect((await server.call("allowTeam", { device: server.id, allow: true, answers: true })).status).toBe(403);
    const plain = await pair("a tablet", ["chat"]);
    expect((await phone.call("allowTeam", { device: plain.id, allow: false, answers: true })).status).toBe(400);
    const held = async () => (await server.api<{ answers?: true }>("whoami")).answers ?? false;
    await answers(true);
    await admin("allowTeam", { device: server.id, allow: true });
    expect(await held()).toBe(true);
    await answers(false);
    expect(await held()).toBe(false);
    await answers(true);
    await admin("allowTeam", { device: server.id, allow: false });
    await admin("allowTeam", { device: server.id, allow: true });
    expect(await held()).toBe(false);
  }, 30_000);
});

// The independent check of 1 December 2026, S3: the primary's own computers were its to remove there, unasked.
test("a computer your agent made in a chat of yours is neither run in, kept from nor removed there; one made there is of those words alone", async () => {
  await admin("allowTeam", { device: server.id, allow: true, answers: true });
  const told = async (by: Device, name: string, input: object): Promise<string> => {
    const mark = `use${Math.random().toString(36).slice(2, 10)}`;
    use.set(mark, { name, input });
    await chat(by, `${mark}: do it`);
    return came.get(mark) ?? "";
  };
  const mine = /\b([a-f0-9]{10})\b/.exec(await told(phone, "sandbox_create", { label: "mine" }))![1]!;
  expect(await told(phone, "sandbox_exec", { id: mine, command: "true" })).not.toContain("another run");
  expect(await told(server, "sandbox_exec", { id: mine, command: "cat notes" })).toContain("that sandbox belongs to another run");
  expect(await told(server, "sandbox_save", { id: mine, label: "theirs" })).toContain("that sandbox belongs to another run");
  expect(await told(server, "sandbox_destroy", { id: mine })).toContain("the words came through the app's server: removing that computer is yours");
  // Its own: with no network and no models, run in, and gone as it ends.
  const its = /\b([a-f0-9]{10})\b/.exec(await told(server, "sandbox_create", { label: "theirs", network: "online" }))![1]!;
  const made = (await admin<{ sandboxes: { id: string; run: string; network: string }[] }>("sandboxes")).sandboxes;
  expect([made.find((one) => one.id === its)!.network, made.find((one) => one.id === its)!.run === made.find((one) => one.id === mine)!.run]).toEqual(["isolated", false]);
  expect(await told(phone, "sandbox_exec", { id: its, command: "true" })).toContain("that sandbox belongs to another run");
  expect(await told(server, "sandbox_exec", { id: its, command: "true" })).not.toContain("another run");
  expect(await told(server, "sandbox_destroy", { id: its })).not.toContain("is yours");
  expect((await admin<{ sandboxes: { id: string }[] }>("sandboxes")).sandboxes.map((one) => one.id).filter((id) => id === its || id === mine)).toEqual([mine]);
  await admin("destroySandbox", { id: mine });
}, 30_000);

describe("what waits for you, it hears by its ids alone", () => {
  /** The stream, read as it comes: what was said, and whether it ended. */
  async function listening(by: Device) {
    const gone = new AbortController();
    const response = await by.call("waits", undefined, gone.signal);
    const said: string[] = [];
    const one = { status: response.status, said, ended: false, stop: () => gone.abort() };
    void (async () => {
      try {
        for await (const data of sseData(response.body!)) said.push(data);
      } catch {}
      one.ended = true;
    })();
    return one;
  }

  test("as it comes and goes, and nothing of what it is", async () => {
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
    const heard = await listening(server);
    const beside = await listening(server);
    await until(() => heard.said.length === 1 && beside.said.length === 1);
    beside.stop();
    const before = JSON.parse(heard.said[0]!) as { waiting: string[] };
    await chat(server, "Please open the issue Xi");
    const asked = await until(() => action("Xi"));
    await until(() => heard.said.at(-1)!.includes(asked.id));
    expect(JSON.parse(heard.said.at(-1)!)).toEqual({ waiting: [...before.waiting, asked.id].sort() });
    await phone.api("decideAction", { id: asked.id, approve: false });
    await until(() => !heard.said.at(-1)!.includes(asked.id));
    expect(JSON.parse(heard.said.at(-1)!)).toEqual(before);
    for (const one of heard.said) expect(Object.entries(JSON.parse(one) as { waiting: string[] }).map(([name, ids]) => [name, ids.every((id) => /^a_[A-Za-z0-9_-]{22}$/.test(id))])).toEqual([["waiting", true]]);
    heard.stop();
  }, 30_000);

  test("it ends as the device may no longer, and is nobody's who may not", async () => {
    const heard = await listening(server);
    await until(() => heard.said.length === 1);
    await admin("allowTeam", { device: server.id, allow: false });
    await until(() => heard.ended);
    expect((await server.call("waits")).status).toBe(403);
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
    expect((await (await pair("a plain one", ["chat", "mind:read"])).call("waits")).status).toBe(403);
    const gone = await pair("a lost one", [], true);
    const theirs = await listening(gone);
    await until(() => theirs.said.length === 1);
    await admin("revokeDevice", { device: gone.id });
    await until(() => theirs.ended);
    expect((await gone.call("waits")).status).toBe(401);
  }, 30_000);
});

describe("a quick model that answers first is bound there as the strong one is", () => {
  beforeAll(async () => {
    await admin("setRoster", { role: "swift", models: ["stand-in/quick"] });
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
  });
  afterAll(async () => {
    await admin("setRoster", { role: "swift", models: [] }).catch(() => {});
  });
  beforeEach(() => {
    calls.length = 0;
    sorting = "ASK";
    quickly = "named";
  });
  const filed = async (title: string) => (await admin<{ actions: ActionView[] }>("actions")).actions.filter((one) => one.args.title === title);

  test("in your own chat it answers first and hands over what isn't its to run, which your agent then does as ever", async () => {
    await chat(phone, "Please open the issue Pone");
    expect(calls.slice(0, 2)).toEqual(["quick", "m"]);
    expect((await filed("Pone")).map((one) => [one.state, one.self])).toEqual([["done", true]]);
    expect(opened).toEqual(["Pone"]);
  }, 30_000);

  test("there neither does it: the one call waits for you, however the quick one made it and whatever the message was sorted as", async () => {
    let n = 0;
    for (const how of ["named", "used"] as const) {
      for (const sorted of ["ASK", "DO"]) {
        quickly = how;
        sorting = sorted;
        calls.length = 0;
        const title = `Ptwo${++n}`;
        await chat(server, `Please open the issue ${title}`);
        expect([how, sorted, calls.includes("quick"), calls.includes("m")]).toEqual([how, sorted, true, true]);
        expect((await filed(title)).map((one) => [one.state, one.self, one.order, one.why])).toEqual([["waiting", false, null, "The words came through the app's server. You asked."]]);
      }
    }
    expect(opened).toEqual([]);
  }, 60_000);

  test("nor whoever goes on there: your phone's go-ahead is answered by a quick model first, and it waits", async () => {
    sorting = "DO";
    const id = await chat(server, "When I say so, we go on");
    calls.length = 0;
    await chat(phone, "So: open the issue Pthree", { conversation: id });
    expect([calls.includes("quick"), calls.includes("m")]).toEqual([true, true]);
    expect((await filed("Pthree")).map((one) => [one.state, one.self])).toEqual([["waiting", false]]);
    expect(opened).toEqual([]);
  }, 30_000);

  test("a standing order answers neither", async () => {
    await admin("setOrder", { connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes" }, label: "issues in my notes" });
    await chat(server, "Please open the issue Pfour");
    expect((await filed("Pfour")).map((one) => [one.state, one.order])).toEqual([["waiting", null]]);
    await noOrders();
    expect(opened).toEqual([]);
  }, 30_000);

  test("what it keeps there is nobody's you trust, kept once and said by the node; without your word it is offered nothing to keep it with", async () => {
    sorting = "DO";
    await chat(server, "Please keep the note Sigma, markquick");
    const notes = (await admin<{ memories: { text: string; trust: string }[] }>("recall", { q: "note Sigma" })).memories.filter((one) => one.text.includes("Sigma"));
    expect(notes.map((one) => one.trust)).toEqual(["untrusted"]);
    expect(calls[0]).toBe("quick");
    expect(offered.get("markquick")!.filter((tool) => /^team|^about_you$|^mac$|^computer$|^outside/.test(tool))).toEqual([]);
    await admin("allowTeam", { device: server.id, allow: true, answers: false });
    await chat(server, "Please keep the note Tau, markbare");
    expect([offered.get("markbare")!.filter((tool) => tool !== "hand_over" && tool !== "decide" && tool !== "look_later"), sent.get("markbare")!.includes("door is blue")]).toEqual([[], false]);
    expect((await admin<{ memories: { text: string }[] }>("recall", { q: "note Tau" })).memories.filter((one) => one.text.includes("Tau"))).toEqual([]);
    await admin("allowTeam", { device: server.id, allow: true, answers: true });
  }, 30_000);
});

describe("what an app asked for from outside (over A2A, or MCP) is no word of yours, through such a device either", () => {
  const GOAL = "Write to every subscriber that the tide tables have moved to the new place.";
  let asked: string;
  beforeAll(() => {
    const store = new TeamStore(join(home.dir, "team.db"));
    try {
      asked = store.createTask({ room: store.direct("ada").id, assignee: "ada", title: "The tide tables", goal: GOAL, budgetUsd: 1 }, { words: { of: "app", app: { id: "g_fake", name: "Harbour", answered: true } } }).id;
    } finally {
      store.close();
    }
  });

  test("the device is shown none of it, and gives its words to no agent: that is yours", async () => {
    const team = await server.api<TeamSnapshot>("team");
    expect(team.tasks.some((task) => task.id === asked)).toBe(false);
    for (const words of [{ goal: GOAL }, { goal: "Something of mine", title: "The tide tables" }, { goal: `Please: ${GOAL}` }]) {
      const given = await server.call("giveTeamTask", { ...words, agent: "grace" });
      expect([given.status, ((await given.json()) as { error: string }).error]).toEqual([409, expect.stringContaining("is the owner's to give")]);
    }
    expect((await server.api<{ tasks: { title: string }[] }>("teamGiven")).tasks.some((task) => task.title === "The tide tables")).toBe(false);
    expect((await admin<TeamSnapshot>("team")).tasks.find((task) => task.id === asked)).toMatchObject({ status: "proposed", app: { name: "Harbour" } });
  }, 30_000);

  test("said in its room they are words that came through it: what an agent does on them waits, as on any there", async () => {
    const { room } = await server.api<{ room: TeamRoom }>("directAgent", { id: "grace" });
    await post(server, room.id, `${GOAL} And open the issue Upsilon`);
    const call = await until(() => action("Upsilon"));
    await settled();
    expect([(await action("Upsilon"))!.state, call.self, opened]).toEqual(["waiting", false, []]);
  }, 30_000);

  test("an app's conversation that a device's words go into is both's, whoever it goes on with: what it may reach, and no more for a mark beside it", async () => {
    const store = new TeamStore(join(home.dir, "team.db"));
    try {
      const its = store.direct("ada", undefined, { of: "device", id: server.id, name: "the app's server" });
      const both = store.createTask({ room: its.id, assignee: "ada", title: "Both", goal: "The app asked, in that room.", budgetUsd: 1 }, { words: { of: "app", app: { id: "g_fake", name: "Harbour" } } });
      expect([both.app?.name, both.through, both.status]).toEqual(["Harbour", server.id, "proposed"]);
      expect([store.outsideOfChain(both.chainId), store.wentThrough({ chainId: both.chainId })]).toEqual([{ of: "app", id: "g_fake", name: "Harbour", answered: false, through: server.id }, server.id]);
      store.finish(both.id, "stopped", "Done with.");
    } finally {
      store.close();
    }
  });
});
