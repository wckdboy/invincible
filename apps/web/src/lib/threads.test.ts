import { describe, expect, test } from "bun:test";
import type { ConversationSummary, ProjectView } from "@invincible/core";
import { age, changesLine, chatState, hunksOf, PANEL_TABS, panelTab, proofLineShown, shownThreads, threadChips, threadsOf } from "./threads.ts";
import type { Work, WorkProject, WorkTask } from "./work.ts";

/*
 * A wide screen's sidebar, as T3 Code's: projects, each with its threads (its agents' tasks and your agent's chats in it),
 * newest first; your agent's other chats its own. Projects keep your node's order, so none jumps as work moves.
 */

const task = (id: string, at: number, state: WorkTask["state"] = "working", agent = "ada"): WorkTask => ({
  id,
  room: `r_${agent}`,
  title: `Task ${id}`,
  agent: { id: agent, name: agent[0]!.toUpperCase() + agent.slice(1), avatar: null },
  state,
  line: "",
  at,
});

const group = (key: string, name: string, tasks: WorkTask[]): WorkProject => ({ key, name, repo: `https://${key}`, host: key.split("/")[0]!, agents: [], tasks, running: 0, needs: 0 });

const chat = (id: string, at: number, project: string | null, state: ConversationSummary["state"] = "done", unread = false): ConversationSummary => ({
  id,
  title: `Chat ${id}`,
  project,
  role: "planner",
  pinned: false,
  createdAt: at,
  updatedAt: at,
  count: 2,
  state,
  queued: 0,
  held: null,
  needs: null,
  unread,
});

const project = (id: string, name: string, repo: string | null): ProjectView => ({ id, name, repo, instructions: null } as unknown as ProjectView);

