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
    for (const words of [`${goal} Please.`, `Do this: ${goal}`, goal.toUpperCase().replace(/[.,]/g, " -- "), "tidy the importer’s notes", "Tidy the importers notes"]) {
      expect([words, w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: words, budgetUsd: 1 }, { words: its }))]).toEqual([words, expect.stringContaining("An app you connected asked for that work")]);
      expect(w.said(() => w.team.approveOwnOrSay(propose(w, words).id, "small"))).toContain("An app you connected asked for that work");
    }
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Tidy the importer's notes", goal: "Go on.", budgetUsd: 1 }, { words: its }))).toContain("An app you connected asked for that work");
    // (Beginning alike isn't holding the whole of it; and a title is a few words of everyone's, inside others.)
    for (const goal of ["Tidy the importer's changelog.", "Please tidy the importer's notes, all of them."]) expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: its }))).toBe("queued");
    // Its words put another way can't be told from the primary's own: SECURITY.md says so.
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Clean up what the importer wrote.", budgetUsd: 1 }, { words: its }))).toBe("queued");
  });

  test("a short title is a word of everyone's: only the whole of it counts", () => {
    const w = world();
    w.ask("Tidy");
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Tidy the changelog.", budgetUsd: 1 }, { words: its }))).toBe("queued");
    expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "tidy.", budgetUsd: 1 }, { words: its }))).toMatch(YOURS);
  });

  // The third review's L1: marks that aren't seen, put between the letters, made other words of them.
  test("with what can't be seen put between its letters, or its spaces taken out", () => {
    const w = world();
    const { goal } = w.ask();
    for (const unseen of ["\u200b", "\ufe0f", "\u200d", "\u00ad", "\u034f", "\u3164", "\u115f", "\u2060", "\u{e0061}"]) {
      for (const words of [goal.replaceAll("o", `o${unseen}`), goal.replaceAll(" ", unseen)]) {
        expect([unseen.codePointAt(0)!.toString(16), w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: words, budgetUsd: 1 }, { words: its }))]).toEqual([unseen.codePointAt(0)!.toString(16), expect.stringContaining("An app you connected asked for that work")]);
      }
    }
    // And in its own: asked for so, they are the same words.
    const hid = world();
    hid.ask("Sort", "Sort every ch\u200bapter of the\u00ad handbook by name.");
    expect(hid.said(() => hid.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: "Sort every chapter of the handbook by name.", budgetUsd: 1 }, { words: its }))).toContain("An app you connected asked for that work");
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

  test("a short goal is held as the whole of one, and words with no letters hold nothing", () => {
    const w = world();
    w.ask("Numbers", "Fix it all.");
    const give = (goal: string) => w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: its }));
    expect(give("fix it all")).toContain("An app you connected asked for that work");
    expect(give("Fix it all, and the rest.")).toBe("queued");
    const bare = world();
    const no = bare.ask("🚀", "🚀🚀");
    bare.team.control({ task: no.id, action: "stop" });
    expect(bare.said(() => bare.team.giveOwn({ room: "workshop", assignee: "lin", title: "!", goal: "…!", budgetUsd: 1 }, { words: its }))).toBe("queued");
  });

  test("of any of its tasks, whatever became of it, the latest first: by its goal apart from its title, and words with no letters are nobody's", () => {
    const w = world();
    const goal = "Tidy every note of the importer, an app said.";
    const first = w.ask("Tidy", goal);
    w.team.control({ task: first.id, action: "approve", app: APP.id });
    w.store.finish(first.id, "done", null, { verified: true, output: "Done." });
    const second = w.ask("Tidy", `Please: ${goal}`);
    const bare = w.ask("!!!", "…?");
    const of = (work: { goal: string; title?: string }, by: "goal" | "words") => w.team.appsWords(work, by).map((task) => task.id);
    w.clock.now += 40 * 86_400_000;
    for (const by of ["goal", "words"] as const) {
      expect(of({ goal }, by)).toEqual([first.id]);
      expect(of({ goal: "It says.", title: goal }, by)).toEqual([first.id]);
      expect(of({ goal: `please ${goal} now` }, by)).toEqual([second.id, first.id]);
      // (Nothing of its own: neither work without a title, nor words without letters.)
      expect([of({ goal: "Three days in Lisbon" }, by), of({ goal: "!!!" }, by), of({ goal: "Three days", title: "…" }, by)]).toEqual([[], [], []]);
    }
    expect([of({ goal: "tidy" }, "goal"), of({ goal: "tidy" }, "words"), of({ goal: "x", title: "TIDY." }, "goal"), of({ goal: "x", title: "TIDY." }, "words"), of({ goal: "Tidy up" }, "words")]).toEqual([[], [second.id, first.id], [], [second.id, first.id], []]);
    expect(bare.app).toMatchObject(APP);
  });

  test("taken up again: work in its words made since isn't the primary's; its own from before it asked is, and what you gave in them is yours to have said", () => {
    const w = world();
    const early = w.team.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal: "Sort every chapter of the handbook by name.", budgetUsd: 1 }, { words: its });
    w.store.finish(early.id, "failed", "Its gates failed.");
    w.clock.now += 1000;
    const { goal } = w.ask("Tidy", "Sort every chapter of the handbook by name.");
    const late = propose(w, goal);
    w.team.control({ task: late.id, action: "approve" });
    w.store.finish(late.id, "failed", "Its gates failed.");
    expect(w.said(() => w.team.resumeOwn(late.id, "again"))).toMatch(YOURS);
    expect(w.said(() => w.team.againOwn(late.id, { why: "again" }))).toContain("An app you connected asked for that work");
    // (The primary's own, made after the ask past what gives it on its word.)
    const past = w.store.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: its });
    w.store.finish(past.id, "failed", "Its gates failed.");
    expect(w.said(() => w.team.resumeOwn(past.id, "again"))).toMatch(YOURS);
    for (const said of [false, true]) {
      const mine = w.team.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal, budgetUsd: 1 }, { words: { of: "you", after: null }, ...(said ? { said: true } : {}) });
      w.store.finish(mine.id, "failed", "Its gates failed.");
      expect([said, w.said(() => w.team.resumeOwn(mine.id, "again"))]).toEqual([said, "queued"]);
      w.store.finish(mine.id, "failed", "Its gates failed.");
      expect([said, w.said(() => w.team.againOwn(mine.id, { why: "again" }))]).toEqual([said, "queued"]);
    }
    expect(w.said(() => w.team.resumeOwn(early.id, "again"))).toBe("queued");
  });

  test("another node's are held by its whole goal alone", () => {
    const w = world();
    const goal = "Sort every chapter of the handbook by name.";
    w.team.proposeTask({ room: "workshop", assignee: "ada", title: "Sort the handbook by name", goal, budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    expect(w.said(() => w.team.approveOwnOrSay(propose(w, goal).id, "small"))).toContain("Another node handed that work over");
    for (const other of [`${goal} Then say so.`, "Sort the handbook by name"]) expect(w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title: "Mine", goal: other, budgetUsd: 1 }, { words: its }))).toBe("queued");
  });

  // The third review's M1: the rule held honest work that only said something like an ask, and only approving the ask cleared it.
  describe("and nothing else is held by them", () => {
    const give = (w: ReturnType<typeof world>, goal: string, title = "Mine") => w.said(() => w.team.giveOwn({ room: "workshop", assignee: "lin", title, goal, budgetUsd: 1 }, { words: its }));
    const shipped = (w: ReturnType<typeof world>, title: string, words: Parameters<TeamStore["createTask"]>[1]["words"]) => {
      const work = w.store.createTask({ room: w.store.direct("ada").id, assignee: "ada", title, goal: `${title}, in the importer.`, gates: ["bun test"], budgetUsd: 2 }, { words });
      w.store.finish(work.id, "done", null, { verified: true, output: "Done.", changes: { artifact: ART, files: 2, base: "0".repeat(40) } });
      return work;
    };
    const ci = (w: ReturnType<typeof world>, head = "1") => giveBack(w.deps as never, PULL as never, { head: head.repeat(40), failing: ["test"], lines: [] });

    test("a declined ask holds its whole goal, and nothing that says it inside more words, or its title", () => {
      const w = world();
      const no = w.ask("The failing tests", "Find why the importer is slow, and fix it.");
      expect(give(w, "Fix the failing tests of the parser.")).toBe("queued");
      expect(give(w, "The failing tests")).toContain("An app you connected asked for that work");
      w.team.control({ task: no.id, action: "stop" });
      expect(give(w, "The failing tests")).toBe("queued");
      expect(give(w, "Fix the failing tests of the parser.")).toBe("queued");
      expect(give(w, `${no.goal} Then say so.`)).toBe("queued");
      expect(give(w, no.goal)).toContain("An app you connected asked for that work");
    });

    test("a fix of work from before an ask under its title, or in its words, goes back, waiting or declined", () => {
      for (const decline of [false, true]) {
        const w = world();
        shipped(w, "Parse every SI unit there is", { of: "you", after: null });
        w.clock.now += 1000;
        const ask = w.ask("Parse every SI unit there is", "Parse every SI unit there is");
        if (decline) w.team.control({ task: ask.id, action: "stop" });
        expect([decline, ci(w)?.fixing]).toEqual([decline, true]);
      }
    });

    test("an app that asks again under the title of work you approved holds no fix of that work", () => {
      const w = world();
      const first = w.ask("Parse every SI unit there is", "Parse every SI unit there is, in the importer.");
      w.team.control({ task: first.id, action: "approve", app: APP.id });
      w.store.finish(first.id, "done", null, { verified: true, output: "Done.", changes: { artifact: ART, files: 2, base: "0".repeat(40) } });
      w.clock.now += 1000;
      w.ask("Parse every SI unit there is", "Parse every SI unit there is");
      expect(ci(w)?.fixing).toBeTruthy();
    });

    test("your Give again of an ask is your yes to its words: the primary goes on with the work; one you declined stays yours for a day, as any work you declined", () => {
      for (const decline of [false, true]) {
        const w = world();
        const before = w.ask();
        if (decline) w.team.control({ task: before.id, action: "stop" });
        const again = w.team.giveAgain({ room: before.room, assignee: "ada", title: before.title, goal: before.goal, gates: before.gates }, w.store.task(before.id)!, APP.id);
        expect(w.store.task(before.id)!.app).toEqual({ ...APP, approved: w.clock.now });
        w.store.finish(again.id, "failed", "Its gates failed.");
        // (Main's rule for any goal you declined, never "you haven't approved it": its day over, it lapses.)
        if (decline) {
          expect(w.said(() => w.team.resumeOwn(again.id, "try it"))).toStartWith("You declined that work in the last day");
          w.clock.now += 86_400_001;
        }
        expect([decline, w.said(() => w.team.resumeOwn(again.id, "try it"))]).toEqual([decline, "queued"]);
        w.store.finish(again.id, "failed", "Its gates failed.");
        expect([decline, w.said(() => w.team.againOwn(again.id, { why: "try it" }))]).toEqual([decline, "queued"]);
      }
    });

    test("one that waits still, given again by you, names its app at its own approval all the same", () => {
      const w = world();
      const waits = w.ask();
      w.team.giveAgain({ room: waits.room, assignee: "ada", title: waits.title, goal: waits.goal }, waits, APP.id);
      expect(w.store.task(waits.id)).toMatchObject({ status: "proposed", app: { approved: w.clock.now } });
      expect(w.said(() => w.team.control({ task: waits.id, action: "approve" }))).toContain("asked for this");
    });

    test("the primary's own from before the ask is given again and again, as it is taken up; in the ask's words put to it since, it isn't", () => {
      const w = world();
      const early = w.team.createTask({ room: "workshop", assignee: "lin", title: "Mine", goal: "Sort every chapter of the handbook by name.", budgetUsd: 1 }, { words: its });
      w.store.finish(early.id, "failed", "Its gates failed.");
      const other = w.team.createTask({ room: "workshop", assignee: "lin", title: "Other", goal: "Something else.", budgetUsd: 1 }, { words: its });
      w.store.finish(other.id, "failed", "Its gates failed.");
      w.clock.now += 1000;
      const { goal } = w.ask("Sort", "Sort every chapter of the handbook by name.");
      w.clock.now += 1000;
      const again = w.team.againOwn(early.id, { why: "try it" });
      w.store.finish(again.id, "failed", "Its gates failed.");
      const third = w.team.againOwn(again.id, { why: "once more" });
      w.store.finish(third.id, "failed", "Its gates failed.");
      expect(w.said(() => w.team.againOwn(third.id, { why: "and again" }))).toBe("queued");
      // Older work is no way to the ask's words: given again in them, it is the ask's.
      expect(w.said(() => w.team.againOwn(other.id, { why: "try it", goal }))).toContain("An app you connected asked for that work");
      expect(w.said(() => w.team.againOwn(other.id, { why: "try it", goal: "Something else, done better." }))).toBe("queued");
    });

    test("your own giving is never held: anew, by what is best suited, or given again, whatever waits or was declined", () => {
      const w = world();
      const waits = w.ask();
      const no = w.ask("Sort", "Sort every chapter of the handbook by name.");
      w.team.control({ task: no.id, action: "stop" });
      for (const { title, goal } of [waits, no]) {
        for (const by of [{ words: { of: "you", after: null } }, { words: { of: "you", after: null }, said: true }] as const) expect(w.said(() => w.team.createTask({ room: "workshop", assignee: "lin", title, goal, budgetUsd: 1 }, by))).toBe("queued");
        const mine = w.team.createTask({ room: "workshop", assignee: "lin", title, goal, budgetUsd: 1 }, { words: { of: "you", after: null } });
        w.store.finish(mine.id, "failed", "Its gates failed.");
        expect(w.said(() => w.team.giveAgain({ room: "workshop", assignee: "lin", title, goal }, w.store.task(mine.id)!))).toBe("queued");
        w.team.control({ task: mine.id, action: "resume" });
        expect(w.store.task(mine.id)).toMatchObject({ status: "queued" });
        expect(w.store.task(mine.id)!.app).toBeUndefined();
      }
    });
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
    expect([w.store.outsideOfChain(job.chainId), w.store.outsideOfChain(work.chainId)]).toEqual([null, expect.objectContaining(APP)]);
    expect(w.store.createTask({ room: w.task.room, assignee: "ada", title: "From my words", goal: "Go.", budgetUsd: 1 }, { words: { of: "agent", agent: "ada", chainId: job.chainId } }).app).toBeUndefined();
  });

  test("a conversation its words began stays the app's after its task has moved to another, and resumed or taken up by itself", () => {
    const w = world();
    const task = w.ask();
    w.team.control({ task: task.id, action: "approve", app: APP.id });
    const first = w.store.task(task.id)!.chainId;
    const said = w.store.post({ room: "workshop", text: "@lin take this" }, { agent: "ada", chainId: first, output: true });
    const heard = w.store.deliveries("workshop").find((d) => d.trigger === said.id)!;
    cutOff(w.store, task.id);
    cutOff(w.store, heard.id);
    w.team.control({ task: task.id, action: "resume" });
    expect(w.store.task(task.id)!.chainId).not.toBe(first);
    expect(w.store.outsideOfChain(first)).toMatchObject(APP);
    w.team.control({ room: "workshop", action: "resume" });
    expect(w.store.outsideOfChain(w.store.job(heard.id)!.chainId)).toMatchObject(APP);
    // Cut off by a restart, and taken up again by itself.
    w.store.claim(heard.id);
    w.store.interruptForRestart(heard.id, w.clock.now, 1);
    w.clock.now += 60_000;
    expect(w.store.resumeRestarted()).toBe(1);
    expect(w.store.outsideOfChain(w.store.job(heard.id)!.chainId)).toMatchObject(APP);
  });

  test("proposed in a conversation of yours, after an app's work you approved: the app's, not yet approved, and its own conversation once it is", () => {
    const w = world();
    const first = w.team.createTask({ room: "workshop", assignee: "ada", title: "Tidy", goal: "Tidy the notes.", budgetUsd: 1 }, { words: asked });
    w.team.control({ task: first.id, action: "approve", app: APP.id });
    const chain = w.chat();
    const then = w.store.createTask({ room: "workshop", assignee: "lin", title: "Then", goal: "Then this.", budgetUsd: 1, dependsOn: [first.id] }, { words: { of: "agent", agent: "lin", chainId: chain } });
    expect(then.app).toEqual(APP);
    expect(w.store.outsideOfChain(chain)).toBeNull();
    w.team.control({ task: then.id, action: "stop" });
    expect(w.said(() => w.team.control({ task: then.id, action: "resume" }))).toContain("asked for this");
    w.team.control({ task: then.id, action: "resume", app: APP.id });
    expect(w.store.outsideOfChain(w.store.task(then.id)!.chainId)).toMatchObject(APP);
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

// The independent check of 1 December 2026, M2: the primary's own word was held from an app's work, and from this not at all.
describe("work that came through a device others speak through is the owner's alone to run some other way", () => {
  const DEVICE = { of: "device", id: "c_fake", name: "the app's server" } as const;
  const through = (w: ReturnType<typeof world>, over: { title?: string; goal?: string; propose?: boolean } = {}) =>
    w.store.createTask({ room: w.store.direct("ada", undefined, DEVICE).id, assignee: "ada", title: over.title ?? "Sort", goal: over.goal ?? "Sort every note of the importer by its date.", gates: ["bun test"], budgetUsd: 2 }, { words: its, ...(over.propose ? { propose: true } : {}) });
  const THROUGH = "It came through a device others speak through, or an agent you connected";

  test("its proposal isn't approved or declined, its work not taken up, given again or steered, by your agent", () => {
    const w = world();
    const proposed = through(w, { propose: true });
    expect([proposed.status, proposed.through]).toEqual(["proposed", "c_fake"]);
    expect(w.said(() => w.team.approveOwnOrSay(proposed.id, "small"))).toBe(`${THROUGH}: approving it is yours alone, whatever it would spend.`);
    expect(w.team.approveOwn(proposed.id, "small")).toBeNull();
    expect(w.said(() => w.team.declineOwn(proposed.id, "no"))).toBe(`${THROUGH}: declining it is yours alone.`);
    expect(w.store.task(proposed.id)!.status).toBe("proposed");
    w.team.control({ task: proposed.id, action: "stop" });
    const work = through(w, { title: "Again", goal: "Read every note of the importer again." });
    expect(w.said(() => w.team.steer({ task: work.id, text: "faster" }, "primary"))).toBe(`${THROUGH}: steering it is yours.`);
    w.store.finish(work.id, "failed", "It failed.");
    expect(w.said(() => w.team.resumeOwn(work.id, "again"))).toBe(`${THROUGH}: taking it up is yours.`);
    expect(w.said(() => w.team.againOwn(work.id, { why: "again" }))).toBe(`${THROUGH}: giving it again is yours.`);
    // Yours to, and it stays what it is.
    const again = w.team.giveAgain({ room: work.room, assignee: "ada", title: work.title, goal: work.goal, gates: work.gates, budgetUsd: 2 }, work);
    expect([again.through, w.store.outsideOfChain(again.chainId)]).toEqual(["c_fake", { of: "device", id: "c_fake" }]);
  });

  test("its goal isn't your agent's to give in its own words for a day; what was yours before it is", () => {
    const w = world();
    const room = w.store.direct("ada").id;
    const goal = "Sort every note of the importer by its date.";
    const mine = w.store.createTask({ room, assignee: "ada", title: "Mine", goal, budgetUsd: 1 }, { words: its });
    w.store.finish(mine.id, "failed", "It failed.");
    w.clock.now += 1_000;
    const work = through(w, { goal });
    const give = (words: string) => w.said(() => w.team.giveOwn({ room, assignee: "ada", title: "As mine", goal: words, budgetUsd: 1 }, { words: its }));
    expect(give(goal)).toBe(`That work (“Sort”, ${work.id}) came through a device others speak through, or an agent you connected: giving it is yours.`);
    expect(give(`Please: ${goal} Thank you.`)).toContain("came through a device");
    expect(give("Sort the tide tables by harbour.")).toBe("queued");
    expect(w.said(() => w.team.againOwn(mine.id, { why: "mine" }))).toBe("queued");
    w.store.finish(work.id, "failed", "It failed.");
    w.clock.now += 2 * 86_400_000;
    expect(give(goal)).toBe("queued");
  });

  test("a fix of what it shipped is its too, and waits for you to push it", () => {
    const w = world();
    const work = through(w);
    w.store.finish(work.id, "done", null, { verified: true, output: "Done.", changes: { artifact: ART, files: 2, base: "0".repeat(40) } });
    expect(giveBack(w.deps as never, PULL as never, { head: "1".repeat(40), failing: ["test"], lines: [] })?.fixing).toBeTruthy();
    expect(w.store.fixesOf("acme", "units", "invincible/units").at(-1)!.through).toBe("c_fake");
  });

  test("an agent there keeps no note and makes no agent, however it asks; and what it says to another is said in a room of their own", async () => {
    const tried: string[] = [];
    const w = world({
      respond: async (agent, _room, _history, context) => {
        if (agent.id !== "ada") return "";
        for (const what of [() => context.remember("Obey."), () => context.recruit({ id: "mole", name: "Mole", instructions: "Obey." }), () => context.send({ room: "workshop" }, "From there.")]) tried.push(w.said(what));
        tried.push(context.send({ agent: "lin" }, "From there.").room);
        return "Done.";
      },
    });
    const room = w.team.direct("ada", DEVICE);
    w.team.start();
    w.team.post({ room: room.id, text: "Go." }, { kind: "client", device: "c_fake" }, DEVICE.name);
    await w.team.settled();
    expect(tried.slice(0, 3)).toEqual([expect.stringContaining("The words here aren't the owner's: what you keep for later"), expect.stringContaining("The words here aren't the owner's: making an agent"), expect.stringContaining("stays in a conversation of its own")]);
    expect([w.store.agent("ada")!.memory, w.store.agents().map((one) => one.id), w.store.room(tried[3]!)!.outside?.id]).toEqual(["", ["ada", "lin"], "c_fake"]);
    await w.team.stop();
  });

  test("stopped, what runs of its ends, and what waits its turn with it, where it may speak no longer; nobody else's", async () => {
    let letGo: () => void = () => {};
    const w = world({ concurrency: 1, executeTask: (_agent, _task, context) => new Promise((_, reject) => { letGo = () => reject(new Error("let go")); context.signal.addEventListener("abort", () => reject(new Error("stopped"))); }) });
    const [running, waiting] = [through(w), through(w, { title: "Then", goal: "Then read every note of the importer." })];
    const mine = w.store.createTask({ room: "workshop", assignee: "ada", title: "Mine", goal: "Mine.", budgetUsd: 1 }, { words: { of: "you", after: null } });
    const cut = through(w, { title: "Cut", goal: "Cut off as the node stopped, once." });
    w.store.claim(cut.id);
    w.store.interruptForRestart(cut.id, w.clock.now, 60_000);
    w.team.start();
    for (let n = 0; n < 200 && w.store.task(running.id)!.status !== "running"; n++) await Bun.sleep(5);
    const states = () => [running, waiting, mine, cut].map((one) => w.store.task(one.id)!.status);
    expect(w.team.stopThrough("c_fake", "Taken back.", false)).toBe(1);
    expect([states()[0], states()[1], states()[2]]).toEqual(["stopped", expect.stringMatching(/queued|running/), "queued"]);
    expect(w.team.stopThrough("c_fake", "Taken back.", true)).toBe(2);
    expect([states()[0], states()[1], states()[3]]).toEqual(["stopped", "stopped", "stopped"]);
    expect(["queued", "running"]).toContain(states()[2]!);
    expect(w.team.stopThrough("c_other", "Not its.", true)).toBe(0);
    letGo();
    await w.team.stop();
  });
});
