import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ActionView, RouteName, TeamSnapshot, TeamTask } from "@invincible/core";
import { askView } from "../src/inv/asks.ts";
import { askLines } from "../src/inv/render.ts";
import { actionCommand } from "../src/loop-cli.ts";
import { teamCommand } from "../src/team-cli.ts";

/*
 * A connected app's asks at a terminal (docs/CONNECTED-APPS.md; core's app-ask.ts): the app named and marked before your
 * yes, which says it back; anyone else's as ever. Over stand-in answers.
 */

const APP = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude\u001b[2J" };
const task = (over: Partial<TeamTask> = {}): TeamTask => ({ id: "task-appasked0001", room: "forge", assignee: "ada", title: "Tidy", goal: "Tidy.", dependsOn: [], gates: [], status: "proposed", verified: false, progress: "", output: "", error: null, chainId: "c", createdAt: 1, updatedAt: 1, givenBy: `app:${APP.id}`, proposedBy: `app:${APP.id}`, app: APP, ...over });
const action = (over: Partial<ActionView> = {}): ActionView => ({ id: "a_1234567890123456789012", connector: "forge", tool: "post", args: { text: "x" }, class: "outward", target: "POST /posts", by: `arm:app.${APP.id}`, why: null, node: "n_a", requestedAt: "", expires: 2e12, state: "waiting", sendBy: null, decidedVia: null, order: null, receipt: null, note: null, self: false, app: APP, ...over });
const snapshot = (tasks: TeamTask[]) => ({ agents: [{ id: "ada", name: "Ada" }], rooms: [], tasks, deliveries: [] }) as unknown as TeamSnapshot;

let printed: string[] = [];
const log = console.log;
beforeEach(() => {
  printed = [];
  console.log = (...args: unknown[]) => void printed.push(args.join(" "));
});
afterEach(() => void (console.log = log));

function api(answers: Partial<Record<RouteName, unknown>>) {
  const calls: { name: RouteName; input: unknown }[] = [];
  return { calls, call: async <T,>(name: RouteName, input?: unknown): Promise<T> => (calls.push({ name, input }), (answers[name] ?? {}) as T) };
}

test("invincible agents approve: an app's task is said as the app's, and the yes names it; an agent's is as ever", async () => {
  const a = api({ team: snapshot([task()]) });
  await teamCommand(a as never, "approve", ["task-appasked0001"], {});
  expect(a.calls.at(-1)).toEqual({ name: "controlTeam", input: { action: "approve", task: "task-appasked0001", app: APP.id } });
  const out = printed.join("\n");
  expect(out).toContain("Connected app “Claude[2J” asks Ada for a task: Tidy");
  expect(out).toContain("From an app you connected, not your agent.");
  expect(out).not.toContain("\u001b[2J");
  const { app: _app, ...yours } = task({ proposedBy: "ada", givenBy: undefined });
  const b = api({ team: snapshot([yours as TeamTask]) });
  await teamCommand(b as never, "approve", ["task-appasked0001"], {});
  expect(b.calls.at(-1)).toEqual({ name: "controlTeam", input: { action: "approve", task: "task-appasked0001" } });
  // Resumed where you never approved it, the same.
  const c = api({ team: snapshot([task({ status: "stopped" })]) });
  await teamCommand(c as never, "resume", ["task", "task-appasked0001"], {});
  expect(c.calls.at(-1)).toEqual({ name: "controlTeam", input: { action: "resume", task: "task-appasked0001", app: APP.id } });
});

test("invincible action approve: an app's call is said as the app's, and the yes names it; a no, and anyone else's, don't", async () => {
  const a = api({ actions: { actions: [action()] }, decideAction: { action: action({ state: "approved" }) } });
  await actionCommand(a as never, "approve", ["a_1234567890123456789012"], {});
  expect(a.calls.at(-1)).toEqual({ name: "decideAction", input: { id: "a_1234567890123456789012", approve: true, app: APP.id } });
  expect(printed.join("\n")).toContain("Connected app “Claude[2J” asks to use forge");
  await actionCommand(a as never, "deny", ["a_1234567890123456789012"], {});
  expect(a.calls.at(-1)).toEqual({ name: "decideAction", input: { id: "a_1234567890123456789012", approve: false } });
  const { app: _app, ...yours } = action({ by: "arm:claude-code" });
  const b = api({ actions: { actions: [yours] }, decideAction: { action: yours } });
  await actionCommand(b as never, "approve", ["a_1234567890123456789012"], {});
  expect(b.calls.at(-1)).toEqual({ name: "decideAction", input: { id: "a_1234567890123456789012", approve: true } });
});

test("inv asks: an app's are said as the app's, never as an agent's", () => {
  const style = { color: false, width: 100 } as never;
  for (const item of [task(), action(), task({ proposedBy: "ada", givenBy: undefined })]) {
    const view = askView(item as never, { tasks: [] });
    expect([view.by.startsWith("connected app “"), view.app?.id]).toEqual([true, APP.id]);
    const lines = askLines(view, style).join("\n");
    expect(lines).toContain("connected app “Claude[2J” asks");
    expect(lines).toContain("from an app you connected, not your agent");
    expect(lines).not.toContain("a task it proposed");
  }
  const { app: _app, ...yours } = task({ proposedBy: "ada", givenBy: undefined });
  expect(askView(yours as TeamTask, { tasks: [] }).app).toBeUndefined();
});
