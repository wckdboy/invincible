import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionView, approvalProof, pairedNodeProof, askShown, AUTH, b64u, clientIdentity, decodeInvite, fromB64u, judgeNodeProof, newClientSecret, nodeChallenge, pairProof, type RouteName, routes, sasCode, signRequest, statusProof, utf8 } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../../src/capabilities.ts";
import { type Daemon, startDaemon } from "../../src/daemon.ts";
import { Home } from "../../src/home.ts";
import type { NodeClient } from "../../src/inv/client.ts";
import { CliHome } from "../../src/inv/config.ts";
import { CliError, EXIT } from "../../src/inv/exit.ts";
import { relay as relayed } from "../../src/inv/relay.ts";
import { freePort } from "../ports.ts";

/*
 * inv relay, end to end: an app's server between a person's phone and their node, the real command and a real node. The
 * phone pairs, reads what waits and answers it through the relay, with a key the relay never holds. And each yes the
 * server could make for itself, or make of the phone's, is refused by the node: that is this file's point.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "relay", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "inv-relay-"));
const home = new Home(join(root, "node"));
const port = freePort();
const MAIN = join(import.meta.dir, "../../src/inv/main.ts");
const posts: unknown[] = [];
let daemon: Daemon;
const service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (request) => (posts.push(await request.json().catch(() => null)), Response.json({ ok: true })) });

async function api<T = any>(name: RouteName, input?: unknown, token = home.adminToken()): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(`${name}: ${response.status} ${body.error}`);
  return body;
}
async function until<T>(what: () => T | Promise<T>): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const got = await what();
    if (got) return got as NonNullable<T>;
    await Bun.sleep(10);
  }
  throw new Error("not in time");
}
const env = (name: string) => ({ INVINCIBLE_CLI_HOME: join(root, name), INVINCIBLE_HOME: join(root, "no-node-here"), INVINCIBLE_KEYSTORE: "file", HOME: root, NO_COLOR: "1", PATH: process.env.PATH ?? "" });

/** A machine paired with the node as a device of its own, with these scopes. */
async function paired(name: string, scopes: string[], team = false): Promise<string> {
  const { invite } = await api<{ invite: string }>("createInvite", { kind: "client", scopes, ...(team ? { team } : {}) });
  const proc = Bun.spawn([process.execPath, MAIN, "pair", invite, "--name", name, "--json"], { env: env(name), stdout: "pipe", stderr: "pipe" });
  const pending = await until(async () => (await api<{ pairings: { invite: string; device: string; name: string }[] }>("pairings")).pairings.find((one) => one.name === name));
  await api("approvePairing", { invite: pending.invite, device: pending.device });
  expect(await proc.exited).toBe(0);
  return pending.device;
}

/** The command as an app's server runs it. */
function relay(name = "server") {
  const proc = Bun.spawn([process.execPath, MAIN, "relay"], { env: env(name), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const out: any[] = [];
  const reading = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        out.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    }
  })();
  let next = 0;
  const pass = async (message: object): Promise<{ status?: number; body?: any; error?: string }> => {
    const id = ++next;
    proc.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
    proc.stdin.flush();
    const answer = await until(() => out.find((one) => one.id === id));
    return { ...answer, ...(answer.body ? { body: JSON.parse(answer.body) } : {}) };
  };
  return { out, pass, end: async () => (proc.stdin.end(), await reading, proc.exited) };
}

/** The phone: its key, and what it signs for the node it proved. */
function phone() {
  const identity = clientIdentity(newClientSecret());
  let node: string | undefined;
  const signed = async (to: RouteName, body = "", search = "") => ({ to, search, body, headers: await signRequest(identity.id, identity.sign, routes[to].method, `${routes[to].path}${search}`, routes[to].method === "POST" ? utf8(body) : new Uint8Array(), Date.now(), node) });
  return { identity, signed, pinned: (id: string) => (node = id) };
}
const mine = phone();
let server: ReturnType<typeof relay>;

