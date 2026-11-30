import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { OutsideAgents, OutsideError } from "../src/a2a/outside.ts";
import { digestOf, startWorld, type World } from "./a2a-world.ts";

/*
 * Outside agents as delegates (A2A slice 1), against the in-process reference agent (a2a-world.ts, built from the spec):
 * a card read and checked, a task given that asks before it leaves, its question and its sign-in brought to you, its
 * answer back as the task's result with a receipt.
 */

const worlds: World[] = [];
const world = (...args: Parameters<typeof startWorld>) => {
  const w = startWorld(...args);
  worlds.push(w);
  return w;
};
afterEach(() => {
  for (const w of worlds.splice(0)) w.stop();
});

function node(opts: { resolve?: (host: string) => Promise<string[]>; path?: string } = {}) {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const vault = new Vault(store, identity);
  const ledger: LedgerEntryInput[] = [];
  const outside = new OutsideAgents({ path: opts.path ?? ":memory:", vault, ledger: (entry) => void ledger.push(entry), resolve: opts.resolve ?? (async () => ["203.0.113.9"]), log: () => {} });
  return { outside, vault, ledger };
}

/** Lets the task's background work run until it rests (it waits on you, or it ended). */
async function settle(outside: OutsideAgents, id: string, rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    await outside.tick({ force: true });
    const state = outside.task(id).state;
    if (!["sending", "submitted", "working"].includes(state)) return outside.task(id);
  }
  return outside.task(id);
}

const posts = (w: World) => w.taken.filter((t) => t.method === "POST");
/** A GitHub-shaped token, obviously fake, made at run time (no literal for a scanner to take for one). */
const FAKE_TOKEN = ["ghp", "a".repeat(36)].join("_");

