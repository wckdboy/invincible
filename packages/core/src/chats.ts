import { z } from "zod";
import type { AttachmentRef } from "./api.ts";
import { type AccountHost, canonicalRemote, EnvironmentId, parseRemote, Remote, RemoteName, repositoryIdentity, type RepositoryIdentity, shownAddress, whyNotARemote } from "./forges.ts";
import type { TeamWorkStatus } from "./team.ts";
import type { AnswerStatus, ChatNeeds, ChatState, QueuedMessage, QueueHold, TurnView } from "./turns.ts";

/*
 * Chat history and projects.
 *
 * A conversation lives on the node that served it (a private database there): every
 * device and the terminal see the same history through that node, and deleting one
 * deletes it. Only you read it (never an agent).
 *
 * A project is a workspace that every node knows (the mind): `project.set`, its name, the
 * instructions the primary follows in its chats and the address an older app reads; beside
 * it, as T3 Code structures a project, `project.defined` (its remotes, your mark, how its chats
 * work, its model and icon, pinned, archived) and `project.checkout` (where clones of it live).
 * Its chats and the memories made in them are grouped under it.
 */

export const ProjectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lowercase letters, digits and - (max 40)");
export const ConversationId = z.string().regex(/^cv_[A-Za-z0-9_-]{22}$/);

/**
 * How a project's chats work (the lead's word, 28 November 2026): a worktree each, from origin, so agents working at once
 * never share a checkout; or the one checkout. Unchosen, a worktree each where it has a remote, the one checkout where not.
 */
export const PROJECT_MODES = ["local", "worktree"] as const;
export const ProjectMode = z.enum(PROJECT_MODES);
export type ProjectMode = z.infer<typeof ProjectMode>;
/** A model a project's chats begin on, as a role's are named: provider/model. */
export const ProjectModel = z.string().min(3).max(256).regex(/^[^\s/]+\/\S+$/, "provider/model");
/** An icon of your choosing: one or two letters, or an emoji, on one of a few colours. */
export const PROJECT_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "purple"] as const;
export const ProjectIcon = z.union([
  z.strictObject({ kind: z.literal("letters"), value: z.string().regex(/^[A-Za-z0-9]{1,2}$/), color: z.enum(PROJECT_COLORS) }),
  z.strictObject({ kind: z.literal("emoji"), value: z.string().min(1).max(16).regex(/^[^\s\x00-\x1f\x7f]+$/), color: z.enum(PROJECT_COLORS) }),
]);
export type ProjectIcon = z.infer<typeof ProjectIcon>;

export const ProjectInput = z
  .strictObject({
    id: ProjectId,
    name: z.string().trim().min(1).max(80),
    instructions: z.string().max(8000).optional(),
    /** An older app's word for its repository: the https address of the remote that stands for it (null: none). */
    repo: z
      .string()
      .url()
      .max(300)
      .regex(/^https:\/\//, "an https:// URL")
      // (Refused as said, never dropped, and never said back: a remote can't hold a password or token, a query, or no
      // repository at all; the lead's ruling of 29 November 2026 kept the refusal for every new write.)
      .superRefine((url, ctx) => {
        const why = whyNotARemote(url);
        if (why) ctx.addIssue({ code: "custom", message: why });
      })
      .nullable()
      .optional(),
    /** Its remotes, all of them, in your order (an app of today, the CLI); left out, they stay as they are. */
    remotes: z.array(Remote).max(8).optional(),
    /** Your mark: the remote that stands for it (null: T3 Code's order chooses: upstream, origin, the first by name). */
    canonical: RemoteName.nullable().optional(),
    /** How its chats work (null: unchosen). */
    mode: ProjectMode.nullable().optional(),
    /** The model its chats begin on (null: the role's). */
    model: ProjectModel.nullable().optional(),
    icon: ProjectIcon.nullable().optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.repo !== undefined && input.remotes !== undefined) ctx.addIssue({ code: "custom", path: ["remotes"], message: "one way to say its repository at a time: repo (an older app's word) or remotes" });
    const names = input.remotes?.map((remote) => remote.name) ?? [];
    if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", path: ["remotes"], message: "each remote's name once" });
    if (input.canonical && input.remotes && !names.includes(input.canonical)) ctx.addIssue({ code: "custom", path: ["canonical"], message: "the remote it names isn't one of its remotes" });
  });
export type ProjectInput = z.infer<typeof ProjectInput>;

