import { describe, expect, test } from "bun:test";
import type { ActionView, TeamSnapshot, TeamTask } from "@invincible/core";
import { actionAppAsk, actionEcho, afterApps, answerGoesBack, askedByApp, againWords, steerEcho, taskAppAsk, taskEcho, wholeFirst, yesLabel } from "./app-asks.ts";
import { rosterRows } from "./roster.ts";
import { askerWords, askWords, dispatchWords, proposalAsk, proposedLine, givenLine } from "./task-card.ts";
import { attended } from "./work.ts";

/* A connected app's asks, on every surface of the web's that lists them: the app first, never as your agent's or an agent's of yours. */

const APP = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
const names = (id: string) => ({ ada: "Ada", lin: "Lin" })[id] ?? id;
const its = (over: Partial<TeamTask> = {}): TeamTask => ({ id: "task-appasked0001", room: "forge", assignee: "ada", title: "Tidy", goal: "Tidy.", dependsOn: [], gates: [], status: "proposed", verified: false, progress: "", output: "", error: null, chainId: "c", createdAt: 1, updatedAt: 1, givenBy: `app:${APP.id}`, proposedBy: `app:${APP.id}`, app: APP, ...over });

// The second independent check of 1 December 2026, N5: only an app's said whose words it was.
describe("a task of words that came through a device others speak through", () => {
  const theirs = (over: Partial<TeamTask> = {}): TeamTask => {
    const { app: _app, givenBy: _by, ...rest } = its({ proposedBy: "ada", through: "c_server", throughName: "the app's server" });
    return { ...rest, ...over };
  };
  const came = "The words came through the app's server.";
  const by = { node: null, proposer: "Ada", nameOf: names };

  test("says so on its card and at its thread's head, before whose proposal it is; and where it was given, never as your agent's giving", () => {
    expect(proposedLine(theirs(), "Ada")).toBe(`${came} Ada proposes this: it starts when you approve it`);
    expect(proposedLine(theirs({ status: "done" }), "Ada")).toBe(`${came} Proposed by Ada`);
    expect(dispatchWords(theirs(), "Ada", by)).toBe(`${came} Ada proposes it: it starts when you approve it`);
    const given = theirs({ proposedBy: undefined, givenBy: "primary", status: "running" });
    expect([givenLine(given), dispatchWords(given, "Ada", by)]).toEqual(["Given through the app's server", "Given through the app's server, and Ada took it"]);
    expect(proposedLine(theirs({ app: APP }), "Ada")).toStartWith(`${came} Connected app “Claude” asks`);
    expect(dispatchWords(theirs({ app: APP }), "Ada", by)).toStartWith(`${came} Connected app “Claude” asks`);
    expect([askWords(theirs(), "Ada", by), askerWords(theirs(), "Ada", null, names)]).toEqual([`${came} Ada proposes this. Nothing runs until you approve it.`, `${came} Ada proposes`]);
    expect(proposalAsk(theirs(), "Ada", null, names)).toEqual({ asker: "ada", by: came, words: "Shall I start “Tidy”?" });
    expect([proposalAsk(theirs({ app: APP }), "Ada", null, names).by, askWords(theirs({ app: APP }), "Ada", by).startsWith(came)]).toEqual([came, true]);
    expect(proposedLine(theirs({ throughName: undefined }), "Ada")).toStartWith("The words came through a device others speak through.");
  });

  test("and in the rows that list what waits", () => {
    const agents = [{ id: "ada", name: "Ada", role: "engineer", enabled: true, dailyTurns: 10, turnsToday: 0, instructions: "", memory: "", harness: "native", repository: null, workspace: null, workspaceNode: null, createdAt: 1, updatedAt: 1 }];
    const snapshot = { agents, rooms: [{ id: "forge", name: "Forge", members: ["ada"], direct: true, paused: false, turnBudget: 8, createdAt: 1, updatedAt: 1 }], tasks: [theirs()], deliveries: [] } as unknown as TeamSnapshot;
    expect(attended({ snapshot, projects: [], asks: [], now: 10 }).needs.map((row) => row.detail)).toEqual(["asked through the app's server"]);
    const row = rosterRows({ snapshot, asks: [], now: 10 })[0]!;
    expect([row.line.startsWith(came), row.plain.startsWith(came)]).toEqual([true, true]);
  });
});