/** Something an agent files for an answer: posting these words. */
const armToken = { value: "" };
async function file(text: string): Promise<string> {
  const said = await api<{ status: string; action: string }>("callConnector", { connector: "forge", tool: "post", args: { text }, why: "You asked." }, armToken.value);
  return said.action;
}
const stands = async (id: string) => (await api<{ actions: ActionView[] }>("actions")).actions.find((one) => one.id === id)!;
/** The list as the phone reads it, through the relay. */
const read = async (id: string): Promise<ActionView> => (await server.pass(await mine.signed("actions"))).body.actions.find((one: ActionView) => one.id === id);
const yes = (ask: ActionView, over: object = {}) => JSON.stringify({ id: ask.id, approve: true, shown: askShown(ask), ...over });

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  await api("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${service.port}`, auth: { secret: "forge", scheme: "bearer" }, tools: { post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } } } });
  await api("setSecret", { name: "forge", value: "fake-forge-token-for-relay-tests", connector: "forge" });
  armToken.value = (await api<{ token: string }>("mintArm", { label: "threads", scopes: ["connect"] })).token;
  // The app's server: a device that may chat and read, and never answers for its owner.
  await paired("server", ["chat", "mind:read", "mind:write", "connect"]);
  server = relay();
}, 30_000);
afterAll(async () => {
  await server?.end();
  await daemon?.stop().catch(() => {});
  service.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("a phone pairs through it: its invite's secret never passes, and the node it reaches is proven", async () => {
  const { invite: text } = await api<{ invite: string }>("createInvite", { kind: "client", scopes: ["chat", "mind:read", "fleet:admin"] });
  const invite = decodeInvite(text);
  const secret = fromB64u(invite.s);
  const fields = { invite: invite.i, device: mine.identity.id, name: "phone", kind: "client" as const };
  const asked = await server.pass({ to: "pairRequest", body: JSON.stringify({ ...fields, proof: pairProof(secret, fields) }) });
  expect([asked.status, asked.body.sas]).toEqual([200, sasCode(secret, invite.f, mine.identity.id)]);
  // Before its owner has said yes, what it signs is nobody's.
  expect((await server.pass(await mine.signed("actions"))).status).toBe(401);
  await api("approvePairing", { invite: invite.i, device: mine.identity.id });
  const status = await server.pass({ to: "pairStatus", body: JSON.stringify({ invite: invite.i, device: mine.identity.id, proof: statusProof(secret, invite.i, mine.identity.id) }) });
  expect(status.body).toMatchObject({ node: daemon.identity.id, nodeProof: pairedNodeProof(secret, invite.i, mine.identity.id, daemon.identity.id) });
  expect(status.body).toMatchObject({ status: "approved", approval: approvalProof(secret, invite.i, mine.identity.id, invite.f) });

  const challenge = nodeChallenge();
  const whoami = await server.pass(await mine.signed("whoami", "", `?challenge=${challenge}`));
  const proven = judgeNodeProof(undefined, whoami.body, challenge);
  expect(proven).toEqual({ kind: "pin", node: daemon.identity.id });
  mine.pinned(daemon.identity.id);
}, 30_000);

test("what waits is said by its ids alone, and read and answered by the phone", async () => {
  const id = await file("0.4 is out");
  const told = await until(() => server.out.findLast((one) => one.waiting?.includes(id)));
  expect(JSON.stringify(told)).not.toContain("0.4");
  const ask = await read(id);
  expect(ask).toMatchObject({ state: "waiting", args: { text: "0.4 is out" }, by: "arm:threads" });
  const said = await server.pass(await mine.signed("decideAction", yes(ask)));
  expect([said.status, said.body.action.state, said.body.action.decidedVia]).toEqual([200, "approved", mine.identity.id]);
  await until(() => posts.length === 1);
  expect(posts).toEqual([{ text: "0.4 is out" }]);
  await until(() => server.out.at(-1)?.waiting?.includes(id) === false);

  const other = await read(await file("And again"));
  expect((await server.pass(await mine.signed("decideAction", JSON.stringify({ id: other.id, approve: false, shown: askShown(other) })))).body.action.state).toBe("denied");
  expect(posts).toHaveLength(1);
}, 30_000);

test("a server whose device may only chat passes on as much, and says that what waits isn't told to it, not that the node is gone", async () => {
  await paired("chats", ["chat"]);
  const chats = relay("chats");
  const ask = await read(await file("Unheard"));
  await until(() => chats.out.some((one) => one.waiting === null));
  const list = await chats.pass(await mine.signed("actions"));
  expect(list.body.actions.find((one: ActionView) => one.id === ask.id)).toMatchObject({ state: "waiting", args: { text: "Unheard" } });
  expect((await chats.pass(await mine.signed("decideAction", yes(ask, { approve: false })))).body.action.state).toBe("denied");
  expect(chats.out.filter((one) => one.id === undefined)).toEqual([{ waiting: null }]);
  expect(await chats.end()).toBe(0);
}, 30_000);

test("one given team is told by its ids, with no scope to read what waits, and passes on the same", async () => {
  await paired("speaks", [], true);
  const speaks = relay("speaks");
  const ask = await read(await file("Heard"));
  await until(() => speaks.out.some((one) => one.waiting?.includes(ask.id)));
  expect(JSON.stringify(speaks.out)).not.toContain("Heard");
  expect((await speaks.pass(await mine.signed("decideAction", yes(ask, { approve: false })))).body.action.state).toBe("denied");
  await until(() => speaks.out.at(-1)?.waiting?.includes(ask.id) === false || speaks.out.findLast((one) => one.waiting)?.waiting.includes(ask.id) === false);
  // Its own key reads nothing of it, passed on or not, and what it signs decides nothing.
  const cli = CliHome.resolve(env("speaks"));
  const own = await cli.key(cli.pairing()!);
  const signed = async (to: RouteName, body = "") => ({ to, body, headers: await signRequest(own.id, own.sign, routes[to].method, routes[to].path, routes[to].method === "POST" ? utf8(body) : new Uint8Array(), Date.now(), daemon.identity.id) });
  expect((await speaks.pass(await signed("actions"))).status).toBe(403);
  expect((await speaks.pass(await signed("decideAction", yes(await read(await file("Not its to answer")))))).status).toBe(403);
  expect(await speaks.end()).toBe(0);
}, 30_000);

test("what isn't told, the node gone, there again, and told once the device may hear it", async () => {
  const gone = new AbortController();
  const lines: unknown[] = [];
  const refused = (): never => { throw new CliError("keep refused: requires scope mind:read", EXIT.refused); };
  const away = (): never => { throw new CliError("keep isn't answering", EXIT.unreachable); };
  const steps: (() => void)[] = [refused, refused, away, away, refused, () => {}];
  const client = {
    call: async () => ({ actions: [{ id: "act_1", state: "waiting" }] }),
    async *events(name: string) {
      // (First what it is told by its ids: this device isn't.)
      if (name === "waits") refused();
      const step = steps.shift();
      if (!step) gone.abort();
      (step ?? away)();
      yield JSON.stringify({ type: "hello" });
    },
  } as unknown as NodeClient;
  await relayed({ client, write: (line) => lines.push(JSON.parse(line)), signal: gone.signal, againMs: [1] }).watch();
  expect(lines).toEqual([{ waiting: null }, { reached: false }, { reached: true }, { waiting: null }, { waiting: ["act_1"] }]);
});

describe("a yes the server could make is refused by the node", () => {
  /** Nothing was decided, and nothing left. */
  const nothing = async (id: string) => {
    expect((await stands(id)).state).toBe("waiting");
    expect(posts).toHaveLength(1);
  };

  test("one it signs with nothing, or with its own device's key", async () => {
    const ask = await read(await file("Unsigned"));
    expect((await server.pass({ to: "decideAction", body: yes(ask) })).error).toBe("that request isn't signed");
    expect((await server.pass({ to: "decideAction", body: yes(ask), headers: { [AUTH.device]: mine.identity.id } })).error).toBe("that request isn't signed");
    const cli = CliHome.resolve(env("server"));
    const own = await cli.key(cli.pairing()!);
    const headers = await signRequest(own.id, own.sign, "POST", routes.decideAction.path, utf8(yes(ask)), Date.now(), daemon.identity.id);
    expect(await server.pass({ to: "decideAction", body: yes(ask), headers })).toMatchObject({ status: 403, body: { error: "requires scope fleet:admin" } });
    // The same, said to be the phone's.
    expect((await server.pass({ to: "decideAction", body: yes(ask), headers: { ...headers, [AUTH.device]: mine.identity.id } })).status).toBe(401);
    await nothing(ask.id);
  }, 30_000);

  test("one whose words it changed: which ask, yes for no, or what was shown", async () => {
    const [ask, other] = [await read(await file("Mine")), await read(await file("The other"))];
    const no = await mine.signed("decideAction", JSON.stringify({ id: ask.id, approve: false, shown: askShown(ask) }));
    for (const body of [yes(ask), no.body.replace(ask.id, other.id), no.body.replace('"approve":false', '"approve":true'), `${no.body} `]) expect((await server.pass({ ...no, body })).status).toBe(401);
    for (const header of Object.values(AUTH)) expect((await server.pass({ ...no, headers: { ...no.headers, [header]: `${no.headers[header]}0` } })).status).toBe(401);
    await nothing(ask.id);
    await nothing(other.id);
  }, 30_000);

  test("one it took for another ask than the phone was shown", async () => {
    // The phone is shown a harmless ask's words under a worse one's id, and signs what it saw.
    const [harmless, worse] = [await read(await file("Good morning")), await read(await file("Everything must go"))];
    const lie: ActionView = { ...worse, args: harmless.args };
    const said = await server.pass(await mine.signed("decideAction", yes(lie)));
    expect([said.status, said.body.error]).toEqual([409, "what you were shown isn't what waits now: look at it again"]);
    for (const over of [{ by: "arm:primary" }, { why: "You asked twice." }, { tool: "read" }, { class: "read" }, { target: "GET /posts" }, { connector: "other" }, { expires: worse.expires + 1 }, { before: "one like it may have gone through" }, { app: { id: "ag_x", name: "An app" } }] as Partial<ActionView>[]) expect((await server.pass(await mine.signed("decideAction", yes({ ...worse, ...over })))).status).toBe(409);
    await nothing(worse.id);
    expect((await server.pass(await mine.signed("decideAction", yes(worse, { approve: false })))).status).toBe(200);
  }, 30_000);

  test("one it kept, and passes on again: a yes is one yes, at the node it was made for, within a minute", async () => {
    const ask = await read(await file("Once"));
    const sent = await mine.signed("decideAction", JSON.stringify({ id: ask.id, approve: false, note: "no", shown: askShown(ask) }));
    expect((await server.pass(sent)).status).toBe(200);
    expect((await server.pass(sent)).status).toBe(401);

    const later = await read(await file("Later"));
    const body = yes(later);
    const stale = await signRequest(mine.identity.id, mine.identity.sign, "POST", routes.decideAction.path, utf8(body), Date.now() - 61_000, daemon.identity.id);
    const elsewhere = await signRequest(mine.identity.id, mine.identity.sign, "POST", routes.decideAction.path, utf8(body), Date.now(), `n_${"A".repeat(43)}`);
    const onAnother = await signRequest(mine.identity.id, mine.identity.sign, "POST", routes.revokeDevice.path, utf8(body), Date.now(), daemon.identity.id);
    for (const headers of [stale, elsewhere, onAnother]) expect((await server.pass({ to: "decideAction", body, headers })).status).toBe(401);
    await nothing(later.id);
  }, 30_000);

  test("and nothing else is passed on, whoever signed it: no grant, no order, no pairing's approval, no other path", async () => {
    const before = server.out.length;
    for (const to of ["createInvite", "approvePairing", "grantDevice", "setOrder", "setSecret", "chat", "toString", "__proto__", ""]) expect(await server.pass({ to, body: "{}", headers: (await mine.signed("decideAction", "{}")).headers })).toMatchObject({ error: "that isn't passed on" });
    for (const search of ["?x=1", "/../secrets", "#", "?challenge=a&b=c"]) for (const to of ["whoami", "decideAction"]) expect((await server.pass({ ...(await mine.signed(to as RouteName)), search })).error).toBe("that isn't passed on");
    expect(server.out.slice(before).some((one) => one.status !== undefined)).toBe(false);
  }, 30_000);
});

test("revoked, the phone's yes is nobody's, and the node going away is said", async () => {
  const ask = await read(await file("Too late"));
  await api("revokeDevice", { device: mine.identity.id });
  expect((await server.pass(await mine.signed("decideAction", yes(ask)))).status).toBe(401);
  expect((await stands(ask.id)).state).toBe("waiting");
  await daemon.stop();
  daemon = undefined as unknown as Daemon;
  expect((await server.pass(await mine.signed("actions"))).error).toContain("isn't answering");
  await until(() => server.out.some((one) => one.reached === false));
}, 30_000);