/**
 * A project's remotes and defaults (project.defined), beside project.set's name, instructions and address, which keeps
 * its shape so an older node reads every project as it did. Read leniently (readProjectDefinition): a later release's
 * field is passed over, and one this release can't read is as if unset, never the rest of it.
 */
export interface ProjectDefinition {
  remotes: Remote[];
  canonical: string | null;
  mode: ProjectMode | null;
  model: string | null;
  icon: ProjectIcon | null;
  /** When you pinned it, or archived it (ms), as it first happened; null: it isn't. */
  pinnedAt: number | null;
  archivedAt: number | null;
  /**
   * The remotes set by one who may use your accounts (vault:write): only these are cloned through your account (the
   * lead's call of 29 November 2026, F9). One set by a device that may not, or one from before this was recorded, is
   * cloned at its own address, a public repository's alone, until one who may sets it again.
   */
  withAccount: string[];
}

export const EMPTY_DEFINITION: ProjectDefinition = { remotes: [], canonical: null, mode: null, model: null, icon: null, pinnedAt: null, archivedAt: null, withAccount: [] };

/** project.set's body, as the log holds it. */
export interface ProjectSetBody {
  id: string;
  name: string;
  instructions: string;
  repo?: string;
}

const MAX_REMOTES = 8;
const when = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** A definition as the log holds it, read leniently: each field it can't read is as if unset; anything else, the empty one. */
export function readProjectDefinition(raw: unknown): ProjectDefinition {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...EMPTY_DEFINITION };
  const said = raw as Record<string, unknown>;
  const remotes: Remote[] = [];
  for (const one of Array.isArray(said.remotes) ? said.remotes : []) {
    const read = Remote.safeParse(one);
    if (read.success && remotes.length < MAX_REMOTES && !remotes.some((remote) => remote.name === read.data.name)) remotes.push(read.data);
  }
  const mode = ProjectMode.safeParse(said.mode);
  const model = ProjectModel.safeParse(said.model);
  const icon = ProjectIcon.safeParse(said.icon);
  return {
    remotes,
    // (A mark that names none of its remotes is no mark.)
    canonical: typeof said.canonical === "string" && remotes.some((remote) => remote.name === said.canonical) ? said.canonical : null,
    mode: mode.success ? mode.data : null,
    model: model.success ? model.data : null,
    icon: icon.success ? icon.data : null,
    pinnedAt: when(said.pinnedAt),
    archivedAt: when(said.archivedAt),
    // (Names of its remotes alone; anything else passed over.)
    withAccount: Array.isArray(said.withAccount) ? [...new Set(said.withAccount.filter((name): name is string => typeof name === "string" && remotes.some((remote) => remote.name === name)))] : [],
  };
}

/** The https address of the remote that stands for it: what an older app reads as its repository (none for an ssh one). */
const standingHttps = (definition: Pick<ProjectDefinition, "remotes" | "canonical">): string | undefined => {
  const standing = canonicalRemote(definition.remotes, definition.canonical);
  return standing?.url.startsWith("https://") ? standing.url : undefined;
};

/** An older app's word for its repository: the remote that stands for it takes that address (or gains one), none takes it away. */
function withRepo(definition: ProjectDefinition, repo: string | null): ProjectDefinition {
  // (An address no remote can be, as an older node may have written: its remotes stay as they were.)
  if (repo !== null && !parseRemote(repo)) return definition;
  const standing = canonicalRemote(definition.remotes, definition.canonical);
  let remotes: Remote[];
  if (repo === null) remotes = standing ? definition.remotes.filter((remote) => remote.name !== standing.name) : definition.remotes;
  else if (standing) remotes = definition.remotes.map((remote) => (remote.name === standing.name ? { name: remote.name, url: repo } : remote));
  else remotes = definition.remotes.some((remote) => remote.name === "origin") ? definition.remotes : [...definition.remotes, { name: "origin", url: repo }];
  const canonical = definition.canonical && remotes.some((remote) => remote.name === definition.canonical) ? definition.canonical : null;
  return { ...definition, remotes, canonical };
}

/**
 * What you set (setProject): a whole new project, or a change to one. What an input leaves out stays as it was; null
 * clears it. Its remotes replace them all; an older app's `repo` changes the remote that stands for it. Pinning and
 * archiving keep when they first happened. project.set's `repo` is then the standing remote's https address, so an older
 * app reads it as before.
 */
