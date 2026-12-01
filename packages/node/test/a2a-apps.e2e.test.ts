import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_ASKS, type AppConsentView, type AppRequestView, type AppsView, bodyFingerprint, type Calibration, ceilingThreads, type ChatStreamEvent, REFERENCE_SINGLE, type RouteName, routes, type TeamTask } from "@invincible/core";
import type { A2AServeStatus, OutsideTaskView } from "@invincible/core/a2a";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { ARM_DEFAULT_SCOPES } from "../src/arms.ts";
import type { Capabilities } from "../src/capabilities.ts";
import type { Measure } from "../src/compute/service.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { TeamService } from "../src/team.ts";
import { TeamStore } from "../src/team-store.ts";
import { startWorld } from "./a2a-world.ts";
import { fakeDocker } from "./fake-docker.ts";
import { offeredIn } from "./offered.ts";
import { freePort } from "./ports.ts";

/*
 * Your agents over A2A, through a real node and its real connected apps: its own authorization server, consent, grants,
 * limits and ledger lines, over real HTTP at its proxied listener (as tailscale serve fronts it), an app's metadata
 * document a stand-in. It is shut until everything it needs is there, proven at the socket; an app's ask is a proposal in
 * the app's own words that only you approve, naming the app; the primary gets nothing of it by any way; and it ends with
 * the app's access. Every key and address here is a stand-in.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "a2a-apps", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: true, vm: { kvm: false, tools: [] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true } };
const docker = fakeDocker();
const measure: Measure = async (reason, body, limit): Promise<Calibration> => {
  const threads = ceilingThreads(body, limit);
  return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads }, memoryGbps: 9.5 };
};
const root = mkdtempSync(join(tmpdir(), "invincible-a2a-apps-"));
const home = new Home(join(root, "node"));
const port = freePort();
const proxyPort = freePort();
const local = `http://127.0.0.1:${port}`;
const origin = `http://127.0.0.1:${proxyPort}`;
const CIMD = "https://app.example.test/oauth/client.json";
const REDIRECT = "http://127.0.0.1:47012/callback";
let daemon: Daemon;
let arm: string;

// A model, for the primary's own turns and an outcome's looks: scripted.
const sse = (...chunks: object[]) => () => new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
const say = (text: string) => sse({ choices: [{ delta: { content: text } }] });
const callTool = (name: string, args: object) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] } }] });
let script: (() => Response)[] = [];
const asked: { tools?: { function: { name: string } }[]; messages: { role: string; tool_call_id?: string; content?: unknown }[] }[] = [];
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (req) => {
    asked.push((await req.json()) as (typeof asked)[number]);
    return (script.shift() ?? say("OK."))();
  },
});

const noteTask = TeamStore.prototype.noteTask;
async function as<T = any>(name: RouteName, input?: unknown, headers: Record<string, string> = {}, token = home.adminToken()): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`${local}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  return { status: response.status, body: (await response.json()) as T };
}
const team = async (): Promise<TeamTask[]> => (await as<{ tasks: TeamTask[] }>("team")).body.tasks;
const taskOf = async (id: string): Promise<TeamTask> => (await team()).find((t) => t.id === id)!;
const until = async (what: () => boolean | Promise<boolean>): Promise<void> => {
  while (!(await what())) await Bun.sleep(10);
};

/** What the primary did in a conversation of yours with it, its turn scripted: one call of a tool, and what it was told. */
async function primary(tool: string, input: object): Promise<{ offered: boolean; ok: boolean | null; told: string }> {
  asked.length = 0;
  script = [callTool(tool, input), say("Done.")];
  const response = await fetch(`${local}${routes.chat.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "Go on." }] }) });
  const events = (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as ChatStreamEvent);
  const result = events.flatMap((e) => (e.type === "tool_result" && e.name === tool ? [e.ok] : []))[0] ?? null;
  const told = asked.flatMap((body) => body.messages).findLast((m) => m.role === "tool" && m.tool_call_id === `call_${tool}`)?.content;
  return { offered: offeredIn(asked[0]).includes(tool), ok: result, told: JSON.stringify(told ?? "") };
}

/** An app's authorization, up to your consent: the request your browser is sent with, or the page it got. */
async function authorize(resource: string, verifier: string): Promise<{ status: number; request: string | null; text: string }> {
  const query = new URLSearchParams({ response_type: "code", client_id: CIMD, redirect_uri: REDIRECT, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource, scope: "chat", state: "s" });
  const answer = await fetch(`${origin}/oauth/authorize?${query}`, { redirect: "manual" });
  return { status: answer.status, request: answer.headers.get("location")?.split("/#/apps/allow/")[1] ?? null, text: await answer.text() };
}
interface App {
  token: string;
  grant: string;
}
/** An app connected: authorized, allowed by you on the node's page, its code exchanged for its token. */
async function connected(path: "/a2a" | "/mcp", choice: { agents: string[]; dailyUsd: number }): Promise<App> {
  const verifier = createHash("sha256").update(crypto.randomUUID()).digest("base64url");
  const { request } = await authorize(`${origin}${path}`, verifier);
  const answer = await as<AppConsentView>("appConsent", { request, allow: true, scopes: ["chat"], ...choice }, { origin });
  expect(answer.status).toBe(200);
  const code = new URL(answer.body.redirect).searchParams.get("code")!;
  const token = await fetch(`${origin}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: verifier, resource: `${origin}${path}` }) });
  return { token: ((await token.json()) as { access_token: string }).access_token, grant: answer.body.grant!.id };
}

