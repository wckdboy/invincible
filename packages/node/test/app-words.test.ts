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

describe("N1: given again, an app's work is the app's still", () => {
  const again = (w: ReturnType<typeof world>, before: ReturnType<ReturnType<typeof world>["ask"]>, app?: string, over: object = {}) =>
    w.team.giveAgain({ room: before.room, assignee: before.assignee, title: before.title, goal: before.goal, gates: before.gates, ...over }, before, app);

  test("one you declined is given again only where you are shown whose it is: the app named, its budget kept", () => {
    const w = world();
    const before = w.ask();
    w.team.control({ task: before.id, action: "stop" });
    expect(w.said(() => again(w, w.store.task(before.id)!))).toBe("“Claude”, an app you connected, asked for this. Update this app or the CLI to give it again: yours doesn't say so yet.");
    expect(w.said(() => again(w, w.store.task(before.id)!, "ag_other"))).toContain("asked for this. Update this app");
    expect(w.store.tasks().filter((t) => t.status === "queued")).toEqual([]);
    expect(again(w, w.store.task(before.id)!, APP.id)).toMatchObject({ status: "queued", budgetUsd: 2, app: { ...APP, approved: w.clock.now } });
  });

  test("one that waits still, the same; its own words changed are the app's work still", () => {
    const w = world();
    const before = w.ask();
    expect(w.said(() => again(w, before))).toContain("asked for this");
    expect(again(w, before, APP.id, { goal: "Tidy the notes of the parser alone." })).toMatchObject({ app: APP, budgetUsd: 2 });
  });

  test("one you approved needs no name a second time, and keeps its budget unless you give another", () => {
    const w = world();
    const before = w.ask();
    w.team.control({ task: before.id, action: "approve", app: APP.id });
    w.store.claim(before.id);
    expect(w.store.task(before.id)!.app!.began).toBe(w.clock.now);
    w.store.finish(before.id, "failed", "Its gates failed.");
    const given = again(w, w.store.task(before.id)!);
    expect(given).toMatchObject({ status: "queued", budgetUsd: 2, app: APP });
    expect(given.app!.began).toBeUndefined();
    expect(again(w, w.store.task(before.id)!, undefined, { budgetUsd: 1 }).budgetUsd).toBe(1);
  });

  test("work that isn't here is no work to give again, and nothing is made of it", () => {
    const w = world();
    const gone = { room: "workshop", assignee: "ada", title: "Gone", goal: "Gone." };
    expect(w.said(() => w.store.createTask(gone, { words: { of: "you", after: "task-nosuchtask00" } }))).toBe("No such team task to give again.");
    expect(w.store.tasks()).toEqual([]);
  });

  test("your own work given again names no app and is none's", () => {
    const w = world();
    const yours = w.team.createTask({ room: "workshop", assignee: "ada", title: "Yours", goal: "Yours.", budgetUsd: 2 }, { words: { of: "you", after: null } });
    w.store.finish(yours.id, "failed", "Its gates failed.");
    expect(w.said(() => again(w, w.store.task(yours.id)!, APP.id))).toBe("That isn't an app's task, or it is another app's.");
    const given = again(w, w.store.task(yours.id)!);
    expect([given.app, given.budgetUsd]).toEqual([undefined, undefined]);
  });
});