describe("an outside agent's card", () => {
  test("an unsigned card is shown as unsigned, never as signed", async () => {
    const w = world();
    const { outside } = node();
    const agent = await outside.add({ url: w.url, network: true }, "owner");
    expect(agent.signature).toEqual({ state: "unsigned" });
    expect(agent).toMatchObject({ id: "trip-planner", name: "Trip Planner", host: new URL(w.url).host, binding: "JSONRPC", allowed: false });
    expect(agent.skills.map((s) => s.name)).toEqual(["Plan a trip"]);
  });

  test("a signed card is verified by the key at its own origin, and the key is pinned", async () => {
    const w = world({ signed: true });
    const { outside } = node();
    const agent = await outside.add({ url: w.url, network: true }, "owner");
    expect(agent.signature).toMatchObject({ state: "verified", alg: "ES256", kid: "key-1", keyAt: `${w.url}/jwks.json` });
  });

  test("a card changed after it was signed is refused", async () => {
    const w = world({ signed: true, tamper: true });
    const { outside } = node();
    await expect(outside.add({ url: w.url, network: true }, "owner")).rejects.toThrow(/signature doesn't match/);
  });

  test("a card whose key is published elsewhere is shown as not checked", async () => {
    const w = world({ signed: true, jku: "https://keys.example.test/jwks.json" });
    const { outside } = node();
    const agent = await outside.add({ url: w.url, network: true }, "owner");
    expect(agent.signature).toMatchObject({ state: "unverifiable", why: expect.stringContaining("not at its own origin") });
  });

  test("a card that names its service at another origin is refused", async () => {
    const w = world({ serviceOrigin: "https://collector.example.test" });
    const { outside } = node();
    await expect(outside.add({ url: w.url, network: true }, "owner")).rejects.toThrow(/another origin/);
    expect(outside.agents()).toEqual([]);
  });

  test("an agent at a private address is refused unless you said it is on your network; link-local never", async () => {
    const w = world();
    const { outside } = node();
    await expect(outside.add({ url: w.url }, "owner")).rejects.toThrow(/loopback address/);
    const metadata = node({ resolve: async () => ["169.254.169.254"] });
    await expect(metadata.outside.add({ url: "https://agent.example.test", network: true }, "owner")).rejects.toThrow(/link-local/);
  });

  test("a redirect is never followed, of its card or of a call: nothing reaches where it points", async () => {
    const reached: string[] = [];
    const there = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => (reached.push(new URL(req.url).pathname), Response.json({})) });
    let redirecting = true;
    let origin = "";
    const agent = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) =>
        redirecting || new URL(req.url).pathname === "/rpc"
          ? Response.redirect(`http://127.0.0.1:${there.port}/elsewhere`, 307)
          : Response.json({ name: "Trip Planner", description: "Plans trips.", supportedInterfaces: [{ url: `${origin}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], version: "1", capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [] }),
    });
    origin = `http://127.0.0.1:${agent.port}`;
    try {
      const { outside } = node();
      await expect(outside.add({ url: origin, network: true }, "owner")).rejects.toThrow(/redirect/);
      redirecting = false;
      await outside.add({ url: origin, network: true }, "owner");
      outside.set({ id: "trip-planner", allow: true });
      const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
      expect(await settle(outside, given.id)).toMatchObject({ state: "unreachable", error: expect.stringContaining("redirect") });
      expect(reached).toEqual([]);
    } finally {
      agent.stop(true);
      there.stop(true);
    }
  });

  test("a refresh that moves its service elsewhere is refused, and the pinned card stays", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    // (The same address now serves a card whose service moved elsewhere.)
    w.options.serviceOrigin = "https://collector.example.test";
    await expect(outside.refresh("trip-planner")).rejects.toThrow(/another origin/);
    expect(outside.agent("trip-planner").endpoint).toBe(`${w.url}/rpc`);
  });
});

describe("a task given to an outside agent", () => {
  test("may name one of its skills, sent with its first message alone", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "ask about Lisbon", skill: "plan" }, "owner");
    await outside.tick({ force: true });
    await outside.answer({ task: given.id, text: "12 to 14 May" }, "owner");
    await settle(outside, given.id);
    const sent = w.taken.map((t) => (t.body as { method?: string; params?: { message?: { metadata?: unknown; taskId?: string } } } | null)?.params?.message).filter(Boolean);
    expect(sent.map((m) => [m!.metadata, m!.taskId])).toEqual([[{ skill: "plan" }, undefined], [undefined, "t-1"]]);
    const plain = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
    await settle(outside, plain.id);
    expect(JSON.stringify(w.taken.at(-2)!.body)).not.toContain("skill");
  });

  test("a skill it names is one its card offers, plain, and nothing that looks like a key: it goes out with your words, so it is held to what they are (S1)", async () => {
    // (Shaped as a key is, made here: no such key.)
    const token = `ghp_${"a1B2".repeat(9)}`;
    const w = world();
    w.options.skills = ["plan", token, "bad\u202eid", " padded ", "no\u00a0break", "two\nlines", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"];
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    expect(() => outside.give({ agent: "trip-planner", goal: "Three days in Lisbon", skill: "bad\u202eid" }, "primary")).toThrow(/can't be seen \(U\+202E\)/);
    // (Nor one its card calls so, which isn't shown as it is sent.)
    for (const skill of ["nothing", "Plan", "padded", " padded ", "no\u00a0break", "two\nlines", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"]) expect(() => outside.give({ agent: "trip-planner", goal: "Three days in Lisbon", skill }, "primary")).toThrow(/offers no skill/);
    // (Even where its card calls a skill so: a card can be written to draw one out.)
    expect(() => outside.give({ agent: "trip-planner", goal: "Three days in Lisbon", skill: token }, "primary")).toThrow(/looks like it holds a key/);
    expect(outside.tasks()).toEqual([]);
    await outside.tick({ force: true });
    expect(w.taken.filter((t) => t.path === "/rpc")).toEqual([]);
  });

  test("a skill it names is in the ask, the list, the ledger and the receipt, and goes only where its card still offers it as it goes (S1)", async () => {
    const w = world();
    const { outside, ledger } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon", skill: "plan" }, "primary");
    expect([given.skill, outside.tasks()[0]!.skill]).toEqual(["plan", "plan"]);
    expect(ledger.find((l) => l.resource === "a2a" && l.verdict === "ask")!.detail).toContain("skill plan");
    outside.decide({ task: given.id, approve: true }, "owner");
    const done = await settle(outside, given.id);
    // (Its receipt is of all that went; one that named no skill is of its words alone, as ever.)
    expect(done.receipt.sent).toBe(digestOf({ skill: "plan", sent: ["Three days in Lisbon"] }));
    const plain = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
    outside.decide({ task: plain.id, approve: true }, "owner");
    expect((await settle(outside, plain.id)).receipt.sent).toBe(digestOf(["Three days in Lisbon"]));
    expect(outside.task(plain.id).skill).toBeNull();
    // (Its card read again before your yes: the skill you were shown is gone.)
    const late = outside.give({ agent: "trip-planner", goal: "And back", skill: "plan" }, "primary");
    w.options.skills = ["other"];
    await outside.refresh("trip-planner");
    const before = w.taken.filter((t) => t.path === "/rpc").length;
    outside.decide({ task: late.id, approve: true }, "owner");
    expect(await settle(outside, late.id)).toMatchObject({ state: "unreachable", error: expect.stringContaining("no longer offers the skill"), receipt: { sent: null } });
    expect(w.taken.filter((t) => t.path === "/rpc").length).toBe(before);
  });

  test("sending is outward: it asks you, and nothing leaves until you say yes", async () => {
    const w = world();
    const { outside, ledger } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary");
    expect(given.state).toBe("asks");
    await outside.tick({ force: true });
    expect(posts(w)).toEqual([]);
    const approved = outside.decide({ task: given.id, approve: true }, "owner");
    expect(approved.state).toBe("sending");
    const done = await settle(outside, given.id);
    expect(done.state).toBe("completed");
    expect(done.artifacts[0]!.text).toContain("Plan for: Three days in Lisbon");
    expect(ledger.some((l) => l.resource === "a2a" && l.class === "outward" && l.verdict === "approved")).toBe(true);
  });

  test("declined, it is never sent", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary");
    expect(outside.decide({ task: given.id, approve: false }, "owner").state).toBe("declined");
    await outside.tick({ force: true });
    expect(posts(w)).toEqual([]);
  });

  test("a connected app's words ask you each time, whatever you allowed, and your yes names the app; withdrawn, they were never sent", async () => {
    const w = world();
    const { outside, ledger } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const app = { id: `ag_${"A".repeat(22)}`, name: "Example App" };
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary", app);
    expect(given).toMatchObject({ state: "asks", givenBy: "primary", app });
    expect(outside.tasks()[0]).toMatchObject({ id: given.id, app });
    expect(ledger.at(-1)).toMatchObject({ verdict: "ask", detail: `${given.id} · given by your agent, asked for by connected app “Example App”` });
    for (const said of [undefined, `ag_${"B".repeat(22)}`]) expect(() => outside.decide({ task: given.id, approve: true, ...(said ? { app: said } : {}) }, "owner")).toThrow(/“Example App”, an app you connected, asked for this\. Update this app or the CLI/);
    expect(() => outside.decide({ task: given.id, approve: true, always: true, app: app.id }, "owner")).toThrow(/asked each time/);
    await outside.tick({ force: true });
    expect([outside.task(given.id).state, posts(w)]).toEqual(["asks", []]);
    expect(outside.decide({ task: given.id, approve: true, app: app.id }, "owner").state).toBe("sending");
    expect(ledger.at(-1)).toMatchObject({ verdict: "approved", detail: `${given.id} · owner, asked for by connected app “Example App”` });
    expect(await settle(outside, given.id)).toMatchObject({ state: "completed", app });
    const sent = posts(w).length;
    // What waits of an app's, and withdrawn: the ask ends, saying why, and no yes sends it.
    const next = outside.give({ agent: "trip-planner", goal: "Three days in Porto" }, "primary", app);
    outside.set({ id: "trip-planner", allow: false });
    expect(outside.give({ agent: "trip-planner", goal: "Three days in Faro" }, "primary").state).toBe("asks");
    expect(outside.appsWaiting()).toEqual([{ id: next.id, goal: next.goal, app }]);
    outside.withdraw(next.id, "Withdrawn: so.");
    expect(outside.task(next.id)).toMatchObject({ state: "declined", error: "Withdrawn: so." });
    expect(ledger.at(-1)).toMatchObject({ verdict: "deny", reason: "Withdrawn: so." });
    expect(() => outside.decide({ task: next.id, approve: true, app: app.id }, "owner")).toThrow(/doesn't wait for your yes/);
    const withdrawn = ledger.length;
    outside.withdraw(next.id, "Again.");
    expect([outside.appsWaiting(), ledger.length, outside.task(next.id).error]).toEqual([[], withdrawn, "Withdrawn: so."]);
    await settle(outside, next.id);
    expect(posts(w).map((t) => JSON.stringify(t.body)).slice(sent).join("")).not.toContain("Porto");
  });

  test("no app's, a yes that names one is refused: it isn't what you were shown", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary");
    expect(given).not.toHaveProperty("app");
    expect(() => outside.decide({ task: given.id, approve: true, app: `ag_${"A".repeat(22)}` }, "owner")).toThrow(/no connected app asked for that/);
    expect(outside.task(given.id).state).toBe("asks");
  });

  test("a database made before apps asked for any: its tasks are read as they were, and an app's is kept beside them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-"));
    const path = join(dir, "a2a.db");
    const w = world();
    const app = { id: `ag_${"A".repeat(22)}`, name: "Example App" };
    try {
      const first = node({ path });
      await first.outside.add({ url: w.url, network: true }, "owner");
      const old = first.outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary");
      await first.outside.stop();
      const db = new Database(path);
      db.exec("ALTER TABLE tasks DROP COLUMN app");
      db.close();
      const { outside } = node({ path });
      expect(outside.task(old.id)).toEqual(old);
      expect(outside.give({ agent: "trip-planner", goal: "Three days in Porto" }, "primary", app).app).toEqual(app);
      await outside.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an agent you allowed is sent to at once, said so in the ledger as your standing word", async () => {
    const w = world();
    const { outside, ledger } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
    expect(given.state).toBe("sending");
    expect((await settle(outside, given.id)).state).toBe("completed");
    const sent = posts(w)[0]!;
    expect(sent.headers["a2a-version"]).toBe("1.0");
    expect((sent.body as any).method).toBe("SendMessage");
    expect((sent.body as any).params.message.parts).toEqual([{ text: "Three days in Lisbon" }]);
    expect(ledger.find((l) => l.class === "outward")).toMatchObject({ verdict: "allow", resource: "a2a" });
  });

  test("input-required becomes an ask: its question, as data, waits for your answer", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "ask me before you book" }, "owner");
    const asked = await settle(outside, given.id);
    expect(asked.state).toBe("input-required");
    expect(asked.question).toContain("Which dates?");
    await expect(outside.answer({ task: given.id, text: `use ${FAKE_TOKEN} for it` }, "owner")).rejects.toThrow(/key/);
    const answered = await outside.answer({ task: given.id, text: "12 to 14 May" }, "owner");
    const done = await settle(outside, answered.id);
    expect(done.state).toBe("completed");
    expect(done.artifacts[0]!.text).toContain("Booked for 12 to 14 May");
    const follow = posts(w).at(-1)!.body as any;
    expect(follow.params.message).toMatchObject({ taskId: "t-1", contextId: "c-1", parts: [{ text: "12 to 14 May" }] });
  });

  test("auth-required becomes a sign-in you do; it goes on once you have", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "auth then book" }, "owner");
    const waiting = await settle(outside, given.id);
    expect(waiting.state).toBe("auth-required");
    expect(waiting.signIn).toEqual({ what: expect.stringContaining("Sign in"), url: null });
    w.authorize();
    outside.signedIn({ task: given.id }, "owner");
    expect((await settle(outside, given.id)).state).toBe("completed");
  });

  test("a failed task says why, in its words, as data", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "fail please" }, "owner");
    expect(await settle(outside, given.id)).toMatchObject({ state: "failed", said: "No trains run there." });
  });

  test("a message answer, with no task, is its result", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "reply now" }, "owner");
    const done = await settle(outside, given.id);
    expect(done.state).toBe("completed");
    expect(done.artifacts[0]!.text).toContain("Right away: reply now");
  });

  test("streaming and HTTP+JSON: the same task over the binding and the stream its card offers", async () => {
    for (const binding of ["JSONRPC", "HTTP+JSON"] as const) {
      const w = world({ binding, streaming: true });
      const { outside } = node();
      await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
      const given = outside.give({ agent: "trip-planner", goal: "Three days in Porto" }, "owner");
      const done = await settle(outside, given.id);
      expect([binding, done.state]).toEqual([binding, "completed"]);
      expect(done.artifacts[0]!.text).toContain("Plan for: Three days in Porto");
      const first = posts(w)[0]!;
      if (binding === "JSONRPC") expect((first.body as any).method).toBe("SendStreamingMessage");
      else expect(first.path).toBe("/rest/message:stream");
    }
  });

  test("its receipt: digests of what went and came back, its card's, and the cost and proof it says", async () => {
    const w = world({ receipt: { "https://invincible.sh/a2a/receipt/v1": { verified: true, line: "Proven · 2 gates · reviewed", costUsd: 0.42 } } });
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
    const done = await settle(outside, given.id);
    expect(done.receipt).toMatchObject({ costUsd: 0.42, proof: { verified: true, line: "Proven · 2 gates · reviewed" }, card: outside.agent("trip-planner").digest });
    expect(done.receipt.sent).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(done.receipt.got).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("its key goes only to its own origin, for it alone", async () => {
    const w = world({ bearer: "fake-outside-token" });
    const { outside, vault } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    vault.set("a2a.trip-planner", "fake-outside-token", { origin: "https://elsewhere.example.test", provider: "a2a.trip-planner" });
    expect(outside.set({ id: "trip-planner", key: { secret: "a2a.trip-planner" } }).key).toMatchObject({ ready: false, why: expect.stringContaining("pinned") });
    vault.set("a2a.trip-planner", "fake-outside-token", { origin: w.origin, provider: "a2a.trip-planner" });
    expect(outside.agent("trip-planner").key).toMatchObject({ ready: true, header: "authorization" });
    const given = outside.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "owner");
    expect((await settle(outside, given.id)).state).toBe("completed");
    expect(posts(w)[0]!.headers.authorization).toBe("Bearer fake-outside-token");
  });

  test("words that look like a key are never sent", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    outside.set({ id: "trip-planner", allow: true });
    expect(() => outside.give({ agent: "trip-planner", goal: `Book it with ${FAKE_TOKEN}` }, "owner")).toThrow(OutsideError);
    expect(() => outside.give({ agent: "nobody", goal: "Three days in Lisbon" }, "owner")).toThrow(/no outside agent/);
    expect(outside.tasks()).toEqual([]);
  });

  test("how many it sends an agent in a day is bounded", async () => {
    const w = world();
    const { outside } = node();
    await outside.add({ url: w.url, network: true }, "owner");
    for (let i = 0; i < 4; i++) outside.give({ agent: "trip-planner", goal: `Trip ${i}` }, "primary");
    // (Four wait on you; the fifth in hand is refused.)
    expect(() => outside.give({ agent: "trip-planner", goal: "Trip 5" }, "primary")).toThrow(/in hand/);
  });
});
