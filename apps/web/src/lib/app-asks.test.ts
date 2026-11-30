import { describe, expect, test } from "bun:test";
import type { ActionView, TeamTask } from "@invincible/core";
import { actionAppAsk, actionEcho, askedByApp, taskAppAsk, taskEcho } from "./app-asks.ts";
import { proposedLine, givenLine } from "./task-card.ts";

/* A connected app's asks, on every surface of the web's that lists them: the app first, never as your agent's or an agent's of yours. */

const APP = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
const names = (id: string) => ({ ada: "Ada", lin: "Lin" })[id] ?? id;
const its = (over: Partial<TeamTask> = {}): TeamTask => ({ id: "task-appasked0001", room: "forge", assignee: "ada", title: "Tidy", goal: "Tidy.", dependsOn: [], gates: [], status: "proposed", verified: false, progress: "", output: "", error: null, chainId: "c", createdAt: 1, updatedAt: 1, givenBy: `app:${APP.id}`, proposedBy: `app:${APP.id}`, app: APP, ...over });

describe("a task an app asked for", () => {
  test("is said as the app's, with the agent it would reach, passed on or not; and yours or an agent's isn't", () => {
    expect(taskAppAsk(its(), names)?.line).toBe("“Claude” (outside app) asks Ada for a task");
    expect(taskAppAsk(its({ assignee: "lin", proposedBy: "ada", givenBy: undefined }), names)?.line).toBe("“Claude” (outside app) asks Lin for a task, passed on by Ada");
    const { app: _app, ...rest } = its({ givenBy: undefined, proposedBy: "ada" });
    const yours: TeamTask = rest;
    expect([taskAppAsk(yours, names), taskEcho(yours), askedByApp(yours)]).toEqual([null, {}, null]);
    expect([taskEcho(its()), askedByApp(its())]).toEqual([{ app: APP.id }, "Asked by “Claude” (outside app)"]);
  });

  test("on its card, its thread and its agent's row, never as the agent's own proposal or your agent's", () => {
    for (const task of [its(), its({ proposedBy: "ada", givenBy: undefined })]) {
      const line = proposedLine(task, "Ada")!;
      expect(line).toStartWith("“Claude” (outside app) asks");
      expect(line).not.toContain("Ada proposes");
      expect(givenLine(task)).toBeNull();
    }
    expect(proposedLine(its({ status: "done" }), "Ada")).toBe("Asked by “Claude” (outside app)");
    // Given again by your agent, once you approved it: still the app's first, and only.
    const again = its({ status: "running", givenBy: "primary", proposedBy: undefined });
    expect([proposedLine(again, null), givenLine(again)]).toEqual(["Asked by “Claude” (outside app)", null]);
  });
});

test("an approval an app asked for is said as the app's, and your yes says it back; another's isn't", () => {
  const action = { app: APP, connector: "github" } as unknown as ActionView;
  expect(actionAppAsk(action, "GitHub")?.line).toBe("“Claude” (outside app) asks to use GitHub");
  expect(actionEcho(action)).toEqual({ app: APP.id });
  expect([actionAppAsk({} as ActionView, "GitHub"), actionEcho({} as ActionView)]).toEqual([null, {}]);
});
