import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, newChangeKey, newNodeIdentity, type LoopRunView, type RouteName, routes, type TeamOutcome, type TeamRoomView, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * A change sent again after its answer was lost happens once (core's change-key.ts, change-keys.ts): the node answers
 * the repeat with what came of the first. Over real HTTP: a stand-in service that holds its answer, a node, and you.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "once-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
// (A node of its own over real HTTP: what a busy machine takes is no failure.)
setDefaultTimeout(60_000);
const root = mkdtempSync(join(tmpdir(), "invincible-once-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
let armToken: string;
let sent: string[] = [];
let let_go: () => void = () => {};
let hold: Promise<void> | null = null;

const service = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ login: "primary" });
    sent.push(await req.text());
    const nth = sent.length;
    if (hold) await hold;
    return Response.json({ created: true, nth }, { status: 201 });
  },
});

function ask(name: RouteName, input: unknown, signal?: AbortSignal, token = home.adminToken()): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${routes[name].path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(input), ...(signal ? { signal } : {}) });
}
async function said<T = any>(name: RouteName, input: unknown, token?: string): Promise<{ status: number; body: T }> {
  const response = await ask(name, input, undefined, token);
  return { status: response.status, body: (await response.json()) as T };
}
async function ok<T = any>(name: RouteName, input: unknown): Promise<T> {
  const { status, body } = await said<T>(name, input);
  if (status !== 200) throw new Error(`${name}: ${status} ${JSON.stringify(body)}`);
  return body;
}
/** Waits for what a test is about, however slow the machine is (the test's own limit ends one that never comes). */
async function until(check: () => boolean, ms = 55_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("not in time");
    await Bun.sleep(10);
  }
}
const start = () => startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, shutdownGraceMs: 100 });
const team = async () => (await (await fetch(`http://127.0.0.1:${port}/api/team`, { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as TeamSnapshot;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await start();
  armToken = (await ok<{ token: string }>("mintArm", { label: "once-arm", scopes: ["connect"] })).token;
  await ok("setConnector", {
    id: "forge",
    manifest: {
      id: "forge",
      label: "Forge",
      origin: `http://127.0.0.1:${service.port}`,
      tools: {
        me: { description: "Who am I.", method: "GET", path: "/user", class: "read" },
        post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" },
      },
    },
  });
  await ok("saveAgent", { id: "ada", name: "Ada", enabled: true });
  await ok("saveTeamRoom", { id: "forge", name: "Forge", members: ["ada"], turnBudget: 1 });
}, 60_000);
afterAll(async () => {
  await daemon?.stop();
  service.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("a change sent again with its key, after its answer was lost", () => {
  test("a connector's tool runs once: joined while the first still runs, then answered with what came of it", async () => {
    sent = [];
    const began = Date.now();
    hold = new Promise((resolve) => (let_go = resolve));
    const call = { connector: "forge", tool: "post", args: { text: "once" }, key: newChangeKey() };
    // Its answer is lost: the page's deadline called the request off while the service still worked.
    const lost = new AbortController();
    const first = ask("callConnector", call, lost.signal).catch((e: Error) => e.name);
    await until(() => sent.length === 1);
    lost.abort();
    expect(await first).toBe("AbortError");
    // Sent again: the same tool, the same words, the same key.
    // (Its answer begins while the first still runs, so the node has it and waits: never a moment slept instead.)
    const again = await ask("callConnector", call);
    expect(sent).toHaveLength(1);
    let_go();
    hold = null;
    const answered = { status: again.status, body: await again.json() };
    expect(answered.status).toBe(200);
    expect(JSON.stringify(answered.body)).toContain('\\"nth\\":1');
    // And once more, long after: still the first one's answer, and said to be it (when it was done).
    const repeat = await said<{ repeated: { at: number } }>("callConnector", call);
    expect(repeat.status).toBe(200);
    expect(repeat.body.repeated.at).toBeGreaterThan(began - 1);
    expect(repeat.body.repeated.at).toBeLessThanOrEqual(Date.now());
    expect({ ...repeat.body, repeated: undefined }).toEqual({ ...(answered.body as object), repeated: undefined } as never);
    expect(sent).toHaveLength(1);
  });

  test("another key is another change, the same key from another caller too, and no key at all is as ever", async () => {
    sent = [];
    const call = { connector: "forge", tool: "post", args: { text: "twice" } };
    await ok("callConnector", { ...call, key: newChangeKey() });
    await ok("callConnector", { ...call, key: newChangeKey() });
    await ok("callConnector", call);
    await ok("callConnector", call);
    expect(sent).toHaveLength(4);
    const key = newChangeKey();
    const mine = await ok<any>("callConnector", { connector: "forge", tool: "me", key });
    const theirs = await said("callConnector", { connector: "forge", tool: "me", key }, armToken);
    expect(theirs.status).toBe(200);
    expect(theirs.body).not.toEqual({});
    expect(mine).not.toBeUndefined();
  });

  test("a key used for one change is refused for another, in words, and nothing is done", async () => {
    sent = [];
    const key = newChangeKey();
    await ok("callConnector", { connector: "forge", tool: "post", args: { text: "this" }, key });
    const other = await said<{ error: string }>("callConnector", { connector: "forge", tool: "post", args: { text: "that" }, key });
    expect(other.status).toBe(409);
    expect(other.body.error).toContain("key");
    expect((await said("postTeamMessage", { room: "forge", text: "that", key })).status).toBe(409);
    expect(sent).toEqual([JSON.stringify({ text: "this" })]);
  });

  test("a refusal is what came of it too: answered again as it was, whatever has changed since", async () => {
    const key = newChangeKey();
    const refused = await said("runLoop", { name: "later", key });
    expect(refused.status).toBe(404);
    await ok("setLoop", { name: "later", schedule: "every 1h", task: { kind: "call", connector: "forge", tool: "me" } });
    expect(await said("runLoop", { name: "later", key })).toEqual(refused);
    expect((await said("runLoop", { name: "later", key: newChangeKey() })).status).toBe(200);
  });

  test("a message is posted once, a task given once and made once, a loop run once", async () => {
    const post = { room: "forge", text: "said once", key: newChangeKey() };
    const posted = await ok("postTeamMessage", post);
    expect(await ok("postTeamMessage", post)).toEqual({ ...posted, repeated: { at: expect.any(Number) } });
    const room = await ok<TeamRoomView>("teamRoom", { id: "forge" });
    expect(room.messages.filter((m) => m.text === "said once")).toHaveLength(1);

    const give = { goal: "Write the notes of the week.", key: newChangeKey() };
    const given = await ok<{ task: TeamTask }>("giveTeamTask", give);
    expect((await ok<{ task: TeamTask }>("giveTeamTask", give)).task.id).toBe(given.task.id);
    const make = { room: "forge", assignee: "ada", title: "Made once", goal: "Say one line.", key: newChangeKey() };
    const made = await ok<{ task: TeamTask }>("createTeamTask", make);
    expect((await ok<{ task: TeamTask }>("createTeamTask", make)).task.id).toBe(made.task.id);
    const tasks = (await team()).tasks;
    expect(tasks.filter((t) => t.goal === give.goal)).toHaveLength(1);
    expect(tasks.filter((t) => t.title === "Made once")).toHaveLength(1);

    const run = { name: "later", key: newChangeKey() };
    const ran = await ok<LoopRunView>("runLoop", run);
    // (Said to be a repeat, so a press long after is never told it started.)
    expect(await ok<LoopRunView>("runLoop", run)).toEqual({ ...ran, repeated: { at: expect.any(Number) } } as never);
  });

  test("what you tell it to remember is kept once, and a repeat is answered with the memory that was made", async () => {
    const tell = { text: "The workshop is in Lisbon.", tags: ["once"], key: newChangeKey() };
    const kept = await ok<{ id: string; trust: string }>("remember", tell);
    expect(await ok<object>("remember", tell)).toEqual({ ...kept, repeated: { at: expect.any(Number) } });
    expect(daemon.store.memoriesTagged("once", 10).map((m) => m.id)).toEqual([kept.id]);
    // Told again on purpose (another key), it is another memory, as it ever was; and no key is as ever too.
    expect((await ok<{ id: string }>("remember", { ...tell, key: newChangeKey() })).id).not.toBe(kept.id);
  });

  test("an idea is noted once, and its repeat is answered as the first was, not as one that was there already", async () => {
    const note = { title: "Warm the greenhouse", text: "With the rack's own heat, at night.", tags: ["once"], key: newChangeKey() };
    const noted = await ok<{ id: string; created: boolean }>("noteIdea", note);
    expect(noted.created).toBe(true);
    expect(await ok<object>("noteIdea", note)).toEqual({ ...noted, repeated: { at: expect.any(Number) } });
    // (The archive knows an idea by who said it and its words: another key's is the one that is there.)
    expect(await ok<object>("noteIdea", { ...note, key: newChangeKey() })).toEqual({ ...noted, created: false });
    // What is kept for the repeat is its name, never its words.
    const kept = new Database(home.localPath, { readonly: true });
    const rows = JSON.stringify(kept.query("SELECT * FROM change_keys").all());
    kept.close();
    expect([rows.includes("greenhouse"), rows.includes("own heat")]).toEqual([false, false]);
  });

  test("an outcome is given to your agent once: one outcome, one room, one budget; its repeat reads it as it stands", async () => {
    const give = { title: "Tidy the docs", goal: "Every page read once, and what is wrong in it filed.", agents: ["ada"], budgetUsd: 5, key: newChangeKey() };
    const given = await ok<{ outcome: TeamOutcome }>("setTeamOutcome", give);
    await ok("controlTeamOutcome", { id: given.outcome.id, action: "pause" });
    expect(await ok<object>("setTeamOutcome", give)).toEqual({ outcome: expect.objectContaining({ id: given.outcome.id, title: give.title, status: "paused" }), repeated: { at: expect.any(Number) } });
    const { outcomes } = (await (await fetch(`http://127.0.0.1:${port}/api/team/outcomes`, { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as { outcomes: TeamOutcome[] };
    expect(outcomes.filter((o) => o.title === give.title).map((o) => o.id)).toEqual([given.outcome.id]);
    expect((await team()).rooms.filter((r) => r.name === give.title)).toHaveLength(1);
    const kept = new Database(home.localPath, { readonly: true });
    const rows = JSON.stringify(kept.query("SELECT * FROM change_keys").all());
    kept.close();
    expect([rows.includes(give.goal), rows.includes(give.title)]).toEqual([false, false]);
  });

  test("a give goes on after its caller went away, so its repeat is answered with the task it made", async () => {
    const key = newChangeKey();
    const give = { goal: "Read the changelog once.", key };
    const gone = new AbortController();
    const first = ask("giveTeamTask", give, gone.signal).catch(() => null);
    gone.abort();
    await first;
    const given = await ok<{ task: TeamTask }>("giveTeamTask", give);
    expect((await team()).tasks.filter((t) => t.goal === give.goal).map((t) => t.id)).toEqual([given.task.id]);
  });

  test("a restart forgets none of it", async () => {
    sent = [];
    const call = { connector: "forge", tool: "post", args: { text: "kept" }, key: newChangeKey() };
    const first = await said("callConnector", call);
    await daemon.stop();
    daemon = await start();
    expect((await said<object>("callConnector", call)).body).toEqual({ ...(first.body as object), repeated: { at: expect.any(Number) } });
    expect(sent).toHaveLength(1);
  });

  test("a private connector's answer is kept nowhere: a repeat says it was done, how it went and how much it answered", async () => {
    const SECRET = "Dear owner, a private line of mail";
    const service2 = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(SECRET, { headers: { "content-type": "text/plain" } }) });
    try {
      await ok("setConnector", { id: "post", manifest: { id: "post", label: "Post", origin: `http://127.0.0.1:${service2.port}`, private: true, tools: { read: { description: "Read.", method: "GET", path: "/read", class: "read" } } } });
      const call = { connector: "post", tool: "read", key: newChangeKey() };
      const first = await ok<any>("callConnector", call);
      expect([first.private, first.result.body]).toEqual([true, SECRET]);
      const again = await ok<any>("callConnector", call);
      expect(JSON.stringify(again)).not.toContain("private line");
      expect(again).toMatchObject({ status: "done", private: true, withheld: new TextEncoder().encode(SECRET).length, result: { ok: true, status: 200, body: "" }, repeated: { at: expect.any(Number) } });
      const kept = new Database(home.localPath, { readonly: true });
      expect(JSON.stringify(kept.query("SELECT * FROM change_keys").all())).not.toContain("private line");
      kept.close();
      // Nor where it was asked for: an ask filed for your yes names its connector and its tool, never its path.
      await ok("setConnector", { id: "box", manifest: { id: "box", label: "Box", origin: `http://127.0.0.1:${service2.port}`, private: true, tools: { send: { description: "Send.", method: "POST", path: "/to/{who}", params: { who: { type: "string", required: true } }, class: "outward" } } } });
      const ask = { connector: "box", tool: "send", args: { who: "someone-private" }, ask: {}, key: newChangeKey() };
      const filed = await ok<any>("callConnector", ask);
      expect(filed).toMatchObject({ status: "asked", target: expect.stringContaining("someone-private") });
      expect(await ok<any>("callConnector", ask)).toMatchObject({ status: "asked", action: filed.action, target: "box.send", repeated: { at: expect.any(Number) } });
      const asks = new Database(home.localPath, { readonly: true });
      expect(JSON.stringify(asks.query("SELECT * FROM change_keys").all())).not.toContain("someone-private");
      asks.close();
    } finally {
      service2.stop(true);
    }
  });

  test("what is kept names what was made, never its words: a message's, a task's", async () => {
    const post = { room: "forge", text: "words kept in the room alone", key: newChangeKey() };
    const give = { goal: "A goal kept in the task alone.", key: newChangeKey() };
    await ok("postTeamMessage", post);
    const given = await ok<{ task: TeamTask; choice: unknown }>("giveTeamTask", give);
    const kept = new Database(home.localPath, { readonly: true });
    const rows = JSON.stringify(kept.query("SELECT * FROM change_keys").all());
    kept.close();
    expect([rows.includes("kept in the room alone"), rows.includes("kept in the task alone")]).toEqual([false, false]);
    // A repeat reads them as they stand.
    expect((await ok<any>("postTeamMessage", post)).message).toMatchObject({ text: post.text, room: "forge" });
    expect(await ok<any>("giveTeamTask", give)).toMatchObject({ task: { id: given.task.id, goal: give.goal }, choice: given.choice as object });
  });

  test("a request passed on to a node that was lost may have been done there: it says so, where one that never left says it wasn't", async () => {
    const peer = newNodeIdentity();
    let port2 = 0;
    const cut = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end(), open() {} } });
    port2 = cut.port;
    enrollDevice(daemon.store, daemon.identity, { device: peer.id, name: "rack", kind: "node", box: b64u(peer.boxPublic) });
    daemon.store.emit(peer, "node.profile", { endpoint: `http://127.0.0.1:${port2}`, caps: { requests: 2 } });
    await ok("setLoop", { name: "away", schedule: "every 1h", on: "rack", task: { kind: "call", connector: "forge", tool: "me" } });
    const lost = await said<{ error: string; unknown?: boolean }>("runLoop", { name: "away", key: newChangeKey() });
    expect([lost.status, lost.body.unknown]).toEqual([502, true]);
    cut.stop(true);
    // What another node says late that it doesn't know, it is asked to say; and a proxy's own words are no word of its.
    const asked: string[] = [];
    let how: "late" | "proxy" | "large" = "late";
    const far = Bun.serve({
      hostname: "127.0.0.1",
      port: port2,
      fetch: (req) => {
        asked.push(new URL(req.url).search);
        if (how !== "late") return new Response("Bad Gateway", { status: how === "proxy" ? 502 : 413, headers: { "content-type": "text/plain" } });
        return new Response(` ${JSON.stringify({ error: "shed stopped answering after it was asked", status: 502, ...(asked.at(-1) === "?late=1" ? { unknown: true } : {}) })}`, { headers: { "content-type": "application/json" } });
      },
    });
    try {
      for (how of ["late", "proxy"] as const) {
        const said2 = await said<{ error: string; unknown?: boolean }>("runLoop", { name: "away", key: newChangeKey() });
        expect([how, said2.status, said2.body.unknown]).toEqual([how, 502, true]);
      }
      how = "large";
      expect((await said<{ unknown?: boolean }>("runLoop", { name: "away", key: newChangeKey() })).body.unknown).toBeUndefined();
      expect(new Set(asked)).toEqual(new Set(["?late=1"]));
    } finally {
      far.stop(true);
    }
    const never = await said<{ error: string; unknown?: boolean }>("runLoop", { name: "away", key: newChangeKey() });
    expect([never.status, never.body.unknown]).toEqual([502, undefined]);
  });

  test("a node says that it takes keys, so an app sends one to no node that would refuse it", async () => {
    const whoami = (await (await fetch(`http://127.0.0.1:${port}/api/whoami`, { headers: { authorization: `Bearer ${home.adminToken()}` } })).json()) as { changeKeys?: unknown };
    expect(whoami.changeKeys).toBe(2);
  });

  test("a key that isn't one is refused before anything is done", async () => {
    for (const key of ["short", "x".repeat(23), "not base64url!!!!!!!!!", 5]) expect((await said("postTeamMessage", { room: "forge", text: "no", key })).status).toBe(400);
  });
});