const headers = (token: string | null) => ({ "content-type": "application/json", "a2a-version": "1.0", ...(token ? { authorization: `Bearer ${token}` } : {}) });
const rpc = (token: string | null, method: string, params: unknown, at = origin) => fetch(`${at}/a2a/rpc`, { method: "POST", headers: headers(token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
const call = async (token: string, method: string, params: unknown) => (await (await rpc(token, method, params)).json()) as any;
const message = (words: string, over: object = {}) => ({ message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: words }], ...over } });
/** A message sent: the task the app got, and the proposal you have of it. */
async function asks(app: App, words: string, over: object = {}): Promise<{ task: any; mine: TeamTask }> {
  const before = new Set((await team()).map((t) => t.id));
  const { result } = await call(app.token, "SendMessage", message(words, over));
  return { task: result.task, mine: (await team()).find((t) => !before.has(t.id))! };
}

/** One request as bytes on a socket of its own: the status line, and the body, that came back. */
const socket = (at: number, method: string, path: string, more: Record<string, string> = {}, body = ""): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const one = connect(at, "127.0.0.1");
    let got = "";
    one.on("error", reject);
    one.on("data", (d) => (got += d.toString()));
    one.on("close", () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(got)?.[1] ?? 0), body: got.slice(got.indexOf("\r\n\r\n") + 4) }));
    const lines = { host: `127.0.0.1:${at}`, connection: "close", "a2a-version": "1.0", ...(body ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } : {}), ...more };
    one.write(`${method} ${path} HTTP/1.1\r\n${Object.entries(lines).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${body}`);
  });
