import { afterEach, expect, test } from "bun:test";
import { TeamStore } from "../src/team-store.ts";
import { TeamError, TeamService } from "../src/team.ts";

/*
 * A task a connected app asked for (docs/CONNECTED-APPS.md) is a proposal only you approve: the primary's own yes, which
 * takes an agent's proposal within its money, refuses it whatever it would spend, as it refuses another node's. And what
 * an app committed is the budgets of what it asked for, those you declined aside.
 */

const open: { store: TeamStore; service: TeamService }[] = [];
afterEach(async () => {
  for (const { store, service } of open.splice(0)) {
    await service.stop();
    store.close();
  }
});

function setup() {
  const store = new TeamStore(":memory:");
  store.saveAgent({ id: "ada", name: "Ada" });
  const service = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Verified" }) });
  open.push({ store, service });
  return { store, service };
}

test("the primary can't approve what an app asked for, however little it would spend", () => {
  const { store, service } = setup();
  const room = service.direct("ada");
  const task = service.proposeTask({ room: room.id, assignee: "ada", title: "Tidy", goal: "Tidy the README.", budgetUsd: 0.1 }, "app:ag_AAAAAAAAAAAAAAAAAAAAAA");
  expect(task.status).toBe("proposed");
  expect(() => service.approveOwnOrSay(task.id, "it looks small")).toThrow(TeamError);
  expect(service.approveOwn(task.id, "it looks small")).toBeNull();
  expect(store.task(task.id)!.status).toBe("proposed");
});

test("what an app committed: what it asked for in the day, those you declined aside", () => {
  const { store, service } = setup();
  const room = service.direct("ada");
  const by = "app:ag_AAAAAAAAAAAAAAAAAAAAAA";
  const first = service.proposeTask({ room: room.id, assignee: "ada", title: "One", goal: "One.", budgetUsd: 1 }, by);
  service.proposeTask({ room: room.id, assignee: "ada", title: "Two", goal: "Two.", budgetUsd: 0.5 }, by);
  service.proposeTask({ room: room.id, assignee: "ada", title: "Other", goal: "Another app's.", budgetUsd: 4 }, "app:ag_BBBBBBBBBBBBBBBBBBBBBB");
  expect(store.asked(by, 0)).toMatchObject({ usd: 1.5, waiting: 2 });
  service.control({ task: first.id, action: "stop" });
  expect(store.asked(by, 0)).toMatchObject({ usd: 0.5, waiting: 1 });
  expect(store.asked(by, Date.now() + 1000)).toMatchObject({ usd: 0, waiting: 0, tasks: [] });
});
