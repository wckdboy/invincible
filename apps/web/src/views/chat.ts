import type { AttachmentRef, AwayView, ChatMessage, ChatStreamEvent, ConversationSummary, ConversationView, GivenTask, ProjectView, RunView, UnreadChat } from "@invincible/core";
import type { Repeated } from "@invincible/core/change-key";
import { findSecrets } from "@invincible/core/secret-scan";
import type { QueuedMessage, QueueHold, TurnView } from "@invincible/core/turns";
import { type Api, ApiError, isAbort, mayHaveDone } from "../api.ts";
import { errorMessage, type Live, type View } from "../context.ts";
import { type ChatAction, chatActions, CHATS_MENU, filterConversations, groupConversations, mainPull, mostRecent, titleRepeats, worktreeDetails } from "../lib/chats.ts";
import { keyWords } from "../lib/keys.ts";
import { nowUncounted, type NowInput } from "../lib/now.ts";
import { runInHand } from "../lib/runs.ts";
import { plural } from "../lib/text.ts";
import { duration, relativeTime } from "../lib/time.ts";
import { lookedWords } from "../lib/underway.ts";
import { givenHead, givenRows, givenToTurns } from "../lib/given.ts";
import { openOutsideTask, outsideFace } from "./outside.ts";
import { runTimeline } from "../lib/run-timeline.ts";
import { runTimelineView } from "./run-timeline.ts";
import { hashOf } from "../lib/nav.ts";
import { applyEvent, ASIDE_NOTHING_YET, asideOf, beginTurn, busyPlaceholder, composerAction, composerHint, connectorsAskedIn, endTurn, failTurn, FILES_WAIT, JUST_STARTING, keysAskedIn, NOT_KEPT, progressLine, saysHow, shownAgain, stateBadge, type Step, STOPPABLE_AFTER_MS, stoppable, type Thread, type ToolProgress, type Turn, turnOf, undeliveredWords, throughNote } from "../lib/turns.ts";
import { awaySince, chatEnter, lastRole, markAwaySeen, openChatId, rememberOpenChat, rememberRole } from "../prefs.ts";
import type { RoleSpec } from "../types.ts";
import { badge, busy, button, callout, copyText, dot, empty, meter, skeletonRows, spinner } from "../ui/controls.ts";
import { composerBox } from "../ui/composer.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { debounce, h, isMac, LIST_WIDTH, replace } from "../ui/dom.ts";
import { agentFace, orb } from "../ui/orb.ts";
import { primaryState } from "../lib/agent-state.ts";
import { orbMoodOfState } from "../lib/orb-motion.ts";
import { icon, type IconName } from "../ui/icons.ts";
import { renderMarkdown } from "../ui/markdown.ts";
import { selector, type SelectorGroup } from "../ui/selector.ts";
import { signal } from "../ui/signal.ts";
import { toast } from "../ui/toast.ts";
import { attachedView, attachTray, type Waiting } from "./attach-tray.ts";
import { slashOffers } from "./slash-offers.ts";
import { openAside } from "./chat-aside.ts";
import { openChatPulls } from "./chat-pulls.ts";
import { openComputer } from "./computer.ts";
import { needsSources, needsTotal, openWaiting, primaryWaits } from "./needs.ts";
import { underway } from "./underway.ts";
import { controlTeam } from "./team-forms.ts";
import { taskActions } from "../lib/task-card.ts";
import { queuePanel } from "./chat-queue.ts";
import { openInHand } from "./in-hand.ts";
import { openAddKey, secretRequestCard } from "./vault.ts";
import { connectorRequestCard } from "./connectors.ts";
import { primaryAsks } from "./primary-asks.ts";
import { rosterBack } from "./sidebar.ts";
import { awayShown } from "../lib/away.ts";
import { macApp, macVoiceOver, nodeHost } from "../lib/mac-app.ts";
import { Once, onceAt } from "../lib/once.ts";
import { primaryName } from "../lib/primary.ts";
import { restWhenIdle } from "../ui/rest.ts";
import { onViewKey } from "./view-keys.ts";

/*
 * Chat. A turn runs on the node, not in this page: the page starts it and watches
 * it, and if the page goes away (a locked phone, a reload, another tab) the turn goes
 * on, and whoever opens the chat next attaches to it and sees it from its start. Stop
 * is always one click (or Esc) away, here or in the top bar, and it is said to the
 * node: it is the only thing that stops it. While it works, a new message steers it
 * (it's told at its next safe point) or is queued on the node (sent when it's done).
 * The conversation is kept by the node; nothing of it is written to this device.
 */

/** Which icon a tool's step shows. */
function toolIcon(name: string): IconName {
  if (name.startsWith("sandbox_")) return "sandbox";
  if (name.startsWith("connector")) return "plug";
  if (name.startsWith("artifact")) return "archive";
  if (name.startsWith("archive_")) return "library";
  const icons: Record<string, IconName> = { recall: "memory", remember: "memory", web_search: "globe", fleet: "fleet", place: "fleet", loops: "repeat", loop_draft: "repeat", notices: "inbox", ledger: "activity", decide: "compass", request_secret: "key", connector_request: "plug", note_idea: "lightbulb" };
  return icons[name] ?? "zap";
}
/** A step's icon: a tool's own, or the step's. */
const stepIcon = (s: Step): IconName => (s.toolName ? toolIcon(s.toolName) : (s.icon as IconName));

const DEFAULT_ROLES: Record<string, RoleSpec> = {
  planner: { models: [], configured: false, description: "decomposes runs, makes judgment calls, talks to you" },
  engineer: { models: [], configured: false, description: "writes and changes code" },
  reviewer: { models: [], configured: false, description: "independent check, ideally a different model family" },
  swift: { models: [], configured: false, description: "cheap and fast: routing, classification, summaries" },
};
const ROLE_ICON: Record<string, IconName> = { planner: "compass", engineer: "code", reviewer: "review", swift: "zap", decider: "sparkle" };
const ACTION_ICON: Record<ChatAction["value"], IconName> = { aside: "chat", rename: "edit", pin: "pin", pulls: "review", delete: "trash" };
const roleTitle = (name: string): string => name[0]!.toUpperCase() + name.slice(1);
/** A model as people say it: "claude-opus-5-5" for anthropic/claude-opus-5-5, "ollama" for ollama/*. */
const modelName = (ref: string | undefined): string => {
  if (!ref) return "";
  const [provider, ...rest] = ref.split("/");
  const model = rest.join("/");
  return !model || model === "*" ? (provider ?? ref) : model;
};
/** Why a role can't answer a chat, if it can't. */
function roleProblem(name: string): string | null {
  if (name === "decider") return "Answers typed decisions, not chat";
  if (roster && roster[name] && !roster[name]!.models.length) return "No model hired yet";
  return null;
}

// ---- module state: survives navigation; the conversation itself, and the turn, are kept by the node ----
const thread: Thread = { turns: [], nextId: 1, target: null, base: null };
let draft = "";
/** Your next message's files: kept while you look elsewhere, as its words are. */
let waiting: Waiting[] = [];
let role = lastRole() ?? "planner";
let roster: Record<string, RoleSpec> | null = null;
const changed = new Set<(turn: Turn | null) => void>();

/**
 * The turn this page is watching: started here, or attached to. `id` is null for the moment between
 * sending and the node saying which turn it is. Leaving (another chat, another page) ends the
 * watching, never the turn.
 */
interface Watching {
  api: Api;
  id: string | null;
  /** When the node stops it by itself. */
  deadline: number | null;
  watch: AbortController;
  /** Stop was asked before the node had said which turn it is. */
  stopAsked: boolean;
  /** Reconnections tried since the last word from the node. */
  tries: number;
}
let live: Watching | null = null;
/** What you queued behind this chat, and why it's held if it is. */
let queue: QueuedMessage[] = [];
let held: QueueHold | null = null;
/** Messages sent to steer it that haven't reached it yet (it's mid-tool, or mid-thought). */
let steering: string[] = [];
/** A turn is running in this chat that this device may not watch (started from another device). */
let unwatchable: TurnView | null = null;
/** The chat turns the node is running, as last asked (its line of what it's doing, in the chat's header and on the roster). */
export const nodeTurns = signal<TurnView[]>([]);
/** The runs in hand, as last asked. */
export const runsInHand = signal<RunView[]>([]);
/** Its chats with an answer you haven't read yet, on any device, as last asked (its ring is green while there are some). */
export const unreadChats = signal<UnreadChat[]>([]);
/** The step it is at in the answer this page watches (null: only just started; undefined: it watches none). */
export const answerStep = signal<string | null | undefined>(undefined);
const syncStep = (): void => answerStep.set(live ? (thread.target?.steps.at(-1)?.text ?? null) : undefined);
/** What it has in hand, for its line wherever it is shown (lib/now.ts). */
export const primaryWork = (): Pick<NowInput, "step" | "turns" | "runs" | "unread"> => ({ ...(answerStep.value === undefined ? {} : { step: answerStep.value }), turns: nodeTurns.value, runs: runsInHand.value, unread: unreadChats.value });
/** A chat is on screen, and asks the node what it is doing itself. */
let chatOnScreen = false;

/** The turns the node runs, kept only when they changed (who is told redraws). */
function noteTurns(turns: TurnView[]): boolean {
  const of = (list: TurnView[]) => list.map((t) => `${t.id}:${t.conversation}:${t.title}`).sort().join(",");
  if (of(turns) === of(nodeTurns.value)) return false;
  nodeTurns.set(turns);
  return true;
}

/** Its answers you haven't read, kept only when they changed (a node from before them says none). */
function noteUnread(unread: UnreadChat[] | undefined): void {
  const of = (list: UnreadChat[]) => list.map((c) => `${c.id}:${c.answeredAt}:${c.title}`).join(",");
  if (of(unread ?? []) !== of(unreadChats.value)) unreadChats.set(unread ?? []);
}

/** The chat on screen, read: what it answered in it so far is no longer new, on any device. */
function read(api: Api, conversation: Pick<ConversationView, "id" | "unread">): void {
  if (!conversation.unread || document.hidden) return;
  unreadChats.set(unreadChats.value.filter((c) => c.id !== conversation.id));
  void api.post("/api/conversations/seen", { id: conversation.id }).catch(() => {});
}

async function lookRuns(api: Api, signal?: AbortSignal): Promise<void> {
  if (document.hidden) return;
  try {
    const going = (await api.get<{ runs: RunView[] }>("/api/runs", signal)).runs.filter((q) => runInHand(q.state));
    if (going.map((q) => q.run + q.goal).join() !== runsInHand.value.map((q) => q.run + q.goal).join()) runsInHand.set(going);
  } catch {
    /* out of reach just now: the next look tries again */
  }
}

/** For the roster, while no chat is on screen to ask: the turns the node runs and the runs in hand, so its row says what it is doing. */
export async function lookAtWork(api: Api, can: { chat: boolean; read: boolean }): Promise<void> {
  if (chatOnScreen || document.hidden) return;
  if (can.chat) await api.get<{ turns: TurnView[]; unread?: UnreadChat[] }>("/api/turns").then((view) => { noteTurns(view.turns); noteUnread(view.unread); }, () => {});
  if (can.read) await lookRuns(api);
}

/** The kept conversation on screen (null: a new one, kept from its first answer, unless temporary). */
interface Current {
  id: string;
  title: string;
  project: string | null;
  pinned: boolean;
  /** Its own worktree, where its project gives each chat one (absent: none known yet). */
  worktree?: ConversationSummary["worktree"];
  /** Its pull requests, as their forges last said them (absent: none known). */
  pulls?: ConversationSummary["pulls"];
  /** The device it was begun on, by its id, where others speak through that device (absent: begun by you). */
  through?: string;
}
let current: Current | null = null;
/** Not kept anywhere: gone when you start another chat or close the tab. */
let temporary = false;
/** The project a new conversation starts in. */
let startIn: string | null = null;
/** Your chats and projects, as last fetched. */
let kept: ConversationSummary[] | null = null;
let projects: ProjectView[] | null = null;
const keptChanged = new Set<() => void>();