describe("threadsOf", () => {
  test("each project holds its agents' tasks and your agent's chats in it, newest first", () => {
    const work: Pick<Work, "projects" | "other"> = { projects: [group("github.com/wckdboy/invincible", "invincible", [task("t2", 200), task("t1", 100, "verified")])], other: null };
    const threads = threadsOf({ work, projects: [project("inv", "Invincible", "https://github.com/wckdboy/invincible.git")], conversations: [chat("c1", 150, "inv"), chat("c2", 300, null)] });
    expect(threads.projects.map((p) => [p.name, p.project, p.threads.map((t) => t.id)])).toEqual([["Invincible", "inv", ["t2", "c1", "t1"]]]);
    expect(threads.projects[0]!.threads[1]).toMatchObject({ kind: "chat", href: "#/chat?c=c1", agent: null });
    expect(threads.projects[0]!.threads[0]).toMatchObject({ kind: "task", href: "#/task/t2", agent: { id: "ada", name: "Ada" } });
    // A chat in no project is your agent's own.
    expect(threads.own.map((t) => t.id)).toEqual(["c2"]);
  });

  test("projects keep your node's order, then repositories no project names, then other work: none jumps as work moves", () => {
    const work: Pick<Work, "projects" | "other"> = {
      // (lib/work.ts orders by what is busy: the sidebar doesn't follow it.)
      projects: [group("github.com/x/zeta", "zeta", [task("z", 900)]), group("github.com/x/beta", "beta", [task("b", 100)]), group("github.com/x/alpha", "alpha", [task("a", 50)])],
      other: { key: "other", name: "Other work", repo: null, host: null, agents: [], tasks: [task("o", 10)], running: 0, needs: 0 },
    };
    const threads = threadsOf({ work, projects: [project("b", "Beta", "https://github.com/x/beta"), project("q", "Quiet", null)], conversations: [] });
    expect(threads.projects.map((p) => p.name)).toEqual(["Beta", "Quiet", "alpha", "zeta"]);
    expect(threads.projects.find((p) => p.name === "Quiet")).toMatchObject({ key: "project:q", project: "q", threads: [] });
    expect(threads.other?.threads.map((t) => t.id)).toEqual(["o"]);
  });

  test("pinned projects first, in the order you pinned them, then your node's order; archived ones, and their chats, not on the desk", () => {
    // (The projects page of 28 November 2026: pinned first. After them your node's order still, so none jumps as work moves.)
    const pinned = (id: string, name: string, at: number) => ({ ...project(id, name, null), pinnedAt: at }) as ProjectView;
    const archived = { ...project("old", "Old", null), archivedAt: 5 } as ProjectView;
    const threads = threadsOf({ work: { projects: [], other: null }, projects: [project("a", "Alpha", null), pinned("b", "Beta", 20), archived, pinned("c", "Gamma", 10)], conversations: [chat("c1", 1, "old"), chat("c2", 2, "a")] });
    expect(threads.projects.map((p) => p.name)).toEqual(["Gamma", "Beta", "Alpha"]);
    expect(threads.own.map((t) => t.id)).toEqual([]);
    expect(threads.projects.flatMap((p) => p.threads.map((t) => t.id))).toEqual(["c2"]);
  });

  test("a chat with a worktree of its own says its branch; a project its forge, by its remote that stands for it", () => {
    const inv = { ...project("inv", "Invincible", "https://sovware.io/wckdboy/invincible.git"), remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }], identity: { provider: "forgejo" } } as unknown as ProjectView;
    const worked = { ...chat("w", 2, "inv"), worktree: { environment: "vm:n_x:0123456789", path: "/work/worktrees/inv/abcdefghijkl", branch: "invincible/abcdefghijkl", base: "origin/main", at: 1 } } as ConversationSummary;
    const threads = threadsOf({ work: { projects: [], other: null }, projects: [inv], conversations: [worked, chat("plain", 1, "inv")] });
    expect(threads.projects[0]).toMatchObject({ forge: "forgejo" });
    expect(threads.projects[0]!.threads.map((t) => [t.id, t.branch])).toEqual([["w", "invincible/abcdefghijkl"], ["plain", null]]);
  });

  test("a chat's pull request, as its forge last said it: its number and how it stands; none where none is known", () => {
    const inv = project("inv", "Invincible", "https://sovware.io/wckdboy/invincible.git");
    const pull = { number: 12, state: "merged" as const, url: "https://sovware.io/wckdboy/invincible/pulls/12", title: "Make sync quicker", source: "branch" as const, at: 5 };
    const shipped = { ...chat("p", 3, "inv"), worktree: { environment: "vm:n_x:0123456789", path: "/work/worktrees/inv/abcdefghijkl", branch: "invincible/abcdefghijkl", base: null, at: 1 }, pulls: [pull] } as ConversationSummary;
    const threads = threadsOf({ work: { projects: [], other: null }, projects: [inv], conversations: [shipped, { ...chat("none", 2, "inv"), pulls: [] } as ConversationSummary, chat("older", 1, "inv")] });
    expect(threads.projects[0]!.threads.map((t) => [t.id, t.pull])).toEqual([["p", { number: 12, state: "merged" }], ["none", null], ["older", null]]);
  });

  test("an address no remote can be, as an older app wrote it, is never a repository the desk groups by", () => {
    // (The node shows it without its secret, and among no remotes: the project is its own, its agents' work in no group of it.)
    const shown = { ...project("wiki", "Wiki", "https://…@sovware.io/wckdboy/wiki.git"), remotes: [] } as unknown as ProjectView;
    const work: Pick<Work, "projects" | "other"> = { projects: [group("sovware.io/wckdboy/wiki", "wiki", [task("t", 1)])], other: null };
    const threads = threadsOf({ work, projects: [shown], conversations: [] });
    expect(threads.projects.map((p) => [p.key, p.name])).toEqual([["project:wiki", "Wiki"], ["sovware.io/wckdboy/wiki", "wiki"]]);
  });

  test("a chat in a project you removed is your agent's own; other work only when there is some", () => {
    const threads = threadsOf({ work: { projects: [], other: { key: "other", name: "Other work", repo: null, host: null, agents: [], tasks: [], running: 0, needs: 0 } }, projects: [], conversations: [chat("c", 1, "gone")] });
    expect(threads.own.map((t) => t.id)).toEqual(["c"]);
    expect(threads.other).toBeNull();
  });

  test("an id is a part of its address, never more", () => {
    const threads = threadsOf({ work: { projects: [], other: null }, projects: [], conversations: [chat("a&b=c", 1, null)] });
    expect(threads.own[0]!.href).toBe("#/chat?c=a%26b%3Dc");
  });
});

