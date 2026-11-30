import { approvalFromHash, isNotifyActionId } from "@invincible/core/notify-payload";
import type { AnyScope } from "../types.ts";
import type { IconName } from "../ui/icons.ts";
import { teamHash, teamLocation, type TeamLocation } from "./team.ts";
import { primaryName } from "./primary.ts";

/*
 * The app's places, as one list (pure: no DOM; the shell gives each its view). The primary comes first everywhere (your
 * words, 26 November 2026: "agent first ([the primary])"; 27 November 2026: "something like t3code on desktop, and
 * openmausbot/grokbot on mobile"): the app opens on your agent's conversation, with the roster beside it on a wide screen
 * and a swipe away on a phone (views/sidebar.ts: what needs you, your agent, the agents, the rooms, the projects). The work
 * is Home's address, called Work. Each task has an address of its own (#/task/<id>), opened from its row. Every other place
 * is reached from the roster's foot (More is the whole index as a page), and from the command palette. An address
 * (`#/fleet`) is a contract: a place is never renamed or dropped here (one that went keeps its address as a second name of
 * another), and what a device may see follows its scopes.
 */

const HEADINGS = { work: "Work", knowledge: "Knowledge", machines: "Machines", keys: "Keys and models", device: "This device" } as const;

interface PlaceSpec {
  id: string;
  label: string;
  icon: IconName;
  /** Where it's reached from: the top of the app (primary), a heading of the index, its row (a thread: a task's own
   * address; and a phone's list, its home: neither ever listed), or (null) the index itself. */
  under: "primary" | "thread" | keyof typeof HEADINGS | null;
  scope: AnyScope | null;
  /** Also listed (read-only) for devices holding this scope. */
  alsoFor?: AnyScope;
  /** The key after G that goes there ("": none, for an address that is only ever opened from its row). */
  key: string;
  keywords: readonly string[];
  /** What's there, in a line (More's index). */
  about: string;
}