/** (One asking at a time: whoever asks meanwhile waits for the same answer.) */
let keptAsking: Promise<void> | null = null;
function refreshKept(api: Api): Promise<void> {
  // What they were this session, at once (api.peek: asked for ahead of a tap, or earlier), while they're asked again.
  if (kept === null) {
    const last = api.peek<{ conversations: ConversationSummary[] }>("/api/conversations");
    if (last) {
      kept = last.conversations;
      for (const fn of keptChanged) fn();
    }
  }
  keptAsking ??= (async () => {
    try {
      kept = (await api.get<{ conversations: ConversationSummary[] }>("/api/conversations")).conversations;
      const mine = current && kept.find((c) => c.id === current!.id);
      if (mine) current = { id: mine.id, title: mine.title, project: mine.project, pinned: mine.pinned, worktree: mine.worktree ?? null, pulls: mine.pulls ?? [] };
      for (const fn of keptChanged) fn();
    } catch {
      // A node without chat history yet (or out of reach): chats still work; no recent ones to show.
      if (kept === null) {
        kept = [];
        for (const fn of keptChanged) fn();
      }
    }
  })().finally(() => (keptAsking = null));
  return keptAsking;
}

async function refreshProjects(api: Api): Promise<void> {
  try {
    projects = (await api.get<{ projects: ProjectView[] }>("/api/projects")).projects;
    for (const fn of keptChanged) fn();
  } catch {
    /* projects need mind:read */
  }
}

/** Told when your kept chats (or projects) change. */
export function onChatsChanged(fn: () => void): () => void {
  keptChanged.add(fn);
  return () => keptChanged.delete(fn);
}

/** For the command palette: your kept chats and projects, fetched once when nothing is known yet. */
export function chatsForPalette(api: Api, can: { chat: boolean; read: boolean }): { chats: ConversationSummary[]; projects: ProjectView[] } {
  if (can.chat && kept === null) void refreshKept(api);
  if (can.read && projects === null) void refreshProjects(api);
  return { chats: kept ?? [], projects: projects ?? [] };
}

/** For the shell: whether the primary is answering right now, and with which model. */
export const chatActivity = signal<{ streaming: boolean; model: string | null }>({ streaming: false, model: null });

const emit = (turn: Turn | null) => {
  syncStep();
  for (const fn of changed) fn(turn);
};

/* ---------- watching a turn the node runs ---------- */

/** Stop watching (the turn itself goes on). A temporary chat's turn has nobody else to watch it: that one is stopped. */
function leave(): void {
  const was = live;
  if (!was) return;
  live = null;
  if (!current && was.id) void was.api.post("/api/turns/stop", { turn: was.id }).catch(() => {});
  was.watch.abort();
  if (thread.target) endTurn(thread, Date.now());
  steering = [];
  chatActivity.set({ streaming: false, model: null });
  syncStep();
}

/** Stop it: said to the node, which stops the turn and keeps what it'd said. */
export function stopChat(): void {
  const w = live;
  if (!w) return;
  if (!w.id) {
    // The node hasn't said which turn it is yet: it's stopped the moment it does.
    w.stopAsked = true;
    return;
  }
  void w.api.post("/api/turns/stop", { turn: w.id }).catch((error: unknown) => toast("Couldn't stop it", { tone: "error", description: errorMessage(error) }));
}

function handle(w: Watching, event: ChatStreamEvent): void {
  w.tries = 0;
  if (event.type === "turn") {
    w.id = event.id;
    w.deadline = event.deadline;
    if (w.stopAsked) {
      w.stopAsked = false;
      stopChat();
    }
  } else if (event.type === "conversation") {
    current = { id: event.id, title: event.title, project: event.project, pinned: current?.pinned ?? false, worktree: current?.id === event.id ? current.worktree : null, pulls: current?.id === event.id ? current.pulls : [], ...(current?.id === event.id && current.through !== undefined ? { through: current.through } : {}) };
    startIn = null;
    rememberOpenChat(event.id);
    for (const fn of keptChanged) fn();
    return;
  } else if (event.type === "steer") {
    const at = steering.indexOf(event.text);
    if (at >= 0) steering.splice(at, 1);
  } else if (event.type === "undelivered") {
    steering = [];
    const said = undeliveredWords({ texts: event.texts.length, queued: event.queued });
    if (event.queued) toast(said.title, { description: said.detail });
    else {
      // A temporary chat keeps nothing on the node: the words come back to the box.
      draft = [draft, ...event.texts].filter(Boolean).join("\n\n");
      toast(said.title, { description: said.detail });
    }
    emit(null);
    return;
  }
  const what = applyEvent(thread, event, Date.now());
  if (event.type === "model" || event.type === "done") chatActivity.set({ streaming: true, model: event.ref });
  if (what === "all") emit(null);
  else if (what) emit(what);
}

/** Read a turn's stream into the thread, to its end; find the turn again if the connection drops while it works. */
async function follow(w: Watching, open: (signal: AbortSignal) => AsyncGenerator<ChatStreamEvent>): Promise<void> {
  let ended = false;
  let failure: unknown = null;
  try {
    for await (const event of open(w.watch.signal)) {
      if (live !== w) return;
      handle(w, event);
      if (event.type === "done" || event.type === "error" || event.type === "stopped") ended = true;
    }
  } catch (error) {
    if (live !== w || isAbort(error)) return;
    failure = error;
  }
  if (live !== w) return;
  if (ended) return finish(w);
  // The node never said which turn it is: the message wasn't taken (a secret in it, it's busy in this chat, the node is full).
  if (!w.id) {
    const error = failure;
    const text =
      error instanceof ApiError && (error.status === 422 || error.status === 409 || error.status === 429)
        ? error.message
        : error instanceof TypeError
          ? `Couldn't reach ${nodeHost()}. Retry asks again.`
          : error
            ? errorMessage(error)
            : "The node didn't answer.";
    return finish(w, text);
  }
  // It is (or was) working on the node; only the watching was cut. A turn that is gone has ended: its chat has how.
  if (failure instanceof ApiError && (failure.status === 404 || failure.status === 403)) {
    if (current) {
      const id = current.id;
      live = null;
      thread.target = null;
      chatActivity.set({ streaming: false, model: null });
      void openConversation(w.api, id).catch(() => {});
      return;
    }
    return finish(w, failure.status === 403 ? failure.message : "The node restarted while it was answering, and a temporary chat's turn isn't kept anywhere.");
  }
  if (w.tries >= 8) return finish(w, `Lost the connection to ${nodeHost()}. It may still be working there: open this chat again to see.`);
  w.tries += 1;
  const turn = thread.target;
  if (turn) {
    const last = turn.steps.at(-1);
    if (last?.text !== RECONNECTING) turn.steps.push({ icon: "refresh", text: RECONNECTING, detail: "It's still working on the node; only this page's connection dropped.", state: "active" });
    emit(turn);
  }
  await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** (w.tries - 1), 8000)));
  if (live !== w) return;
  return follow(w, (signal) => w.api.events("/api/turns/attach", { turn: w.id }, signal));
}
const RECONNECTING = "Reconnecting to the node";

function finish(w: Watching, failure?: string): void {
  const turn = failure ? failTurn(thread, failure, Date.now()) : endTurn(thread, Date.now());
  live = null;
  // (It has ended: the header's line doesn't wait for the node's list to say so.)
  nodeTurns.set(nodeTurns.value.filter((t) => t.id !== w.id));
  steering = [];
  chatActivity.set({ streaming: false, model: null });
  emit(turn);
  // What you queued may be next, and the list's states have changed.
  if (current) void sync(w.api);
}

function watching(api: Api, id: string | null = null): Watching {
  const w: Watching = { api, id, deadline: null, watch: new AbortController(), stopAsked: false, tries: 0 };
  live = w;
  unwatchable = null;
  chatActivity.set({ streaming: true, model: null });
  syncStep();
  return w;
}

/** A kept chat as the node has it now: its queue, and the turn running in it (attached to, if this device may watch it). */
async function sync(api: Api): Promise<void> {
  const id = current?.id;
  if (!id) return;
  void refreshKept(api);
  let conversation: ConversationView;
  try {
    ({ conversation } = await api.post<{ conversation: ConversationView }>("/api/conversations/get", { id }));
  } catch {
    return;
  }
  if (current?.id !== id) return;
  queue = conversation.queue;
  held = conversation.held;
  adopt(api, conversation);
  read(api, conversation);
  emit(null);
}

/** What a kept chat holds, to show: with no turn running in it, an answer still marked as being written can't finish any more. */
const keptMessages = (conversation: ConversationView) => conversation.messages.map((m) => (m.status === "streaming" && !conversation.turn ? { ...m, status: "stopped" as const } : m));

/** Show a kept chat as the node has it, and attach to the turn running in it. */
/** What the chat on screen gave and when, as its conversation came (so its card is drawn with its first frame). */
let keptGiven: { conversation: string; list: GivenTask[] } | null = null;

function adopt(api: Api, conversation: ConversationView): void {
  if (conversation.given) keptGiven = { conversation: conversation.id, list: conversation.given };
  const running = conversation.turn;
  unwatchable = running && !running.watchable ? running : null;
  if (live) return;
  if (!running || !running.watchable) {
    // Nothing to watch: what's shown is what the node keeps (another device may have asked and been answered since).
    const again = shownAgain(thread.turns, keptMessages(conversation), (m) => turnOf(m, conversation.role, thread.nextId++));
    if (again) {
      thread.turns = again;
      thread.target = null;
      thread.base = null;
    }
    return;
  }
  // Rebuilt from what the node keeps; the turn's own answers then come from its replay.
  thread.turns = conversation.messages.map((m) => turnOf(m, conversation.role, thread.nextId++));
  thread.target = null;
  thread.base = null;
  const w = watching(api, running.id);
  w.deadline = running.deadline;
  void follow(w, (signal) => api.events("/api/turns/attach", { turn: running.id }, signal));
}

/** How many kept chats are being opened: while one is, its title's place under the header is held. */
let opening = 0;

/** A kept conversation, back on screen with its answers' steps; if it's working in it, live from where it is. */
export async function openConversation(api: Api, id: string): Promise<void> {
  opening++;
  let conversation: ConversationView;
  try {
    ({ conversation } = await api.post<{ conversation: ConversationView }>("/api/conversations/get", { id }));
  } catch (error) {
    opening--;
    for (const fn of keptChanged) fn();
    throw error;
  }
  opening--;
  leave();
  thread.turns = keptMessages(conversation).map((m) => turnOf(m, conversation.role, thread.nextId++));
  thread.target = null;
  thread.base = null;
  const said = conversation as { worktree?: ConversationSummary["worktree"]; pulls?: ConversationSummary["pulls"] };
  current = { id: conversation.id, title: conversation.title, project: conversation.project, pinned: conversation.pinned, worktree: said.worktree ?? null, pulls: said.pulls ?? [], ...(conversation.through === undefined ? {} : { through: conversation.through }) };
  temporary = false;
  startIn = null;
  rememberOpenChat(conversation.id);
  queue = conversation.queue;
  held = conversation.held;
  steering = [];
  adopt(api, conversation);
  read(api, conversation);
  emit(null);
  for (const fn of keptChanged) fn();
}

/** A new conversation (in the same project, unless told otherwise); returns a function that brings the last one back (for Undo). */
export function newConversation(project: string | null = current?.project ?? startIn): () => void {
  // It goes on working in a kept chat (it's in your chats, marked as working); a temporary one ends here.
  leave();
  const saved = { turns: thread.turns, current, startIn, temporary, queue, held };
  thread.turns = [];
  thread.target = null;
  thread.base = null;
  current = null;
  startIn = project;
  queue = [];
  held = null;
  unwatchable = null;
  rememberOpenChat(null);
  emit(null);
  for (const fn of keptChanged) fn();
  return () => {
    if (thread.turns.length) return;
    ({ current, startIn, temporary, queue, held } = saved);
    rememberOpenChat(current?.id ?? null);
    thread.turns = saved.turns;
    emit(null);
    for (const fn of keptChanged) fn();
  };
}

