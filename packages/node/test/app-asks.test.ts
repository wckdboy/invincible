import { afterEach, describe, expect, test } from "bun:test";
import { TeamStore } from "../src/team-store.ts";
import { TeamError, TeamService, type TeamServiceOptions } from "../src/team.ts";

/*
 * A task a connected app asked for (docs/CONNECTED-APPS.md) is a proposal only you approve: the primary's own yes, which
 * takes an agent's proposal within its money, refuses it whatever it would spend, as it refuses another node's. And what
 * an app committed is the budgets of what it asked for, those you declined aside.
 */

const open: { store: TeamStore; service: TeamService }[] = [];
afterEach(async () => {
  for (const { store, service } of open.splice(0)) {
    await service.stop();
    store.close();
  }
});

const APP = "app:ag_AAAAAAAAAAAAAAAAAAAAAA";
const NAMED = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Example App" };

function setup(options: Partial<Omit<TeamServiceOptions, "store">> = {}) {
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const store = new TeamStore(":memory:", () => clock.now);
  for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
  store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"], turnBudget: 8 });
  const ran: { title: string; goal: string; givenBy?: string; app?: unknown }[] = [];
  const service = new TeamService({
    store,
    respond: async () => "",
    executeTask: async (_agent, { title, goal, givenBy, app }) => {
      ran.push({ title, goal, ...(givenBy ? { givenBy } : {}), ...(app ? { app } : {}) });
      return { verified: true, output: "Verified" };
    },
    ...options,
  });
  open.push({ store, service });
  const ask = (title = "Tidy", room = service.direct("ada").id) => service.proposeTask({ room, assignee: "ada", title, goal: `${title}: an app's words.`, budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } });
  return { store, service, ran, ask, clock };
}