const LIST = [
  // The primary itself, the one you talk to (your word, 23 November 2026), where the app opens: its address stays #/chat, and
  // "chat" still finds it.
  { id: "chat", get label() { return primaryName(); }, icon: "chat", under: "primary", scope: "chat", key: "c", keywords: ["primary", "chat", "counsel", "ask", "talk", "history", "conversations", "orb"], about: "" },
  // The work (Home's address, #/home, and #/work its second; the owner's word, 27 November 2026: the app opens on your
  // agent's conversation, as T3 Code opens on a thread): what needs you with its answers in place, and every task by
  // attention, a filter for each project. Its key stays J.
  { id: "home", label: "Work", icon: "layers", under: "primary", scope: "chat", key: "j", keywords: ["home", "work", "tasks", "projects", "threads", "repositories", "under way", "needs you", "jobs", "code", "today"], about: "What needs you, and every task" },
  // (Its address stays #/team, and #/agents is the same page. Its older names still find it.)
  { id: "team", label: "Agents", icon: "agents", under: "primary", scope: "chat", key: "h", keywords: ["agents", "give", "rooms", "messages", "tasks", "coordination", "team", "hermes"], about: "The agents: who works on what, their rooms" },
  // A phone's home, the list (#/list; the owner's word of 28 November 2026, list-first phones as Grok Bot's: "like a chat
  // app, with the primary at the top, the other agents, and a settings menu"): your agent pinned, then every agent and
  // room, each row opening its chat; the gear, search and + about it. Where the app opens on a phone; a wider screen has
  // it as its sidebar, and #/list opens your agent's conversation there.
  { id: "list", label: "Invincible", icon: "agents", under: "thread", scope: "chat", key: "", keywords: [], about: "" },
  // A task's own thread (#/task/<id>): its brief, its work folded, what proves it, and its details. Opened from its row;
  // #/task alone opens the one that needs you most.
  { id: "task", label: "Task", icon: "layers", under: "thread", scope: "chat", key: "", keywords: [], about: "" },
  // (What needs you shows on the row it belongs to; Needs you, its own page, is where all of it is answered. It was the
  // Inbox, and its address and its key still say so.)
  { id: "inbox", label: "Needs you", icon: "inbox", under: "work", scope: null, key: "i", keywords: ["inbox", "approvals", "pairing", "requests", "actions", "notices", "policy"], about: "Everything that needs you, to answer" },
  { id: "more", label: "More", icon: "more", under: null, scope: null, key: ".", keywords: ["everything", "all", "index", "menu"], about: "" },
  { id: "overview", label: "Overview", icon: "overview", under: "work", scope: null, key: "o", keywords: ["dashboard", "health", "doctor"], about: "Health, what's in hand and recent activity" },
  { id: "projects", label: "Projects", icon: "folder", under: "work", scope: "mind:read", key: "p", keywords: ["workspaces", "instructions", "repositories", "folders"], about: "Instructions and chats, by project" },
  { id: "loops", label: "Loops", icon: "repeat", under: "work", scope: "mind:read", key: "r", keywords: ["schedule", "cron", "heartbeat", "routine", "recurring", "tripwires", "rules", "hooks", "guardrails"], about: "What it does on a schedule, and your tripwires" },
  { id: "activity", label: "Activity", icon: "activity", under: "work", scope: "mind:read", key: "a", keywords: ["ledger", "log", "audit", "history"], about: "Everything it did, and why it was allowed" },
  { id: "artifacts", label: "Artifacts", icon: "archive", under: "work", scope: "mind:read", key: "w", keywords: ["work", "results", "files", "outputs", "kept", "reports", "plots"], about: "Files its work kept" },
  { id: "evals", label: "Evals", icon: "gauge", under: "work", scope: "mind:read", key: "t", keywords: ["benchmarks", "evals", "eval index", "score", "tests", "progress"], about: "Whether it is getting better" },
  { id: "memory", label: "Memory", icon: "memory", under: "knowledge", scope: "mind:read", key: "m", keywords: ["remember", "recall", "mind", "search", "find"], about: "What the fleet remembers" },
  { id: "skills", label: "Skills", icon: "scroll", under: "knowledge", scope: "mind:read", key: "u", keywords: ["learn", "learned", "how", "notes", "playbook", "procedures", "know-how", "approve", "proposed", "library"], about: "What it learned to do, for you to approve" },
  { id: "archive", label: "Archive", icon: "library", under: "knowledge", scope: "mind:read", key: "k", keywords: ["kept", "forever", "ideas", "lessons", "models", "teachings", "semantic", "search", "vector", "history"], about: "Everything kept for good, searchable" },
  { id: "findings", label: "Findings", icon: "flask", under: "knowledge", scope: "mind:read", key: "e", keywords: ["investigations", "experiments", "hypotheses", "science", "conclusions", "predictions"], about: "What its investigations concluded" },
  { id: "fleet", label: "Fleet", icon: "fleet", under: "machines", scope: "mind:read", key: "f", keywords: ["devices", "nodes", "machines", "compute", "agents"], about: "Your machines and devices" },
  // Owner devices see Sandboxes even before they hold the new scope, so the feature can be found;
  // the page explains what's missing instead of offering actions that would be refused.
  { id: "sandboxes", label: "Sandboxes", icon: "sandbox", under: "machines", scope: "sandbox", alsoFor: "fleet:admin", key: "s", keywords: ["containers", "vm", "console"], about: "Isolated places where work runs" },
  { id: "vault", label: "Vault", icon: "vault", under: "keys", scope: "vault:read", key: "v", keywords: ["keys", "secrets", "api key"], about: "Sealed keys; no model ever sees one" },
  { id: "models", label: "Models", icon: "models", under: "keys", scope: "mind:read", key: "l", keywords: ["providers", "roster", "llm"], about: "Who answers: roles, models, providers" },
  { id: "seats", label: "Seats", icon: "user", under: "keys", scope: "mind:read", key: "b", keywords: ["accounts", "plans", "subscriptions", "claude", "chatgpt", "codex", "sign in", "login"], about: "Your accounts with Claude, ChatGPT and others, for agents" },
  { id: "connectors", label: "Connectors", icon: "plug", under: "keys", scope: "mind:read", key: "n", keywords: ["github", "cloudflare", "home assistant", "integrations", "services", "tools", "mcp", "standing orders", "install"], about: "Services and MCP servers it may call" },
  { id: "settings", label: "Settings", icon: "settings", under: "device", scope: null, key: ",", keywords: ["preferences", "theme", "device", "notifications"], about: "Theme, notifications, this device" },
] as const satisfies readonly PlaceSpec[];

export type Route = (typeof LIST)[number]["id"];
export type Place = PlaceSpec & { id: Route };
export const PLACES: readonly Place[] = LIST;

/** The places a device may see: its scopes decide. */
export const placesFor = (can: (scope: AnyScope) => boolean): Place[] => PLACES.filter((place) => place.scope === null || can(place.scope) || (place.alsoFor !== undefined && can(place.alsoFor)));

/** A place's second address: the agents are at #/team, and #/agents as well; the work by project (25 November 2026)
 * is Home's now, so #/work opens Home. */
export const ALIASES: Readonly<Record<string, Route>> = { agents: "team", work: "home" };