/**
 * After a reload (the page's memory is gone, the node's isn't): back to the kept chat you had open, attached
 * to the turn it's working on in it. With none remembered (a new device, or a new chat was the last thing
 * here), its most recent conversation, continued: its row opens the one timeline, and a new chat is yours to
 * start. Once per page load. A temporary chat is gone with the page; the node stops its turn once nobody has
 * watched it for a while (it's kept nowhere, so nobody could read it).
 */
let restored = false;
export function restoreOpenChat(api: Api): void {
  if (restored) return;
  restored = true;
  const fresh = (): boolean => !current && !thread.turns.length && !live;
  if (!fresh()) return;
  const id = openChatId();
  if (id) return void openConversation(api, id).catch(() => rememberOpenChat(null));
  // (Likely to open one: the title's place is held until it's known.)
  opening++;
  void refreshKept(api)
    .then(() => {
      const latest = mostRecent(kept ?? []);
      if (latest && fresh() && !draft) void openConversation(api, latest.id).catch(() => {});
    })
    .finally(() => {
      opening--;
      for (const fn of keptChanged) fn();
    });
}

/** Something shared from another app (lib/share.ts), before the chat is first shown: a new chat, with it in the message
 * box and unsent, rather than the chat that was open last. */
export function handShared(text: string): void {
  restored = true;
  draft = text;
}

/** "New chat" from anywhere. A kept chat stays in your history; a temporary one can be brought back once. */
export function startNewChat(): void {
  // Asked for before any chat was shown: the one open last isn't brought back when the chat first is.
  restored = true;
  if (!thread.turns.length) return;
  const wasTemporary = temporary && !current;
  const restore = newConversation();
  if (wasTemporary) toast("Temporary chat cleared", { action: { label: "Undo", run: restore } });
}

const toolCount = (turn: Turn): number => turn.steps.filter((s) => s.tool).length;

/** Each answer's message as it was sent, for as long as it may have to go again as it was (its own answer was lost). */
const sentFor = new WeakMap<Turn, { one: Once; body: Record<string, unknown> }>();

function send(api: Api, text: string, again = false, attachments: AttachmentRef[] = [], was: { one: Once; body: Record<string, unknown> } | null = null): void {
  if (live) return;
  const history: ChatMessage[] = thread.turns
    .filter((t) => (t.content || t.attachments?.length) && t.status !== "error")
    .map((t) => ({ role: t.role, content: t.content, ...(t.attachments ? { attachments: t.attachments } : {}) }));
  const asked: ChatMessage = { role: "user", content: text, ...(attachments.length ? { attachments } : {}) };
  beginTurn(thread, text, role, Date.now(), attachments);
  // A kept conversation: the node holds what was said, so only the question goes. A new one is kept from now (unless temporary).
  const body = was?.body ?? (current
    ? { role, conversation: current.id, messages: [asked], ...(again ? { retry: true } : {}) }
    : temporary
      ? { role, messages: [...history, asked] }
      : { role, save: true, messages: [...history, asked], ...(startIn ? { project: startIn } : {}) });
  const one = was?.one ?? new Once();
  if (thread.target) sentFor.set(thread.target, { one, body });
  const w = watching(api);
  emit(null);
  void follow(w, (signal) => api.chat(one, body, signal));
}

function retry(api: Api, turn: Turn): void {
  if (live) return;
  const index = thread.turns.indexOf(turn);
  if (index < 0) return;
  // Asked again: the question before this answer, and everything after it, is replaced by the new exchange.
  let asked = index - 1;
  while (asked >= 0 && thread.turns[asked]!.role !== "user") asked -= 1;
  if (asked < 0) return;
  const { content: text, attachments } = thread.turns[asked]!;
  thread.turns.length = asked;
  // (One whose answer was lost goes as it went, as the same message: its turn is watched, where it began one.)
  const was = sentFor.get(turn);
  if (was?.one.lostWhere(() => true)) return send(api, text, false, attachments, was);
  send(api, text, true, attachments);
}

/** The last answer's Retry (the tests press it). */
export const retryLast = (api: Api): void => {
  const last = thread.turns.at(-1);
  if (last) retry(api, last);
};

/** What goes from the composer and may have to go again (lib/once.ts): this chat's, or the one on screen that isn't kept. */
const composer = (): Once => onceAt(`chat ${current?.id ?? "unkept"}`);
/** The composer's words were edited, or cleared: what is sent next is another message. */
export const composerEdited = (): void => composer().edited();
const QUEUE = "/api/conversations/queue";
const STEER = "/api/turns/steer";

/**
 * Your message, from the composer. With nothing running it's sent. While it works, `modifier` says
 * whether the other of steer and queue was asked for (this device's Enter does one, the modifier the other). One whose
 * answer was lost, with these very words, goes where it went first, as the same change, whatever it would be now: a steer
 * that landed, sent as a message once its turn had ended, was a second turn.
 * Resolves to what became of it, or why it wasn't taken.
 */
export async function sendMessage(api: Api, raw: string, opts: { modifier?: boolean; how?: "steer" | "queue"; attachments?: AttachmentRef[] } = {}): Promise<"sent" | "steered" | "queued" | { problem: string }> {
  const text = raw.trim();
  const files = opts.attachments ?? [];
  if (!text && !files.length) return { problem: "Nothing to send." };
  const place = composer();
  const again = files.length ? null : place.lostWhere((body) => body.text === text);
  const action = again ? (again.path === QUEUE ? "queue" : "steer") : opts.how && live ? (opts.how === "queue" && !current ? "steer" : opts.how) : composerAction({ busy: live !== null, enter: chatEnter(), modifier: Boolean(opts.modifier), canQueue: current !== null });
  if (action === "send") {
    send(api, text, false, files);
    return "sent";
  }
  // Files go with a message it answers from its start: not one handed it as it works, nor one queued.
  if (files.length) return { problem: FILES_WAIT };
  try {
    if (action === "queue") {
      const view = await api.once<{ queue: QueuedMessage[]; held: QueueHold | null; started: TurnView | null } & Repeated>(place, QUEUE, again?.body ?? { conversation: current!.id, text, role });
      queue = view.queue;
      held = view.held;
      emit(null);
      // It'd finished in the meantime, so its turn came at once (or it has had its turn since it was first sent).
      if ((view.started || view.repeated) && !live) void sync(api);
      return "queued";
    }
    const w = live;
    if (!again && !w?.id) return { problem: JUST_STARTING };
    const body = again?.body ?? { turn: w!.id, text };
    const said = await api.once<Repeated>(place, STEER, body);
    if (w?.id === body.turn && !said.repeated) steering.push(text);
    emit(null);
    // (It had been taken already, by a turn that may have ended since: the chat says how.)
    if (said.repeated) void sync(api);
    return "steered";
  } catch (error) {
    // It finished while you typed: it's simply your next message.
    if (error instanceof ApiError && error.status === 409 && action === "steer" && !mayHaveDone(error)) {
      await sync(api);
      if (!live) {
        send(api, text);
        return "sent";
      }
    }
    return { problem: errorMessage(error) };
  }
}

/** What you can do with your queue. Each resolves to a problem in words, or null. */
export const queueActions = (api: Api) => {
  const run = async (path: string, body: object): Promise<string | null> => {
    if (!current) return NOT_KEPT;
    try {
      const view = await api.post<{ queue: QueuedMessage[]; held: QueueHold | null }>(path, { conversation: current.id, ...body });
      queue = view.queue;
      held = view.held;
      emit(null);
      // Send now and Resume may have started a turn (or steered the one under way).
      if (!live) void sync(api);
      return null;
    } catch (error) {
      void sync(api);
      return errorMessage(error);
    }
  };
  return {
    edit: (id: number, text: string) => run("/api/conversations/queue/edit", { id, text }),
    remove: (id: number) => run("/api/conversations/queue/remove", { id }),
    discard: () => run("/api/conversations/queue/remove", {}),
    sendNow: (id: number) => run("/api/conversations/queue/send", { id }),
    resume: () => run("/api/conversations/queue/resume", {}),
  };
};

/**
 * While a chat is on screen: notice a turn that started in it elsewhere (another device, the queue going
 * on) and attach to it; keep the list's states fresh; and when anything kept changed (the node's `chats`:
 * a chat begun, answered or renamed on another device, maybe while this one was hidden), read the list and
 * the chat on screen again. Asks the node only while the app is visible: when its live stream says the turns
 * or the chats changed, or every four seconds while that stream is down (`follow`, the app's live.ts).
 */
/** Which writing of the chats the last look saw ("": none yet), kept while the chat is off screen, so what changed then is read on return. */
let seen = "";
export function watchTurns(api: Api, signal: AbortSignal, follow: Live["follow"]): void {
  let known = "";
  const look = async (): Promise<void> => {
    if (document.hidden) return;
    try {
      const view = await api.get<{ turns: TurnView[]; chats?: string; unread?: UnreadChat[] }>("/api/turns", signal);
      const now = view.turns.map((t) => `${t.id}:${t.conversation}`).sort().join(",");
      const mine = current && view.turns.find((t) => t.conversation === current!.id);
      noteTurns(view.turns);
      noteUnread(view.unread);
      const changed = Boolean(view.chats && seen && view.chats !== seen);
      if (view.chats) seen = view.chats;
      if (now !== known || changed) {
        known = now;
        void refreshKept(api);
      }
      if (mine && !live && (!unwatchable || unwatchable.id !== mine.id)) void sync(api);
      else if (!mine && unwatchable) void sync(api);
      else if (changed && current && !live) void sync(api);
    } catch {
      /* out of reach just now: the next look tries again */
    }
  };
  signal.addEventListener("abort", follow(["turns"], () => look(), 4000));
  void look();
}

/** A chat's state as its badge in a list (a live dot while it's working in it, sending out its waves). */
export function chatStateBadge(c: Pick<ConversationSummary, "state" | "queued" | "held" | "needs">): HTMLElement | null {
  const b = stateBadge(c);
  if (!b) return null;
  const el = badge(b.text, b.tone);
  el.classList.add("chat-state");
  if (b.live) el.prepend(dot(b.tone, { live: true }));
  return el;
}

/** What a side question would be about: this kept chat, or the temporary chat's turn under way (null: nothing yet). */
function asideTarget(): { conversation: string } | { turn: string } | null {
  if (current) return { conversation: current.id };
  return live?.id ? { turn: live.id } : null;
}

/** Ask on the side: answered apart, and part of nothing unless brought back. */
export function openChatAside(api: Api, question = ""): void {
  const about = asideTarget();
  if (!about) return void toast(ASIDE_NOTHING_YET.title, { description: ASIDE_NOTHING_YET.detail, tone: "warn" });
  openAside(api, about, { question, working: live !== null, onBroughtBack: () => void sync(api) });
}

// ---- view ----

