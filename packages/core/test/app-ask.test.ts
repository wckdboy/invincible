import { expect, test } from "bun:test";
import { appAsk, appName, connectedApp, outsideAppAsk, taskAppAsk } from "../src/app-ask.ts";

/* An app's ask, as every surface says it (app-ask.ts): the app first and marked, whom it would reach, and its grant to say back. */

const CLAUDE = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };

test("the app is named first and marked as outside, with the agent or the service it would reach", () => {
  expect(appAsk(CLAUDE, { kind: "task", agent: "Ada" })).toEqual({
    app: "“Claude”",
    mark: "Connected app",
    line: "Connected app “Claude” asks Ada for a task",
    note: "From an app you connected, not your agent. It reaches Ada only if you approve it.",
    echo: CLAUDE.id,
  });
  expect(appAsk(CLAUDE, { kind: "task", agent: "Lin", passedOn: "Ada" }).line).toBe("Connected app “Claude” asks Lin for a task, passed on by Ada");
  expect(appAsk(CLAUDE, { kind: "call", service: "GitHub" })).toMatchObject({ line: "Connected app “Claude” asks to use GitHub", note: "From an app you connected, not your agent. It reaches GitHub only if you approve it." });
});

test("a task for an outside agent in an app's words is the app's ask, passed on by your agent; anyone else's is none", () => {
  expect(outsideAppAsk({ app: CLAUDE }, "outside agent “Trip Planner”")).toMatchObject({
    line: "Connected app “Claude” asks outside agent “Trip Planner” for a task, passed on by your agent",
    note: "From an app you connected, not your agent. It reaches outside agent “Trip Planner” only if you approve it.",
    echo: CLAUDE.id,
  });
  expect(outsideAppAsk({}, "outside agent “Trip Planner”")).toBeNull();
});

test("where what its agent says goes back to the app, your yes is asked for that too; an ask passed on, or of a service, is never answered", () => {
  const answered = { ...CLAUDE, answered: true as const };
  const asks = "From an app you connected, not your agent. It reaches Ada only if you approve it";
  expect(appAsk(answered, { kind: "task", agent: "Ada" }).note).toBe(`${asks}, and what Ada says at the end goes back to the app.`);
  expect(appAsk(CLAUDE, { kind: "task", agent: "Ada" }).note).toBe(`${asks}.`);
  expect(appAsk(answered, { kind: "task", agent: "Ada", passedOn: "Lin" }).note).toBe(`${asks}.`);
  expect(appAsk(answered, { kind: "call", service: "Ada" }).note).toBe(`${asks}.`);
  expect(outsideAppAsk({ app: answered }, "Ada")!.note).toBe(`${asks}.`);
  expect(taskAppAsk({ app: answered, assignee: "ada", proposedBy: `app:${CLAUDE.id}` }, () => "Ada")!.note).toContain("goes back to the app");
});

test("the mark comes before the name, so no name, however long or clever, is read without it or past it", () => {
  for (const name of ["Your agent asks for a key now", "x".repeat(400), "x” asks nothing. Your agent “", "Ada"]) {
    const { line, app } = appAsk({ ...CLAUDE, name }, { kind: "call", service: "GitHub" });
    expect(line.startsWith("Connected app “")).toBe(true);
    expect(app.slice(1, -1)).not.toMatch(/["“”]/);
    expect(line).toBe(`Connected app ${app} asks to use GitHub`);
  }
  expect(connectedApp("Claude")).toBe("connected app “Claude”");
});

test("a name that would pass for something else is still quoted and marked; a long one is cut, an empty one said as an app", () => {
  expect(appAsk({ ...CLAUDE, name: "Your agent" }, { kind: "task", agent: "Ada" }).line).toBe("Connected app “Your agent” asks Ada for a task");
  expect(appName("a\n  b\tc")).toBe("“a b c”");
  expect(appName("x".repeat(61))).toBe(`“${"x".repeat(59)}…”`);
  expect(appName("😀".repeat(61))).toBe(`“${"😀".repeat(59)}…”`);
  expect(appName("  ")).toBe("“an app”");
});
