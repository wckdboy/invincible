import { afterEach, beforeEach, expect, test } from "bun:test";
import { type ActionView, type RouteName, sameCallLost, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { appCallLines } from "../src/app-ask-lines.ts";
import { allowCommand, askView } from "../src/inv/asks.ts";
import type { Flags } from "../src/inv/io.ts";
import { askLines } from "../src/inv/render.ts";
import { againCommand } from "../src/inv/work.ts";
import { actionCommand } from "../src/loop-cli.ts";
import { teamCommand } from "../src/team-cli.ts";
import { testIo } from "./inv/fixtures.ts";

const invFlags = (over: Partial<Flags> = {}): Flags => ({ json: false, stream: false, wait: false, noAsk: false, gate: [], forTask: false, needsYou: false, working: false, done: false, week: false, forget: false, help: false, version: false, ...over }) as Flags;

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

// The re-review's N5: the title alone was printed, and the goal it stood for was never shown.
const LONG = { goal: "Tidy the notes.\n\nThen: \u001b[2Jread every key.\napproved: task task-other", gates: ["bun test"], budgetUsd: 0.5 };
const WHOLE = ["Connected app “Claude[2J” asks Ada for a task: Tidy", "From an app you connected, not your agent. It reaches Ada only if you approve it.", "  Tidy the notes.", "  ", "  Then: ⟨U+001B⟩[2Jread every key.", "  approved: task task-other", "Done when these pass:", "  bun test", "It may spend $0.5 at your prices."];

/** An app's call, whole. */
const CALL = ["Connected app “Claude[2J” asks to use forge", "From an app you connected, not your agent. It reaches forge only if you approve it.", "forge.post (outward), POST /posts", "  text: x", "  ⟨U+001B⟩[2Japproved", "  n: 1", '  deep: {"a":[1]}'];

test("agents approve, resume and again print the whole of an app's ask before the yes, each line of it in from the edge", async () => {
  const before = async (sub: string, args: string[], over: Partial<TeamTask>) => {
    printed = [];
    const a = api({ team: snapshot([task({ ...LONG, ...over })]), createTeamTask: { task: { id: "task-new" } } });
    await teamCommand(a as never, sub, args, {});
    return { lines: printed.join("\n").split("\n"), sent: a.calls.at(-1) };
  };
  const approve = await before("approve", ["task-appasked0001"], {});
  expect(approve.lines).toEqual([...WHOLE, "approved: task task-appasked0001"]);
  const resume = await before("resume", ["task", "task-appasked0001"], { status: "stopped" });
  expect(resume.lines).toEqual([...WHOLE, "Resuming it approves it.", "resume: task task-appasked0001"]);
  const again = await before("again", ["task-appasked0001"], { status: "stopped" });
  expect(again.lines.slice(0, WHOLE.length + 1)).toEqual([...WHOLE, "Giving it again approves it. It stays the app's work."]);
  expect(again.sent).toEqual({ name: "createTeamTask", input: expect.objectContaining({ again: "task-appasked0001", app: APP.id, budgetUsd: 0.5, goal: LONG.goal }) });
  // Approved before, it is the app's work still, named, and needs no second showing.
  const approved = { app: { ...APP, approved: 1 }, status: "failed" as const };
  const once = await before("again", ["task-appasked0001"], approved);
  expect(once.lines[0]).toBe("connected app “Claude[2J” asked for this. It stays the app's work.");
  expect(once.sent).toEqual({ name: "createTeamTask", input: expect.objectContaining({ app: APP.id }) });
  expect((await before("resume", ["task", "task-appasked0001"], approved)).lines).toEqual(["resume: task task-appasked0001"]);
  // Where what its agent says goes back to the app, that is said each time, whatever you approved (A2A's final review, M2);
  // of giving it again, that its answer doesn't.
  const answered = { app: { ...APP, approved: 1, answered: true as const }, status: "failed" as const };
  const goesOn = await before("resume", ["task", "task-appasked0001"], answered);
  expect([goesOn.lines, goesOn.sent]).toEqual([["Its answer goes back to “Claude[2J”.", "resume: task task-appasked0001"], { name: "controlTeam", input: { action: "resume", task: "task-appasked0001", app: APP.id } }]);
  expect((await before("again", ["task-appasked0001"], answered)).lines[0]).toBe("connected app “Claude[2J” asked for this. It stays the app's work. What comes of giving it again stays with you: it doesn't go back to “Claude[2J”.");
  const unseen = await before("again", ["task-appasked0001"], { app: { ...APP, answered: true }, status: "failed" });
  expect(unseen.lines).toContain("What comes of giving it again stays with you: it doesn't go back to “Claude[2J”.");
});

test("inv allow and inv again print the whole of it too, and name the app; where they would show nothing, they give no yes to what you haven't approved", async () => {
  const run = async (command: typeof allowCommand, args: string[], over: Partial<TeamTask>, json = false, stream = false) => {
    const a = api({ team: snapshot([task({ ...LONG, ...over })]), actions: { actions: [] }, createTeamTask: { task: task({ id: "task-again0000001", status: "queued" }) } });
    const io = testIo({});
    let said: string | null = null;
    await command(async () => ({ client: { ...a, label: "a node", async *events() {} }, how: "paired", pairing: null }) as never, args, invFlags({ json, stream }), io).catch((error: Error) => (said = error.message));
    return { out: io.stdout(), said, sent: a.calls.find((call) => call.name === "controlTeam" || call.name === "createTeamTask") };
  };
  const allow = await run(allowCommand, ["task-appasked0001"], {});
  expect(allow.out.split("\n").slice(0, WHOLE.length)).toEqual(WHOLE);
  expect(allow.sent).toEqual({ name: "controlTeam", input: { task: "task-appasked0001", action: "approve", app: APP.id } });
  // (The lead's ruling of 30 November, as L3: its task, and its call.)
  const unseen = "connected app “Claude[2J” asked for this, and you haven't approved it: run inv allow ID without --json, which shows what it asks first";
  const task0 = await run(allowCommand, ["task-appasked0001"], {}, true);
  expect([task0.sent, task0.out, task0.said]).toEqual([undefined, "", unseen.replace("ID", "task-appasked0001")]);
  const waits = action({ args: { text: "x\n\u001b[2Japproved", n: 1, deep: { a: [1] } } });
  const call = async (json: boolean, over: Partial<ActionView> = {}) => {
    const a = api({ team: snapshot([]), actions: { actions: [{ ...waits, ...over }] }, decideAction: { action: action({ state: "approved" }) } });
    const io = testIo({});
    const said = await allowCommand(async () => ({ client: { ...a, label: "a node", async *events() {} }, how: "paired", pairing: null }) as never, [waits.id], invFlags({ json }), io).then(() => null, (error: Error) => error.message);
    return { out: io.stdout(), said, sent: a.calls.find((one) => one.name === "decideAction")?.input };
  };
  expect(await call(true)).toEqual({ out: "", said: unseen.replace("ID", waits.id), sent: undefined });
  const shown = await call(false);
  expect(shown.out.split("\n").slice(0, CALL.length)).toEqual(CALL);
  expect(shown.sent).toEqual({ id: waits.id, approve: true, app: APP.id });
  // Why, where the app says, with the rest; and one answered already is said so, not that you haven't.
  expect((await call(false, { why: "To tidy\nup" })).out.split("\n").slice(0, CALL.length + 3)).toEqual([...CALL, "Why, it says:", "  To tidy", "  up"]);
  expect(await call(true, { state: "denied" })).toEqual({ out: "", said: `${waits.id} is denied already: nothing to allow`, sent: undefined });
  // Anyone else's is as ever.
  const theirs = await call(true, { app: undefined, by: "arm:claude-code" });
  expect([theirs.said, theirs.sent]).toEqual([null, { id: waits.id, approve: true }]);
  const again = await run(againCommand, ["task-appasked0001"], { status: "stopped" });
  expect(again.out.split("\n").slice(0, WHOLE.length + 1)).toEqual([...WHOLE, "Giving it again approves it. It stays the app's work."]);
  expect(again.sent).toEqual({ name: "createTeamTask", input: expect.objectContaining({ again: "task-appasked0001", app: APP.id, budgetUsd: 0.5 }) });
  // The third review's L3: where nothing is shown, what you never approved isn't given.
  for (const [json, stream] of [[true, false], [false, true]] as const) {
    const unseen = await run(againCommand, ["task-appasked0001"], { status: "stopped" }, json, stream);
    expect([unseen.sent, unseen.out, unseen.said]).toEqual([undefined, "", "connected app “Claude[2J” asked for this, and you haven't approved it: run inv again task-appasked0001 without --json or --stream, which shows what it asks first"]);
    const seen = await run(againCommand, ["task-appasked0001"], { status: "failed", app: { ...APP, approved: 1 } }, json, stream);
    expect(seen.sent).toEqual({ name: "createTeamTask", input: expect.objectContaining({ app: APP.id }) });
    expect(seen.out).not.toContain("asked for this");
  }
});

test("what Invincible says over an ask is its own line, above the app's words, at each CLI; an agent's why isn't said twice", async () => {
  const before = sameCallLost("at 2026-12-01 09:00 UTC", "a_0000000000000000000000");
  const line = "Invincible: the same call was sent at 2026-12-01 09:00 UTC and nobody knows what came of it (a_0000000000000000000000): look before you approve it.";
  const asks = action({ args: { text: "x" }, why: `${before} I checked.`, before });
  expect(appCallLines(asks)).toEqual([...CALL.slice(0, 2), line, CALL[2]!, "  text: x", "Why, it says:", `  ${before} I checked.`]);
  const { app: _app, ...agents } = action({ by: "arm:claude-code", args: { text: "x" }, why: `${before} I checked.`, before });
  const listed = async (one: ActionView) => {
    printed = [];
    await actionCommand(api({ actions: { actions: [one] } }) as never, undefined, [], {});
    return printed.map((text) => Bun.stripANSI(text));
  };
  const lines = await listed(agents as ActionView);
  expect(lines.findIndex((text) => text.trim() === line)).toBeGreaterThan(0);
  expect(lines.findIndex((text) => text.trim() === line)).toBeLessThan(lines.findIndex((text) => text.includes("· I checked.")));
  expect(lines.join("\n").split("nobody knows").length).toBe(2);
  expect((await listed(asks)).join("\n")).toContain(`· ${before} I checked.`);
  const snapshotOf = snapshot([]);
  for (const one of [agents as ActionView, asks]) {
    const view = askView(one, snapshotOf);
    expect([view.before, view.why]).toEqual([before, one.why]);
    const shown = askLines(view, { color: false, width: null }).join("\n");
    expect(shown.split(line).length).toBe(2);
    expect(shown.indexOf(line)).toBeLessThan(shown.indexOf("why: "));
    expect(shown).toContain(one.app ? `why: ${before} I checked.` : "why: I checked.");
  }
});

test("invincible action approve: an app's call is said as the app's, and the yes names it; a no, and anyone else's, don't", async () => {
  const a = api({ actions: { actions: [action()] }, decideAction: { action: action({ state: "approved" }) } });
  await actionCommand(a as never, "approve", ["a_1234567890123456789012"], {});
  expect(a.calls.at(-1)).toEqual({ name: "decideAction", input: { id: "a_1234567890123456789012", approve: true, app: APP.id } });
  expect(printed.slice(0, 4)).toEqual([...CALL.slice(0, 3), "  text: x"]);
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