export function applyProjectInput(current: { set: ProjectSetBody; definition: ProjectDefinition } | null, input: ProjectInput, now: number, mayUseAccounts = false): { set: ProjectSetBody; definition: ProjectDefinition } {
  const was = current?.definition ?? EMPTY_DEFINITION;
  let definition: ProjectDefinition = { ...was, ...(input.canonical !== undefined ? { canonical: input.canonical } : {}) };
  if (input.remotes !== undefined) definition = { ...definition, remotes: input.remotes };
  else if (input.repo !== undefined) definition = withRepo(definition, input.repo);
  if (definition.canonical && !definition.remotes.some((remote) => remote.name === definition.canonical)) definition = { ...definition, canonical: null };
  definition = {
    ...definition,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    pinnedAt: input.pinned === undefined ? was.pinnedAt : input.pinned ? (was.pinnedAt ?? now) : null,
    archivedAt: input.archived === undefined ? was.archivedAt : input.archived ? (was.archivedAt ?? now) : null,
  };
  // Who set each remote (F9): set by one who may use your accounts, each is theirs to clone through your account; by one
  // who may not, a remote stays so only where it was already and is left as it was (its name and its address).
  const stays = (remote: Remote): boolean => was.withAccount.includes(remote.name) && was.remotes.some((one) => one.name === remote.name && one.url === remote.url);
  definition = { ...definition, withAccount: definition.remotes.filter((remote) => mayUseAccounts || stays(remote)).map((remote) => remote.name) };
  const repo = standingHttps(definition);
  return { set: { id: input.id, name: input.name, instructions: input.instructions ?? current?.set.instructions ?? "", ...(repo ? { repo } : {}) }, definition };
}

/** What a project's view says of its definition: what setProject changes (its name and instructions are project.set's). */
export const definitionOf = (view: ProjectView): ProjectDefinition => ({
  remotes: view.remotes,
  canonical: view.canonical,
  mode: view.modeChosen ? view.mode : null,
  model: view.model,
  icon: view.icon,
  pinnedAt: view.pinnedAt,
  archivedAt: view.archivedAt,
  withAccount: view.withAccount,
});

/** What a project's view says of project.set. */
export const setOf = (view: ProjectView): ProjectSetBody => ({ id: view.id, name: view.name, instructions: view.instructions, ...(view.repo ? { repo: view.repo } : {}) });

/** Where a clone of it lives (project.checkout): an environment, and the path there. */
export interface ProjectCheckoutView {
  environment: string;
  path: string;
  at: number;
}

export interface ProjectView {
  id: string;
  name: string;
  instructions: string;
  /** The https address of the remote that stands for it: what an older app reads as its repository (null: none). */
  repo: string | null;
  /** Its checkout on your agent's computer (`projectCheckout`), as an older app reads it. */
  checkout: string;
  updatedAt: number;
  remotes: Remote[];
  /** Your mark (null: T3 Code's order chose). */
  canonical: string | null;
  /** Its repository as every surface shows it (core's repositoryIdentity), or null with no remote. */
  identity: RepositoryIdentity | null;
  /** How its chats work: as you chose, else a worktree each where it has a remote, the one checkout where not. */
  mode: ProjectMode;
  modeChosen: boolean;
  model: string | null;
  icon: ProjectIcon | null;
  pinnedAt: number | null;
  archivedAt: number | null;
  /** Where clones of it live, by environment. */
  checkouts: ProjectCheckoutView[];
  /** Its remotes set by one who may use your accounts: only these are cloned through your account (F9). */
  withAccount: string[];
  /**
   * An account of yours is on its forge, but the remote that stands for it was set by a device that may not use your
   * accounts, or before who set it was recorded: it is cloned at its own address, a public repository's alone, until one
   * who may sets it again (F9).
   */
  cloneWithoutAccount: boolean;
}

/** A project's registers in the mind: project.set (and when), project.defined (and when; null: a project from before), its checkouts. */
export interface ProjectRegisters {
  set: ProjectSetBody;
  setAt: number;
  defined: { definition: unknown; at: number } | null;
  checkouts: readonly ProjectCheckoutView[];
}

/**
 * A project as every surface reads it: a pure function of its registers and your accounts, the same on every replica.
 * One from before is a project with an origin remote, its address. Where project.set is the later word and its address
 * isn't the standing remote's, an older app changed it: the standing remote takes it, as setProject would have.
 */
