import { describe, expect, test } from "bun:test";
import { appWaitingNotice, type ActionView, type NoticeView } from "@invincible/core";
import type { TeamTask } from "@invincible/core/team";
import type { Ctx } from "../context.ts";
import { appWaits } from "../lib/app-asks.ts";
import { needsSources, needsTotal } from "./needs.ts";

/*
 * How much needs you is one count (needsTotal), of every decision Needs you lists: a connected app's asks among them,
 * each once, whichever way it asks (a call that waits, a task it proposes, one for an outside agent, more scopes).
 */

const NOW = Date.now();
const APP = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
const action = (over: Partial<ActionView>): ActionView => ({ id: "ac_1", state: "waiting", by: "client:phone", connector: "forge", tool: "post", target: "a/b", class: "outward", expires: NOW + 60_000, ...over }) as ActionView;
const task = (over: Partial<TeamTask>): TeamTask =>
  ({ id: "task-appasked0001", room: "forge", assignee: "ada", title: "Tidy", goal: "Tidy.", dependsOn: [], gates: [], status: "proposed", verified: false, progress: "", output: "", error: null, chainId: "c", createdAt: NOW, updatedAt: NOW, ...over }) as TeamTask;
const notice = (over: Partial<NoticeView>): NoticeView => ({ key: appWaitingNotice(APP.id), severity: "warn", title: "“Claude” waits for your approval", body: "The app “Claude” asks for more than it was given at once: connect, sandbox. Approve or decline it in Settings.", source: "apps", node: null, at: NOW, dismissed: false, ...over });

/** The app as it has been read: whatever isn't given is empty. */
function read(over: { tasks?: TeamTask[]; actions?: ActionView[]; notices?: NoticeView[]; outside?: unknown; inbox?: number; loaded?: boolean } = {}): Ctx {
  const of = (value: unknown) => ({ value, subscribe: () => () => {} });
  const snapshot = { agents: [{ id: "ada", name: "Ada", enabled: true, repository: null, avatar: null }], rooms: [], tasks: over.tasks ?? [], seen: {} };
  return {
    can: () => true,
    live: {
      team: of(snapshot), teamProblem: of(null), actions: of(over.actions ?? []), pairings: of([]), secretRequests: of([]), questions: of([]), screenSessions: of([]), loopDrafts: of([]),
      connectorRequests: of([]), outside: of(over.outside ?? null), notices: of(over.notices ?? []), inboxLoaded: of(over.loaded ?? true), inboxCount: of(over.inbox ?? 0), fleet: of(null), aboutYou: of([]),
    },
  } as unknown as Ctx;
}

describe("how much needs you", () => {
  test("counts an app's asks, each once: a call that waits, a task it proposes, and more than it was given", () => {
    expect(needsTotal(read())).toBe(0);
    expect(needsTotal(read({ actions: [action({ app: APP, by: "app:ag_AAAAAAAAAAAAAAAAAAAAAA" } as Partial<ActionView>)] }))).toBe(1);
    expect(needsTotal(read({ tasks: [task({ app: APP, proposedBy: "app:ag_AAAAAAAAAAAAAAAAAAAAAA" } as Partial<TeamTask>)] }))).toBe(1);
    expect(needsTotal(read({ notices: [notice({})] }))).toBe(1);
    // All of them, beside one of your agent's own.
    expect(needsTotal(read({ actions: [action({ app: APP } as Partial<ActionView>), action({ id: "ac_2" })], tasks: [task({ app: APP, proposedBy: "app:x" } as Partial<TeamTask>)], notices: [notice({})] }))).toBe(4);
  });

  test("counts no news: what is told you, what an app was told of itself, and what you put away", () => {
    expect(needsTotal(read({ notices: [notice({ key: "heartbeat:disk" }), notice({ key: "app-connected:ag_AAAAAAAAAAAAAAAAAAAAAA" }), notice({ dismissed: true })] }))).toBe(0);
  });

  test("until the work is known it is the Inbox's, and an app's that waits beside it", () => {
    expect(needsTotal(read({ loaded: false, inbox: 2 }))).toBe(2);
  });

  test("is drawn again when any of what it counts changes", () => {
    const ctx = read();
    for (const source of ["team", "actions", "notices", "pairings", "secretRequests", "questions", "screenSessions", "loopDrafts", "connectorRequests", "outside", "inboxLoaded", "inboxCount"] as const) expect([source, needsSources(ctx).includes(ctx.live[source] as never)]).toEqual([source, true]);
  });
});

test("an app that waits for more says so as an app: its mark first, its name as the node quotes it, and what it asks for", () => {
  expect(appWaits(notice({}))).toEqual({ line: "Connected app “Claude” waits for your approval", what: "The app “Claude” asks for more than it was given at once: connect, sandbox" });
  for (const other of [notice({ key: "heartbeat:disk" }), notice({ dismissed: true })]) expect(appWaits(other)).toBeNull();
});