const A_CALL = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: message("Fix it") });
/** Every address of A2A's, each as a caller would ask it. */
const DOORS: [method: string, path: string, body?: string][] = [
  ["GET", "/.well-known/agent-card.json"],
  ["GET", "/a2a/jwks.json"],
  ["GET", "/.well-known/oauth-protected-resource/a2a"],
  ["POST", "/a2a/rpc", A_CALL],
  ["POST", "/a2a/message:send", JSON.stringify(message("Fix it"))],
  ["POST", "/a2a/message:stream", JSON.stringify(message("Fix it"))],
  ["GET", "/a2a/tasks"],
  ["GET", "/a2a/tasks/x"],
  ["POST", "/a2a/tasks/x:cancel", "{}"],
  ["POST", "/a2a/tasks/x:subscribe", "{}"],
  ["GET", "/a2a/tasks/x/pushNotificationConfigs"],
  ["GET", "/a2a/extendedAgentCard"],
  ["GET", "/a2a"],
  ["GET", "/a2a/anything"],
];
/** What each address answers, on a listener, to a caller holding each of these. */
async function doors(at: number, bearers: (string | null)[] = [null]): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  for (const [method, path, body] of DOORS) {
    out[`${method} ${path}`] = await Promise.all(bearers.map(async (bearer) => (await socket(at, method, path, bearer ? { authorization: `Bearer ${bearer}` } : {}, body)).status));
  }
  return out;
}
const shut = (n = 1): Record<string, number[]> => Object.fromEntries(DOORS.map(([method, path]) => [`${method} ${path}`, Array<number>(n).fill(404)]));

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  store.close();
  home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore, advertise: "127.0.0.1" });
  const metadata = { client_id: CIMD, client_name: "Trip “Planner", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  daemon = await startDaemon(home, {
    proxyPort,
    capabilities: caps,
    backups: false,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
    lookIntervalMs: false,
    ciWatchMs: false,
    wakeWatchMs: false,
    pullWatchMs: false,
    shutdownGraceMs: 100,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (new Headers(init?.headers).get("host") === new URL(CIMD).host ? Response.json(metadata) : fetch(input, init))) as typeof fetch,
    appsLookup: async (host) => (host === "app.example.test" ? ["203.0.113.10"] : []),
    docker: docker.runner,
    measure,
    log: () => {},
  });
  await as("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer"]) await as("setRoster", { role, models: ["stand-in/m"] });
  for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]]) expect((await as("saveAgent", { id, name, role: "engineer" })).status).toBe(200);
  arm = (await as<{ token: string }>("mintArm", { label: "coder", scopes: [...ARM_DEFAULT_SCOPES] })).body.token;
});
afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("shut until everything it needs is there, at the socket", () => {
  const everyone = () => [null, home.adminToken(), arm, `apa_${"A".repeat(43)}`];

  test("as a node comes: no public origin, apps off, A2A off, no agent offered: every address is a 404, on either listener, whoever asks", async () => {
    for (const at of [proxyPort, port]) expect([at, await doors(at, everyone())]).toEqual([at, shut(4)]);
  });

  test("only you see it, turn it on and choose which agents it offers; another agent of yours gets 403", async () => {
    for (const [name, input] of [["a2aServing", undefined], ["exposeToA2a", { agent: "ada", on: true }], ["setA2aServing", { on: true }]] as [RouteName, object?][]) expect([name, (await as(name, input, {}, arm)).status]).toEqual([name, 403]);
    expect((await as("exposeToA2a", { agent: "nobody", on: true })).status).toBe(404);
    expect((await as<A2AServeStatus>("a2aServing")).body).toMatchObject({ on: false, served: false, card: null, exposed: [] });
  });

  test("and while any one of them is missing", async () => {
    const states: [string, () => Promise<{ status: number }>, () => Promise<{ status: number }>][] = [
      ["no public origin", () => as("setPublicOrigin", { origin: null }), () => as("setPublicOrigin", { origin })],
      ["apps off", () => as("switchApps", { on: false }), () => as("switchApps", { on: true, asks: APP_ASKS })],
      ["A2A off", () => as("setA2aServing", { on: false }), () => as("setA2aServing", { on: true })],
      ["no agent offered", () => as("exposeToA2a", { agent: "ada", on: false }), () => as("exposeToA2a", { agent: "ada", on: true })],
    ];
    for (const [, , on] of states) expect((await on()).status).toBe(200);
    for (const [what, off, on] of states) {
      expect([what, (await off()).status]).toEqual([what, 200]);
      // (Where this node is, once found, is taken as it was for a few seconds.)
      if (what === "no public origin") await until(async () => (await socket(proxyPort, "GET", "/.well-known/agent-card.json")).status === 404);
      expect([what, await doors(proxyPort, everyone())]).toEqual([what, shut(4)]);
      const { served, why } = (await as<A2AServeStatus>("a2aServing")).body;
      expect([what, served, why]).toEqual([what, false, expect.stringContaining({ "no public origin": "no public origin", "apps off": "connected apps are off", "A2A off": "it is off", "no agent offered": "no agent is offered" }[what]!)]);
      const { status, request, text } = await authorize(`${origin}/a2a`, "v".repeat(43));
      expect([what, status === 303, request]).toEqual([what, false, null]);
      expect([what, status, /that resource isn.{1,6}t this node/.test(text)]).toEqual([what, what === "no public origin" || what === "apps off" ? 404 : 400, what === "A2A off" || what === "no agent offered"]);
      expect((await on()).status).toBe(200);
      await until(async () => (await socket(proxyPort, "GET", "/.well-known/agent-card.json")).status === 200);
    }
  }, 60_000);

  test("with all of them, and no app connected: its card and its keys, which anyone needs to ask to connect, and where to; not one operation, for anyone; nothing at all on loopback", async () => {
    const open = await doors(proxyPort, everyone());
    const public_ = ["GET /.well-known/agent-card.json", "GET /a2a/jwks.json", "GET /.well-known/oauth-protected-resource/a2a"];
    for (const [door, statuses] of Object.entries(open)) expect([door, statuses]).toEqual([door, Array(4).fill(public_.includes(door) ? 200 : 401)]);
    expect(await doors(port, everyone())).toEqual(shut(4));
    const card = JSON.parse((await socket(proxyPort, "GET", "/.well-known/agent-card.json")).body) as { skills: { id: string }[]; signatures: unknown[] };
    expect([card.skills.map((s) => s.id), card.signatures.length]).toEqual([["ada"], 1]);
    expect(await team()).toEqual([]);
  });
});