export function projectView(registers: ProjectRegisters, accounts: readonly AccountHost[]): ProjectView {
  const { set, defined } = registers;
  let definition: ProjectDefinition;
  if (!defined) definition = { ...EMPTY_DEFINITION, remotes: set.repo && parseRemote(set.repo) ? [{ name: "origin", url: set.repo }] : [] };
  else {
    definition = readProjectDefinition(defined.definition);
    // (An older node's word, project.set alone, as main's setProject writes it on any device's word: a mark stays only on
    // a remote it leaves as it was, its name and its address, as applyProjectInput's for a write. The re-check of
    // 29 November 2026, R1. A pure function of the registers still, so every replica says the same.)
    if (registers.setAt > defined.at && (set.repo ?? undefined) !== standingHttps(definition)) {
      const before = definition;
      definition = withRepo(definition, set.repo ?? null);
      definition = { ...definition, withAccount: definition.withAccount.filter((name) => definition.remotes.some((one) => one.name === name && before.remotes.some((was) => was.name === name && was.url === one.url))) };
    }
  }
  const identity = repositoryIdentity(definition.remotes, definition.canonical, accounts);
  // An address no remote can be, as an older app or node wrote it: shown as given where it's the word that stands, but
  // never a remote, and never with a password or token in it (shownAddress). The log keeps it as it was.
  const unreadable = set.repo !== undefined && set.repo !== null && !parseRemote(set.repo) && (!defined || registers.setAt > defined.at);
  return {
    id: set.id,
    name: set.name,
    instructions: set.instructions,
    repo: unreadable ? shownAddress(set.repo!) : defined ? (standingHttps(definition) ?? null) : (set.repo ?? null),
    checkout: projectCheckout(set.id),
    updatedAt: Math.max(registers.setAt, defined?.at ?? 0),
    remotes: definition.remotes,
    canonical: definition.canonical,
    identity,
    mode: definition.mode ?? (identity ? "worktree" : "local"),
    modeChosen: definition.mode !== null,
    model: definition.model,
    icon: definition.icon,
    pinnedAt: definition.pinnedAt,
    archivedAt: definition.archivedAt,
    checkouts: [...registers.checkouts],
    withAccount: definition.withAccount,
    cloneWithoutAccount: identity !== null && identity.owner !== "" && accounts.some((account) => account.host === identity.host) && !definition.withAccount.includes(identity.remote),
  };
}

/**
 * What an older app calls a project's repository, where it is one: the https address of the remote that stands for it.
 * Never an address no remote can be, which an older app or node wrote and the view shows as given: nothing uses that one.
 */
export const repositoryOf = (view: Pick<ProjectView, "repo" | "remotes">): string | null => (view.repo !== null && view.remotes.some((remote) => remote.url === view.repo) ? view.repo : null);

/** A project's checkout on the primary's computer: one folder per project, under /work. */
export const projectCheckout = (id: string): string => `/work/projects/${id}`;

/** A branch's name as git takes one (its own check runs too): letters, digits and . _ / -, never starting with - . or /. */
export const BranchName = z
  .string()
  .min(1)
  .max(100)
  .regex(/^(?![-./])[A-Za-z0-9._/-]+$/, "letters, digits and . _ / -")
  .refine((name) => !name.includes("..") && !name.endsWith("/") && !name.endsWith(".") && !name.endsWith(".lock"), "not a branch name git takes");
/** The Build view's git, yours alone, on a project's checkout: its state, a branch to switch to or start, a commit, the first clone. */
export const ProjectGitInput = z.strictObject({ id: ProjectId });
export const ProjectBranchInput = z.strictObject({ id: ProjectId, branch: BranchName, create: z.boolean().default(false) });
export const ProjectCommitInput = z.strictObject({ id: ProjectId, message: z.string().trim().min(1).max(2000) });
/**
 * A project cloned on an environment (the projects page of 28 November 2026): its remote that stands for it, through the
 * git gateway on a lease where an account of yours is on its forge, else at its own address; its remotes then as you set
 * them; the clone recorded as a checkout. On your agent's computer in this build (`on` left out, or its id).
 */
export const ProjectCheckoutInput = z.strictObject({
  id: ProjectId,
  on: EnvironmentId.optional(),
  /**
   * A chat's own worktree instead (the lead's answer 7, 28 November 2026: a worktree a chat, from origin, where a project
   * has a remote): its branch from the standing remote's default branch, fetched first, in a folder of its own beside the
   * project's checkout, which must be there. Its folder and branch are the chat's and the project's alone (chatWorktreeOf).
   */
  chat: ConversationId.optional(),
});