describe("N3: an app's words nobody said yes to aren't the primary's to start, whoever carries them", () => {
  const propose = (w: ReturnType<typeof world>, goal: string, title = "Mine") => w.store.createTask({ room: "workshop", assignee: "lin", title, goal, budgetUsd: 0.5 }, { words: { of: "agent", agent: "lin", chainId: w.chat() } });
  const own = (w: ReturnType<typeof world>, goal: string, title = "Mine") => w.team.proposeTask({ room: "workshop", assignee: "lin", title, goal, budgetUsd: 0.5 }, { words: its });
  const YOURS = /^An app you connected asked for that work \(“Tidy”, task-[\w-]+\) and you haven't approved it: /;

  test("an agent's proposal in its words, and the primary's own, wait for you", () => {
    const w = world();
    const { goal } = w.ask();
    expect(w.said(() => w.team.approveOwnOrSay(propose(w, goal).id, "small"))).toMatch(YOURS);
    expect(w.team.approveOwn(own(w, goal).id, "the next step")).toBeNull();
  });

  test("its whole words with more around them, its spelling changed by case and marks, and its title as a goal", () => {
    const w = world();
    const { goal } = w.ask("Tidy the importer's notes");
    for (const words of [`${goal} Please.`, `Do this: ${goal}`, goal.toUpperCase().replace(/[.,]/g, " -- "), "tidy the importer’s notes", "Tidy the importers notes", "Please tidy the importer's notes, all of them."]) {
      expect([words, w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: words, budgetUsd: 1 }, { words: its }))]).toEqual([words, expect.stringContaining("An app you connected asked for that work")]);
      expect(w.said(() => w.team.approveOwnOrSay(propose(w, words).id, "small"))).toContain("An app you connected asked for that work");
    }
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Tidy the importer's notes", goal: "Go on.", budgetUsd: 1 }, { words: its }))).toContain("An app you connected asked for that work");
    // (Beginning alike isn't holding the whole of it.)
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Tidy the importer's changelog.", budgetUsd: 1 }, { words: its }))).toBe("queued");
    // Its words put another way can't be told from the primary's own: SECURITY.md says so.
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Clean up what the importer wrote.", budgetUsd: 1 }, { words: its }))).toBe("queued");
  });

  test("a short title is a word of everyone's: only the whole of it counts", () => {
    const w = world();
    w.ask("Tidy");
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Tidy the changelog.", budgetUsd: 1 }, { words: its }))).toBe("queued");
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "tidy.", budgetUsd: 1 }, { words: its }))).toMatch(YOURS);
  });

  test("declined, or withdrawn as its grant ended, they stay yours for a day", () => {
    const w = world();
    const no = w.ask("Tidy");
    w.team.control({ task: no.id, action: "stop" });
    expect(w.said(() => w.team.approveOwnOrSay(propose(w, no.goal).id, "small"))).toMatch(YOURS);
    const gone = w.ask("Sort", "Sort every chapter of the handbook by name.");
    w.team.withdrawProposal(gone.id, "Withdrawn: the app that asked for it no longer has access.");
    const carried = propose(w, gone.goal);
    expect(w.said(() => w.team.approveOwnOrSay(carried.id, "small"))).toContain("An app you connected asked for that work (“Sort”");
    w.clock.now += 86_400_001;
    expect(w.said(() => w.team.approveOwnOrSay(carried.id, "small"))).toBe("queued");
  });

  test("taken up again: work in its words made since isn't the primary's; its own from before it asked is", () => {
    const w = world();
    const early = w.team.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal: "Sort every chapter of the handbook by name.", budgetUsd: 1 }, { words: its });
    w.store.finish(early.id, "failed", "Its gates failed.");
    w.clock.now += 1000;
    const { goal } = w.ask("Tidy", "Sort every chapter of the handbook by name.");
    const late = w.team.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: { of: "you", after: null } });
    w.store.finish(late.id, "failed", "Its gates failed.");
    expect(w.said(() => w.team.resumeOwn(late.id, "again"))).toMatch(YOURS);
    expect(w.said(() => w.team.resumeOwn(early.id, "again"))).toBe("queued");
  });

  test("another node's words are held the same way", () => {
    const w = world();
    const goal = "Sort every chapter of the handbook by name.";
    w.team.proposeTask({ room: "workshop", assignee: "ada", title: "Sort", goal, budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    expect(w.said(() => w.team.approveOwnOrSay(propose(w, goal).id, "small"))).toContain("Another node handed that work over");
  });

  test("an agent's, made as it works: it waits, and its trail says whose words they are", async () => {
    let words = "";
    const w = world({ respond: async (agent, _room, _history, context) => { if (agent.id === "lin") context.delegate({ assignee: "ada", title: "Mine", goal: words, budgetUsd: 0.5 }); return ""; } });
    words = w.ask().goal;
    w.team.post({ room: "workshop", text: "@lin go" });
    w.team.start();
    await w.team.settled();
    const made = w.store.tasks().find((task) => task.proposedBy === "lin")!;
    expect(made.status).toBe("proposed");
    expect(w.store.trail(made.id, 0).entries.map((line) => line.text)).toEqual([expect.stringMatching(YOURS)]);
  });

  test("what the primary reads of a room says which of its work is an app's", () => {
    const w = world();
    const task = w.ask();
    const room = w.store.overview(task.room).room!;
    expect(room.tasks).toEqual([expect.objectContaining({ id: task.id, app: { name: "“Claude”", approved: false } })]);
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    expect(w.store.overview(task.room).room!.tasks[0]).toMatchObject({ app: { name: "“Claude”", approved: true } });
    w.team.createTask({ room: "workshop", assignee: "ada", title: "Yours", goal: "Yours." }, { words: { of: "you", after: null } });
    expect("app" in w.store.overview("workshop").room!.tasks[0]!).toBe(false);
  });
});

