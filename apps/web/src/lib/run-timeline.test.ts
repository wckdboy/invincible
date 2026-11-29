import { describe, expect, test } from "bun:test";
import type { TeamTask } from "@invincible/core/team";
import { runTimeline, spanWords } from "./run-timeline.ts";

const T0 = Date.UTC(2026, 10, 29, 9, 40, 0);
const task = (id: string, over: Partial<TeamTask> = {}): TeamTask =>
  ({ id, room: `room-${id}`, assignee: "ada", title: `Task ${id}`, goal: "", dependsOn: [], gates: [], status: "done", verified: true, progress: "", output: "", error: null, chainId: "c", createdAt: T0, updatedAt: T0, ...over }) as TeamTask;
const record = (start: number, end: number, ended: "done" | "gave-up" = "done") => ({ startedAt: T0 + start, endedAt: T0 + end, ended, commands: 1, revisions: 0, spent: [] }) as NonNullable<TeamTask["record"]>;
const team = (tasks: TeamTask[]) => ({ tasks, agents: [{ id: "ada", name: "Ada" }, { id: "lin", name: "Lin" }] as never[] });

describe("a run's timeline: a bar for each agent over the run's time, and its events with their times", () => {
  test("bars from when each began to when it ended, on the run's own span, with its length; ticks along it", () => {
    const t = runTimeline(["a", "b"], team([
      task("a", { record: record(1_000, 43_000) }),
      task("b", { assignee: "lin", createdAt: T0 + 2_000, record: record(42_000, 60_000) }),
    ]), T0 + 90_000, "UTC");
    expect([t.from, t.to, t.span]).toEqual([T0, T0 + 60_000, "1m"]);
    expect(t.bars).toEqual([
      { id: "a", assignee: "ada", name: "Ada", avatar: undefined, x0: 1 / 60, x1: 0.7166666666666667, label: "42s", tone: "passed" },
      { id: "b", assignee: "lin", name: "Lin", avatar: undefined, x0: 0.7, x1: 1, label: "18s", tone: "passed" },
    ]);
    expect(t.ticks).toEqual([{ x: 0, label: "0s" }, { x: 0.25, label: "15s" }, { x: 0.5, label: "30s" }, { x: 0.75, label: "45s" }, { x: 1, label: "1m" }]);
  });

  test("its events in order, each with its time on the clock: given, began, what was said to it, and how it ended", () => {
    const t = runTimeline(["a", "b"], team([
      task("a", { title: "Restore the last workspace", record: record(1_000, 43_000), steers: [{ at: T0 + 20_000, by: "owner", text: "Keep the old path working." }] as TeamTask["steers"] }),
      task("b", { assignee: "lin", title: "Check the missing-file case", createdAt: T0 + 2_000, status: "failed", verified: false, error: "gave-up", record: record(42_000, 60_000, "gave-up") }),
    ]), T0 + 90_000, "UTC");
    expect(t.events.map((event) => [event.time, event.who, event.text, event.tone])).toEqual([
      ["09:40:00", "Ada", "Given “Restore the last workspace”", "neutral"],
      ["09:40:01", "Ada", "Began", "neutral"],
      ["09:40:02", "Lin", "Given “Check the missing-file case”", "neutral"],
      ["09:40:20", "Ada", "You: Keep the old path working.", "neutral"],
      ["09:40:42", "Lin", "Began", "neutral"],
      ["09:40:43", "Ada", "Ended · Reviewed", "passed"],
      ["09:41:00", "Lin", "Ended · Gave up", "failed"],
    ]);
  });

  test("work still in hand runs to now; queued work is a mark where it was given; a task no longer there is left out", () => {
    const t = runTimeline(["r", "q", "gone"], team([task("r", { status: "running", verified: false }), task("q", { assignee: "lin", status: "queued", verified: false, createdAt: T0 + 30_000 })]), T0 + 60_000, "UTC");
    expect(t.to).toBe(T0 + 60_000);
    expect(t.bars.map((bar) => [bar.id, bar.x0, bar.x1, bar.label, bar.tone])).toEqual([
      ["r", 0, 1, "Working", "work"],
      ["q", 0.5, 0.5, "Queued", "waiting"],
    ]);
  });

  test("its span in words, as the ticks say it", () => {
    expect([0, 999, 15_000, 60_000, 90_000, 372_000, 3_600_000, 5_400_000].map(spanWords)).toEqual(["0s", "0s", "15s", "1m", "1m 30s", "6m 12s", "1h", "1h 30m"]);
  });
});