/** Where a chat's own worktree is and its branch: named by its project and the chat alone, the same on every node. */
export function chatWorktreeOf(project: string, chat: string): { path: string; branch: string } {
  // (Lowercased, and only its letters and digits: a disk that ignores case never puts two chats in one folder.)
  const tag = chat.slice(3).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
  return { path: `/work/worktrees/${project}/${tag}`, branch: `invincible/${tag}` };
}

/**
 * A chat's pull request, as its forge last said it. The projects page of 28 November 2026 (approved): "Its PRs are links
 * it made (when the node ships it), links you add, or ones found from its branch through your account (polled every 3
 * minutes, as the GitHub wakes are)". Each is read on its forge, with your account's token only where its repository is
 * a remote of the chat's project set by one who may use your accounts (F9), else with none, as anyone reads it; and
 * kept beside the chat.
 */
export interface ChatPull {
  number: number;
  state: "open" | "closed" | "merged";
  /** Its page on its forge. */
  url: string;
  title: string;
  /** How the chat has it: found from its own branch through your account, or linked by you. */
  source: "branch" | "linked";
  /** When its forge last said so. */
  at: number;
}
/** Link a pull request to a chat by its page, as your browser shows it; or unlink one you linked (`remove`). */
export const ChatPullRequestsInput = z.strictObject({ chat: ConversationId, url: z.string().trim().min(1).max(500), remove: z.boolean().optional() });
/** The most a chat links by hand. */
export const CHAT_LINKED_PULLS_MAX = 10;

/** The one a chat's chip says: its first open one (its branch's before those you linked), else its first. */
export function mainPull(pulls: readonly ChatPull[] | null | undefined): ChatPull | null {
  return pulls?.find((p) => p.state === "open") ?? pulls?.[0] ?? null;
}

/** A chat's own worktree, as its node keeps it: where (its environment and folder), its branch, and what it began from. */
export interface ChatWorktree {
  environment: string;
  path: string;
  branch: string;
  /** The remote branch it began from (origin/main), as the fetch before it left it. */
  base: string | null;
  at: number;
}

/** A project's checkout as git has it (`POST /api/projects/git`). */
export interface ProjectGitView {
  checkout: string;
  /** missing: no folder yet (Set up clones it); not-a-repository: a folder git doesn't know. */
  state: "ready" | "missing" | "not-a-repository";
  /** Null when detached, or not ready. */
  branch: string | null;
  head: string | null;
  /** Its branches, the latest worked on first. */
  branches: string[];
  /** Files changed or new, not yet committed. */
  changed: number;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  /** origin's address, with any credentials in it taken out. */
  remote: string | null;
  /** Its latest commits, newest first. */
  log: { sha: string; subject: string; at: number }[];
}

/** One step of an answer, as the chat streamed it (kept with the answer). */
export type StoredStep =
  | { kind: "model"; ref: string }
  | { kind: "fallback"; from: string; error: string }
  | { kind: "tool"; id: string; name: string; title: string; input: string; ok: boolean | null; summary: string | null }
  /** Archived entries the primary was given as context for this answer. */
  | { kind: "archive"; entries: { id: string; title: string; kind: string; trust: string }[] };

export interface StoredMessage {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** Your files with it, as kept on the node (a message of yours alone). */
  attachments?: AttachmentRef[];
  /**
   * A look of its own (look_later), not your words: the message that starts the turn it takes when it comes, with
   * when it set it and its note (its `content` is the note as the model is given it).
   */
  look?: { set: number; note: string };
  /** Assistant answers: which model, what it did, how it ended. */
  model: string | null;
  steps: StoredStep[];
  /** "steered": you sent a message while it was answering; the turn went on with it, in the next answer. */
  status: AnswerStatus;
  error: string | null;
  createdAt: number;
  endedAt: number | null;
}

/** A look it set itself, to look at something again later in a chat of yours: it comes back there as a turn of its. */
export interface LookView {
  id: string;
  conversation: string;
  /** When it looks (ms). */
  at: number;
  /** What it means to look at, in its words. */
  note: string;
  /** When it set it (ms). */
  set: number;
  /** The zone its time was given in (the one it was told then). */
  zone: string;
  state: "waiting" | "done" | "cancelled" | "failed";
  /** Why it was called off or failed (null: neither). */
  why: string | null;
}

/** So many waiting in a chat, and on a node; no sooner than a minute and no later than 30 days; a note this long. A look
 * due while its node was away is taken when it is back, within a week. */
export const LOOK_LIMITS = { perChat: 10, perNode: 50, minMs: 60_000, aheadMs: 30 * 24 * 3_600_000, noteChars: 500, lateMs: 7 * 24 * 3_600_000 } as const;

