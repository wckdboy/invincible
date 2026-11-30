import type { ConversationSummary, ProjectView, TeamChangedFile, TeamTask } from "@invincible/core";
import type { ChatState } from "@invincible/core/turns";
import type { AgentState } from "./agent-state.ts";
import { mainPull } from "./chats.ts";
import { projectKey, type Work, type WorkTask } from "./work.ts";

/*
 * A wide screen's sidebar, as T3 Code's (the owner's word of 28 November 2026: "a near copy of t3code"): your projects,
 * each with its threads, newest first. A thread is one piece of work in a project: a task one of your agents runs (its
 * project is its agent's repository's, as lib/work.ts finds it), or a chat with your agent in that project (the lead's
 * word: your agent's project chats are threads). Your agent's other chats are its own, under its row. Projects keep the
 * order your node lists them in (then the repositories no project of yours names, by name, then "Other work"), so a
 * project never jumps as its work moves; only its threads reorder within it. Pure: no DOM, from what the app already has.
 */

export interface Thread {
  kind: "task" | "chat";
  id: string;
  title: string;
  href: string;
  /** How it stands, as a dot and its word (lib/agent-state.ts). */
  state: AgentState;
  /** The agent whose work it is; null: your agent's own chat. */
  agent: { id: string; name: string; avatar: unknown } | null;
  /** When it last moved. */
  at: number;
  /** A chat's own worktree's branch, where its project gives it one (null: none, or a task's). */
  branch: string | null;
  /** The pull request a chat's chip says, as its forge last said it (null: none known, or a task's). */
  pull: { number: number; state: "open" | "closed" | "merged" } | null;
}

export interface ThreadProject {
  /** Its repository's address without its scheme, a project of yours with none ("project:<id>"), or "other". */
  key: string;
  /** Yours, when a project of yours names it: where its new threads start. */
  project: string | null;
  name: string;
  threads: Thread[];
  /** Its forge, by its remote that stands for it (its identity's provider: github, forgejo, gitlab, git); null: none known. */
  forge: string | null;
}

export interface Threads {
  projects: ThreadProject[];
  /** Work in no repository: last, and only when there is some. */
  other: ThreadProject | null;
  /** Your agent's chats in no project, newest first. */
  own: Thread[];
}

/** A kept chat's state, as a thread's dot says it. */
export function chatState(chat: Pick<ConversationSummary, "state" | "unread">): AgentState {
  const by: Record<ChatState, AgentState> = { working: "working", waiting: "needs", queued: "queued", stopped: "paused", failed: "failed", done: "resting" };
  const state = by[chat.state] ?? "resting";
  return state === "resting" && chat.unread ? "unread" : state;
}

const taskThread = (task: WorkTask): Thread => ({ kind: "task", id: task.id, title: task.title, href: `#/task/${encodeURIComponent(task.id)}`, state: task.state, agent: task.agent, at: task.at, branch: null, pull: null });

const chatThread = (chat: ConversationSummary): Thread => ({
  kind: "chat",
  id: chat.id,
  title: chat.title,
  href: `#/chat?c=${encodeURIComponent(chat.id)}`,
  state: chatState(chat),
  agent: null,
  at: chat.updatedAt,
  branch: chat.worktree?.branch ?? null,
  pull: ((p) => (p ? { number: p.number, state: p.state } : null))(mainPull(chat.pulls)),
});

/**
 * A project's repository, where it is one of its remotes: an address no remote can be, which an older app or node wrote
 * and the node shows as given, is never one the desk groups by (core's repositoryOf). An older node's view, which names
 * no remotes, is taken as it says.
 */
const repositoryOf = (project: ProjectView): string | null =>
  project.repo && (project.remotes === undefined || project.remotes.some((remote) => remote.url === project.repo)) ? project.repo : null;

const newest = (a: Thread, b: Thread): number => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function threadsOf(input: { work: Pick<Work, "projects" | "other">; projects: readonly ProjectView[]; conversations: readonly ConversationSummary[] }): Threads {
  const groups = new Map<string, ThreadProject>();
  // Yours first: those you pinned, in the order you pinned them, then the rest as your node lists them, so none jumps as
  // work moves (the projects page of 28 November 2026). Archived ones aren't on the desk: Settings → Projects lists them.
  const keyOf = (project: ProjectView): string => {
    const repo = repositoryOf(project);
    return (repo && projectKey(repo)) || `project:${project.id}`;
  };
  const live = input.projects.filter((project) => !project.archivedAt);
  const ordered = [...live.filter((p) => p.pinnedAt).sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0)), ...live.filter((p) => !p.pinnedAt)];
  for (const project of ordered) {
    const key = keyOf(project);
    if (!groups.has(key)) groups.set(key, { key, project: project.id, name: project.name, threads: [], forge: project.identity?.provider ?? null });
  }
  // The repositories your agents work in that no project of yours names, by name.
  const unnamed = input.work.projects.filter((work) => !groups.has(work.key)).sort((a, b) => a.name.localeCompare(b.name));
  for (const work of unnamed) groups.set(work.key, { key: work.key, project: null, name: work.name, threads: [], forge: null });
  for (const work of input.work.projects) groups.get(work.key)!.threads.push(...work.tasks.map(taskThread));
  const other: ThreadProject | null = input.work.other?.tasks.length ? { key: "other", project: null, name: "Other work", threads: input.work.other.tasks.map(taskThread), forge: null } : null;

  // Your agent's chats: in their project's group, or its own; one in an archived project goes with it, off the desk.
  const byId = new Map(ordered.map((project) => [project.id, keyOf(project)]));
  const archived = new Set(input.projects.filter((project) => project.archivedAt).map((project) => project.id));
  const own: Thread[] = [];
  for (const chat of input.conversations) {
    const key = chat.project ? byId.get(chat.project) : undefined;
    if (key) groups.get(key)!.threads.push(chatThread(chat));
    else if (!(chat.project && archived.has(chat.project))) own.push(chatThread(chat));
  }
  for (const group of groups.values()) group.threads.sort(newest);
  other?.threads.sort(newest);
  own.sort(newest);
  return { projects: [...groups.values()], other, own };
}