describe("chatState", () => {
  test("says a chat as an agent's dot says it, unread as new", () => {
    expect(chatState({ state: "working" })).toBe("working");
    expect(chatState({ state: "waiting" })).toBe("needs");
    expect(chatState({ state: "queued" })).toBe("queued");
    expect(chatState({ state: "stopped" })).toBe("paused");
    expect(chatState({ state: "failed" })).toBe("failed");
    expect(chatState({ state: "done" })).toBe("resting");
    expect(chatState({ state: "done", unread: true })).toBe("unread");
    // (Working is said over unread: what it does now comes first.)
    expect(chatState({ state: "working", unread: true })).toBe("working");
  });
});

describe("age", () => {
  test("is a few characters, as T3 Code's rows say it", () => {
    const now = 10_000_000_000;
    expect(age(now - 20_000, now)).toBe("now");
    expect(age(now - 4 * 60_000, now)).toBe("4m");
    expect(age(now - 3 * 3_600_000, now)).toBe("3h");
    expect(age(now - 2 * 86_400_000, now)).toBe("2d");
    expect(age(now - 15 * 86_400_000, now)).toBe("2w");
    // (A clock a little behind the node's never says a time to come.)
    expect(age(now + 60_000, now)).toBe("now");
  });
});

describe("threadChips", () => {
  const base = "0123456789abcdef0123456789abcdef01234567";
  const fix = { connector: "gh", owner: "wckdboy", repo: "invincible", branch: "fix/sync-order", pr: 42, head: "f".repeat(40) };

  test("a desk's header names its branch and its pull request, as T3 Code's does, never its verdict: its proof says that, once", () => {
    expect(threadChips({ fix }, null)).toEqual({ branch: { text: "fix/sync-order", title: "On fix/sync-order" }, pr: { number: 42, url: "https://github.com/wckdboy/invincible/pull/42" } });
  });

  test("the branch its fix is on, or else the commit its work began from, kept or read from its VM", () => {
    expect(threadChips({ fix }, null).branch).toEqual({ text: "fix/sync-order", title: "On fix/sync-order" });
    expect(threadChips({ changes: { artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", files: 2, base } }, null).branch).toEqual({ text: "from 01234567", title: `Its work began from ${base}` });
    expect(threadChips({}, base).branch?.text).toBe("from 01234567");
    expect(threadChips({}, null).branch).toBeNull();
  });

  test("its pull request: where it was shipped, or the one its fix is on", () => {
    expect(threadChips({ shipped: { url: "https://github.com/x/y/pull/7", pr: 7 } }, null).pr).toEqual({ number: 7, url: "https://github.com/x/y/pull/7" });
    expect(threadChips({ fix }, null).pr).toEqual({ number: 42, url: "https://github.com/wckdboy/invincible/pull/42" });
    // Shipped with no pull request (pushed to its branch): none to name.
    expect(threadChips({ shipped: { url: "https://github.com/x/y/tree/b", pr: null } }, null).pr).toBeNull();
    expect(threadChips({ fix: { ...fix, pr: null } }, null).pr).toBeNull();
    // An owner or a repository is one part of its address, never more.
    expect(threadChips({ fix: { ...fix, owner: "a/b", repo: "c?d" } }, null).pr?.url).toBe("https://github.com/a%2Fb/c%3Fd/pull/42");
  });
});

describe("changesLine", () => {
  test("counts its files and their lines, a binary one none, since the commit it began from", () => {
    const line = changesLine({ files: [{ added: 10, removed: 2 }, { added: null, removed: null }, { added: 0, removed: 5 }], base: "abcdef0123456789abcdef0123456789abcdef01" });
    expect(line).toEqual({ files: 3, added: 10, removed: 7, from: "from abcdef01" });
    expect(changesLine({ files: [], base: null })).toEqual({ files: 0, added: 0, removed: 0, from: "since its last commit" });
  });
});

describe("hunksOf", () => {
  test("a file's part from its first hunk; one with none whole", () => {
    const part = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -9 +9 @@\n-d\n+e\n";
    expect(hunksOf(part)).toBe("@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -9 +9 @@\n-d\n+e\n");
    expect(hunksOf("@@ -1 +1 @@\n-a\n+b")).toBe("@@ -1 +1 @@\n-a\n+b");
    const binary = "diff --git a/i.png b/i.png\nindex 1..2 100644\nGIT binary patch\nliteral 3\nabc\n";
    expect(hunksOf(binary)).toBe(binary);
    // (A line that only has @@ inside it isn't a hunk.)
    expect(hunksOf("diff --git a/y b/y\n--- a/y\n+++ b/y\n x @@ y\n")).toBe("diff --git a/y b/y\n--- a/y\n+++ b/y\n x @@ y\n");
  });
});

describe("panelTab", () => {
  test("surfaces Proof first and defaults to Proof when unset or unknown", () => {
    expect(PANEL_TABS).toEqual(["proof", "changes", "details"]);
    expect(panelTab(null)).toBe("proof");
    expect(panelTab(undefined)).toBe("proof");
    expect(panelTab("unknown")).toBe("proof");
    expect(panelTab("proof")).toBe("proof");
    expect(panelTab("changes")).toBe("changes");
    expect(panelTab("details")).toBe("details");
  });
});

describe("where a desk's task says its verdict", () => {
  test("once: on the thread's proof line, but not while its proof's summary is beside the thread, whose title says it", () => {
    // A desk with its panel on Proof, or between 768 and 1023 px with its details beside the thread: the summary says it.
    expect(proofLineShown({ wide: true, desk: true, details: true, tab: "proof" })).toBe(false);
    expect(proofLineShown({ wide: true, desk: false, details: true, tab: "changes" })).toBe(false);
    // Its panel on Changes or Details, or closed, or a phone (its proof a sheet): the thread's line says it.
    expect(proofLineShown({ wide: true, desk: true, details: true, tab: "changes" })).toBe(true);
    expect(proofLineShown({ wide: true, desk: true, details: false, tab: "proof" })).toBe(true);
    expect(proofLineShown({ wide: false, desk: false, details: true, tab: "proof" })).toBe(true);
  });
});

// The desk with fresh eyes, 30 November 2026: the task open beside the sidebar, at work, was one of its "99 more": no row
// was marked, and the thread above or below (⌘⇧[ ⌘⇧]) started from nowhere.
describe("a group's threads in the sidebar", () => {
  const threads = (states: WorkTask["state"][]) => threadsOf({ work: { projects: [], other: group("other", "Other work", states.map((state, i) => task(`t${i}`, 1000 - i, state))) }, projects: [], conversations: [] }).other!.threads;
  const ids = (shown: { id: string }[]) => shown.map((t) => t.id);

  test("are its newest five, and the one you are on and those at work wherever they stand, in their order", () => {
    const all = threads(["failed", "failed", "queued", "failed", "failed", "failed", "working", "verified", "failed", "working"]);
    expect(ids(shownThreads(all, { all: false, current: "task:t7" }))).toEqual(["t0", "t1", "t2", "t3", "t4", "t6", "t7", "t9"]);
    expect(ids(shownThreads(all, { all: false, current: null }))).toEqual(["t0", "t1", "t2", "t3", "t4", "t6", "t9"]);
    // One among the newest is there once; a chat's key is its own, never a task's of the same id.
    expect(ids(shownThreads(all, { all: false, current: "task:t1" }))).toEqual(["t0", "t1", "t2", "t3", "t4", "t6", "t9"]);
    expect(ids(shownThreads(all, { all: false, current: "chat:t7" }))).toEqual(["t0", "t1", "t2", "t3", "t4", "t6", "t9"]);
  });

  test("are all of them when you ask, and when they are five or fewer", () => {
    const all = threads(["failed", "failed", "queued", "failed", "failed", "failed", "failed"]);
    expect(shownThreads(all, { all: true, current: null })).toEqual(all);
    expect(shownThreads(all.slice(0, 5), { all: false, current: null })).toEqual(all.slice(0, 5));
  });
});
