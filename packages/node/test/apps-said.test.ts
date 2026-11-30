import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { APP_LIMITS } from "@invincible/core";
import { APP_RESOURCE, Apps } from "../src/apps.ts";
import { AuthServer, type Grant } from "../src/auth-server.ts";

/*
 * What an app's work says of itself: its ledger lines and its notices both replicate to every node for good, so a line
 * holds no word the app or an error chose, and a limit is told once a day however often it is run into. Over stand-ins.
 */

function world() {
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const lines: { target: string; verdict: string; detail?: string }[] = [];
  const notices: string[] = [];
  const paid = { value: true };
  const db = new Database(":memory:");
  let apps: Apps;
  const auth = new AuthServer({ db, origin: () => "https://node.example.test", on: () => true, resources: [APP_RESOURCE], consentPath: (id) => id, now: () => clock.now, onEvent: (e) => apps.event(e) });
  apps = new Apps({ db, auth, origin: () => "https://node.example.test", agents: () => [], ownTools: [], indexed: () => paid.value, now: () => clock.now, ledger: (l) => lines.push(l), notice: (key) => notices.push(key), clearNotice: () => {} });
  const grant = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", client: { id: "https://app.example.test/c.json", kind: "metadata", name: "App", redirect: "https://app.example.test/cb" }, scopes: ["mind:read"], waiting: [], agents: ["ada"], dailyUsd: 1, principal: "app.ag_AAAAAAAAAAAAAAAAAAAAAA", terms: {}, by: "c_x", createdAt: clock.now, expiresAt: clock.now + 86_400_000, revokedAt: null, ended: null, usedAt: null } as Grant;
  return { apps, auth, clock, lines, notices, grant, paid };
}

test("past a minute's calls, an app is refused and you are told once, not at each refusal", () => {
  const w = world();
  const answers = Array.from({ length: APP_LIMITS.callsPerMinute + 40 }, () => w.apps.count(w.grant));
  expect(answers.filter((a) => a === null)).toHaveLength(APP_LIMITS.callsPerMinute);
  expect(w.notices).toHaveLength(1);
  // The next minute's, the same day: refused again, and not told again.
  w.clock.now += 60_000;
  for (let i = 0; i < APP_LIMITS.callsPerMinute + 5; i++) w.apps.count(w.grant);
  expect(w.notices).toHaveLength(1);
});

test("past a day's calls, you are told once however many more it makes", () => {
  const w = world();
  for (let i = 0; i < APP_LIMITS.callsPerDay + 300; i++) {
    if (i % 100 === 0) w.clock.now += 60_000;
    w.apps.count(w.grant);
  }
  expect(w.notices).toHaveLength(1);
});

test("at its spend limit, you are told once a day; raised, it is told again when it next runs into it", () => {
  const w = world();
  for (let i = 0; i < 25; i++) expect(w.apps.ask(w.grant, "ada", 5, () => "t")).not.toBeNull();
  expect(w.notices).toHaveLength(1);
  w.clock.now += 86_400_000;
  w.apps.ask(w.grant, "ada", 5, () => "t");
  expect(w.notices).toHaveLength(2);
});

test("a ledger line says how a call ended by its status alone: no word of an error, which may quote what the app sent", () => {
  const w = world();
  w.apps.record(w.grant, null, "connector_tool", "failed", { status: 404 });
  w.apps.record(w.grant, null, "team_ask", "refused", { agent: "ada", usd: 1, status: 403 });
  expect(w.lines.map((l) => [l.verdict, l.detail])).toEqual([
    ["allow", "app=ag_AAAAAAAAAAAAAAAAAAAAAA client=app.example.test tool=connector_tool agent=- usd=0.00 failed 404"],
    ["deny", "app=ag_AAAAAAAAAAAAAAAAAAAAAA client=app.example.test tool=team_ask agent=ada usd=1.00 refused 403"],
  ]);
});

test("at $0, nothing it writes is indexed by a paid embedder: refused, saying how to raise its limit; a local one, or a limit of its own, lets it", () => {
  const w = world();
  const none = { ...w.grant, dailyUsd: 0 };
  for (const tool of ["remember", "note_idea", "sandbox_save", "skill_write"]) expect(w.apps.spendRefusal(none, tool)).toContain("invincible apps limit ag_AAAAAAAAAAAAAAAAAAAAAA");
  for (const tool of ["ledger", "recall", "archive_search", "connector_call", "sandbox_run", "loop_draft"]) expect([tool, w.apps.spendRefusal(none, tool)]).toEqual([tool, null]);
  expect(w.apps.spendRefusal(w.grant, "remember")).toBeNull();
  w.paid.value = false;
  expect(w.apps.spendRefusal(none, "remember")).toBeNull();
});