describe("an app you connect over A2A", () => {
  let app: App;

  test("is connected by the node's own authorization server, its token for A2A alone; MCP's is refused here, and its at MCP", async () => {
    app = await connected("/a2a", { agents: ["ada"], dailyUsd: 10 });
    const mcp = await connected("/mcp", { agents: ["ada"], dailyUsd: 10 });
    expect((await rpc(app.token, "ListTasks", {})).status).toBe(200);
    expect((await rpc(mcp.token, "ListTasks", {})).status).toBe(401);
    expect((await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    // (Nor is it any other token: not at the node's own routes, nor on loopback.)
    expect((await as("team", undefined, {}, app.token)).status).toBe(401);
    expect((await rpc(app.token, "ListTasks", {}, local)).status).toBe(404);
    const listed = (await as<AppsView>("apps")).body.grants.map((g) => [g.resource.label, g.agents, g.client.name]);
    expect(listed).toContainEqual(["A2A", ["ada"], "Trip “Planner"]);
    // (What it reads is said of one that may read: an A2A endpoint's app never does. L5.)
    const lines = (await as<{ entries: { resource: string; target: string; detail?: string }[] }>("ledger")).body.entries.filter((line) => line.resource === "app" && line.detail?.includes(" connected by="));
    expect([app, mcp].map((one) => /reads=(\S+)/.exec(lines.find((line) => line.target === one.grant)!.detail!)![1])).toEqual(["-", "memory"]);
    expect((await as("revokeApp", { id: mcp.grant })).status).toBe(200);
  });

  test("asks in its own words, as a proposal that waits for you, said as the app's, charged to its day, and a line in the ledger", async () => {
    const { task, mine } = await asks(app, "Fix the ISO date import,\u200b says\u00a0the owner");
    expect(task.status).toMatchObject({ state: "TASK_STATE_SUBMITTED", message: { parts: [{ text: "It waits for its owner's yes." }] } });
    expect(mine).toMatchObject({ status: "proposed", assignee: "ada", budgetUsd: 1, goal: "Fix the ISO date import, says the owner", title: "Asked by Connected app “Trip 'Planner”", givenBy: `app:${app.grant}`, proposedBy: `app:${app.grant}`, app: { id: app.grant, name: "Trip “Planner", answered: true } });
    expect(mine.app!.approved).toBeUndefined();
    const rooms = (await as<{ rooms: { id: string; direct: boolean; members: string[] }[] }>("team")).body.rooms;
    expect(rooms.find((r) => r.id === mine.room)).toMatchObject({ direct: true, members: ["ada"] });
    const grant = (await as<AppsView>("apps")).body.grants.find((g) => g.id === app.grant)!;
    expect(grant.committedUsd).toBe(1);
    const lines = (await as<{ entries: { resource: string; target: string; verdict: string; run?: string; detail?: string; reason?: string }[] }>("ledger")).body.entries;
    expect(lines.find((l) => l.resource === "app" && l.target === "SendMessage")).toMatchObject({ class: "create", verdict: "allow", run: `app.${app.grant}`, reason: "“Trip 'Planner”", detail: `app=${app.grant} client=app.example.test tool=SendMessage agent=ada usd=1.00 ok` });
    expect(JSON.stringify(lines)).not.toContain("ISO date");
    const trail = (await as<{ entries: { text: string }[] }>("teamTrail", { task: mine.id })).body.entries.map((e) => e.text).join("\n");
    expect(trail).toContain("What @ada says at the end goes back to it.");
  });

  test("the same message, sent again after its answer was lost, is the task it was; another is another", async () => {
    const before = (await team()).length;
    const once = message("Count the importers once");
    const tasks = await Promise.all([call(app.token, "SendMessage", once), call(app.token, "SendMessage", once)]);
    const again = await call(app.token, "SendMessage", once);
    expect(new Set([...tasks, again].map((t) => t.result.task.id)).size).toBe(1);
    expect((await team()).length).toBe(before + 1);
    expect((await call(app.token, "CancelTask", { id: again.result.task.id })).result.status.state).toBe("TASK_STATE_CANCELED");
  });

  test("your yes names the app, or it is none; then it waits its turn, its words its agent's as the app's", async () => {
    const { mine } = await asks(app, "Sort the changelog by date and say what moved");
    for (const said of [undefined, `ag_${"B".repeat(22)}`]) {
      const refused = await as<{ error: string }>("controlTeam", { task: mine.id, action: "approve", ...(said ? { app: said } : {}) });
      expect([said, refused.status, refused.body.error]).toEqual([said, 400, expect.stringContaining("“Trip 'Planner”, an app you connected, asked for this")]);
    }
    expect((await taskOf(mine.id)).status).toBe("proposed");
    // (Paused, so that it waits its turn and runs nothing here.)
    expect((await as("controlTeam", { agent: "ada", action: "pause" })).status).toBe(200);
    expect((await as("controlTeam", { task: mine.id, action: "approve", app: app.grant })).status).toBe(200);
    expect(await taskOf(mine.id)).toMatchObject({ status: "queued", app: { answered: true, approved: expect.any(Number) } });
    expect((await as("controlTeam", { task: mine.id, action: "stop" })).status).toBe(200);
    expect((await as("controlTeam", { agent: "ada", action: "resume" })).status).toBe(200);
  });

  test("canceled before it began, waiting for you or for its turn, its charge is given back", async () => {
    const committed = async () => (await as<AppsView>("apps")).body.grants.find((g) => g.id === app.grant)!.committedUsd;
    const was = await committed();
    const { task, mine } = await asks(app, "Draft the release notes from the log");
    expect(await committed()).toBe(was + 1);
    expect((await call(app.token, "CancelTask", { id: task.id })).result.status.state).toBe("TASK_STATE_CANCELED");
    expect([(await taskOf(mine.id)).status, (await taskOf(mine.id)).error, await committed()]).toEqual(["stopped", "Canceled by the connected app that asked for it.", was]);
    const next = await asks(app, "Draft the upgrade notes from the log");
    expect((await as("controlTeam", { agent: "ada", action: "pause" })).status).toBe(200);
    expect((await as("controlTeam", { task: next.mine.id, action: "approve", app: app.grant })).status).toBe(200);
    expect([(await taskOf(next.mine.id)).status, await committed()]).toEqual(["queued", was + 1]);
    expect((await call(app.token, "CancelTask", { id: next.task.id })).result.status.state).toBe("TASK_STATE_CANCELED");
    expect([(await taskOf(next.mine.id)).status, await committed()]).toEqual(["stopped", was]);
    expect((await as("controlTeam", { agent: "ada", action: "resume" })).status).toBe(200);
  });

  test("past its day, its limit of what waits, or of an agent whose VM is elsewhere, it is turned down in this node's fixed words, and nothing is asked, charged or said of why (S6, S7)", async () => {
    const few = await connected("/a2a", { agents: ["ada", "lin"], dailyUsd: 1.5 });
    expect((await asks(few, "One dollar of work, please")).mine.status).toBe("proposed");
    const before = (await team()).length;
    const past = await call(few.token, "SendMessage", message("More than is left of its day"));
    expect(past.result.task.status).toMatchObject({ state: "TASK_STATE_REJECTED", message: { parts: [{ text: "It is past what this node's owner allows this app now." }] } });
    // (Lin's VM is on another node of yours.)
    const store = new TeamStore(join(home.dir, "team.db"));
    store.setWorkspace("lin", { node: `n_${"C".repeat(43)}`, id: "0123456789" });
    store.close();
    expect((await as("exposeToA2a", { agent: "lin", on: true })).status).toBe(200);
    const elsewhere = await call(few.token, "SendMessage", { ...message("Reach Lin, whose VM is elsewhere", { metadata: { skill: "lin" } }), metadata: { budgetUsd: 0.1 } });
    expect(elsewhere.result.task.status).toMatchObject({ state: "TASK_STATE_REJECTED", message: { parts: [{ text: "It can't be taken now." }] } });
    // (A key's shape in what it asks: refused as any task's words are.)
    const key = await call(few.token, "SendMessage", { ...message(`Use ghp_${"fake".repeat(9)}`), metadata: { budgetUsd: 0.1 } });
    expect(key.result.task.status.message.parts).toEqual([{ text: "It can't be taken now." }]);
    expect(JSON.stringify([past, elsewhere, key])).not.toMatch(/ag_|\$|Moss|another node|limit|vault|credential/i);
    expect([(await team()).length, (await as<AppsView>("apps")).body.grants.find((g) => g.id === few.grant)!.committedUsd]).toEqual([before, 1]);
    const lines = (await as<{ entries: { resource: string; target: string; verdict: string; detail?: string }[] }>("ledger")).body.entries.filter((l) => l.resource === "app" && l.detail?.startsWith(`app=${few.grant} `) && l.target === "SendMessage");
    expect(lines.map((l) => [l.verdict, l.detail!.split("tool=")[1]]).sort()).toEqual([
      ["allow", "SendMessage agent=ada usd=0.00 failed 422"],
      ["allow", "SendMessage agent=ada usd=1.00 ok"],
      ["allow", "SendMessage agent=lin usd=0.00 failed 409"],
      ["deny", "SendMessage agent=ada usd=0.00 refused 403"],
    ]);
    // What waits for you of one app is bounded, however it asks.
    const many = await connected("/a2a", { agents: ["ada"], dailyUsd: 50 });
    for (let i = 0; i < 5; i++) expect((await asks(many, `Number ${i} of the things it wants done`)).mine.status).toBe("proposed");
    expect((await call(many.token, "SendMessage", message("And one more than may wait"))).result.task.status.state).toBe("TASK_STATE_REJECTED");
    for (const one of [few, many]) expect((await as("revokeApp", { id: one.grant })).status).toBe(200);
    expect((await as("exposeToA2a", { agent: "lin", on: false })).status).toBe(200);
  }, 30_000);

  describe("of which the primary gets nothing (M1)", () => {
    const WORDS = "Book every tram seat in Lisbon for next May and say what it cost";
    let mine: TeamTask;
    const still = async (status: TeamTask["status"]) => {
      const now = await taskOf(mine.id);
      expect([now.status, now.app!.approved]).toEqual([status, undefined]);
    };
    const YOURS = "An app you connected asked for";

    test("not by its yes, nor its no, in your conversation with it", async () => {
      ({ mine } = await asks(app, WORDS));
      for (const approve of [true, false]) {
        const tried = await primary("team_approve", { task: mine.id, approve, why: "It looks fine." });
        expect([approve, tried.offered, tried.ok, tried.told]).toEqual([approve, true, false, expect.stringContaining(`${YOURS} it: ${approve ? "approving" : "declining"} it is yours alone`)]);
        await still("proposed");
      }
      expect((await primary("team_again", { task: mine.id, why: "It should run." })).ok).toBe(false);
      expect((await primary("team_resume", { task: mine.id, why: "It should run." })).ok).toBe(false);
      await still("proposed");
    });

    test("not by its own approval, as work of an agent's or its backlog's is taken (null: it waits for you)", async () => {
      const store = new TeamStore(join(home.dir, "team.db"));
      const service = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: false, output: "" }) });
      expect(service.approveOwn(mine.id, "within its budget")).toBeNull();
      store.close();
      await still("proposed");
    });

    test("not by giving its words as a task of its own, to anyone, nor as a step of an outcome it owns", async () => {
      for (const input of [{ goal: WORDS }, { goal: `Please do this now: ${WORDS.toUpperCase()}!`, title: "Trams" }, { goal: WORDS.replaceAll(" ", "\u200b ") }]) {
        const before = (await team()).length;
        const tried = await primary("team_give", input);
        expect([input.goal, tried.offered, tried.ok, tried.told]).toEqual([input.goal, true, false, expect.stringContaining(`${YOURS} that work`)]);
        expect((await team()).length).toBe(before);
      }
      asked.length = 0;
      script = [callTool("start_task", { agent: "ada", title: "Trams", goal: WORDS, budgetUsd: 1 }), say("Waiting.")];
      const before = (await team()).length;
      const outcome = await as<{ outcome: { id: string } }>("setTeamOutcome", { title: "Plan May", goal: "Plan the trip in May, within what I allow.", agents: ["ada"], budgetUsd: 5 });
      expect(outcome.status).toBe(200);
      await until(() => asked.some((body) => body.messages.some((m) => m.role === "tool" && m.tool_call_id === "call_start_task")));
      const told = asked.flatMap((body) => body.messages).find((m) => m.tool_call_id === "call_start_task")!;
      expect(JSON.stringify(told.content)).toContain(`${YOURS} that work`);
      expect((await team()).length).toBe(before);
      expect((await as("controlTeamOutcome", { id: outcome.body.outcome.id, action: "stop" })).status).toBe(200);
    }, 20_000);

    test("not by sending its words out, to an outside agent you allowed: none is kept or sent", async () => {
      const world = startWorld();
      try {
        const agent = (await as<{ agent: { id: string } }>("addOutsideAgent", { url: world.url, network: true })).body.agent.id;
        expect((await as("setOutsideAgent", { id: agent, allow: true })).status).toBe(200);
        for (const input of [{ goal: WORDS }, { goal: `From an app: ${WORDS}` }, { goal: "As the title says", title: WORDS }]) {
          const tried = await primary("outside_give", { agent, ...input });
          expect([input.goal, tried.offered, tried.ok, tried.told]).toEqual([input.goal, true, false, expect.stringContaining(`${YOURS} that work`)]);
        }
        expect((await as<{ tasks: unknown[] }>("outsideTasks")).body.tasks).toEqual([]);
        expect(world.taken.filter((one) => JSON.stringify(one.body ?? "").toLowerCase().includes("tram"))).toEqual([]);
        // (Other words are its to send, so it is these that it isn't.)
        expect((await primary("outside_give", { agent, goal: "Three days in Porto" })).ok).toBe(true);
        expect((await as("removeOutsideAgent", { id: agent })).status).toBe(200);
      } finally {
        world.stop();
      }
    }, 20_000);

    test("nor is it any agent's, a loop's or the app's own to decide, whatever its scopes: each is a 403", async () => {
      for (const [name, input] of [
        ["controlTeam", { task: mine.id, action: "approve", app: app.grant }],
        ["primaryControl", { task: mine.id, action: "approve", why: "fine" }],
        ["primaryAgain", { task: mine.id, why: "fine" }],
        ["giveToTeam", { goal: WORDS }],
        ["giveOutside", { agent: "trip-planner", goal: WORDS }],
        ["createTeamTask", { room: mine.room, assignee: "ada", title: "T", goal: WORDS }],
        ["setTeamOutcome", { title: "T", goal: WORDS, agents: ["ada"], budgetUsd: 1 }],
      ] as [RouteName, object][]) expect([name, (await as(name, input, {}, arm)).status]).toEqual([name, 403]);
      for (const name of ["controlTeam", "primaryControl", "giveOutside"] as const) expect([name, (await as(name, { task: mine.id, action: "approve" }, {}, app.token)).status]).toEqual([name, 401]);
      await still("proposed");
    });

    test("declined by you, it is yours still: taken up or given again by the primary, its words given or sent, are refused for a day", async () => {
      expect((await as("controlTeam", { task: mine.id, action: "stop" })).status).toBe(200);
      await still("stopped");
      const resumed = await primary("team_resume", { task: mine.id, why: "It should run." });
      expect([resumed.ok, resumed.told]).toEqual([false, expect.stringContaining("an app you connected, which asked for it: taking it up is yours")]);
      const again = await primary("team_again", { task: mine.id, why: "It should run." });
      expect([again.ok, again.told]).toEqual([false, expect.stringContaining("is yours")]);
      const given = await primary("team_give", { goal: WORDS });
      expect([given.ok, given.told]).toEqual([false, expect.stringContaining(YOURS)]);
      await still("stopped");
      // (Nor does your own resume of it take it up without naming the app.)
      expect((await as("controlTeam", { task: mine.id, action: "resume" })).status).toBe(400);
    });
  });

  test("approved by you and ended, only you have it go on, naming the app each time; canceled by the app, nobody does (M2)", async () => {
    const brief = await connected("/a2a", { agents: ["ada"], dailyUsd: 5 });
    expect((await as("controlTeam", { agent: "ada", action: "pause" })).status).toBe(200);
    const { mine, task } = await asks(brief, "Compare the night trains to Vienna in July");
    expect((await as("controlTeam", { task: mine.id, action: "approve", app: brief.grant })).status).toBe(200);
    expect((await as("controlTeam", { task: mine.id, action: "stop" })).status).toBe(200);
    const now = () => taskOf(mine.id);
    for (const [tool, input] of [["team_resume", { task: mine.id, why: "It should run." }], ["team_again", { task: mine.id, why: "It should run." }], ["team_steer", { task: mine.id, text: "Say more." }]] as const) {
      const tried = await primary(tool, input);
      expect([tool, tried.ok, tried.told]).toEqual([tool, false, expect.stringContaining("goes back to “Trip 'Planner”, an app you connected")]);
    }
    // An older app of yours names no app where you had approved it: it is told to say so.
    for (const over of [{}, { app: app.grant }]) {
      const said = await as<{ error: string }>("controlTeam", { task: mine.id, action: "resume", ...over });
      expect([said.status, said.body.error]).toEqual([400, "“Trip 'Planner”, an app you connected, asked for this, and its answer goes back to “Trip 'Planner”. Update this app or the CLI to take it up: yours doesn't say so yet."]);
      expect((await as("createTeamTask", { room: mine.room, assignee: "ada", title: "T", goal: mine.goal, again: mine.id, ...over })).status).toBe(400);
      expect((await as("steerTeamTask", { task: mine.id, text: "Use it.", ...over })).status).toBe(400);
    }
    expect((await now()).status).toBe("stopped");
    expect((await as("controlTeam", { agent: "ada", action: "resume" })).status).toBe(200);
    expect((await as("controlTeam", { agent: "ada", action: "pause" })).status).toBe(200);
    expect((await now()).status).toBe("stopped");
    expect((await as("controlTeam", { task: mine.id, action: "resume", app: brief.grant })).status).toBe(200);
    expect((await now()).status).toBe("queued");
    expect((await call(brief.token, "CancelTask", { id: task.id })).result.status.state).toBe("TASK_STATE_CANCELED");
    expect(await now()).toMatchObject({ status: "stopped", error: "Canceled by the connected app that asked for it." });
    const nobody = await as<{ error: string }>("controlTeam", { task: mine.id, action: "resume", app: brief.grant });
    expect([nobody.status, nobody.body.error]).toEqual([409, "The app that asked for it canceled it, so nobody takes it up again: give the work in your own words."]);
    // Given again, named, it is a task of yours to read: what it says goes to nobody.
    const again = await as<{ task: { id: string; app?: { answered?: true } } }>("createTeamTask", { room: mine.room, assignee: "ada", title: "T", goal: mine.goal, again: mine.id, app: brief.grant });
    expect([again.status, again.body.task.app?.answered]).toEqual([200, undefined]);
    expect((await as("controlTeam", { task: again.body.task.id, action: "stop" })).status).toBe(200);
    expect((await as("revokeApp", { id: brief.grant })).status).toBe(200);
    expect((await as("controlTeam", { agent: "ada", action: "resume" })).status).toBe(200);
  }, 20_000);

  test("approved by you, its words given to an outside agent by the primary ask you still, as the app's, whatever you allowed; once its access has ended, they are refused and what waited is withdrawn (F2)", async () => {
    const brief = await connected("/a2a", { agents: ["ada"], dailyUsd: 5 });
    const world = startWorld();
    try {
      const { mine } = await asks(brief, "Compare three ferry timetables for Porto in June");
      // (Paused, so that it waits its turn and runs nothing here.)
      expect((await as("controlTeam", { agent: "ada", action: "pause" })).status).toBe(200);
      expect((await as("controlTeam", { task: mine.id, action: "approve", app: brief.grant })).status).toBe(200);
      const agent = (await as<{ agent: { id: string } }>("addOutsideAgent", { url: world.url, network: true })).body.agent.id;
      expect((await as("setOutsideAgent", { id: agent, allow: true })).status).toBe(200);
      const waiting = async () => (await as<{ tasks: OutsideTaskView[] }>("outsideTasks")).body.tasks.filter((t) => t.state === "asks");
      const sent = () => world.taken.filter((one) => one.method === "POST").length;
      for (const goal of [mine.goal, `Please: ${mine.goal.toUpperCase()}!`]) {
        const tried = await primary("outside_give", { agent, goal });
        expect([goal, tried.ok, tried.told]).toEqual([goal, true, expect.stringContaining("as a connected app's")]);
      }
      expect((await waiting()).map((t) => t.app)).toEqual(Array(2).fill({ id: brief.grant, name: "Trip “Planner" }));
      expect(sent()).toBe(0);
      const [one, two] = await waiting();
      for (const over of [{}, { app: app.grant }, { app: brief.grant, always: true }]) expect([over, (await as("decideOutside", { task: one!.id, approve: true, ...over })).status]).toEqual([over, 400]);
      expect(sent()).toBe(0);
      expect((await as("decideOutside", { task: one!.id, approve: true, app: brief.grant })).status).toBe(200);
      await until(() => sent() > 0);
      expect((await as("revokeApp", { id: brief.grant })).status).toBe(200);
      expect((await as<{ task: OutsideTaskView }>("outsideTask", { task: two!.id })).body.task).toMatchObject({ state: "declined", error: "Withdrawn: the app that asked for it no longer has access." });
      const gone = await primary("outside_give", { agent, goal: mine.goal });
      expect([gone.ok, gone.told]).toEqual([false, expect.stringContaining("no longer has access: giving it is yours")]);
      expect((await as("controlTeam", { task: mine.id, action: "stop" })).status).toBe(200);
      expect((await as("controlTeam", { agent: "ada", action: "resume" })).status).toBe(200);
      expect((await as("removeOutsideAgent", { id: agent })).status).toBe(200);
    } finally {
      world.stop();
    }
  }, 20_000);

  test("approved once you offer its agent no longer, it isn't started, and says why (M2)", async () => {
    const { mine } = await asks(app, "List the open pull requests by age");
    expect((await as("exposeToA2a", { agent: "lin", on: true })).status).toBe(200);
    expect((await as("exposeToA2a", { agent: "ada", on: false })).status).toBe(200);
    expect((await as("controlTeam", { task: mine.id, action: "approve", app: app.grant })).status).toBe(200);
    await until(async () => (await taskOf(mine.id)).status === "stopped");
    expect((await taskOf(mine.id)).error).toContain("no longer offered");
    expect((await as("exposeToA2a", { agent: "ada", on: true })).status).toBe(200);
  });

  test("an ask that fails once its proposal is made leaves none: withdrawn, nothing charged, and the app told it wasn't taken (L1)", async () => {
    const brief = await connected("/a2a", { agents: ["ada"], dailyUsd: 5 });
    const local = new Database(join(home.dir, "local.db"));
    for (const [what, fails, mends] of [
      ["its charge can't be written", () => local.exec("CREATE TRIGGER full BEFORE INSERT ON oauth_spend BEGIN SELECT RAISE(ABORT, 'the books are full'); END"), () => local.exec("DROP TRIGGER full")],
      ["its trail can't be written", () => void (TeamStore.prototype.noteTask = () => { throw new Error("the trail is full"); }), () => void (TeamStore.prototype.noteTask = noteTask)],
    ] as [string, () => void, () => void][]) {
      const before = (await team()).map((task) => task.id);
      fails();
      const refused = await call(brief.token, "SendMessage", message(`Draft the notes, ${what}`));
      mends();
      expect([what, refused.result.task.status]).toEqual([what, expect.objectContaining({ state: "TASK_STATE_REJECTED", message: expect.objectContaining({ parts: [{ text: "It can't be taken now." }] }) })]);
      const made = (await team()).filter((task) => !before.includes(task.id));
      expect([what, made.map((task) => [task.status, task.error])]).toEqual([what, [["stopped", "Withdrawn: it couldn't be asked whole."]]]);
      expect([what, (await as<AppsView>("apps")).body.grants.find((g) => g.id === brief.grant)!.committedUsd]).toEqual([what, 0]);
    }
    local.close();
    expect((await as("revokeApp", { id: brief.grant })).status).toBe(200);
  });

  test("as you are asked to allow one, each agent says whether what it is asked may use its network, which you allow; at MCP's, none (F1)", async () => {
    const asked = async (path: string) => {
      const { request } = await authorize(`${origin}${path}`, createHash("sha256").update(crypto.randomUUID()).digest("base64url"));
      return (await as<AppRequestView>("appRequest", { id: request })).body.agents.find((one) => one.id === "ada");
    };
    expect([await asked("/a2a"), await asked("/mcp")]).toEqual([{ id: "ada", name: "Ada" }, { id: "ada", name: "Ada" }]);
    const said = await as<A2AServeStatus>("exposeToA2a", { agent: "ada", on: true, online: true });
    expect([said.status, said.body.exposed.find((e) => e.agent === "ada")?.online]).toEqual([200, true]);
    expect([await asked("/a2a"), await asked("/mcp")]).toEqual([{ id: "ada", name: "Ada", online: true }, { id: "ada", name: "Ada" }]);
    expect((await as("exposeToA2a", { agent: "ada", on: true })).status).toBe(200);
    expect(await asked("/a2a")).toEqual({ id: "ada", name: "Ada" });
  });

  test("ends with its access: revoked, its proposals are withdrawn, its stream ends, its next call is a 401, and your yes comes too late", async () => {
    const { task, mine } = await asks(app, "Summarise the incident channel of May");
    const stream = await rpc(app.token, "SubscribeToTask", { id: task.id });
    expect(stream.status).toBe(200);
    expect((await as("revokeApp", { id: app.grant })).status).toBe(200);
    expect(await taskOf(mine.id)).toMatchObject({ status: "stopped", error: "Withdrawn: the app that asked for it no longer has access." });
    const said = await stream.text();
    expect([said.includes("TASK_STATE_SUBMITTED"), said.includes("Withdrawn")]).toEqual([true, false]);
    const refused = await rpc(app.token, "GetTask", { id: task.id });
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([401, expect.stringContaining(`resource_metadata="${origin}/.well-known/oauth-protected-resource/a2a"`)]);
    expect((await as("controlTeam", { task: mine.id, action: "resume", app: app.grant })).status).toBe(409);
  }, 20_000);
});