export const chatView: View = (root, ctx, { scope, opts }) => {
  chatOnScreen = true;
  scope.add(() => (chatOnScreen = false));
  const threadEl = h("div", { class: "thread", "aria-label": "Conversation" });
  const alerts = h("div", { class: "composer-alerts" });
  const input = h("textarea", {
    rows: 1,
    placeholder: "Ask your agent…",
    "aria-label": "Message to your agent",
    autocomplete: "off",
    enterkeyhint: "send",
  });
  input.value = opts.query ?? draft;
  /** Words the page puts in the box: another message's, as typed ones are. */
  const put = (text: string): void => {
    composerEdited();
    input.value = text;
  };
  const sendButton = h("button", { class: "btn primary send", type: "submit", "aria-label": "Send" }, icon("arrow-up", { size: 18 }));
  // ---- files with your message: chosen, pasted or dropped; each goes up as it's added, and the message names them ----
  const tray = attachTray(ctx, { files: { get: () => waiting, set: (next) => void (waiting = next) }, enabled: () => canChat, changed: syncComposer, disposed: () => scope.disposed });
  const meta = h("span", { class: "hint ellipsis grow" });
  const jump = button("Latest", { size: "sm", icon: "arrow-down", onClick: () => scrollToEnd(true) });
  jump.hidden = true;
  jump.classList.add("jump");
  const nodes = new Map<number, HTMLElement>();
  // One persistent live region: says when the primary starts, and reads the answer once it's complete.
  const announcer = h("div", { class: "sr-only", role: "status", "aria-live": "polite" });
  const announced = new Map<number, Turn["status"]>(thread.turns.map((t) => [t.id, t.status]));
  function announce(turn: Turn | undefined): void {
    if (!turn || turn.role !== "assistant" || announced.get(turn.id) === turn.status) return;
    const before = announced.get(turn.id);
    announced.set(turn.id, turn.status);
    if (turn.status === "streaming" && before === undefined) announcer.textContent = "Your agent is answering.";
    else if (turn.status === "done") announcer.textContent = `Your agent answered: ${turn.content.replace(/[*_`#>|~]/g, "").slice(0, 2000)}`;
    else if (turn.status === "error") announcer.textContent = `Your agent couldn't answer. ${turn.error ?? ""}`;
    else if (turn.status === "stopped") announcer.textContent = "Stopped.";
  }
  let blocked: string | null = null;

  const canChat = ctx.can("chat");
  const coarse = matchMedia("(pointer: coarse)").matches;

  // ---- the primary itself: its orb, in the colour of what it's doing, and that in a line. A tap shows what it has in hand. ----
  const face = h("span", { class: "chat-face" });
  // The welcome's orb, the same one large (your word, 23 November 2026: the one you talk to, as an orb), moving as it
  // is (24 November 2026: "pulsing/moving when doing a task, sitting idle, waiting, done"). Drawn by renderNow, as the
  // header's is, before the view is shown (one drawn here would be drawn again at once, for nothing).
  const heroOrb = h("div", { class: "hero-primary" });
  // What it asks you, answered under its orb (made once: the welcome is drawn again, its subscriptions are not), shown
  // once no chat is being opened in its place.
  const asks = canChat ? primaryAsks(ctx, scope, () => opening === 0) : null;
  const nowLine = h("span", { class: "chat-now ellipsis" });
  const composerAgent = h("span", { class: "ellipsis" });
  const composerBranch = h("span", { class: "tech ellipsis", hidden: true });
  const answers = h("span", { class: "chat-as ellipsis" });
  const who = h("button", { class: "chat-who", type: "button", onclick: () => openInHand(ctx) }, face, h("span", { class: "chat-who-text" }, h("span", { class: "chat-name" }, primaryName(), answers), nowLine));
  // On a phone its conversation is the whole screen: its arrow goes back to the list, its home.
  const back = rosterBack(ctx);
  // Needs you, one tap from it, counting what waits for you that is no other agent's (theirs is on their own rows).
  const inboxCount = h("span", { class: "count", hidden: true });
  const inbox = h("a", { class: "btn ghost sm icon-only chat-inbox", href: "#/inbox", "aria-label": "Needs you", title: "Needs you" }, icon("inbox", { size: 16 }), inboxCount);
  // Its own computer: watched and taken over from here, and given to it here while it has none.
  const computer = ctx.can("sandbox") ? h("button", { class: "btn ghost sm icon-only chat-computer", type: "button", "aria-label": "Its computer", title: "Its computer", onclick: () => openComputer(ctx) }, icon("monitor", { size: 16 })) : null;
  let shownTone = "";
  // While you were away's answer (below), and whether its card was drawn with the head saying the count: drawn again
  // when that changes. (Declared here: the head is drawn before the card is asked for.)
  let away: AwayView | null = null;
  let awayCounted = false;
  function renderNow(): void {
    const now = nowUncounted({ ...primaryWork(), needs: primaryWaits(ctx) });
    const needs = needsTotal(ctx);
    if (nowLine.textContent !== now.text) {
      nowLine.textContent = now.text;
      nowLine.dataset.tone = now.tone;
      if (away && awayCounted !== (now.tone === "warn")) showAway();
      who.setAttribute("aria-label", `${primaryName()}: ${now.text}. See what it has in hand.`);
    }
    inboxCount.hidden = !needs;
    inboxCount.textContent = String(needs);
    inbox.setAttribute("aria-label", needs ? `Needs you: ${needs} waiting` : "Needs you");
    // Its orbs in the colour and the mood of where it stands: at work while it answers or works, waiting while
    // something needs you, done while an answer of its is new to you, idle otherwise. (Both are its one orb: drawn
    // again, each carries on where it was, and a change of mood fades or bursts.)
    const mood = orbMoodOfState(primaryState(now));
    if (`${now.tone}/${mood}` !== shownTone) {
      shownTone = `${now.tone}/${mood}`;
      replace(face, orb({ size: 36, tone: now.tone, mood }));
      replace(heroOrb, orb({ size: 168, tone: now.tone, mood }));
    }
    // Who answers and with what, beside its name: the model, and the role when it isn't the planner (the menu changes both).
    const as = [role === "planner" ? null : role, modelName((roster ?? DEFAULT_ROLES)[role]?.models[0])].filter(Boolean).join(" · ");
    const agent = role === "planner" ? primaryName() : role;
    if (composerAgent.textContent !== agent) composerAgent.textContent = agent;
    if (answers.textContent !== as) answers.textContent = as;
  }
  // ---- who answers, in which project, kept or not: one control ----
  function renderRoles(): void {
    const names = Object.keys(roster ?? DEFAULT_ROLES);
    if (!names.includes(role) || roleProblem(role)) role = names.find((n) => !roleProblem(n)) ?? names[0] ?? "planner";
    options.refresh();
    renderMeta();
    renderNow();
  }
  function renderMeta(): void {
    meta.textContent = composerHint({ busy: live !== null, enter: chatEnter(), canQueue: current !== null, coarse, mac: /Mac|iPhone|iPad/.test(navigator.platform) });
  }

  // ---- rendering thread.turns ----
  /** How a long call is going, on its step: its service's words and how far, with a meter where it says how far. */
  function progressView(p: ToolProgress): HTMLElement {
    const { text, fraction } = progressLine(p);
    return h("div", { class: "step-progress" }, h("span", { class: "step-progress-text" }, text), fraction !== null ? meter(fraction, undefined, text) : null);
  }
  /** Stops one call of the answer under way, alone: the answer goes on with the call's own saying you stopped it. */
  function stopCallButton(call: string): HTMLButtonElement {
    return button("Stop this call", {
      size: "sm",
      icon: "stop",
      onClick: (event) => {
        const turnId = live?.id;
        if (!turnId) return;
        const trigger = event.currentTarget as HTMLButtonElement;
        void busy(trigger, async () => {
          try {
            const { cancelled } = await ctx.api.post<{ cancelled: boolean }>("/api/turns/tool/cancel", { turn: turnId, call });
            if (!cancelled) toast("It wasn't stopped", { description: "It has ended, or it's one that finishes once it has begun." });
          } catch (error) {
            toast("Couldn't stop it", { tone: "error", description: errorMessage(error) });
          }
        });
      },
    });
  }
  /** A call that can be stopped, drawn before it is long enough to show that, is drawn again once it is (STOPPABLE_AFTER_MS). */
  let stopRedraw: ReturnType<typeof setTimeout> | null = null;
  function redrawWhenStoppable(turn: Turn): void {
    const waiting = turn.steps.find((s) => s.state === "active" && !!s.progress && s.at !== undefined && !stoppable(s, Date.now()));
    if (!waiting || stopRedraw) return;
    stopRedraw = setTimeout(() => {
      stopRedraw = null;
      if (!scope.disposed) renderNow();
    }, Math.max(0, waiting.at! + STOPPABLE_AFTER_MS - Date.now()) + 50);
  }
  scope.add(() => stopRedraw && clearTimeout(stopRedraw));

  function processView(turn: Turn): HTMLElement {
    if (turn.status === "streaming") redrawWhenStoppable(turn);
    const writing = turn.status === "streaming";
    const current = turn.steps.at(-1);
    // An answer that was stopped, or that a message of yours cut, says so on its one line (not only inside).
    const cut = turn.status === "stopped" ? (current?.text ?? "Stopped") : turn.status === "steered" ? "Steered here" : null;
    // The model that answered is a machine value (DESIGN.md, Type): the mono face. How long it took is a duration: the sans.
    const parts: { text: string; tech?: boolean }[] = [
      cut ? { text: cut } : null,
      turn.as ? { text: turn.as } : null,
      turn.model ? { text: turn.model, tech: true } : null,
      turn.endedAt ? { text: duration(turn.endedAt - turn.startedAt) } : null,
      toolCount(turn) ? { text: `${toolCount(turn)} tool${toolCount(turn) > 1 ? "s" : ""}` } : null,
      turn.fallbacks ? { text: `${turn.fallbacks} fallback${turn.fallbacks > 1 ? "s" : ""}` } : null,
    ].filter((part): part is { text: string; tech?: boolean } => part !== null);
    // (A model at work says for how long on the one line: no line of its own comes and goes.)
    const atWork = current?.state === "active" && !current.tool ? current.progress?.message : null;
    const summaryText = writing ? [current?.text ?? "Starting…", atWork].filter(Boolean).join(" · ") : parts.map((part) => part.text).join(" · ");
    const details = h(
      "details",
      { class: "process", open: writing && turn.steps.length > 1 },
      h(
        "summary",
        {},
        writing ? spinner("sm") : icon("chevron-right", { size: 14, class: "chev" }),
        h("span", { class: "ellipsis", title: summaryText }, ...(writing ? [summaryText] : parts.flatMap((part, i) => [i ? " · " : "", part.tech ? h("span", { class: "tech" }, part.text) : part.text]))),
      ),
      h(
        "ol",
        { class: "steps" },
        ...turn.steps.map((s) =>
          h(
            "li",
            { class: "step", "data-state": s.state },
            h("span", { class: "step-mark" }, s.state === "active" ? spinner("sm") : icon(s.state === "done" ? "check" : stepIcon(s))),
            h("span", { class: "step-text" }, s.text, s.detail ? h("div", { class: "step-detail" }, s.detail) : null, s.state === "active" && s.tool && s.progress && saysHow(s.progress) ? progressView(s.progress) : null, stoppable(s, Date.now()) ? stopCallButton(s.tool!) : null),
          ),
        ),
      ),
    );
    return details;
  }

  function turnActions(turn: Turn): HTMLElement {
    const bar = h("div", { class: "turn-actions" });
    if (turn.content) bar.append(button("Copy", { variant: "ghost", size: "sm", iconOnly: true, icon: "copy", onClick: () => void copyText(turn.content, "Message copied") }));
    const isLast = thread.turns.at(-1) === turn;
    if (turn.role === "assistant" && isLast && turn.status !== "streaming" && canChat) {
      bar.append(button("Retry", { variant: "ghost", size: "sm", icon: "retry", onClick: () => retry(ctx.api, turn) }));
    }
    return bar;
  }

  /** Every task this chat gave and when, as the node last said (views/underway.ts): drawn as one card under the answer
   * that gave them (lib/given.ts), and drawn again as the team moves on. */
  let given: { conversation: string; list: GivenTask[] } | null = null;
  const givenOf = (): Map<number, string[]> => {
    // (What its live view of what is under way last said, else what came with the conversation.)
    const list = given && given.conversation === current?.id ? given.list : keptGiven && keptGiven.conversation === current?.id ? keptGiven.list : null;
    return list ? givenToTurns(thread.turns, list) : new Map();
  };
  /** The tasks the chat's cards show, which the strip above the message box doesn't repeat (lib/underway.ts stripTasks). */
  const carded = (): ReadonlySet<string> => new Set([...givenOf().values()].flat());
  /** The strip drawn again as the cards change what they show (set once the strip is made, below). */
  let redrawStrip = (): void => {};
  /** Its ⋯, on a row whose task is in hand (queued or at work): Stop, which the strip above the message box offered before
   * the card showed the task (stripTasks); its thread keeps its own. Null where this device may not stop it. */
  function givenMore(row: { id: string; name: string }): HTMLElement | null {
    const task = ctx.live.team.value?.tasks.find((one) => one.id === row.id);
    if (!task || !taskActions(task).includes("stop") || !ctx.can("fleet:admin")) return null;
    const menu = selector({
      label: `More for ${row.name}'s task`,
      search: false,
      variant: "ghost",
      className: "icon-only task-more given-more-actions",
      current: () => ({ text: "", icon: "more" }),
      groups: () => [{ id: "task", mode: "action", options: [{ value: "stop", label: "Stop", icon: "stop" }] }],
      onSelect: async () => {
        if (await controlTeam(ctx, { task: row.id, action: "stop" })) going.refresh();
      },
    });
    return menu.el;
  }
  /** The card of the tasks an answer gave: each agent's face and name, what it did in a line, how long it took. */
  function fillGiven(host: HTMLElement, ids: readonly string[]): void {
    const snapshot = ctx.live.team.value;
    // A row for each task it gave, each the same height: a task the team doesn't hold yet (or before the team is read) is
    // a row in waiting, so nothing moves as they come (no layout shift). (A task an outside agent was given is one too.)
    const known = snapshot ? givenRows(ids, { ...snapshot, outside: ctx.live.outside.value?.tasks ?? [] }) : [];
    const rows = ids.map((id) => known.find((row) => row.id === id) ?? null);
    // Its run's timeline, a tap away, kept open as the card is drawn again (and drawn again as its work moves on).
    const open = host.dataset.timeline === "open";
    const moved = open && snapshot ? ids.map((id) => snapshot.tasks.find((task) => task.id === id)).map((task) => task && [task.status, task.record?.startedAt, task.record?.endedAt, task.steers?.length]) : null;
    const key = JSON.stringify([rows, moved]);
    const head = givenHead(rows.map((row) => row ?? { tone: "waiting" as const }));
    if (host.dataset.key === key) return;
    host.dataset.key = key;
    host.hidden = !rows.length;
    replace(
      host,
      rows.length
        ? h(
            "section",
            { class: "given", "aria-label": head },
            h("p", { class: "eyebrow given-head" }, head),
            ...rows.map((row, i) =>
              h(
                "div",
                { class: "given-item" },
                row?.outside
                  ? h(
                      "button",
                      { type: "button", class: "given-row given-outside", "data-tone": row.tone, title: `${row.name}'s task, at ${row.outside}`, "aria-label": `${row.name}, an outside agent at ${row.outside}: ${row.verdict ? `${row.verdict}, ` : ""}${row.line}${row.end ? `, ${row.end}` : ""}`, onclick: () => openOutsideTask(ctx, row.id) },
                      outsideFace(24),
                      h("span", { class: "given-text" }, h("strong", { class: "given-name" }, row.name), h("span", { class: "given-line given-outside-line" }, h("span", { class: "given-host tech" }, row.outside), h("span", { class: "given-rest" }, "\u00a0· ", row.verdict ? h("span", { class: "given-verdict" }, `${row.verdict} · `) : null, row.line))),
                      row.end ? h("span", { class: "tnum given-end" }, row.end) : null,
                    )
                  : row
                  ? h(
                      "a",
                      { class: "given-row", href: hashOf("task", { task: row.id }), "data-tone": row.tone, title: `${row.name}'s task` },
                      agentFace({ id: row.assignee, profile: row.avatar, size: 24 }),
                      h("span", { class: "given-text" }, h("strong", { class: "given-name" }, row.name), h("span", { class: "given-line" }, row.verdict ? h("span", { class: "given-verdict" }, `${row.verdict} · `) : null, row.line)),
                      row.end || row.shipped ? h("span", { class: "tnum given-end" }, [row.shipped, row.end].filter(Boolean).join(" · ")) : null,
                    )
                  : h("a", { class: "given-row", href: hashOf("task", { task: ids[i]! }), "aria-busy": "true", "aria-label": "A task it gave, being read" }, h("span", { class: "given-face-wait", "aria-hidden": "true" }), h("span", { class: "given-text" }, h("span", { class: "skeleton sk-line given-wait" }))),
                row ? givenMore(row) : null,
              ),
            ),
            timelineFold(host, ids, open),
          )
        : null,
    );
  }
  /** A run's timeline (lib/run-timeline.ts), folded under the card of the tasks it gave: drawn once opened. */
  function timelineFold(host: HTMLElement, ids: readonly string[], open: boolean): HTMLElement {
    const timeline = () => runTimeline(ids, ctx.live.team.value ?? { tasks: [], agents: [] }, Date.now());
    const draw = () => runTimelineView(timeline(), { headed: false });
    // (Its fold says what it is and how long the run took: the timeline under it doesn't say them again.)
    const fold = h("details", { class: "given-more", open }, h("summary", { "data-key": `timeline:${ids[0] ?? ""}` }, icon("chevron-right", { size: 14, class: "chev" }), h("span", { class: "grow" }, "Run timeline"), h("span", { class: "tnum" }, timeline().span)), open ? draw() : null);
    fold.addEventListener("toggle", () => {
      host.dataset.timeline = fold.open ? "open" : "";
      if (fold.open && fold.childElementCount === 1) fold.append(draw());
    });
    return fold;
  }
  function drawGiven(): void {
    const placed = givenOf();
    for (const [id, el] of nodes) {
      const host = el.querySelector<HTMLElement>(":scope > .turn-body > .given-host");
      if (host) fillGiven(host, placed.get(id) ?? []);
    }
    redrawStrip();
  }

  // (An orb of its own: it can be writing here while something waits on you, and its header's orb says the latter.)
  let writing: { id: number; orb: HTMLElement } | null = null;
  const writingOrb = (id: number): HTMLElement => (writing?.id === id ? writing : (writing = { id, orb: orb({ size: 28, mood: "working", key: "invincible:writing" }) })).orb;

  function renderTurn(turn: Turn): HTMLElement {
    // A look of its come back: its own note, never shown as yours.
    if (turn.role === "user" && turn.look) {
      return h("article", { class: "turn look", "aria-label": "It looked again" }, icon("clock", { size: 16, class: "subtle" }), h("span", {}, lookedWords(turn.look, Date.now())));
    }
    if (turn.role === "user") {
      return h(
        "article",
        { class: "turn user", "aria-label": "You said" },
        h("div", { class: "turn-col" }, turn.attachments?.length ? attachedView(ctx, turn.attachments) : null, turn.content ? h("div", { class: "bubble" }, turn.content) : null, turnActions(turn)),
      );
    }
    const content = h("div", { class: "md" });
    // Its latest answer, once it's done: a choice it offered is tapped to answer with it, sent as if typed (the same
    // checks). While it's writing, a page it makes waits for the end.
    const answerable = thread.turns.at(-1) === turn && turn.status === "done" && canChat;
    content.append(renderMarkdown(turn.content, { live: turn.status === "streaming", choose: answerable ? (text) => (put(text), void deliver()) : undefined }));
    if (turn.status === "streaming") {
      if (turn.content) {
        const last = content.lastElementChild;
        (last && /^(P|LI|UL|OL)$/.test(last.tagName) ? (last.tagName === "P" ? last : last.lastElementChild ?? last) : content).append(h("span", { class: "caret", "aria-hidden": "true" }));
      }
    }
    const errorBox =
      turn.status === "error" && turn.error
        ? /looks like a/i.test(turn.error)
          ? callout("warn", turn.error, { title: "Not sent to any model", actions: ctx.can("vault:write") ? button("Open the vault", { size: "sm", icon: "vault", onClick: () => ctx.navigate("vault") }) : null })
          : callout("danger", turn.error, { title: "Your agent couldn't answer" })
        : null;
    return h(
      "article",
      { class: `turn assistant${thread.turns.at(-1) === turn ? " last" : ""}${turn.status === "streaming" ? " writing" : ""}${turn.status === "error" ? " failed" : ""}`, "aria-label": `${primaryName()} said` },
      // Its orb beside each answer of its, still and at rest, but for the one it is writing, which is at work (and kept
      // while it writes, as the answer is drawn again with each word): the colour of its state is its line's, above.
      h("span", { class: "avatar agent orb-avatar", "aria-hidden": "true" }, turn.status === "streaming" ? writingOrb(turn.id) : orb({ size: 28 })),
      h("div", { class: "turn-body" }, processView(turn), turn.content ? content : null, errorBox, ((host) => (fillGiven(host, givenOf().get(turn.id) ?? []), host))(h("div", { class: "given-host", hidden: true })), turn.status === "streaming" ? null : turnActions(turn)),
    );
  }

  /**
   * While you were away (PLAN #37): what happened since this device last showed you, from the node (no model), under
   * the welcome, where its arrival moves nothing above it. Asked once as the chat opens; "Got it" and it's read.
   */
  const awayBox = h("div", { class: "away-host" });
  function showAway(): void {
    // (What needs your answer is counted once: the head says it, live, so the card leaves its own count out.)
    const lines = away ? awayShown(away.lines, nowLine.dataset.tone === "warn") : [];
    awayCounted = nowLine.dataset.tone === "warn";
    if (!away || !lines.length) return replace(awayBox);
    const got = button("Got it", { size: "sm", variant: "ghost", icon: "check" });
    got.addEventListener("click", () => {
      markAwaySeen();
      away = null;
      replace(awayBox);
    });
    replace(
      awayBox,
      h(
        "section",
        { class: "card away", "aria-label": "While you were away" },
        h("div", { class: "row between" }, h("h3", { class: "small strong" }, "While you were away"), h("span", { class: "tiny subtle" }, relativeTime(away.since))),
        h("ul", { class: "plain-list small" }, ...lines.map((line) => h("li", { class: "row tight" }, dot(line.tone === "neutral" ? null : line.tone), h("span", {}, line.text)))),
        h("div", { class: "row end" }, got),
      ),
    );
  }
  if (!temporary && canChat) {
    const since = awaySince();
    void ctx.api
      .post<AwayView>("/api/away", { since })
      .then((found) => {
        away = found;
        // Nothing happened: nothing to say, and the next visit counts from now.
        if (!found.lines.length) markAwaySeen();
        showAway();
      })
      .catch(() => {});
  }

  // The welcome's place (its top margin, px): centred as it first shows, then held there, so what comes after it (your
  // recent chats, what happened while you were away, the asks) grows it downward and moves nothing above it; centred
  // anew when the window's size changes. (A tablet's tall thread centred it, and your recent chats coming in their
  // skeleton's place, 156 px taller, lifted it 78 px: the scorecard's layout shift, whenever /api/conversations
  // answered after its first frame, as on a Mac under load.)
  let heroTop: number | null = null;
  let hero: HTMLElement | null = null;
  function holdHero(el: HTMLElement, tries = 3): void {
    hero = el;
    if (heroTop !== null) {
      el.style.marginTop = `${heroTop}px`;
      el.style.marginBottom = "auto";
      return;
    }
    // (Read where centring put it once it is laid out, before its first frame is drawn.)
    requestAnimationFrame(() => {
      if (hero !== el || heroTop !== null) return;
      if (!el.isConnected) return void (tries > 0 && holdHero(el, tries - 1));
      heroTop = parseFloat(getComputedStyle(el).marginTop) || 0;
      holdHero(el);
    });
  }
  scope.listen(window, "resize", () => {
    heroTop = null;
    if (!hero?.isConnected) return;
    hero.style.marginTop = "";
    hero.style.marginBottom = "";
    holdHero(hero);
  });

  function emptyState(): HTMLElement {
    const suggestions: [string, string][] = [
      ["Catch me up", "What has my fleet been doing today, and does anything need me?"],
      ["Plan", "Plan this week's work on your agent as a short, ordered list."],
      ["Recall", "What do we remember about how the fleet is deployed?"],
      ["Place", "Which of my machines should run a long build, and why?"],
    ];
    const welcome = h(
      "div",
      { class: "chat-hero" },
      // The primary itself, the orb you talk to, at your service.
      heroOrb,
      h("h2", {}, startIn ? projectName(startIn) : "At your service."),
      h("p", {}, startIn ? "A new chat in this project: its instructions and memories go with every answer." : "Ask anything. Your agent recalls what your fleet remembers, and uses its tools. Keys belong in the vault, never here."),
      canChat
        ? h(
            "div",
            { class: "suggestions" },
            ...suggestions.map(([title, text]) =>
              h(
                "button",
                {
                  class: "suggestion",
                  type: "button",
                  title: text,
                  onclick: () => {
                    put(text);
                    grow();
                    input.focus();
                  },
                },
                title,
              ),
            ),
          )
        : null,
      recentChats(),
      awayBox,
      // (Last, as what happened while you were away is: they come once the node has said, and below all else, the welcome
      // held where it first showed, they move nothing.)
      asks?.box,
    );
    holdHero(welcome);
    return welcome;
  }

  function renderAll(): void {
    nodes.clear();
    if (!thread.turns.length) {
      replace(threadEl, emptyState());
      return;
    }
    replace(
      threadEl,
      ...thread.turns.map((t) => {
        const el = renderTurn(t);
        nodes.set(t.id, el);
        return el;
      }),
    );
    // (Whether its title repeats its first message is known once its turns are; and which tasks its cards show.)
    renderSub();
    redrawStrip();
  }

  let frame = 0;
  const dirty = new Set<Turn>();
  function onChange(turn: Turn | null): void {
    announce(turn ?? thread.turns.at(-1));
    if (!turn) {
      renderAll();
      syncComposer();
      scrollToEnd(true);
      return;
    }
    dirty.add(turn);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const stick = nearBottom();
      for (const t of dirty) {
        const old = nodes.get(t.id);
        const next = renderTurn(t);
        nodes.set(t.id, next);
        if (old?.isConnected) old.replaceWith(next);
        else renderAll();
      }
      dirty.clear();
      syncComposer();
      if (stick) scrollToEnd(false);
      else jump.hidden = !live;
    });
  }

  const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160;
  function scrollToEnd(force: boolean): void {
    // A new chat reads from the top (its welcome and your recent chats); a conversation from its latest answer.
    if (!thread.turns.length) window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    else if (force || nearBottom()) window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" as ScrollBehavior });
    jump.hidden = true;
  }

  // ---- composer ----
  function grow(): void {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
  }

  // While it works, a message steers it now or is queued for after: what Enter does is this device's choice
  // (Settings), Ctrl or ⌘ with Enter does the other, and each has its own button (the way on a phone).
  const steerButton = button("Steer", { size: "sm", title: "Tell it now: it reaches it at its next safe point", onClick: () => void deliver({ how: "steer" }) });
  const queueButton = button("Queue", { size: "sm", title: "Keep it on the node and send it when it's done", onClick: () => void deliver({ how: "queue" }) });
  const stopButton = button("Stop", { icon: "stop", iconOnly: true, label: "Stop it", title: `Stop it (Esc or ${keyWords(["mod", "."], isMac())})`, onClick: () => stopChat() });
  stopButton.classList.add("send");
  // On a phone or a tablet (LIST_WIDTH): no Queue or Steer words. Send steers while it works, a long press on it queues for after
  // this turn, and with nothing written Stop stands in its place (the lead's defaults of 28 November 2026).
  const phoneWidth = matchMedia(LIST_WIDTH);
  let heldToQueue = false;
  let holding = 0;
  const letGo = (): void => {
    if (holding) clearTimeout(holding);
    holding = 0;
  };
  sendButton.addEventListener("pointerdown", () => {
    letGo();
    if (!phoneWidth.matches || live === null || current === null) return;
    holding = window.setTimeout(() => {
      holding = 0;
      heldToQueue = true;
      navigator.vibrate?.(10);
      void deliver({ how: "queue" });
    }, 500);
  });
  for (const end of ["pointerup", "pointercancel", "pointerleave"]) sendButton.addEventListener(end, letGo);
  // (A long press is the queue's, never the page's menu.)
  sendButton.addEventListener("contextmenu", (event) => {
    if (phoneWidth.matches && live !== null) event.preventDefault();
  });
  const panel = queuePanel(queueActions(ctx.api));
  // What is under way in this chat: its agents' tasks given here (Stop on each), its looks that wait (Cancel).
  const going = underway(
    ctx,
    (conversation, list) => {
      given = { conversation, list };
      drawGiven();
    },
    carded,
  );
  redrawStrip = () => going.redraw();
  scope.add(ctx.live.team.subscribe(() => drawGiven()));
  scope.add(ctx.live.outside.subscribe(() => drawGiven()));
  scope.add(() => going.stop());
  let wasAnswering = false;
  function syncUnderway(): void {
    const answering = live !== null;
    going.show(current && !temporary ? current.id : null, answering);
    // Its answer just ended: what it gave or set in it is asked for now.
    if (wasAnswering && !answering) going.refresh();
    wasAnswering = answering;
  }
  const elsewhere = h("div", { class: "composer-alerts" });
  let shownElsewhere = "";
  // A key it asked for in this chat: its sealed field here, above the message box, as well as in the Inbox. What you
  // seal goes straight to the vault; it learns that it exists, never what it is. Drawn again only when which keys wait
  // changes, so a half-typed value stays.
  const keyAsks = h("div", { class: "composer-alerts key-asks" });
  let shownAsks = "";
  const looked = new Set<string>();
  function syncKeyAsks(): void {
    const names = keysAskedIn(thread.turns);
    const waiting = ctx.live.secretRequests.value.filter((request) => names.includes(request.name));
    // Asked just now: the Inbox is asked at once, not at its next look.
    const fresh = names.filter((name) => !looked.has(name) && !waiting.some((request) => request.name === name));
    if (fresh.length && ctx.can("vault:read")) {
      for (const name of fresh) looked.add(name);
      void ctx.live.refreshInbox();
    }
    const signature = waiting.map((request) => request.name).join(",");
    if (signature === shownAsks) return;
    shownAsks = signature;
    replace(keyAsks, ...waiting.map((request) => secretRequestCard(ctx, request)));
  }

  // A connector it asked for in this chat: its card here, above the message box, as well as in the Inbox. Drawn again
  // only when which requests wait changes.
  const connectorAsks = h("div", { class: "composer-alerts" });
  let shownConnectorAsks = "";
  const lookedConnectors = new Set<string>();
  function syncConnectorAsks(): void {
    const asked = connectorsAskedIn(thread.turns);
    const waiting = ctx.live.connectorRequests.value.filter((request) => asked.includes(request.connector));
    // Asked just now: the Inbox is asked at once, not at its next look.
    const fresh = asked.filter((id) => !lookedConnectors.has(id) && !waiting.some((request) => request.connector === id));
    if (fresh.length && ctx.can("mind:read")) {
      for (const id of fresh) lookedConnectors.add(id);
      void ctx.live.refreshConnectorRequests();
    }
    const signature = waiting.map((request) => request.id).join(",");
    if (signature === shownConnectorAsks) return;
    shownConnectorAsks = signature;
    replace(connectorAsks, ...waiting.map((request) => connectorRequestCard(ctx, request)));
  }

  function syncComposer(): void {
    syncUnderway();
    const busy = live !== null;
    const files = tray.carried().length > 0;
    const has = (Boolean(input.value.trim()) || files) && !blocked && !tray.going();
    const canQueue = current !== null;
    const enter = chatEnter();
    const phone = phoneWidth.matches;
    sendButton.hidden = phone ? busy && !has : busy;
    sendButton.disabled = !canChat || !has;
    stopButton.hidden = phone ? !busy || has : !busy;
    steerButton.hidden = phone || !busy;
    queueButton.hidden = phone || !busy || !canQueue;
    sendButton.setAttribute("aria-label", phone && busy ? (canQueue ? "Send: it steers it now. Hold to queue it for after this turn" : "Send: it steers it now") : "Send");
    // (Files go with a message it answers from its start, never one it's handed as it works.)
    steerButton.disabled = queueButton.disabled = !canChat || !has || files;
    // The one Enter does is in ink.
    steerButton.classList.toggle("primary", !canQueue || enter === "steer");
    queueButton.classList.toggle("primary", canQueue && enter === "queue");
    input.placeholder = busy && !phone ? busyPlaceholder(canQueue) : "Ask your agent…";
    syncKeyAsks();
    syncConnectorAsks();
    panel.render({ queue, held, steering, busy, deadline: live?.deadline ?? null });
    // It's working in this chat on a turn this device may not watch (started from another device): said, with Stop.
    const other = unwatchable && !live ? unwatchable.id : "";
    if (other !== shownElsewhere) {
      shownElsewhere = other;
      replace(
        elsewhere,
        other
          ? callout("info", "That turn was started on another device, so it isn't shown here. It goes on on the node; the answer will be in the chat.", {
              title: "It's working in this chat, started from another device",
              actions: button("Stop it", { size: "sm", icon: "stop", onClick: () => void ctx.api.post("/api/turns/stop", { turn: other }).catch((error: unknown) => toast("Couldn't stop it", { tone: "error", description: errorMessage(error) })) }),
            })
          : null,
      );
    }
    renderMeta();
    renderNow();
  }

  function secretWarning(kind: string, secret: string): HTMLElement {
    return callout(
      "warn",
      `That looks like a ${kind}. It won't be sent: the models you talk to would see it.`,
      {
        title: "Secrets never go into chat",
        icon: "shield",
        actions: [
          ctx.can("vault:write")
            ? button("Store it in the vault instead", {
                variant: "primary",
                size: "sm",
                icon: "vault",
                onClick: () => {
                  put("");
                  draft = "";
                  blocked = null;
                  replace(alerts);
                  syncComposer();
                  openAddKey(ctx, { prefill: secret });
                },
              })
            : null,
          button("Remove it from my message", {
            size: "sm",
            onClick: () => {
              put(input.value.split(secret).join("").replace(/[ \t]{2,}/g, " "));
              check();
              input.focus();
            },
          }),
        ],
      },
    );
  }

  function check(): void {
    const finding = findSecrets(input.value)[0];
    // The draft outlives this view (in memory only); it never keeps anything secret-shaped.
    draft = finding ? "" : input.value;
    if (finding) {
      const secret = input.value.slice(finding.index, finding.index + finding.length);
      blocked = finding.kind;
      replace(alerts, secretWarning(finding.kind, secret));
    } else if (blocked) {
      blocked = null;
      replace(alerts);
    }
    syncComposer();
  }
  const checkSoon = debounce(check, 200);
  scope.add(() => {
    checkSoon.cancel();
    draft = findSecrets(input.value).length ? "" : input.value;
  });

  /** Your message: sent, or (while it works) steered or queued. Whatever is asked of it, it's checked for secrets first. */
  async function deliver(how: { modifier?: boolean; how?: "steer" | "queue" } = {}): Promise<void> {
    check(); // never trust a debounced result at the moment of sending
    const text = input.value.trim();
    const files = tray.carried();
    if ((!text && !files.length) || blocked || !canChat) return;
    if (tray.going()) return void toast("Your files are still going up", { description: "Send once each is up.", tone: "warn" });
    const clear = (): void => {
      input.value = "";
      draft = "";
      grow();
      syncComposer();
    };
    // A side question typed into the box ("/btw …") is asked apart; it never becomes a message by accident.
    const aside = asideOf(text);
    if (aside !== null) {
      if (!asideTarget()) return void toast(ASIDE_NOTHING_YET.title, { description: ASIDE_NOTHING_YET.detail, tone: "warn" });
      clear();
      openChatAside(ctx.api, aside);
      return;
    }
    clear();
    const result = await sendMessage(ctx.api, text, { ...how, attachments: files });
    // Sent with the message: the composer is clear of them (one not taken stays, to remove).
    if (typeof result !== "object" && files.length) tray.sent();
    if (typeof result === "object") {
      // It wasn't taken: the words go back in the box, and why is said.
      if (!scope.disposed && !input.value) {
        input.value = text;
        grow();
        check();
      } else if (!draft) draft = text;
      toast("Couldn't send it", { tone: "error", description: result.problem });
    }
  }

  input.addEventListener("input", () => {
    composerEdited();
    grow();
    syncComposer();
    checkSoon();
  });
  input.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      // Enter never stops it: it sends, steers or queues. Only Stop or Esc stops.
      void deliver({ modifier: event.ctrlKey || event.metaKey });
    }
  });
  // Esc and ⌘. stop it (lib/keys.ts; the shell asks, over no sheet).
  const stopIt = () => {
    if (!live) return false;
    stopChat();
    return true;
  };
  scope.add(onViewKey("escape", stopIt));
  scope.add(onViewKey("stop", stopIt));
  scope.listen(window, "scroll", () => {
    if (nearBottom()) jump.hidden = true;
  }, { passive: true });
  // A turn that started in this chat elsewhere (another device, the queue going on) is noticed and attached to.
  if (canChat) watchTurns(ctx.api, scope.signal, ctx.live.follow);
  // What it has in hand beside this chat: the header's line says so.
  scope.add(nodeTurns.subscribe(renderNow));
  scope.add(runsInHand.subscribe(renderNow));
  for (const source of needsSources(ctx)) scope.add(source.subscribe(renderNow));
  if (ctx.can("mind:read")) scope.add(ctx.live.follow(["runs"], () => lookRuns(ctx.api, scope.signal), 15_000));
  // The minute "stops by itself in …" names moves on while it works.
  const ticking = setInterval(() => live && syncComposer(), 30_000);
  scope.add(() => clearInterval(ticking));

  // ---- your history and projects ----
  const subHead = h("div", { class: "chat-sub" });
  // Its own worktree, said in full under the bar while its branch's chip is pressed (closed again as another chat opens).
  const throughEl = h("p", { class: "chat-sub-details small muted", hidden: true });
  const worktreeEl = h("div", { class: "chat-sub-details", id: "chat-worktree", role: "region", "aria-label": "Its worktree", hidden: true });
  let worktreeOpen: string | null = null;
  const node = ctx.whoami.nodeName ?? "this node";
  const projectName = (id: string) => projects?.find((p) => p.id === id)?.name ?? id;

  /** Your projects, the ones you chatted in most recently first. */
  function projectsByUse(): ProjectView[] {
    const last = new Map<string, number>();
    for (const c of kept ?? []) if (c.project) last.set(c.project, Math.max(last.get(c.project) ?? 0, c.updatedAt));
    return [...(projects ?? [])].sort((a, b) => (last.get(b.id) ?? 0) - (last.get(a.id) ?? 0) || a.name.localeCompare(b.name));
  }
  const firstLine = (text: string) => text.split("\n").find((l) => l.trim())?.trim().slice(0, 90) ?? "";
  function projectChoices(chosen: string | null): SelectorGroup {
    return {
      id: "project",
      label: "Project",
      options: [
        { value: "", label: "No project", icon: "chat", meta: "Your agent as it is", selected: !chosen },
        ...projectsByUse().map((p) => ({ value: p.id, label: p.name, icon: "folder" as const, meta: firstLine(p.instructions) || "No instructions yet", keywords: [p.id], selected: chosen === p.id })),
      ],
    };
  }

  async function changeKept(change: { title?: string; project?: string | null; pinned?: boolean }): Promise<void> {
    if (!current) return;
    try {
      await ctx.api.post("/api/conversations/update", { id: current.id, ...change }, scope.signal);
      Object.assign(current, change);
      renderSub();
      void refreshKept(ctx.api);
    } catch (error) {
      toast("Couldn't change it", { tone: "error", description: errorMessage(error) });
    }
  }

  function rename(): void {
    if (!current) return;
    const field = h("input", { class: "input", type: "text", value: current.title, maxlength: 120, "aria-label": "Title" });
    const sheet = openSheet({
      title: "Rename this chat",
      size: "small",
      body: h("form", { onsubmit: (e: Event) => { e.preventDefault(); const title = field.value.trim(); if (title) void changeKept({ title }); sheet.close(); } }, field),
      footer: [button("Cancel", { onClick: () => sheet.close() }), button("Save", { variant: "primary", keeps: true, onClick: () => { const title = field.value.trim(); if (title) void changeKept({ title }); sheet.close(); } })],
      initialFocus: () => field,
    });
  }

  // Its pull requests: the one from its own branch, and those you link by their page (views/chat-pulls.ts).
  function openPulls(): void {
    if (!current) return;
    const id = current.id;
    openChatPulls(ctx.api, { id, pulls: current.pulls ?? [] }, (pulls) => {
      if (current?.id !== id) return;
      current = { ...current, pulls };
      renderSub();
    });
  }

  async function deleteCurrent(): Promise<void> {
    if (!current) return;
    const ok = await confirmAction({
      title: "Delete this chat?",
      body: [h("p", {}, `"${current.title}" is deleted on ${node} for good, with every answer in it. Memories your agent made from it stay in the mind.`)],
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await ctx.api.post("/api/conversations/delete", { id: current.id }, scope.signal);
      newConversation(null);
      void refreshKept(ctx.api);
      toast("Chat deleted", { tone: "info" });
    } catch (error) {
      toast("Couldn't delete it", { tone: "error", description: errorMessage(error) });
    }
  }

  // The chat's one menu: a new chat and every kept one, what to do with this chat, who answers, in which project, kept or not.
  const options = selector({
    label: "Chat options",
    scope,
    search: "auto",
    placeholder: "Find a role or project…",
    variant: "ghost",
    className: "icon-only",
    current: () => ({ text: "", icon: "more" }),
    groups: () => {
      const specs = roster ?? DEFAULT_ROLES;
      const actions = chatActions({ kept: current !== null, pinned: current?.pinned ?? false, aside: canChat && asideTarget() !== null, node });
      const groups: SelectorGroup[] = [
        ...(canChat ? [{ id: "chats", mode: "action" as const, options: CHATS_MENU.map((action) => ({ ...action, icon: action.value === "new" ? ("plus" as const) : ("clock" as const) })) }] : []),
        ...(actions.length ? [{ id: "do", mode: "action" as const, options: actions.map((action) => ({ ...action, icon: ACTION_ICON[action.value] })) }] : []),
        // (On a phone the bar holds back, its name and this menu alone: what waits on you, and its computer, are here.)
        ...(phoneWidth.matches
          ? [
              {
                id: "elsewhere",
                mode: "action" as const,
                options: [
                  { value: "waiting", label: "Waiting on you", icon: "inbox" as const },
                  ...(ctx.can("sandbox") ? [{ value: "computer", label: "Its computer", icon: "monitor" as const }] : []),
                ],
              },
            ]
          : []),
        {
          id: "role",
          label: "Who answers",
          options: Object.entries(specs).map(([name, spec]) => {
            const problem = roleProblem(name);
            const models = spec.models;
            return {
              value: name,
              label: roleTitle(name),
              icon: ROLE_ICON[name] ?? "sparkle",
              meta: models.length ? `${models[0]}${models.length > 1 ? ` · ${plural(models.length - 1, "fallback")}` : ""}` : spec.description,
              keywords: [spec.description, ...models],
              selected: name === role,
              ...(problem ? { disabled: problem } : {}),
            };
          }),
        },
      ];
      // A new chat starts in a project; a kept one moves to another.
      if (projects?.length) groups.push(current ? { ...projectChoices(current.project), label: "Move to a project" } : projectChoices(startIn));
      groups.push({
        id: "keep",
        label: "Keeping",
        mode: "many",
        options: [{ value: "temporary", label: "Temporary chat", icon: "eye", meta: current ? "Starts a new chat that isn't kept" : "Not kept: gone when you start another or close the app", selected: temporary && !current }],
      });
      return groups;
    },
    footer: () => (projects?.length ? "A project's instructions and memories go with every answer." : null),
    onSelect: (group, option) => {
      if (group === "chats") {
        if (option.value === "history") return openHistory();
        startNewChat();
        if (!coarse) input.focus();
        return;
      }
      if (group === "elsewhere") return option.value === "computer" ? openComputer(ctx) : openWaiting(ctx);
      if (group === "do") {
        if (option.value === "aside") openChatAside(ctx.api);
        else if (option.value === "rename") rename();
        else if (option.value === "pin") void changeKept({ pinned: !current?.pinned });
        else if (option.value === "pulls") openPulls();
        else void deleteCurrent();
        return;
      }
      if (group === "project" && current) return void changeKept({ project: option.value || null });
      if (group === "role") {
        role = option.value;
        rememberRole(role);
      } else if (group === "project") {
        const next = option.value || null;
        temporary = false;
        if (thread.turns.length) newConversation(next);
        else startIn = next;
      } else if (group === "keep") {
        if (thread.turns.length) newConversation();
        temporary = !temporary;
      }
      renderSub();
      if (!thread.turns.length) renderAll();
      renderMeta();
      renderNow();
      if (!coarse) input.focus();
    },
  });

  function pullChip(pull: ReturnType<typeof mainPull>, more: number): HTMLElement | null {
    if (!pull) return null;
    const words = `#${pull.number} · ${pull.state}${more > 0 ? ` · +${more}` : ""}`;
    return h("a", { class: `chip tnum pull-chip pull-${pull.state}`, href: pull.url, target: "_blank", rel: "noopener noreferrer", title: pull.title, "aria-label": `Its pull request, #${pull.number}, ${pull.state}${pull.title ? `: ${pull.title}` : ""}${more > 0 ? `, and ${more} more` : ""}` }, icon("review", { size: 12 }), words);
  }

  function renderSub(): void {
    options.refresh();
    // Begun on a device others speak through: why what it would do alone waits here, said where it is.
    const through = current?.through;
    throughEl.hidden = through === undefined;
    throughEl.textContent = through === undefined ? "" : throughNote(through, ctx.live.fleet.value?.devices ?? []);
    const tree = current?.worktree;
    composerBranch.hidden = !tree;
    composerBranch.textContent = tree?.branch ?? "";
    composerBranch.title = tree?.path ?? "";
    if (current) {
      // The bar over a chat (the projects page's polish, 29 November 2026, in our own look): where it is, as a breadcrumb,
      // its project / its title; then at its end its branch, mono (a machine value: DESIGN.md, Type), its worktree in
      // details under it, and its pull request, its number in tabular sans.
      // Its title isn't said where it only repeats its first message's first words, which the thread says right under it
      // (nothing said twice): then its place is kept, quiet, so nothing under it moves, and Rename is in the ⋯ menu.
      const first = thread.turns.find((turn) => turn.role === "user");
      const repeats = first !== undefined && titleRepeats(current.title, first.content);
      const chatId = current.id;
      const worktree = current.worktree ?? null;
      if (worktreeOpen !== chatId || !worktree) worktreeOpen = null;
      const title = repeats
        ? h("span", { class: "chat-sub-kept", "aria-hidden": "true" }, current.pinned ? icon("pin", { size: 13, class: "subtle" }) : null)
        : h("button", { class: "chat-title", type: "button", title: "Rename", onclick: () => rename() }, current.pinned ? icon("pin", { size: 13, class: "subtle", label: "Pinned" }) : null, h("span", { class: "ellipsis" }, current.title));
      replace(
        subHead,
        h(
          "nav",
          { class: "chat-crumbs", "aria-label": "Where this chat is" },
          current.project
            ? h("a", { class: "crumb", href: "#/projects", onclick: (e: Event) => { e.preventDefault(); ctx.navigate("projects", { project: current!.project! }); } }, icon("folder", { size: 13 }), h("span", { class: "ellipsis" }, projectName(current.project)))
            : null,
          current.project && !repeats ? h("span", { class: "crumb-sep", "aria-hidden": "true" }, "/") : null,
          title,
        ),
        // Its own worktree, where its project gives each chat one: its branch, and where it is, a press away (the lead's
        // answer 7).
        worktree
          ? h(
              "button",
              {
                class: "chip tech chat-branch",
                type: "button",
                "aria-expanded": String(worktreeOpen === chatId),
                "aria-controls": "chat-worktree",
                title: `Its own worktree: ${worktree.path}`,
                onclick: () => ((worktreeOpen = worktreeOpen === chatId ? null : chatId), renderSub()),
              },
              icon("branch", { size: 12 }),
              h("span", { class: "ellipsis" }, worktree.branch),
            )
          : null,
        // Its pull request, as its forge last said it (its first open one, else its first): its number and how it
        // stands, opening its page on the forge; how many more, where it has more (all of them in ⋯, Pull requests).
        pullChip(mainPull(current.pulls), (current.pulls?.length ?? 0) - 1),
      );
      if (worktree && worktreeOpen === chatId) {
        const said = worktreeDetails(worktree);
        replace(
          worktreeEl,
          // (A quiet word, not an eyebrow: those head sections, in the places DESIGN.md names. Its path and the branch it
          // began from are machine values, in mono.)
          h("span", { class: "chat-sub-details-label" }, "Worktree"),
          h("span", { class: "tech" }, said.path),
          said.from ? h("span", {}, "begun from ", h("span", { class: "tech" }, said.from)) : null,
          h("span", {}, `on ${said.on}`),
          button("Copy its path", { size: "sm", variant: "ghost", iconOnly: true, icon: "copy", onClick: () => void copyText(said.path, "Path copied") }),
        );
        worktreeEl.hidden = false;
      } else {
        replace(worktreeEl);
        worktreeEl.hidden = true;
      }
    } else if (temporary) {
      worktreeEl.hidden = true;
      replace(subHead, badge("temporary", "warn", "eye"), h("span", { class: "small muted" }, "Not kept: gone when you start another chat or close the app."));
    } else if (opening) {
      // Its title's place, while the chat is opened: the thread under it doesn't drop when it comes.
      worktreeEl.hidden = true;
      replace(subHead, h("span", { class: "skeleton sk-line chat-sub-pending", "aria-hidden": "true" }));
    } else {
      worktreeEl.hidden = true;
      replace(subHead);
    }
  }

  function chatRow(c: ConversationSummary, after: () => void): HTMLElement {
    const meta = [c.project ? projectName(c.project) : null, `${c.count} message${c.count === 1 ? "" : "s"}`, relativeTime(c.updatedAt)].filter(Boolean).join(" · ");
    return h(
      "button",
      {
        class: "item chat-row",
        type: "button",
        "aria-current": current?.id === c.id ? "true" : null,
        onclick: () => {
          after();
          openConversation(ctx.api, c.id).catch((error: unknown) => toast("Couldn't open it", { tone: "error", description: errorMessage(error) }));
        },
      },
      h("span", { class: "avatar" }, icon(c.pinned ? "pin" : c.project ? "folder" : "chat", { size: 14 })),
      // An answer in it you haven't read: a green dot, as an unread email has, until you open it.
      h("div", { class: "grow" }, h("div", { class: "chat-row-title" }, c.unread ? dot("ok", { label: "New answer" }) : null, h("span", { class: "strong small ellipsis" }, c.title)), h("div", { class: "meta" }, meta)),
      // Where it stands, at a glance: working, needs you, queued, stopped or failed (nothing when it's simply done).
      chatStateBadge(c),
    );
  }

  function openHistory(): void {
    const search = h("input", { class: "input", type: "search", placeholder: "Search your chats", "aria-label": "Search your chats", autocomplete: "off" });
    const listHost = h("div", { class: "stack" });
    const sheet = openSheet({ title: "Your chats", description: `Kept privately on ${node}. Temporary chats aren't kept.`, body: [search, listHost], size: "wide" });
    const draw = () => {
      if (!kept) return replace(listHost, skeletonRows(4));
      const shown = filterConversations(kept, search.value, projectName);
      if (!shown.length) return replace(listHost, empty({ icon: "chat", title: search.value ? "No chat matches" : "No chats yet", body: search.value ? undefined : "Ask something: the conversation is kept here.", compact: true }));
      replace(
        listHost,
        ...groupConversations(shown).map((g) => h("div", { class: "stack tight" }, h("div", { class: "tiny subtle" }, g.label), h("div", { class: "card" }, h("div", { class: "rows" }, ...g.items.map((c) => chatRow(c, () => sheet.close())))))),
      );
    };
    search.addEventListener("input", draw);
    keptChanged.add(draw);
    sheet.scope.add(() => keptChanged.delete(draw));
    draw();
    void refreshKept(ctx.api);
  }

  function recentChats(): HTMLElement | null {
    if (temporary) return null;
    // Until your chats arrive, their place is held (the welcome above them doesn't jump).
    if (kept === null && canChat) return h("div", { class: "recent-chats", "aria-hidden": "true" }, h("div", { class: "tiny subtle" }, " "), h("div", { class: "card" }, skeletonRows(4, { avatar: true })));
    if (!kept?.length) return null;
    const recent = (startIn ? kept.filter((c) => c.project === startIn) : kept).slice(0, 4);
    if (!recent.length) return null;
    return h("div", { class: "recent-chats" }, h("div", { class: "tiny subtle" }, startIn ? `Recent in ${projectName(startIn)}` : "Recent"), h("div", { class: "card" }, h("div", { class: "rows" }, ...recent.map((c) => chatRow(c, () => {})))), button("All chats", { variant: "ghost", size: "sm", icon: "clock", onClick: () => openHistory() }));
  }

  const onKept = () => {
    renderSub();
    if (!thread.turns.length) renderAll();
    asks?.render();
  };
  keptChanged.add(onKept);
  scope.add(() => keptChanged.delete(onKept));

  // On a phone nothing is pinned between the messages and the box (I10's phone-gaps): a turn started elsewhere, the keys
  // and connectors it asks for, what is under way and what you queued go in the flow, after the conversation; on a wider
  // screen they stay over the box.
  const flowTail = h("div", { class: "chat-flow-tail" });
  function placeWaiting(): void {
    const parts = [elsewhere, keyAsks, connectorAsks, going.el, panel.el];
    if (phoneWidth.matches) flowTail.append(...parts);
    else form.before(...parts);
  }

  // The one message box (ui/composer.ts): the paperclip, the field, Queue and Steer while it works, and the send circle
  // (Stop in its place while it answers).
  const form = composerBox({
    onSubmit: (event: Event) => {
      event.preventDefault();
      // (Held to queue it, it has gone: the press that let go sends nothing more.)
      if (heldToQueue) return void (heldToQueue = false);
      void deliver(live !== null && phoneWidth.matches ? { how: "steer" } : {});
    },
    files: tray.row,
    lead: [tray.button],
    field: input,
    trail: [queueButton, steerButton],
    send: [stopButton, sendButton],
    chooser: tray.chooser,
    hint: [icon("shield-check", { size: 13, class: "subtle", label: "Checked for secrets before sending" }), meta],
  });
  // Pictures pasted alone, and files dropped on the message box, go with the message.
  tray.take(input, form);
  tray.render();
  // A / at the start of the box: a side question, and what your MCP servers offer (their prompts and resources).
  const slash = slashOffers(ctx, { input, form, attach: (files) => tray.add(files), connect: ctx.can("connect") });
  form.append(slash.el);
  scope.add(() => slash.close());

  replace(
    root,
    h(
      "section",
      { class: "chat", "aria-labelledby": "chat-title" },
      h("h1", { id: "chat-title", class: "sr-only" }, "Chat with your agent"),
      announcer,
      h("div", { class: "chat-head" }, back, who, computer, inbox, options.el),
      subHead,
      throughEl,
      worktreeEl,
      threadEl,
      flowTail,
      h("div", { class: "composer-wrap" }, h("div", { class: "jump-anchor" }, jump), alerts, elsewhere, keyAsks, connectorAsks, going.el, panel.el, form,
        h("div", { class: "desk-composer-context", role: "group", "aria-label": "Message destination" },
          composerAgent, composerBranch, h("span", { class: "ellipsis", title: "Connected node" }, node))),
    ),
  );
  placeWaiting();
  phoneWidth.addEventListener("change", placeWaiting);
  phoneWidth.addEventListener("change", syncComposer);
  scope.add(() => {
    phoneWidth.removeEventListener("change", placeWaiting);
    phoneWidth.removeEventListener("change", syncComposer);
  });

  changed.add(onChange);
  scope.add(() => changed.delete(onChange));
  scope.add(ctx.live.secretRequests.subscribe(syncKeyAsks));
  scope.add(ctx.live.connectorRequests.subscribe(syncConnectorAsks));
  // Arriving for one chat, or to start one in a project.
  if (opts.conversation && opts.conversation !== current?.id) {
    openConversation(ctx.api, opts.conversation).catch((error: unknown) => toast("Couldn't open that chat", { tone: "error", description: errorMessage(error) }));
  } else if (opts.project && !live && startIn !== opts.project) {
    if (thread.turns.length) newConversation(opts.project);
    else startIn = opts.project;
  } else if (!opts.conversation && !opts.query && canChat) restoreOpenChat(ctx.api);
  // All your chats, where an address asks for them.
  if (opts.intent === "history" && canChat) openHistory();
  // (After the chat you had open is asked for, so a welcome that is only passing through shows none of it.)
  asks?.render();
  renderSub();
  renderAll();
  renderRoles();
  void refreshKept(ctx.api);
  if (ctx.can("mind:read")) void refreshProjects(ctx.api);
  syncComposer();
  grow();
  if (input.value) check();

  if (!canChat) {
    input.disabled = true;
    replace(alerts, callout("warn", "This device wasn't granted the chat scope. Ask from a device that was, or pair this one again with chat allowed."));
  } else if (!matchMedia("(pointer: coarse)").matches) {
    input.focus();
    // In the Mac app, empty and left alone, it lets go of the keys, so its caret isn't drawn at rest; the next key gives
    // them back. Never while VoiceOver is on (the app says), whose place a focus that moves by itself would move.
    if (macApp()) scope.add(restWhenIdle(input, () => !input.value && !waiting.length && !macVoiceOver()));
  }
  requestAnimationFrame(() => scrollToEnd(true));

  if (!roster && ctx.can("mind:read")) {
    ctx.api
      .get<{ roster: Record<string, RoleSpec> }>("/api/roster", scope.signal)
      .then(({ roster: loaded }) => {
        roster = loaded;
        if (!scope.disposed) renderRoles();
      })
      .catch(() => {
        /* roster needs mind:read; the default roles still work */
      });
  }
  // Asked last: a browser sends only so many requests at once, and your chats come before its line.
  if (ctx.can("mind:read")) void lookRuns(ctx.api, scope.signal);
};

/** The shell's "answering…" pill: visible from every page while a reply streams. */
export function chatActivityPill(): HTMLElement {
  const pill = h("div", { class: "fleet-pill activity-pill", role: "status", hidden: true });
  chatActivity.watch(({ streaming, model }) => {
    pill.hidden = !streaming;
    if (!streaming) return;
    replace(
      pill,
      dot("work", { live: true }),
      h("a", { class: "plain-link", href: "#/chat" }, model ? `Answering · ${model.split("/").pop()}` : "Answering…"),
      button("Stop", { size: "sm", variant: "ghost", icon: "stop", onClick: stopChat, label: "Stop your agent answering" }),
    );
  });
  return pill;
}