export const LookId = z.string().regex(/^lk_[A-Za-z0-9_-]{16}$/);
/**
 * What the answer that set a look held of yours (a private connector's data): its turn starts holding it too. `private`:
 * something of yours whose source can't be read back, held as the strictest there is (no connector's tools excepted).
 */
export const LookHeld = z.union([z.strictObject({ what: z.literal("private") }), z.strictObject({ what: z.literal("connector"), id: z.string().min(1).max(64) })]);
export type LookHeld = z.infer<typeof LookHeld>;
/** When: in a while (45m, 2h, 1d), or at a wall-clock time in the zone of the turn it is set in. */
export const LookWhen = { in: z.string().trim().regex(/^\d{1,5} ?[mhd]$/, "in minutes, hours or days: 45m, 2h, 1d"), at: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/, "a date and a time: 2026-11-25 09:00") };
/** Where a look is set, filled in by the node from the turn it is set in, never by the model. */
const LookTurn = z.strictObject({ conversation: ConversationId, by: z.strictObject({ kind: z.enum(["admin", "client"]), device: z.string().min(1).max(128) }), zone: z.string().min(1).max(64) });
export const LookLaterInput = z
  .strictObject({ note: z.string().trim().min(1).max(LOOK_LIMITS.noteChars), in: LookWhen.in.optional(), at: LookWhen.at.optional(), held: LookHeld.nullable().optional(), turn: LookTurn.optional() })
  .refine((x) => (x.in === undefined) !== (x.at === undefined), "give in or at, one of them");
export const CancelLookInput = z.strictObject({ id: LookId, turn: LookTurn.optional() });

/** An agent's task it gave from a chat of yours that hasn't ended: its row above that chat's message box, with its Stop. */
export interface UnderwayTask {
  id: string;
  title: string;
  /** The agent's handle, and its name. */
  assignee: string;
  name: string;
  status: TeamWorkStatus;
  progress: string;
  /** The agent's own conversation with you, where it works. */
  room: string;
  createdAt: number;
  updatedAt: number;
}

/** A task it gave an agent from a chat of yours, and when (the node's clock): the chat draws the tasks it gave as one
 * card, under the answer that gave them (lib/given.ts). */
export interface GivenTask {
  task: string;
  at: number;
}

/** What is under way in a chat of yours: the tasks it gave agents there that haven't ended, and its looks that wait. */
export interface UnderwayView {
  tasks: UnderwayTask[];
  looks: LookView[];
  /** Every task it gave there, ended or not, the latest fifty in the order it gave them. Absent: a node from before them. */
  given?: GivenTask[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  project: string | null;
  /** The roster role it was asked as. */
  role: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** How many messages it holds. */
  count: number;
  /** Where it stands, at a glance (turns.ts): working, waiting on you, queued, stopped, failed or done. */
  state: ChatState;
  /** Messages of yours queued behind it, and why they're held (null: they go when the turn before them ends). */
  queued: number;
  held: QueueHold | null;
  /** What it waits on you for (null: nothing). */
  needs: ChatNeeds | null;
  /** An answer of its ended in it since you last read it, on any device (email's unread). An answer that ended while a
   * device was watching it was read there. Absent from an older node. */
  unread?: boolean;
  /** Its own worktree, where its project gives each chat one (null: none yet, or it works in the project's checkout). Absent from an older node. */
  worktree?: ChatWorktree | null;
  /** Its pull requests, as their forges last said them: the one from its own branch first, then those you linked, newest first. Absent from an older node. */
  pulls?: ChatPull[];
  /** The device it was begun on, by its id, where others speak through that device (TEAM_SCOPE): what your agent would approve alone waits for you here, whoever goes on in it. Absent: begun by you. */
  through?: string;
}

/** A chat with an answer you haven't read yet, as `GET /api/turns` lists them (the newest answer first). */
export interface UnreadChat {
  id: string;
  title: string;
  /** When its latest answer ended. */
  answeredAt: number;
}

export interface ConversationView extends ConversationSummary {
  messages: StoredMessage[];
  /** The turn the node is running in it now (attach to watch it), if any. */
  turn: TurnView | null;
  /** Your queued messages, in the order they'll be sent. */
  queue: QueuedMessage[];
  /** Every task it gave from it and when (as UnderwayView's `given`), so the chat draws them with its first frame. Absent:
   * a node from before them. */
  given?: GivenTask[];
}

/** A title from the first thing you asked: its first line, at most 60 characters. */
export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line || "New chat";
}