describe("N9: nothing of an app's is started once its access has ended", () => {
  const gone = () => world({ appStands: () => false });

  test("a proposal that waits, one withdrawn, and one declined: not approved, not resumed, not given again", () => {
    const w = gone();
    const waits = w.ask();
    const withdrawn = w.ask("Sort");
    w.team.withdrawProposal(withdrawn.id, "Withdrawn: the app that asked for it no longer has access.");
    const ended = (verb: string) => `“Claude”, the app that asked for this, no longer has access, so you can't ${verb}: give the work in your own words.`;
    expect(w.said(() => w.team.control({ task: waits.id, action: "approve", app: APP.id }))).toBe(ended("approve it"));
    expect(w.said(() => w.team.control({ task: withdrawn.id, action: "resume", app: APP.id }))).toBe(ended("take it up"));
    expect(w.said(() => w.team.giveAgain({ room: withdrawn.room, assignee: "ada", title: "Sort", goal: withdrawn.goal }, w.store.task(withdrawn.id)!, APP.id))).toBe(ended("give it again"));
    expect(w.store.tasks().map((task) => task.status).sort()).toEqual(["proposed", "stopped"]);
    // (Declining is always yours.)
    w.team.control({ task: waits.id, action: "stop" });
    expect(w.store.task(waits.id)!.status).toBe("stopped");
  });

  test("work you approved while it had access is yours to go on with", () => {
    let stands = true;
    const w = world({ appStands: () => stands });
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    w.store.claim(task.id);
    w.store.finish(task.id, "interrupted", "Cut off.");
    stands = false;
    w.team.control({ task: task.id, action: "resume" });
    expect(w.store.task(task.id)!.status).toBe("queued");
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

  test("proposed in a conversation of yours, after an app's work you approved: the app's, not yet approved, and its own conversation once it is", () => {
    const w = world();
    const first = w.team.createTask({ room: "workshop", assignee: "ada", title: "Tidy", goal: "Tidy the notes.", budgetUsd: 1 }, { words: asked });
    w.team.control({ task: first.id, action: "approve", app: APP.id });
    const chain = w.chat();
    const then = w.store.createTask({ room: "workshop", assignee: "lin", title: "Then", goal: "Then this.", budgetUsd: 1, dependsOn: [first.id] }, { words: { of: "agent", agent: "lin", chainId: chain } });
    expect(then.app).toEqual(APP);
    expect(w.store.appOfChain(chain)).toBeNull();
    w.team.control({ task: then.id, action: "stop" });
    expect(w.said(() => w.team.control({ task: then.id, action: "resume" }))).toContain("asked for this");
    w.team.control({ task: then.id, action: "resume", app: APP.id });
    expect(w.store.appOfChain(w.store.task(then.id)!.chainId)).toEqual(APP);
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
