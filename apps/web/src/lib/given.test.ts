import { describe, expect, test } from "bun:test";
import type { TeamTask } from "@invincible/core/team";
import { givenHead, givenRows, givenToTurns, type GivenTeam } from "./given.ts";

const T0 = 1_764_000_000_000;
const task = (id: string, over: Partial<TeamTask> = {}): TeamTask =>
  ({ id, room: `room-${id}`, assignee: "ada", title: `Task ${id}`, goal: "", dependsOn: [], gates: [], status: "done", verified: true, progress: "", output: "", error: null, chainId: "c", createdAt: T0, updatedAt: T0, ...over }) as TeamTask;
const record = (ms: number): NonNullable<TeamTask["record"]> => ({ startedAt: T0, endedAt: T0 + ms, ended: "done", commands: 3, revisions: 0, spent: [] });
const team = (tasks: TeamTask[]): GivenTeam => ({
  tasks,
  agents: [{ id: "ada", name: "Ada", avatar: { v: 4, color: "#ffd18a", shape: 2 } }, { id: "lin", name: "Lin" }] as GivenTeam["agents"],
  removed: [{ id: "old", name: "Old" }],
});

describe("the tasks it gave, as one card under the answer that gave them", () => {
  const turns = [
    { id: 1, role: "user" as const, startedAt: T0 },
    { id: 2, role: "assistant" as const, startedAt: T0 + 1_000, endedAt: T0 + 60_000 },
    { id: 3, role: "user" as const, startedAt: T0 + 120_000 },
    { id: 4, role: "assistant" as const, startedAt: T0 + 121_000, endedAt: T0 + 180_000 },
  ];

  test("each task goes under the answer it was given in, in the order given; one given before the chat's loaded turns is left out", () => {
    const placed = givenToTurns(turns, [{ task: "a", at: T0 + 20_000 }, { task: "b", at: T0 + 30_000 }, { task: "c", at: T0 + 150_000 }, { task: "x", at: T0 - 60_000 }]);
    expect([...placed.entries()]).toEqual([[2, ["a", "b"]], [4, ["c"]]]);
  });

  test("a device's clock a little ahead of its node's still puts a task under the answer that gave it, and an answer still writing takes what it gives", () => {
    // (The answer began on this device at its own time, 5 s after the node says it gave the task.)
    const ahead = [{ id: 7, role: "assistant" as const, startedAt: T0 + 5_000 }];
    expect([...givenToTurns(ahead, [{ task: "a", at: T0 }]).entries()]).toEqual([[7, ["a"]]]);
    // Within the earlier answer's own time, never the next one's that began just after.
    const close = [{ id: 1, role: "assistant" as const, startedAt: T0, endedAt: T0 + 9_000 }, { id: 2, role: "assistant" as const, startedAt: T0 + 10_000 }];
    expect([...givenToTurns(close, [{ task: "a", at: T0 + 8_000 }, { task: "b", at: T0 + 12_000 }]).entries()]).toEqual([[1, ["a"]], [2, ["b"]]]);
  });

  test("a row each: the agent's face and name, what it did in a line, and how long it took", () => {
    const rows = givenRows(["a", "b"], team([
      task("a", { record: record(42_000), output: "Implemented workspace recovery and a **missing-file** fallback. It also logs the path.\n\nReview: PASS" }),
      task("b", { assignee: "lin", title: "Re-run the tests", record: record(372_000), output: "" }),
    ]));
    expect(rows).toEqual([
      { id: "a", assignee: "ada", name: "Ada", avatar: { v: 4, color: "#ffd18a", shape: 2 }, line: "Implemented workspace recovery and a missing-file fallback.", end: "42s", tone: "passed", verdict: null, shipped: null },
      // (Nothing said: its title.)
      { id: "b", assignee: "lin", name: "Lin", avatar: undefined, line: "Re-run the tests", end: "6m 12s", tone: "passed", verdict: null, shipped: null },
    ]);
  });

  test("work that didn't pass says its verdict; work in hand says how it stands; a task no longer there is left out", () => {
    const rows = givenRows(["f", "r", "q", "gone", "o"], team([
      task("f", { status: "failed", verified: false, error: "gave-up", record: { ...record(90_000), ended: "gave-up" }, output: "The gate needs a Postgres this VM does not have: `bun test db/` exits 1." }),
      task("r", { status: "running", verified: false, title: "Make sync resumable" }),
      task("q", { status: "queued", verified: false, title: "Then ship it" }),
      task("o", { assignee: "old", status: "stopped", verified: false, title: "Old work" }),
    ]));
    expect(rows.map((row) => [row.id, row.name, row.line, row.end, row.tone, row.verdict])).toEqual([
      ["f", "Ada", "The gate needs a Postgres this VM does not have: bun test db/ exits 1.", "1m 30s", "failed", "Gave up"],
      ["r", "Ada", "Make sync resumable", "Working", "work", null],
      ["q", "Ada", "Then ship it", "Queued", "waiting", null],
      ["o", "Old", "Old work", "", "failed", "Stopped"],
    ]);
  });

  test("a task whose work was shipped says where it went on its row, in the ship mark's own words (its receipt is in its thread)", () => {
    const rows = givenRows(["s", "t"], team([task("s", { record: record(42_000), shipped: { url: "https://github.com/o/r/pull/128", pr: 128 } }), task("t", { shipped: { url: "https://example.test/9", pr: null } })]));
    expect(rows.map((row) => row.shipped)).toEqual(["Pull request #128", "Its pull request"]);
    // Sent as a branch (the node's shipped mark: pull false): no pull request said.
    expect(givenRows(["b"], team([task("b", { shipped: { url: "https://github.com/o/r/tree/b", pr: null, pull: false } as TeamTask["shipped"] })]))[0]!.shipped).toBe("Sent: its branch");
  });

  test("its head says how many and how they stand, in a line", () => {
    const rows = (tones: string[]) => tones.map((tone) => ({ tone })) as Parameters<typeof givenHead>[0];
    expect(givenHead(rows(["passed"]))).toBe("Gave 1 task · done");
    expect(givenHead(rows(["passed", "passed"]))).toBe("Gave 2 tasks · all done");
    expect(givenHead(rows(["passed", "work", "waiting"]))).toBe("Gave 3 tasks · 1 done · 2 in hand");
    expect(givenHead(rows(["passed", "failed"]))).toBe("Gave 2 tasks · 1 done · 1 didn't pass");
  });
});