/** The place an address is for, among those a device may see (null: none of them). */
export function routeOf(hash: string, visible: Place[]): Route | null {
  const name = hash.match(/^#\/([a-z]+)(?:[?/]|$)/)?.[1];
  if (!name) return null;
  const id = ALIASES[name] ?? name;
  return visible.find((place) => place.id === id)?.id ?? null;
}

/** A task's id as its address names it (core's TeamTaskId). */
const TASK_ID = /^task-[a-z0-9_-]{12}$/;

/** The task an address opens (#/task/<id>), or null: none named, or not a task's id. */
export function taskOf(hash: string): string | null {
  const id = /^#\/task\/([^/?#&]+)$/.exec(hash)?.[1];
  return id && TASK_ID.test(id) ? id : null;
}

/** Where a place is, with what it opens: a room (and its tab, and a task to bring into view) among the agents; a task's
 * own thread; an approval's card, first in the Inbox; any other place by its name. */
export function hashOf(route: Route, opts: TeamLocation & { approval?: string } = {}): string {
  if (route === "team") return teamHash(opts);
  if (route === "task") return opts.task && TASK_ID.test(opts.task) ? `#/task/${opts.task}` : "#/task";
  if (route === "inbox") return opts.approval && isNotifyActionId(opts.approval) ? `#/inbox?a=${opts.approval}` : "#/inbox";
  return `#/${route}`;
}

/** The address the app settles on when it opens at a place: the place's own, in its own form, with what it opens (a
 * room, a task), so a reload or a link comes back to the same thing. (A kept chat's is read before, and the chat keeps it.) */
export function landingOf(route: Route, hash: string): string {
  if (route === "team") return teamHash(teamLocation(hash));
  if (route === "task") return hashOf("task", { task: taskOf(hash) ?? undefined });
  if (route === "inbox") return hashOf("inbox", { approval: approvalFromHash(hash) ?? undefined });
  // (Settings keeps the group it names, as Team keeps its room: what a reload comes back to. The view knows which are groups.)
  if (route === "settings") {
    const group = /^#\/settings\/([a-z]+)(?:[?#]|$)/.exec(hash)?.[1];
    return group ? `#/settings/${group}` : "#/settings";
  }
  return `#/${route}`;
}

/** The places at the top of the app: the primary's own conversation, the work, and the agents. */
export const primaryOf = (visible: Place[]): Place[] => visible.filter((place) => place.under === "primary");

/**
 * The place the app opens on, and falls back to. On a phone, its list (the owner's word of 28 November 2026, list-first
 * phones as Grok Bot's; views/list.ts), each row opening its chat. Wider, your agent's own conversation (the owner's word,
 * 27 November 2026: "something like t3code on desktop, and openmausbot/grokbot on mobile"), the list beside it (views/
 * sidebar.ts). A device that may not chat opens on its Inbox.
 */
export function homeOf(visible: Place[], screen: { narrow: boolean }): Route {
  // (A phone's home is its list; a wider screen opens on your agent's conversation, the list beside it.)
  if (screen.narrow && visible.some((place) => place.id === "list")) return "list";
  return visible.some((place) => place.id === "chat") ? "chat" : visible.some((place) => place.id === "home") ? "home" : (primaryOf(visible)[0]?.id ?? "inbox");
}

/**
 * Whether Needs you's address opens your agent's chat with every ask over it: on a phone and a tablet, which have no Needs
 * you screen (the lead's defaults of 28 November 2026). A device that may not chat has no chat to open under them: there
 * its Needs you is its page, on any screen (it is where such a device opens: homeOf).
 */
export const asksOverChat = (visible: Place[], listFirst: boolean): boolean => listFirst && visible.some((place) => place.id === "chat");

/**
 * How the team is read while a page is on screen: as it changes, no closer together than `gap` (and every `every` while the
 * node's stream is down). On every page, for what needs you, a chat's tasks and the count in the title and on the icon are
 * drawn from it: two seconds where the work is the page, six beside it (a desk's sidebar, a chat), and seldom on a phone's
 * other pages. Null, not yet: a phone's page that isn't the work is drawn first, and the team read once it is up (`up`).
 * (A phone's chat read it once, two seconds in, and never again: Waiting on you over it, opened by its link, had no
 * decision until then, and none at all where that one read failed.)
 */
export function teamPace(route: Route, on: { narrow: boolean; up: boolean }): { every: number; gap: number } | null {
  if (route === "home" || route === "list" || route === "task" || route === "team") return { every: 2_000, gap: 2_000 };
  if (on.narrow && !on.up) return null;
  return on.narrow && route !== "chat" ? { every: 30_000, gap: 10_000 } : { every: 6_000, gap: 2_000 };
}

/** More's index: every other place this device may see, under its heading. */
export function moreIndex(visible: Place[]): { heading: string; places: Place[] }[] {
  return Object.entries(HEADINGS)
    .map(([under, heading]) => ({ heading, places: visible.filter((place) => place.under === under) }))
    .filter((group) => group.places.length > 0);
}

/**
 * The index under "…" (a sheet on every screen; the rail and the phone's tab bar went, 26 November 2026): the
 * Agents first, where the agents and their rooms are, then More's index. Everything this device may see but Home,
 * the primary and a task's own thread, which are always a tap away.
 */
export function placesIndex(visible: Place[]): { heading: string | null; places: Place[] }[] {
  const top = visible.filter((place) => place.id === "team");
  return [...(top.length ? [{ heading: null, places: top }] : []), ...moreIndex(visible)];
}

/** The places a key after G goes to (a task's thread has none: it is opened from its row). */
export const keyedOf = (visible: Place[]): Place[] => visible.filter((place) => place.key !== "");

/** The places the palette's "Go to" offers: every one this device may see but a task's thread (its rows find tasks). */
export const goToOf = (visible: Place[]): Place[] => visible.filter((place) => place.under !== "thread");
