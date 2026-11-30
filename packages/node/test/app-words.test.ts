import { describe, expect, test } from "bun:test";
import { newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { giveBack, reviewBack } from "../src/ci-back.ts";
import { OutcomeRunner } from "../src/outcomes.ts";
import { TeamStore } from "../src/team-store.ts";
import { TeamService } from "../src/team.ts";

/*
 * A connected app's words stay the app's, whatever work they are carried into (the re-review of 30 November): a fix of what
 * it had shipped, its work given again, its words in an agent's or the primary's proposal, and a conversation resumed.
 */
const APP = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
const ART = "art_AAAAAAAAAAAAAAAAAAAAAA";
const PULL = { action: "a_ship1", connector: "github", owner: "acme", repo: "units", branch: "invincible/units", artifact: ART, pr: 12, at: 0 };
const asked = { of: "app", app: APP } as const;
const its = { of: "primary", after: null } as const;

function world(service: Partial<ConstructorParameters<typeof TeamService>[0]> = {}) {
  const identity = newNodeIdentity();
  const mind = new LedgerStore(":memory:");
  foundFleet(mind, identity, { fleetName: "home", nodeName: "desk" });
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const store = new TeamStore(":memory:", () => clock.now);
  store.saveAgent({ id: "ada", name: "Ada", repository: "https://github.com/acme/units" });
  store.saveAgent({ id: "lin", name: "Lin" });
  store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"], turnBudget: 8 });
  const team: TeamService = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "ok" }), ...service });
  const outcomes = new OutcomeRunner({ store, service: () => team, mind, identity, brain: () => ({ store: mind, vault: undefined as never }), prices: () => ({}), log: () => {} });
  const deps = { store, service: () => team, outcomes: () => outcomes, declined: () => false };
  const ask = (title = "Tidy", goal = `${title} every note of the importer, and say what changed.`) => team.createTask({ room: store.direct("ada").id, assignee: "ada", title, goal, gates: ["bun test"], budgetUsd: 2 }, { words: asked });
  const said = (f: () => unknown): string => { try { const got = f() as { status?: string } | null; return got === null ? "waits" : (got.status ?? "given"); } catch (error) { return (error as Error).message; } };
  const chat = (text = "@lin propose this", room = "workshop") => store.post({ room, text }, { primary: true }).chainId;
  return { store, team, deps, clock, ask, said, chat };
}

describe("N2: what fixes an app's shipped work is the app's", () => {
  const shipped = () => {
    const w = world();
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    w.store.finish(task.id, "done", null, { verified: true, output: "Done.", changes: { artifact: ART, files: 2, base: "0".repeat(40) } });
    return { ...w, task };
  };
  const fixOf = (w: ReturnType<typeof shipped>) => w.store.fixesOf("acme", "units", "invincible/units").at(-1)!;

  test("a fix of its failing checks, approved as the work was", () => {
    const w = shipped();
    expect(giveBack(w.deps as never, PULL as never, { head: "1".repeat(40), failing: ["test"], lines: [] })?.fixing).toBeTruthy();
    expect(fixOf(w)).toMatchObject({ givenBy: "primary", app: { ...APP, approved: w.clock.now } });
    expect(fixOf(w).app!.began).toBeUndefined();
  });

  test("a fix of what its review asked, and of a conflict with its base", () => {
    const review = shipped();
    reviewBack(review.deps as never, PULL as never, { id: 7, head: "2".repeat(40), by: "lead", body: "Rename it.", lines: [] } as never);
    expect(fixOf(review)?.app).toMatchObject(APP);
    const conflict = shipped();
    giveBack(conflict.deps as never, PULL as never, { head: "3".repeat(40), failing: [], lines: [], conflict: "4".repeat(40) } as never);
    expect(fixOf(conflict)?.app).toMatchObject(APP);
  });

  test("a step of an outcome's fixed is the app's too, and work that isn't an app's has none", () => {
    const w = world();
    const yours = w.team.createTask({ room: w.store.direct("ada").id, assignee: "ada", title: "Yours", goal: "Yours.", budgetUsd: 2 }, { words: { of: "you", after: null } });
    w.store.finish(yours.id, "done", null, { verified: true, output: "Done.", changes: { artifact: ART, files: 2, base: "0".repeat(40) } });
    giveBack(w.deps as never, PULL as never, { head: "1".repeat(40), failing: ["test"], lines: [] });
    expect(w.store.fixesOf("acme", "units", "invincible/units").at(-1)!.app).toBeUndefined();
  });
});

