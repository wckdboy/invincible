import { expect, test } from "bun:test";
import { appAsk, appName } from "../src/app-ask.ts";

/* An app's ask, as every surface says it (app-ask.ts): the app first and marked, whom it would reach, and its grant to say back. */

const CLAUDE = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };

test("the app is named first and marked as outside, with the agent or the service it would reach", () => {
  expect(appAsk(CLAUDE, { kind: "task", agent: "Ada" })).toEqual({
    app: "“Claude”",
    mark: "Outside app",
    line: "“Claude” (outside app) asks Ada for a task",
    note: "From an app you connected, not your agent. It reaches Ada only if you approve it.",
    echo: CLAUDE.id,
  });
  expect(appAsk(CLAUDE, { kind: "task", agent: "Lin", passedOn: "Ada" }).line).toBe("“Claude” (outside app) asks Lin for a task, passed on by Ada");
  expect(appAsk(CLAUDE, { kind: "call", service: "GitHub" })).toMatchObject({ line: "“Claude” (outside app) asks to use GitHub", note: "From an app you connected, not your agent. It reaches GitHub only if you approve it." });
});

test("a name that would pass for something else is still quoted and marked; a long one is cut, an empty one said as an app", () => {
  expect(appAsk({ ...CLAUDE, name: "Your agent" }, { kind: "task", agent: "Ada" }).line).toBe("“Your agent” (outside app) asks Ada for a task");
  expect(appName("a\n  b\tc")).toBe("“a b c”");
  expect(appName("x".repeat(61))).toBe(`“${"x".repeat(59)}…”`);
  expect(appName("😀".repeat(61))).toBe(`“${"😀".repeat(59)}…”`);
  expect(appName("  ")).toBe("“an app”");
});