describe("a task an app asked for", () => {
  test("is said as the app's, with the agent it would reach, passed on or not; and yours or an agent's isn't", () => {
    expect(taskAppAsk(its(), names)?.line).toBe("Connected app “Claude” asks Ada for a task");
    expect(taskAppAsk(its({ assignee: "lin", proposedBy: "ada", givenBy: undefined }), names)?.line).toBe("Connected app “Claude” asks Lin for a task, passed on by Ada");
    const { app: _app, ...rest } = its({ givenBy: undefined, proposedBy: "ada" });
    const yours: TeamTask = rest;
    expect([taskAppAsk(yours, names), taskEcho(yours), askedByApp(yours)]).toEqual([null, {}, null]);
    expect([taskEcho(its()), askedByApp(its())]).toEqual([{ app: APP.id }, "Asked by connected app “Claude”"]);
  });

  test("on its card, its thread and its agent's row, never as the agent's own proposal or your agent's", () => {
    for (const task of [its(), its({ proposedBy: "ada", givenBy: undefined })]) {
      const line = proposedLine(task, "Ada")!;
      expect(line).toStartWith("Connected app “Claude” asks");
      expect(line).not.toContain("Ada proposes");
      expect(givenLine(task)).toBeNull();
    }
    expect(proposedLine(its({ status: "done" }), "Ada")).toBe("Asked by connected app “Claude”");
    // Given again by your agent, once you approved it: still the app's first, and only.
    const again = its({ status: "running", givenBy: "primary", proposedBy: undefined });
    expect([proposedLine(again, null), givenLine(again)]).toEqual(["Asked by connected app “Claude”", null]);
  });
});

// The re-review's N5: a row shows its title alone, and what it asks can be 8,000 characters.
test("a yes to what an app asked opens the whole of it first, until you have approved it; anyone else's is a tap", () => {
  const approved = its({ status: "interrupted", app: { ...APP, approved: 1 } });
  const { app: _app, ...yours } = its({ proposedBy: "ada", givenBy: undefined });
  expect([wholeFirst(its(), "approve"), wholeFirst(its({ status: "stopped" }), "resume"), wholeFirst(its({ app: { ...APP, approved: 1 } }), "approve")]).toEqual([true, true, true]);
  expect([wholeFirst(approved, "resume"), wholeFirst(yours as TeamTask, "approve"), wholeFirst(yours as TeamTask, "resume"), wholeFirst(undefined, "approve")]).toEqual([false, false, false, false]);
  expect([yesLabel(its(), "approve"), yesLabel(its({ status: "stopped" }), "resume"), yesLabel(yours as TeamTask, "approve"), yesLabel(approved, "resume")]).toEqual(["Review…", "Review…", "Approve", "Resume"]);
});

test("given again, it says whose work it is, and that giving it is your yes where you gave none", () => {
  expect(againWords(its())).toBe("Connected app “Claude” asked for this, and you haven't approved it: giving it again approves it. It stays the app's work.");
  expect(againWords(its({ app: { ...APP, approved: 1 } }))).toBe("Connected app “Claude” asked for this. It stays the app's work.");
  expect(againWords({ app: undefined })).toBeNull();
});

// The final review of A2A's server, M2.
test("where what its agent says goes back to the app, a yes to it opens what it says first each time, your words to it name the app, and giving it again says its answer doesn't", () => {
  const answered = its({ status: "stopped", app: { ...APP, answered: true, approved: 1 } });
  const plain = its({ status: "stopped", app: { ...APP, approved: 1 } });
  expect([wholeFirst(answered, "resume"), yesLabel(answered, "resume"), steerEcho(answered), answerGoesBack(answered.app)]).toEqual([true, "Review…", { app: APP.id }, "Its answer goes back to “Claude”."]);
  expect([wholeFirst(plain, "resume"), yesLabel(plain, "resume"), steerEcho(plain), answerGoesBack(plain.app), steerEcho({})]).toEqual([false, "Resume", {}, null, {}]);
  expect(againWords(answered)).toBe("Connected app “Claude” asked for this. It stays the app's work. What comes of giving it again stays with you: it doesn't go back to “Claude”.");
});

test("a task of yours that would wait for an app's is said to become the app's, where one is among those it may wait for", () => {
  const { app: _app, ...yours } = its({});
  expect(afterApps([yours as TeamTask, its()])).toBe("One that waits for a connected app's task becomes the app's work: it gets none of your keys, and its goal is read as the app's words.");
  expect(afterApps([yours as TeamTask])).toBeNull();
});

test("an approval an app asked for is said as the app's, and your yes says it back; another's isn't", () => {
  const action = { app: APP, connector: "github" } as unknown as ActionView;
  expect(actionAppAsk(action, "GitHub")?.line).toBe("Connected app “Claude” asks to use GitHub");
  expect(actionEcho(action)).toEqual({ app: APP.id });
  expect([actionAppAsk({} as ActionView, "GitHub"), actionEcho({} as ActionView)]).toEqual([null, {}]);
});