describe("N11: a resume gives each piece of work a conversation of its own", () => {
  const cutOff = (store: TeamStore, id: string) => { store.claim(id); store.finish(id, "interrupted", "Paused by you."); };
  const scene = () => {
    const w = world();
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    cutOff(w.store, task.id);
    const mine = w.store.post({ room: task.room, text: "my own words" }, { asker: { kind: "admin" } });
    const heard = w.store.deliveries(task.room).find((d) => d.trigger === mine.id)!;
    cutOff(w.store, heard.id);
    return { ...w, task, heard };
  };

  for (const select of ["agent", "room"] as const) test(`of an ${select}: your message isn't the app's, and the app's task is`, () => {
    const w = scene();
    w.team.control(select === "agent" ? { agent: "ada", action: "resume" } : { room: w.task.room, action: "resume" });
    const [job, work] = [w.store.job(w.heard.id)!, w.store.job(w.task.id)!];
    expect([job.status, work.status]).toEqual(["queued", "queued"]);
    expect(job.chainId).not.toBe(work.chainId);
    expect([w.store.appOfChain(job.chainId), w.store.appOfChain(work.chainId)]).toEqual([null, expect.objectContaining(APP)]);
    expect(w.store.createTask({ room: w.task.room, assignee: "ada", title: "From my words", goal: "Go.", budgetUsd: 1 }, { words: { of: "agent", agent: "ada", chainId: job.chainId } }).app).toBeUndefined();
  });

  test("a conversation its words began stays the app's after its task has moved to another, and resumed or taken up by itself", () => {
    const w = world();
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    const first = w.store.task(task.id)!.chainId;
    const said = w.store.post({ room: "workshop", text: "@lin take this" }, { agent: "ada", chainId: first });
    const heard = w.store.deliveries("workshop").find((d) => d.trigger === said.id)!;
    cutOff(w.store, task.id);
    cutOff(w.store, heard.id);
    w.team.control({ task: task.id, action: "resume" });
    expect(w.store.task(task.id)!.chainId).not.toBe(first);
    expect(w.store.appOfChain(first)).toMatchObject(APP);
    w.team.control({ room: "workshop", action: "resume" });
    expect(w.store.appOfChain(w.store.job(heard.id)!.chainId)).toMatchObject(APP);
    // Cut off by a restart, and taken up again by itself.
    w.store.claim(heard.id);
    w.store.interruptForRestart(heard.id, w.clock.now, 1);
    w.clock.now += 60_000;
    expect(w.store.resumeRestarted()).toBe(1);
    expect(w.store.appOfChain(w.store.job(heard.id)!.chainId)).toMatchObject(APP);
  });

  test("passed on, declined and named nowhere: your resume of it is its first yes, though you approved what it came from", () => {
    const w = world();
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    const passed = w.store.createTask({ room: task.room, assignee: "ada", title: "Passed on", goal: "On.", budgetUsd: 1 }, { words: { of: "agent", agent: "ada", chainId: w.store.task(task.id)!.chainId } });
    expect(passed.app).toEqual(APP);
    w.team.control({ task: passed.id, action: "stop" });
    expect(w.said(() => w.team.control({ task: passed.id, action: "resume" }))).toContain("asked for this");
  });
});