test("the primary can't approve what an app asked for, however little it would spend", () => {
  const { store, service } = setup();
  const room = service.direct("ada");
  const task = service.proposeTask({ room: room.id, assignee: "ada", title: "Tidy", goal: "Tidy the README.", budgetUsd: 0.1 }, { words: { of: "app", app: { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Example App" } } });
  expect(task.status).toBe("proposed");
  expect(() => service.approveOwnOrSay(task.id, "it looks small")).toThrow(TeamError);
  expect(service.approveOwn(task.id, "it looks small")).toBeNull();
  expect(store.task(task.id)!.status).toBe("proposed");
});

test("what an app committed: what it asked for in the day, those you declined aside", () => {
  const { store, service } = setup();
  const room = service.direct("ada");
  const by = "app:ag_AAAAAAAAAAAAAAAAAAAAAA";
  const first = service.proposeTask({ room: room.id, assignee: "ada", title: "One", goal: "One.", budgetUsd: 1 }, { words: { of: "app", app: NAMED } });
  service.proposeTask({ room: room.id, assignee: "ada", title: "Two", goal: "Two.", budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } });
  service.proposeTask({ room: room.id, assignee: "ada", title: "Other", goal: "Another app's.", budgetUsd: 4 }, { words: { of: "app", app: { id: "ag_BBBBBBBBBBBBBBBBBBBBBB", name: "Example App" } } });
  expect(store.asked(by, 0)).toMatchObject({ usd: 1.5, waiting: 2 });
  service.control({ task: first.id, action: "stop" });
  expect(store.asked(by, 0)).toMatchObject({ usd: 0.5, waiting: 1 });
  expect(store.asked(by, Date.UTC(2027, 0, 1))).toMatchObject({ usd: 0, waiting: 0, tasks: [] });
});

// L3: what you stopped before it was ever started was never spent; what ran, or was cut off as it began, may have been.
test("whether a task an app asked for ever began is kept, through a stop, a restart and a resume", async () => {
  let stop: (() => void) | undefined;
  const { store, service, ask, clock } = setup({ executeTask: async (_a, _t, context) => { await new Promise<void>((resolve) => { stop = resolve; context.signal.addEventListener("abort", () => resolve()); }); return { verified: false, output: "" }; } });
  const [declined, queued, ran] = [ask("Declined"), ask("Queued"), ask("Ran")];
  service.control({ task: declined.id, action: "stop" });
  expect(store.neverBegan(declined.id)).toBe(true);
  service.control({ task: queued.id, action: "approve", app: NAMED.id });
  service.control({ task: queued.id, action: "stop" });
  expect([store.task(queued.id)?.status, store.neverBegan(queued.id)]).toEqual(["stopped", true]);
  service.control({ task: ran.id, action: "approve", app: NAMED.id });
  service.start();
  for (let i = 0; i < 100 && !stop; i++) await Bun.sleep(1);
  service.control({ task: ran.id, action: "stop" });
  await service.settled();
  // (Stopped mid-run, with no record of its run kept.)
  expect([store.task(ran.id)?.status, store.task(ran.id)?.record, store.neverBegan(ran.id)]).toEqual(["stopped", undefined, false]);
  expect(store.neverBegan("task-unknown")).toBe(false);
  // When it first began stays when, run again.
  const began = store.task(ran.id)!.app!.began;
  clock.now += 60_000;
  service.control({ task: ran.id, action: "resume" });
  stop = undefined;
  for (let i = 0; i < 100 && !stop; i++) await Bun.sleep(1);
  service.control({ task: ran.id, action: "stop" });
  await service.settled();
  expect([began !== undefined, store.task(ran.id)!.app!.began]).toEqual([true, began]);
  // One declined and resumed is no longer given back while it waits, runs or ends.
  service.control({ task: declined.id, action: "resume", app: NAMED.id });
  expect(store.neverBegan(declined.id)).toBe(false);
});

// M4: what an app has open when its grant ends.
test("an app's open proposals, its own and what follows from them, are known by its grant; another's and yours aren't", () => {
  const { store, service, ask } = setup();
  const [a, b] = [ask("A"), ask("B", "workshop")];
  service.proposeTask({ room: "workshop", assignee: "ada", title: "Other", goal: "Another app's.", budgetUsd: 1 }, { words: { of: "app", app: { id: "ag_BBBBBBBBBBBBBBBBBBBBBB", name: "Example App" } } });
  service.proposeTask({ room: "workshop", assignee: "ada", title: "Its own", goal: "Yours.", budgetUsd: 1 }, { words: { of: "primary", after: null } });
  const passedOn = store.createTask({ room: "workshop", assignee: "lin", title: "Passed on", goal: "On.", budgetUsd: 0.5 }, { words: { of: "agent", agent: "ada", chainId: b.chainId } });
  const approved = ask("Approved");
  service.control({ task: approved.id, action: "approve", app: NAMED.id });
  expect(store.appsOpen().map((t) => [t.id, t.app!.id]).filter(([, app]) => app === NAMED.id).map(([id]) => id).sort()).toEqual([a.id, b.id, passedOn.id].sort());
  expect(store.appsOpen()).toHaveLength(4);
});

// The security review of 30 November 2026, H1: run to done by each of these, with no yes of yours.
describe("the primary gets no task an app asked for run", () => {
  const YOURS = "An app you connected asked for it";
  test("it never declines one, and so can't take up or give again what it declined", async () => {
    const { store, service, ran, ask } = setup();
    const task = ask();
    expect(() => service.declineOwn(task.id, "not now")).toThrow(`${YOURS}: declining it is yours alone.`);
    expect(store.task(task.id)?.status).toBe("proposed");
    service.start();
    await service.settled();
    expect(ran).toEqual([]);
  });

  test("however one ended before you approved it, taking it up or giving it again is yours", async () => {
    const { store, service, ran, ask } = setup();
    for (const [status, error] of [["stopped", "Declined by your agent: an older node's word"], ["stopped", "Its grant ended."], ["failed", "Its gates failed."], ["interrupted", "The node stopped."]] as const) {
      const task = ask(`Ended ${status} ${error}`);
      store.finish(task.id, status, error);
      expect(() => service.resumeOwn(task.id, "try again")).toThrow(`${YOURS} and you haven't approved it: taking it up is yours.`);
      expect(() => service.againOwn(task.id, { why: "try again" })).toThrow(`${YOURS} and you haven't approved it: giving it again is yours.`);
      expect(() => service.againOwn(task.id, { why: "in other words", goal: "The same, said another way." })).toThrow("giving it again is yours");
    }
    service.start();
    await service.settled();
    expect(ran).toEqual([]);
    expect(store.tasks().filter((t) => t.givenBy === "primary")).toEqual([]);
  });

  test("nor gives its words as a task of its own, while it waits or in the day after it ended unapproved", () => {
    const { store, service, ask, clock } = setup();
    const give = (goal: string) => service.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: { of: "primary", after: null } });
    const waiting = ask("Waiting");
    expect(() => give(waiting.goal)).toThrow("An app you connected asked for that work");
    expect(() => give(`  ${waiting.goal.toUpperCase()}\n`)).toThrow("An app you connected asked for that work");
    const ended = ask("Ended");
    store.finish(ended.id, "stopped", "Its grant ended.");
    expect(() => give(ended.goal)).toThrow("An app you connected asked for that work");
    expect(give("Other work.").status).toBe("queued");
    // A day on, one that still waits is still yours; one that ended isn't kept from it for ever.
    clock.now += 86_400_000 + 1;
    expect(() => give(waiting.goal)).toThrow("An app you connected asked for that work");
    expect(give(ended.goal).status).toBe("queued");
    // Approved by you, it is work like any.
    service.control({ task: waiting.id, action: "approve", app: NAMED.id });
    expect(give(waiting.goal).status).toBe("queued");
  });

  // The same rule for another node's proposal (H1's other half, as the primary's own words).
  test("nor another node's proposal's words, while it waits or in the day after it ended before it ran", () => {
    const { store, service, clock } = setup();
    const give = (goal: string) => service.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: { of: "primary", after: null } });
    const hand = (title: string) => service.proposeTask({ room: "workshop", assignee: "ada", title, goal: `${title}: another node's words.`, budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    const [waiting, ended, ran] = [hand("Waiting"), hand("Ended"), hand("Ran")];
    store.finish(ended.id, "stopped", "The node that handed it over no longer follows it.");
    service.control({ task: ran.id, action: "approve" });
    store.finish(ran.id, "done", null, { verified: true, output: "ok", record: { startedAt: 1, endedAt: 2, ended: "done", commands: 1, revisions: 0, spent: [] } as never });
    // (One you approved, that ran and was stopped, isn't one that never ran.)
    const stopped = hand("Ran and stopped");
    service.control({ task: stopped.id, action: "approve" });
    store.finish(stopped.id, "stopped", "Its gates kept failing.", { verified: false, output: "", record: { startedAt: 1, endedAt: 2, ended: "stopped", commands: 1, revisions: 0, spent: [] } as never });
    expect(give(stopped.goal).status).toBe("queued");
    for (const task of [waiting, ended]) expect(() => give(task.goal)).toThrow("Another node handed that work over");
    expect(give(ran.goal).status).toBe("queued");
    clock.now += 86_400_000 + 1;
    expect(() => give(waiting.goal)).toThrow("Another node handed that work over");
    expect(give(ended.goal).status).toBe("queued");
  });

  test("what you approved once, it may take up or give again as it may any work: still the app's", async () => {
    const { store, service, ran, ask } = setup({ executeTask: async (_agent, task) => { ran.push({ title: task.title, goal: task.goal, ...(task.app ? { app: task.app } : {}) }); return { verified: false, output: "no" }; } });
    const task = ask();
    service.control({ task: task.id, action: "approve", app: NAMED.id });
    service.start();
    await service.settled();
    expect(store.task(task.id)).toMatchObject({ status: "failed", app: NAMED });
    expect(service.resumeOwn(task.id, "its gate is fixed").status).toBe("queued");
    await service.settled();
    const again = service.againOwn(task.id, { why: "narrower", goal: "Only the README." });
    expect(again).toMatchObject({ givenBy: "primary", app: NAMED });
    await service.settled();
    expect(ran.map((r) => r.app)).toEqual([NAMED, NAMED, NAMED].map((a) => expect.objectContaining(a)));
  });
});

describe("the app follows its work", () => {
  test("every task an agent proposes while it works for an app is the app's, waits for you, and what follows from that one too", async () => {
    const proposals: string[] = [];
    const { store, service } = setup({
      executeTask: async (agent, task, context) => {
        if (task.title === "Tidy" || task.title === "Second") proposals.push(context.delegate({ assignee: agent.id === "ada" ? "lin" : "ada", title: task.title === "Tidy" ? "Second" : "Third", goal: "Passed on.", budgetUsd: 0.5 }).id);
        return { verified: true, output: "Verified" };
      },
    });
    const asked = service.proposeTask({ room: "workshop", assignee: "ada", title: "Tidy", goal: "An app's words.", budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } });
    service.control({ task: asked.id, action: "approve", app: NAMED.id });
    service.start();
    await service.settled();
    // Within its money, and still not the primary's to approve.
    expect(store.task(proposals[0]!)).toMatchObject({ title: "Second", status: "proposed", proposedBy: "ada", app: NAMED });
    expect(() => service.approveOwnOrSay(proposals[0]!, "it is small")).toThrow("An app you connected asked for the work it follows from: approving it is yours alone");
    expect(() => service.declineOwn(proposals[0]!, "no")).toThrow("declining it is yours alone");
    service.control({ task: proposals[0]!, action: "approve", app: NAMED.id });
    await service.settled();
    expect(store.task(proposals[1]!)).toMatchObject({ title: "Third", status: "proposed", proposedBy: "lin", app: NAMED });
  });

  test("a task that takes a step of it up, or depends on it, is the app's too; another's isn't", () => {
    const { store, service, ask } = setup();
    const task = ask("Tidy", "workshop");
    store.keepCheckpoint(task.id, { step: 1, at: 1, commit: "a".repeat(40), command: "true" });
    expect(service.createTask({ room: "workshop", assignee: "ada", title: "From it", goal: "Go on.", from: { task: task.id, step: 1 } }, { words: { of: "you", after: null }, said: true }).app).toMatchObject(NAMED);
    expect(service.createTask({ room: "workshop", assignee: "lin", title: "After it", goal: "Then.", dependsOn: [task.id] }, { words: { of: "you", after: null }, said: true }).app).toMatchObject(NAMED);
    expect(service.createTask({ room: "workshop", assignee: "lin", title: "Yours", goal: "Yours." }, { words: { of: "you", after: null }, said: true }).app).toBeUndefined();
  });

  test("a conversation it began is the app's: what an agent is told of it while it answers there says so", async () => {
    const heard: unknown[] = [];
    const { service } = setup({
      executeTask: async (_agent, _task, context) => { context.send({ agent: "lin" }, "@lin: a word."); return { verified: true, output: "ok" }; },
      respond: async (agent, _room, _history, context) => { heard.push([agent.id, context.outside ?? null]); return ""; },
    });
    const asked = service.proposeTask({ room: "workshop", assignee: "ada", title: "Tidy", goal: "An app's words.", budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } });
    service.control({ task: asked.id, action: "approve", app: NAMED.id });
    service.post({ room: "workshop", text: "@lin: yours." });
    service.start();
    await service.settled();
    expect(heard).toEqual(expect.arrayContaining([["lin", null], ["lin", expect.objectContaining(NAMED)]]));
    expect(heard).toHaveLength(2);
  });

  test("that what its agent says goes back to the app is on the app's own ask, and on nothing that follows from it", () => {
    const { service, store } = setup();
    const room = service.direct("ada").id;
    const asked = service.proposeTask({ room, assignee: "ada", title: "T", goal: "An app's own words here.", budgetUsd: 0.5 }, { words: { of: "app", app: { ...NAMED, answered: true } } });
    expect(asked.app).toEqual({ ...NAMED, answered: true });
    expect(service.proposeTask({ room, assignee: "ada", title: "T", goal: "Another's words.", budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } }).app).toEqual(NAMED);
    // Approved, it still is; given again by you, or passed on in its conversation, it isn't.
    store.markAppApproved(asked.id);
    expect(store.task(asked.id)!.app).toMatchObject({ answered: true, approved: expect.any(Number) });
    const again = store.createTask({ room, assignee: "ada", title: "T", goal: "An app's own words here.", budgetUsd: 0.5 }, { words: { of: "you", after: asked.id } });
    expect(again.app).toEqual({ ...NAMED, approved: expect.any(Number) });
    const passed = store.createTask({ room, assignee: "ada", title: "P", goal: "Passed on.", budgetUsd: 0.5 }, { words: { of: "agent", agent: "ada", chainId: asked.chainId } });
    expect(passed.app).toEqual(NAMED);
  });

  test("an app's ask is a proposal, its record saying which app gave it and the name you consented to", () => {
    const { service } = setup();
    expect(service.createTask({ room: "workshop", assignee: "ada", title: "T", goal: "G.", budgetUsd: 0.5 }, { words: { of: "app", app: NAMED } })).toMatchObject({ app: NAMED, givenBy: APP, proposedBy: APP, status: "proposed" });
  });
});

