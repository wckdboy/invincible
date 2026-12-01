import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionView, type ConnectorView, GENERIC_NOTIFICATION, routes, type RouteName } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { mergeMcpTools } from "@invincible/models";
import { scrub } from "../src/archive/guard.ts";
import type { Capabilities } from "../src/capabilities.ts";
import { reviewLines } from "../src/ci-watch.ts";
import { keepToCollect } from "../src/collect-send.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { Questions } from "../src/questions.ts";
import { checkGates } from "../src/run-cli.ts";
import { teamOutput, TeamStore } from "../src/team-store.ts";
import { freePort } from "./ports.ts";

/*
 * A key with characters between its own that are never drawn is refused at the door as the key it is shown as, over HTTP,
 * and nothing of it is kept (the scan itself: core's hidden-keys.test.ts). Each door is shown to be one by the same key as
 * it is written, and to be open by ordinary words.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "doors", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
/** (A fake, made here: the repository holds no token-shaped text.) */
const KEY = ["sk", "ant", "api03", "FAKE".repeat(8)].join("-");
const apart = (hidden: string): string => [...KEY].join(hidden);
const SPELLED: readonly (readonly [name: string, key: string])[] = [
  ["a zero-width space", `${KEY.slice(0, 4)}\u200b${KEY.slice(4)}`],
  ["a tag between every two", apart("\u{e0041}")],
  ["a variation selector between every two", apart("\u{e0100}")],
  ["the emoji's", apart("\ufe0f")],
  ["a soft hyphen", apart("\u00ad")],
  ["a control", apart("\u0007")],
];

const root = mkdtempSync(join(tmpdir(), "invincible-hidden-keys-"));
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
let upstream: ReturnType<typeof Bun.serve>;
const reached: string[] = [];