/** How many of a group's threads the sidebar shows, the newest, before *Show n more*. */
export const THREADS_SHOWN = 5;

/**
 * A group's threads as the sidebar shows them: its newest few, and, wherever they stand among the rest, those at work and
 * the one you are on (`current`, as its row's key: "task:<id>", "chat:<id>"), as T3 Code keeps its open thread; or all.
 */
export function shownThreads(threads: readonly Thread[], o: { all: boolean; current: string | null }): Thread[] {
  return threads.filter((thread, i) => o.all || i < THREADS_SHOWN || thread.state === "working" || `${thread.kind}:${thread.id}` === o.current);
}

/** How long ago, as a sidebar's row says it, in a few characters: now, 4m, 3h, 2d, 5w. */
export function age(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/**
 * What a desk's thread header names beside its title (views/task.ts, from 1024 px), as T3 Code's does:
 *  - the branch its fix is on, or else the commit its work began from (kept, or read from its VM: `base`);
 *  - its pull request: where it was shipped, or the one its fix is on (a fix is always GitHub's: TeamTaskFix).
 * Never its verdict: its proof says that, once (proofLineShown; the lead's word, 30 November 2026).
 */
export interface ThreadChips {
  branch: { text: string; title: string } | null;
  pr: { number: number; url: string } | null;
}

export function threadChips(task: Pick<TeamTask, "shipped" | "fix" | "changes">, base: string | null = null): ThreadChips {
  const from = task.changes?.base ?? base;
  const fix = task.fix;
  // (A pull request's chip only where one was opened: a ship sent without one has its branch's address.)
  const shipped = task.shipped?.pr && task.shipped.pull !== false ? { number: task.shipped.pr, url: task.shipped.url } : null;
  return {
    branch: fix ? { text: fix.branch, title: `On ${fix.branch}` } : from ? { text: `from ${from.slice(0, 8)}`, title: `Its work began from ${from}` } : null,
    pr: shipped ?? (fix?.pr ? { number: fix.pr, url: `https://github.com/${encodeURIComponent(fix.owner)}/${encodeURIComponent(fix.repo)}/pull/${fix.pr}` } : null),
  };
}

/**
 * Whether a task's thread draws its proof line (its verdict, and the way to its proof): not while its proof's summary is
 * beside the thread (a desk's panel on Proof; between 768 and 1023 px its details card), whose title says it. A task says
 * its verdict once on a screen (the lead's word, 30 November 2026): there, or on this line; never in its header too.
 */
export function proofLineShown(o: { wide: boolean; desk: boolean; details: boolean; tab: PanelTab }): boolean {
  return !(o.wide && o.details && (!o.desk || o.tab === "proof"));
}

/** What a desk's Run details panel holds, Proof first so the verdict and gates speak before the diff. */
export const PANEL_TABS = ["proof", "changes", "details"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** The panel tab remembered on this device, defaulting to Proof when unset or unknown. */
export function panelTab(stored: string | null | undefined): PanelTab {
  return stored === "changes" || stored === "details" ? stored : "proof";
}

/** What a task changed, in a line over its files (a desk's Changes panel): how many, the lines added and taken away (a
 * binary file counts none), and since when. */
export function changesLine(view: { files: readonly Pick<TeamChangedFile, "added" | "removed">[]; base: string | null }): { files: number; added: number; removed: number; from: string } {
  return {
    files: view.files.length,
    added: view.files.reduce((sum, file) => sum + (file.added ?? 0), 0),
    removed: view.files.reduce((sum, file) => sum + (file.removed ?? 0), 0),
    from: view.base ? `from ${view.base.slice(0, 8)}` : "since its last commit",
  };
}

/** A file's part of a diff from its first hunk (a desk's Changes, as T3 Code's diff shows it): its header lines (diff --git,
 * index, ---, +++) say only what its file's line above it says. A part with no hunk (a binary file, a mode changed) whole. */
export function hunksOf(part: string): string {
  if (part.startsWith("@@")) return part;
  const at = part.indexOf("\n@@");
  return at < 0 ? part : part.slice(at + 1);
}