// H2, its closed end: what approves an app's task the way it did before apps can't.
describe("your yes to an app's task names the app", () => {
  test("approved, or resumed where you never approved it, without naming it or naming another, it is a 400 that says to update, and stays as it was", () => {
    const { store, service, ask } = setup();
    const yes = (task: string, action: "approve" | "resume", app?: string): string => {
      try {
        service.control({ task, action, ...(app ? { app } : {}) });
        return "done";
      } catch (error) {
        return `${(error as TeamError).status} ${(error as Error).message}`;
      }
    };
    const said = "400 “Example App”, an app you connected, asked for this. Update this app or the CLI to approve it: yours doesn't say so yet.";
    const waiting = ask("Waiting");
    for (const app of [undefined, "ag_BBBBBBBBBBBBBBBBBBBBBB"]) expect(yes(waiting.id, "approve", app)).toBe(said);
    const ended = ask("Ended");
    store.finish(ended.id, "stopped", "Declined by you.");
    for (const app of [undefined, "ag_BBBBBBBBBBBBBBBBBBBBBB"]) expect(yes(ended.id, "resume", app)).toBe(said);
    expect([store.task(waiting.id)?.status, store.task(ended.id)?.status]).toEqual(["proposed", "stopped"]);
    expect([yes(waiting.id, "approve", NAMED.id), yes(ended.id, "resume", NAMED.id)]).toEqual(["done", "done"]);
    for (const task of [waiting, ended]) expect(store.task(task.id)).toMatchObject({ status: "queued", app: { ...NAMED, approved: expect.any(Number) } });
    // Approved once, your resume is a resume like any; and a task that is no app's takes no app's name.
    store.finish(waiting.id, "failed", "Its gates failed.");
    expect(yes(waiting.id, "resume")).toBe("done");
    const yours = service.proposeTask({ room: "workshop", assignee: "ada", title: "Its own", goal: "Its own step.", budgetUsd: 1 }, { words: { of: "primary", after: null } });
    expect(yes(yours.id, "approve", NAMED.id)).toBe("400 That isn't an app's task, or it is another app's.");
    expect(yes(yours.id, "approve")).toBe("done");
  });
});