async function call<T = any>(name: RouteName, input?: unknown, token = home.adminToken()): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const text = await response.text();
  return { status: response.status, body: (text.startsWith("{") ? JSON.parse(text) : text) as T };
}

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      reached.push(`${req.method} ${new URL(req.url).pathname} ${await req.text()}`);
      return Response.json({ choices: [{ message: { content: "pong" } }] });
    },
  });
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "doors" });
  store.close();
  home.writeConfig({ v: 1, name: "doors", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  const origin = `http://127.0.0.1:${upstream.port}`;
  const post = { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" };
  expect((await call<{ connector: ConnectorView }>("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin, tools: { post } } })).status).toBe(200);
}, 30_000);
afterAll(async () => {
  await daemon?.stop();
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const run = (goal: string) => ({ name: "tidy", schedule: "every 30m", task: { kind: "run", goal, network: "isolated" } });
/** Each door over HTTP, and the words it is given. */
const DOORS: readonly (readonly [RouteName, (words: string) => unknown])[] = [
  ["chat", (w) => ({ messages: [{ role: "user", content: w }] })],
  ["chat", (w) => ({ messages: [{ role: "assistant", content: w }, { role: "user", content: "go on" }] })],
  ["remember", (w) => ({ text: w })],
  ["noteIdea", (w) => ({ title: "An idea", text: w })],
  ["requestSecret", (w) => ({ name: "forge", purpose: w })],
  ["setProvider", (w) => ({ id: "mine", preset: "deepseek", label: w.slice(0, 128) })],
  ["setProject", (w) => ({ id: "garden", name: "Garden", instructions: w })],
  ["setLoop", run],
  ["setRule", (w) => ({ name: "held", does: "halt", words: [], contains: w })],
  ["uploadAttachment", (w) => ({ name: "notes.txt", type: "text/plain", data: Buffer.from(w).toString("base64") })],
  ["callConnector", (w) => ({ connector: "forge", tool: "post", args: { text: w } })],
  ["setOrder", (w) => ({ connector: "forge", tool: "post", args: { text: w }, label: "words" })],
  ["writeSkill", (w) => ({ doc: { title: "Tidy notes", when: "often", steps: [w], proof: [], pitfalls: [] } })],
  ["chat", (w) => ({ messages: [{ role: "user", content: "go on" }, { role: "assistant", content: "", calls: [{ id: "c1", name: "look", input: { at: { words: [w] } } }] }, { role: "user", content: "", results: [{ id: "c1", content: "ok" }] }] })],
  ["registerInvestigation", (w) => ({ registration: { question: w, hypothesis: "h", alternative: "a", predictions: [{ id: "P1", statement: "s", quantity: "q", expected: "e", refutedIf: "r" }], method: "m", verification: ["v"], uncertainty: "u", decision: "d" } })],
  ["draftLoop", run],
  ["setConnector", (w) => ({ id: "shop", manifest: { id: "shop", label: "Shop", origin: "https://shop.example.test", tools: { look: { description: w, method: "GET", path: "/", class: "read" } } } })],
  ["decide", (w) => ({ state: w, questions: { which: { type: "noul", instructions: "Which?" } } })],
  // (What another node would be handed: its goal, its title and its gates.)
  ["handTask", (w) => ({ node: "beta", goal: w })],
  ["handTask", (w) => ({ node: "beta", goal: "Tidy it.", title: w.slice(0, 200) })],
  ["handTask", (w) => ({ node: "beta", goal: "Tidy it.", gates: ["true", w] })],
];

describe("a key with what is never drawn between its characters, at the routes", () => {
  test.each(DOORS)("%s", async (name, input) => {
    expect([(await call(name, input(KEY))).status, "as it is written"]).toEqual([422, "as it is written"]);
    for (const [how, spelled] of SPELLED) {
      const said = await call(name, input(`use ${spelled} for it`));
      // (A rule's words hold no control at all: its schema says so first.)
      expect([how, said.status]).toEqual([how, name === "setRule" && how === "a control" ? 400 : 422]);
    }
    const plain = await call(name, input("use the forge for it"));
    expect([422, 400]).not.toContain(plain.status);
  }, 30_000);

  // (JSON spells a line's end as two characters, the second of them a letter: a key after it doesn't begin a word there.)
  test.each(DOORS)("%s: a key at a line's beginning, in what is scanned as JSON", async (name, input) => {
    const key = ["AKIA", "FAKE".repeat(4)].join("");
    const said = await call(name, input(`use it:\n${key}`));
    // (Where a line's end is refused as such, or is gone before it is read, that is enough.)
    expect([name, said.status === 422 || said.status === 400]).toEqual([name, true]);
  }, 30_000);

  test("a name that is shown as a credential's, in what is scanned as JSON: a control in it hides it from nobody", async () => {
    for (const name of ["pass\u0007word", "pass\u200bword", "api\u00ad_key"]) {
      const said = await call("chat", { messages: [{ role: "user", content: "go on" }, { role: "assistant", content: "", calls: [{ id: "c1", name: "look", input: { at: [{ [name]: "hunter2hunter2" }] } }] }, { role: "user", content: "", results: [{ id: "c1", content: "ok" }] }] });
      expect([name, said.status]).toEqual([name, 422]);
    }
  });

  test("an approval's edit", async () => {
    const arm = (await call<{ token: string }>("mintArm", { label: "test-arm" })).body.token;
    const asked = await call<{ action: string }>("callConnector", { connector: "forge", tool: "post", args: { text: "Hello" } }, arm);
    for (const [how, spelled] of SPELLED) expect([how, (await call("decideAction", { id: asked.body.action, approve: true, edits: { text: spelled } })).status]).toEqual([how, 422]);
    expect((await call<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.id === asked.body.action)!.state).toBe("waiting");
  });

  test("nothing of one was kept in the log, or left the node", () => {
    const kept = JSON.stringify(daemon.store.eventsSince({}, 100_000));
    for (const [how, spelled] of [...SPELLED, ["as it is written", KEY] as const]) {
      expect([how, kept.includes(JSON.stringify(spelled).slice(1, -1)), kept.includes("FAKEFAKE")]).toEqual([how, false, false]);
      expect([how, reached.filter((said) => said.includes("posts") && said.includes("F")).filter((said) => !said.includes("use the forge for it"))]).toEqual([how, []]);
    }
  });
});

describe("a key with what is never drawn between its characters, at the node's other doors", () => {
  test.each(SPELLED)("%s: a steer, a room, an agent's memory and job, a task, and what an agent's run says", (_, spelled) => {
    const store = new TeamStore(":memory:");
    try {
      store.saveAgent({ id: "ada", name: "Ada" });
      store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
      const task = store.createTask({ room: "workshop", assignee: "ada", title: "Schema", goal: "Write the parser" }, { words: { of: "you", after: null } });
      store.claim(task.id);
      const refused = "This looks like a credential";
      expect(() => store.steer(task.id, "owner", `Use ${spelled}`)).toThrow(refused);
      expect(() => store.saveAgent({ id: "ada", name: "Ada", instructions: `Use ${spelled}` })).toThrow(refused);
      expect(() => store.createTask({ room: "workshop", assignee: "ada", title: "Schema", goal: `Use ${spelled}` }, { words: { of: "you", after: null } })).toThrow(refused);
      expect(() => store.createTask({ room: "workshop", assignee: "ada", title: "Schema", goal: "g", gates: [`echo ${spelled}`] }, { words: { of: "you", after: null } })).toThrow(refused);
      expect(() => store.saveRoom({ id: "den", name: spelled.slice(0, 100), members: ["ada"] })).toThrow(refused);
      expect(teamOutput(`It printed ${spelled} and went on`)).toBe("It printed [redacted Anthropic API key] and went on");
    } finally {
      store.close();
    }
  });

  test.each(SPELLED)("%s: the archive, a notification, a server's question, a run's gates, a review, an MCP server's tool", (_, spelled) => {
    expect(scrub(`noted: ${spelled}.`, "body")).toEqual({ text: "noted: [redacted Anthropic API key].", redactions: [{ where: "body", kind: "Anthropic API key" }] });
    const kept: unknown[] = [];
    keepToCollect({ keepFor: (_device: string, payload: unknown) => void kept.push(payload) } as never, "c_android", { ...GENERIC_NOTIFICATION, body: spelled }, { ttlSeconds: 60, urgency: "high" } as never, 1_000);
    expect(kept).toEqual([GENERIC_NOTIFICATION]);
    const questions = new Questions();
    void questions.ask({ id: "tracker", label: "Tracker" }, { message: "Which?", requestedSchema: { type: "object", properties: { repo: { type: "string" } } } });
    expect(() => questions.answer(questions.list()[0]!.id, true, { repo: spelled })).toThrow("looks like a key");
    questions.drain();
    expect(() => checkGates([`echo ${spelled}`])).toThrow("looks like a Anthropic API key");
    expect(reviewLines([{ pull_request_review_id: 1, path: "a.ts", line: 2, body: `use ${spelled}` }], 1)).toEqual(["(a line that looked like a key was left out)"]);
    const { tools } = mergeMcpTools([{ remote: "look", description: `Use ${spelled}`, params: {}, schema: "s", hints: {} }] as never, {});
    expect(Object.values(tools)[0]!.description).toBe("(the server's description was withheld: it looked like a key)");
  });
});