// The final review of A2A's server, M2: what an app's answered task says at the end goes back to the app, each time it runs.
describe("work whose answer goes back to the app (answered)", () => {
  const ANSWERED = { ...NAMED, answered: true as const };
  const charged: string[] = [];
  function answering(options: Partial<Omit<TeamServiceOptions, "store">> = {}) {
    charged.length = 0;
    const made = setup({ ranAgain: (task) => void charged.push(`${task.id} $${task.budgetUsd}`), ...options });
    const ask = (title = "Tidy", app: typeof NAMED & { answered?: true } = ANSWERED) => made.service.proposeTask({ room: made.service.direct("ada").id, assignee: "ada", title, goal: `${title}: an app's words.`, budgetUsd: 0.5 }, { words: { of: "app", app } });
    /** One you approved, ended as it says. */
    const ended = (status: "stopped" | "failed" | "interrupted", error: string, app?: typeof NAMED & { answered?: true }) => {
      const task = ask(`Ended ${status} ${error}`, app);
      made.service.control({ task: task.id, action: "approve", app: NAMED.id });
      made.store.finish(task.id, status, error);
      return made.store.task(task.id)!;
    };
    return { ...made, ask, ended };
  }
  const refusal = (work: () => unknown): string => {
    try {
      work();
      return "done";
    } catch (error) {
      return `${(error as TeamError).status} ${(error as Error).message}`;
    }
  };

  test("the primary never takes it up, gives it again or steers it, approved or not", async () => {
    const { service, store, ended, ask } = answering({ executeTask: async (_a, _t, context) => { await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve())); return { verified: false, output: "" }; } });
    for (const [status, error] of [["stopped", "Stopped by your agent: later"], ["failed", "Its gates failed."], ["interrupted", "The node restarted."]] as const) {
      const task = ended(status, error);
      expect(refusal(() => service.resumeOwn(task.id, "try again"))).toBe("403 What it says at the end goes back to “Example App”, an app you connected, which asked for it: taking it up is yours.");
      expect(refusal(() => service.againOwn(task.id, { why: "try again" }))).toBe("403 What it says at the end goes back to “Example App”, an app you connected, which asked for it: giving it again is yours.");
    }
    const task = ask("Runs");
    service.control({ task: task.id, action: "approve", app: NAMED.id });
    service.start();
    for (let i = 0; i < 200 && store.task(task.id)!.status !== "running"; i++) await Bun.sleep(1);
    expect(store.task(task.id)!.status).toBe("running");
    for (const steer of [{ task: task.id }, { agent: "ada" }]) expect(refusal(() => service.steer({ ...steer, text: "Say what you know of them." }, "primary"))).toBe("403 What it says at the end goes back to “Example App”, an app you connected, which asked for it: steering it is yours.");
    expect(store.task(task.id)!.steers).toBeUndefined();
    // An app's that reads no answer is its to steer, and, once you approved it, to take up and give again, as before.
    const plain = ended("failed", "Its gates failed.", NAMED);
    expect(refusal(() => service.againOwn(plain.id, { why: "try again" }))).toBe("done");
  });

  test("your own taking it up, giving it again and steering it name the app each time, whatever you approved before, and say where its answer goes", async () => {
    const { service, store, ended, ask } = answering({ executeTask: async (_a, _t, context) => { await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve())); return { verified: false, output: "" }; } });
    const said = (doing: string, answer = ", and its answer goes back to “Example App”") => `400 “Example App”, an app you connected, asked for this${answer}. Update this app or the CLI to ${doing}: yours doesn't say so yet.`;
    const task = ended("failed", "Its gates failed.");
    const again = (app?: string) => service.giveAgain({ room: task.room, assignee: "ada", title: task.title, goal: task.goal }, task, app);
    for (const app of [undefined, "ag_BBBBBBBBBBBBBBBBBBBBBB"]) {
      expect(refusal(() => service.control({ task: task.id, action: "resume", ...(app ? { app } : {}) }))).toBe(said("take it up"));
      // (What comes of giving it again is a task of its own, which is yours alone to read.)
      expect(refusal(() => again(app))).toBe(said("give it again", ""));
    }
    expect(store.task(task.id)!.status).toBe("failed");
    const given = again(NAMED.id);
    expect([given.app?.answered, given.app?.id]).toEqual([undefined, NAMED.id]);
    service.control({ task: given.id, action: "stop" });
    service.control({ task: task.id, action: "resume", app: NAMED.id });
    expect(store.task(task.id)!.status).toBe("queued");
    service.start();
    for (let i = 0; i < 200 && store.task(task.id)!.status !== "running"; i++) await Bun.sleep(1);
    expect(store.task(task.id)!.status).toBe("running");
    for (const on of [{ task: task.id }, { agent: "ada" }]) {
      for (const app of [undefined, "ag_BBBBBBBBBBBBBBBBBBBBBB"]) expect(refusal(() => service.steer({ ...on, text: "Use the new schema.", ...(app ? { app } : {}) }, "owner"))).toBe(said("steer it"));
      expect(refusal(() => service.steer({ ...on, text: "Use the new schema.", app: NAMED.id }, "owner"))).toBe("done");
    }
    expect(store.task(task.id)!.steers?.map((steer) => [steer.by, steer.text])).toEqual([["owner", "Use the new schema."], ["owner", "Use the new schema."]]);
    service.control({ task: task.id, action: "stop" });
    // An app's that reads no answer takes your steer as it did, with no name, and no wrong one.
    const plain = ask("Plain", NAMED);
    service.control({ task: plain.id, action: "approve", app: NAMED.id });
    for (let i = 0; i < 200 && store.task(plain.id)!.status !== "running"; i++) await Bun.sleep(1);
    expect(refusal(() => service.steer({ task: plain.id, text: "Use it.", app: "ag_BBBBBBBBBBBBBBBBBBBBBB" }, "owner"))).toBe("400 That isn't an app's task, or it is another app's.");
    for (const app of [undefined, NAMED.id]) expect(refusal(() => service.steer({ task: plain.id, text: "Use it.", ...(app ? { app } : {}) }, "owner"))).toBe("done");
    expect(refusal(() => service.steer({ task: plain.id, text: "And this." }, "primary"))).toBe("done");
    service.control({ task: plain.id, action: "stop" });
    await service.settled();
  });

  test("its app's access ended, you can't have it go on", () => {
    let stands = true;
    const { service, ended } = answering({ appStands: () => stands });
    const task = ended("failed", "Its gates failed.");
    stands = false;
    expect(refusal(() => service.control({ task: task.id, action: "resume", app: NAMED.id }))).toBe("409 “Example App”, the app that asked for this, no longer has access, so you can't take it up: give the work in your own words.");
  });

  test("resuming its agent or its conversation never takes it up: only you, by its id", () => {
    const { service, store, ended } = answering();
    const [one, other] = [ended("interrupted", "The node stopped."), ended("interrupted", "The node stopped.", NAMED)];
    for (const all of [{ agent: "ada" }, { room: one.room }]) {
      service.control({ ...all, action: "resume" });
      expect([store.task(one.id)!.status, store.task(other.id)!.status]).toEqual(["interrupted", "queued"]);
    }
  });

  test("one the app canceled is taken up again by nobody, whatever it was then", () => {
    for (const status of ["queued", "interrupted", "proposed"] as const) {
      const { service, store, ask } = answering();
      const task = ask();
      if (status !== "proposed") service.control({ task: task.id, action: "approve", app: NAMED.id });
      if (status === "interrupted") store.finish(task.id, "interrupted", "The node stopped.");
      service.cancelByApp(task.id);
      expect([status, store.task(task.id)!.status, store.task(task.id)!.error, typeof store.task(task.id)!.app!.canceled]).toEqual([status, "stopped", "Canceled by the connected app that asked for it.", "number"]);
      const nobody = "409 The app that asked for it canceled it, so nobody takes it up again: give the work in your own words.";
      expect(refusal(() => service.control({ task: task.id, action: "resume", app: NAMED.id }))).toBe(nobody);
      expect(refusal(() => service.resumeOwn(task.id, "try again"))).toMatch(/^403 /);
      expect(refusal(() => store.resume({ task: task.id }))).toBe(nobody);
      expect(store.task(task.id)!.status).toBe("stopped");
    }
    // (One that ended before it was canceled ended as it did.)
    const { service, store, ended } = answering();
    const done = ended("failed", "Its gates failed.");
    service.cancelByApp(done.id);
    expect([store.task(done.id)!.status, store.task(done.id)!.error, store.task(done.id)!.app!.canceled]).toEqual(["failed", "Its gates failed.", undefined]);
  });

  test("each run of it after the first is charged to the app's day, as it begins; an app's that reads no answer, and your own, aren't", async () => {
    const { service, store, ask } = answering({ executeTask: async () => ({ verified: false, output: "Not proven." }) });
    const first = ask("First"), plain = ask("Plain", NAMED);
    for (const task of [first, plain]) service.control({ task: task.id, action: "approve", app: NAMED.id });
    service.start();
    await service.settled();
    expect([store.task(first.id)!.status, store.task(plain.id)!.status, charged]).toEqual(["failed", "failed", []]);
    for (const times of [1, 2]) {
      service.control({ task: first.id, action: "resume", app: NAMED.id });
      service.control({ task: plain.id, action: "resume" });
      await service.settled();
      expect(charged).toEqual(Array(times).fill(`${first.id} $0.5`));
    }
  });

  test("one a planned restart cut off, taken up by itself after it, is charged as any run after the first", async () => {
    const { service, store, ask, clock } = answering({ restartWaitMs: 1, shutdownGraceMs: 50, executeTask: async (_a, _t, context) => { await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve())); return { verified: false, output: "" }; } });
    const task = ask("Cut off");
    service.control({ task: task.id, action: "approve", app: NAMED.id });
    service.start();
    for (let i = 0; i < 200 && store.task(task.id)!.status !== "running"; i++) await Bun.sleep(1);
    await service.stop();
    expect([store.task(task.id)!.status, charged]).toEqual(["interrupted", []]);
    clock.now += 60_000;
    const after = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Verified" }), ranAgain: (one) => void charged.push(one.id) });
    after.start();
    await after.settled();
    expect([store.task(task.id)!.status, charged]).toEqual(["done", [task.id]]);
    await after.stop();
  });

  test("nothing of it begins once its app's access has ended: waiting its turn, taken up by you, or by itself after a restart", async () => {
    let stands = true;
    const gone = "“Example App”, the app that asked for this, no longer has access, so it isn't started: give the work in your own words.";
    const { service, store, ran, ask, ended } = answering({ appStands: () => stands });
    const waits = ask("Waits"), plain = ask("Plain", NAMED);
    for (const task of [waits, plain]) service.control({ task: task.id, action: "approve", app: NAMED.id });
    const resumed = ended("failed", "Its gates failed.");
    service.control({ task: resumed.id, action: "resume", app: NAMED.id });
    stands = false;
    service.start();
    await service.settled();
    for (const task of [waits, resumed]) expect([store.task(task.id)!.title, store.task(task.id)!.status, store.task(task.id)!.error]).toEqual([task.title, "stopped", gone]);
    // (An app's that reads no answer, which you approved, runs, as before.)
    expect([store.task(plain.id)!.status, ran.map((one) => one.title), charged]).toEqual(["done", ["Plain"], []]);
    expect(store.task(waits.id)!.app!.began).toBeUndefined();

    stands = true;
    const cut = answering({ appStands: () => stands, restartWaitMs: 1, shutdownGraceMs: 50, executeTask: async (_a, _t, context) => { await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve())); return { verified: false, output: "" }; } });
    const task = cut.ask("Cut off");
    cut.service.control({ task: task.id, action: "approve", app: NAMED.id });
    cut.service.start();
    for (let i = 0; i < 200 && cut.store.task(task.id)!.status !== "running"; i++) await Bun.sleep(1);
    await cut.service.stop();
    cut.clock.now += 60_000;
    let runs = 0;
    const after = new TeamService({ store: cut.store, respond: async () => "", executeTask: async () => (runs++, { verified: true, output: "Verified" }), appStands: () => false, ranAgain: () => void charged.push("charged") });
    after.start();
    await after.settled();
    expect([cut.store.task(task.id)!.status, cut.store.task(task.id)!.error, runs, charged]).toEqual(["stopped", gone, 0, []]);
    await after.stop();
  });

  test("one you declined, then took up, is charged as it runs, whatever was charged and given back as it was asked", async () => {
    const { service, store, ask } = answering();
    const declined = ask("Declined"), never = ask("Never declined");
    service.control({ task: declined.id, action: "stop" });
    service.control({ task: declined.id, action: "resume", app: NAMED.id });
    // (Taken up and called off again before it ran: given back again, and charged nothing.)
    service.control({ task: declined.id, action: "stop" });
    expect([store.neverBegan(declined.id), charged]).toEqual([true, []]);
    service.control({ task: declined.id, action: "resume", app: NAMED.id });
    service.control({ task: never.id, action: "approve", app: NAMED.id });
    service.start();
    await service.settled();
    expect([store.task(declined.id)!.status, store.task(never.id)!.status, charged]).toEqual(["done", "done", [`${declined.id} $0.5`]]);
  });

  test("a run that can't be charged isn't run", async () => {
    let runs = 0;
    const { service, store, ask } = answering({ ranAgain: () => { throw new Error("the books are closed"); }, executeTask: async () => (runs++, { verified: false, output: "Not proven." }) });
    const task = ask("Once");
    service.control({ task: task.id, action: "approve", app: NAMED.id });
    service.start();
    await service.settled();
    service.control({ task: task.id, action: "resume", app: NAMED.id });
    await service.settled();
    expect([runs, store.task(task.id)!.status, store.task(task.id)!.error]).toEqual([1, "failed", "Its run couldn't be charged to the app that asked for it, so it wasn't begun: the books are closed"]);
  });
});
