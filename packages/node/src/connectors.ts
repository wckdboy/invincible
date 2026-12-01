import type { Database } from "bun:sqlite";
import {
  type ActionView,
  approvalSendBy,
  argStrings,
  type ArgValue,
  type BuiltRequest,
  APP_NOT_ASKED,
  APP_NOT_PACKAGES,
  connectedApp,
  sameCallLost,
  sameCallSending,
  toolCallLost,
  appOfCaller,
  buildCall,
  buildMcpCall,
  canonical,
  ConnectorArgs,
  ConnectorError,
  ConnectorManifest,
  type ConnectorRequest,
  type ConnectorPromptsView,
  type ConnectorPromptTaken,
  type ConnectorResourceRead,
  type ConnectorResourcesView,
  type ConnectorToolDefinition,
  decide,
  decodeHlc,
  findSecrets,
  isMcpTool,
  type Json,
  MAX_CLOCK_DRIFT_MS,
  MAIL_SENDS,
  MAX_ORDER_DAYS,
  mayCall,
  type NativeName,
  type NodeIdentity,
  OUTCOME_UNKNOWN,
  OUTSIDE_JSON_DEPTH,
  orderCovers,
  orderProblems,
  type OrderTerms,
  type OrderView,
  type GitHubFacts,
  givenRepository,
  heldClass,
  judgedBranch,
  type OwnCall,
  ownApproval,
  primaryCaller,
  randomId,
  redact,
  sendCovered,
  sha256B64u,
  supposedFacts,
  toolDigest,
  UNKNOWN_ASKS_MS,
  utf8,
  cameThrough,
  saysCameThrough,
} from "@invincible/core";
import {
  callMcpTool,
  type ConnectorResult,
  deepJson,
  describeMcpTool,
  discoverMcpTools,
  excerpt,
  fitMcpTools,
  forgetShapes,
  getMcpPrompt,
  installedConnectors,
  listMcpPrompts,
  listMcpResources,
  type McpContext,
  type McpFile,
  type McpPrompt,
  type McpResource,
  type McpResourceTemplate,
  publicIds,
  readKeep,
  readMcpResource,
  installedConnector,
  keyState,
  McpScopeError,
  type McpTransport,
  type MergeReport,
  mergeMcpTools,
  type OAuthEndpoints,
  OutcomeUnknown,
  sendConnectorRequest,
  sized,
} from "@invincible/models";
import type { LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { callerOfLoops, connectorIsPrivate, privateLoops } from "./private-data.ts";
import { currentToolCall, type ToolCallScope } from "./tool-calls.ts";

/*
 * Connector calls, through approvals:
 *
 *   read, create, modify   run now, ledgered
 *   outward, delete        you asking = the approval: run now, ledgered as approved
 *                          an agent asking (arm, loop, run): an action request in your
 *                          inbox; nothing is sent until you approve it
 *
 * Approved actions leave through an outbox. The node that filed the request is the
 * only one that sends it, it marks the send in local storage before the request
 * goes out, and writes the receipt to the mind afterwards. A crash in between is
 * reported as "outcome unknown", never retried: an approval sends at most once. So is
 * one whose answer was lost (it may have gone through, so it is never said not to have
 * been sent): it shows in Needs you, and for a day a repeat asks you, whatever would
 * have answered it: the same call, and under an order of yours (or its own approval)
 * any of that tool's.
 *
 * A standing order is your answer given in advance. An agent's call that one covers
 * is still filed as an action (so you see it), answered by the order on the spot,
 * and sent through the same outbox. So is one that is the primary's own to approve (your
 * word, 23 November 2026: policy.ts ownApproval): its, or its agents' or loops', and
 * none of monetary, legal or destructive; it is answered as its, and says so.
 */

/**
 * Who calls: you, or an agent; `yours` is an agent's call made on your word (you tapped Ship it), which you approve, never it.
 * `through`: the words it acts on aren't yours (core's outsideWords): whose they are, as it is said. A connected app's own
 * call says so by its caller.
 */
export type Caller = { kind: "owner"; device: string } | { kind: "agent"; by: string; run?: string; yours?: true; through?: string };
/**
 * Whether a call is made in words that aren't yours: a connected app's, or those it says they came through. Neither its
 * caller's own approval nor an order of yours answers it (an app's, only one that names it); all it does but read waits for
 * you; and it reaches no server you run from a package, and is asked nothing in the middle of it.
 */
const inOutsideWords = (caller: Caller): boolean => caller.kind === "agent" && (caller.through !== undefined || appOfCaller(caller.by) !== null);

export type CallOutcome =
  | { status: "done"; class: string; target: string; result: ConnectorResult; order?: { id: string; label: string }; own?: string; commits?: string[]; action?: string; private?: true }
  /**
   * `before`: one like it (`same`: the same one) may have gone through, or is being sent, and this is asked of you for that
   * (lostBefore). `same`: it is one that already waits, the same in every part (stillWaits), and nothing was filed.
   */
  | { status: "asked"; action: string; class: string; target: string; expires: number; before?: { said: string; same: boolean }; same?: true };

type StoredOrder = OrderTerms & { id: string; revoked: boolean; signedHlc: string; via?: string };
const DAY_MS = 24 * 60 * 60_000;

/**
 * The node's word on a ship before it is filed (ConnectorService.gateShips): the task whose work it is, and why it is
 * refused now (null: it may go); null where it is no task's ship (the owner's own `invincible ship`, on its own branch).
 */
export type ShipGate = (args: Record<string, unknown>) => { task: string; refused: string | null } | null;

/** When a send left, in words. */
const sentAt = (at: number): string => `at ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** Where an action stands once it was approved. */
const YES = new Set<ActionView["state"]>(["approved", "done", "failed", "lapsed"]);
/** What a request sends, in one text: two that are the same send the same, whatever words they were made from. */
function sentAs(request: ConnectorRequest): string {
  if (request.kind === "http") return canonical({ method: request.method, url: request.url, body: request.body ?? null });
  return canonical((request.kind === "mcp" ? { remote: request.remote, args: request.args } : { native: request.native, args: request.args }) as Json);
}
/** What would have come of it: for a ship, its work in that repository, whatever its title and its branch; else what it sends. */
function cameOf(request: ConnectorRequest): string {
  if (request.kind !== "native" || request.native !== "github.ship") return sentAs(request);
  const { owner, repo, artifact } = request.args;
  return canonical({ ship: artifact, owner: String(owner).toLowerCase(), repo: String(repo).toLowerCase() } as Json);
}

/** A call that left, or may have, and whose outcome nobody knows: why, the request it was, and what was said with it (its native's word of it, or the service's), where its words may be shown. */
export interface LostOutcome {
  why: string;
  at: string;
  status?: number;
  said?: string;
}

/** How long a connected app's read of an MCP server is waited for at most, however its server goes on with it: it has nobody to stop it. */
const APP_READ_MS = 2 * 60_000;

/** What `work` comes to, or nothing once it is stopped, however it ends after that. */
const unlessStopped = <T>(work: Promise<T>, stop?: AbortSignal): Promise<T | undefined> => {
  if (!stop) return work;
  work.catch(() => {});
  return new Promise((resolve, reject) => {
    const stopped = () => resolve(undefined);
    if (stop.aborted) return stopped();
    stop.addEventListener("abort", stopped, { once: true });
    work.then(resolve, reject).finally(() => stop.removeEventListener("abort", stopped));
  });
};

/** Where a connector's MCP server is (null: it isn't one, or isn't installed). */
const serverOf = (manifest: ConnectorManifest | null): string | null => (manifest?.mcp ? `${new URL(manifest.origin).origin}${manifest.mcp.path}` : null);

export class ConnectorCallError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** It may have gone through (null: it is known that it didn't). */
    readonly lost: LostOutcome | null = null,
  ) {
    super(message);
  }

  get unknown(): boolean {
    return this.lost !== null;
  }
}

/**
 * A native tool (see NATIVE_TOOLS): carried out by the node, its requests sent through
 * `send`, which holds the connector's pinned origin and key. A step that, done or not, leaves nothing anyone sees (an
 * object no branch names yet) says so (`unreferenced`): lost, it is none of what may have gone through.
 */
export type NativeTool = (manifest: ConnectorManifest, args: Record<string, ArgValue>, send: (request: BuiltRequest, how?: { unreferenced?: true }) => Promise<ConnectorResult>, context?: NativeContext) => Promise<ConnectorResult>;

/**
 * What a native is sent on: whether the approval was your agent's own, and what GitHub said that it stood on, when it
 * was given just before (absent when it is sent later, after a restart: a native then reads again what it must, or
 * refuses). A native acting on its own approval checks, just before it acts, that what it stood on still holds (the
 * review of 27 November, N2, N6).
 */
export interface NativeContext {
  own: boolean;
  facts?: GitHubFacts;
  call?: OwnCall;
}

export interface ConnectorServiceOptions {
  /** How long a connected app's read of an MCP server may take (tests: shorter). */
  appReadMs?: number;
  store: LedgerStore;
  vault: Vault;
  identity: NodeIdentity;
  local: Database;
  ledger: (entry: LedgerEntryInput) => void;
  log: (message: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** The native tools this node can carry out (a call to another is refused). */
  natives?: Partial<Record<NativeName, NativeTool>>;
  /** The repositories you gave your agents (as you gave them): its and their work there is its to approve (ownApproval). Absent: none. */
  repositories?: () => readonly string[];
  /** What a kept shipment changes and the commit it is built on (its ship/manifest.json), so a push is known before it
   * could be its own to approve. Null, or absent: not known, and such a push is yours. */
  shipment?: (artifact: string) => { files: readonly string[]; base: string } | null;
  /** Whose proven work kept work is (the team's): a verified task's, or a verified fix task's and where its fix goes.
   * Null, or absent: none, and a fix or a merge of it is yours (the review of 27 November, N1). */
  proven?: (artifact: string) => { fix?: { owner: string; repo: string; branch: string } } | null;
  /** Where Google's and Microsoft's sign-ins are reached (tests: a stand-in). */
  oauthEndpoints?: Partial<OAuthEndpoints>;
  /**
   * Where a question an MCP server asks in the middle of a call goes (questions.ts: your Inbox), and its answer back.
   * Absent: its calls take none, and a server asks nothing.
   */
  ask?: (connector: { id: string; label: string; origin: string }, params: { message?: unknown; requestedSchema?: unknown }, signal?: AbortSignal) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }>;
  /**
   * MCP servers run from packages in sandboxes of their own (mcp-packages.ts): a job's transport to one, its server started
   * on demand and held to the pin of the tool it names. Absent: a package's connector can't be called here.
   */
  packages?: {
    transport(manifest: ConnectorManifest, remote?: string): Promise<{ transport: () => McpTransport; redact: (text: string) => Promise<string>; secrets: readonly string[] }>;
    /** One of its tools as it defines it now, only as you reviewed it. */
    describe(manifest: ConnectorManifest, tool: string): Promise<{ description: string; inputSchema: unknown }>;
  };
}

/** How long an action waits for you. No answer means no. */
export const ACTION_TTL_MS = 24 * 60 * 60_000;
/** GitHub's API; whose a key is, it says once in this long (said or not) for each version of the key, and is asked again
 * after. Everything else it is asked afresh before each act: a repository renamed, transferred or made public, a thread's,
 * a branch moved, are said at once. */
const GITHUB_API = "https://api.github.com";
const FACTS_MS = 10 * 60_000;
/** What GitHub says, read as it gives it: a person's account (never an organization's or an app's), a repository, a
 * thread, a branch's head. */
const readUser = (b: any): GitHubFacts["user"] | null => (b?.type === "User" && Number.isSafeInteger(b.id) && b.id > 0 ? { id: b.id } : null);
const readRepo = (b: any): GitHubFacts["repo"] | null =>
  typeof b?.full_name === "string" && typeof b.private === "boolean" && typeof b.fork === "boolean" && Number.isSafeInteger(b.owner?.id) && typeof b.owner?.type === "string"
    ? { name: b.full_name, private: b.private, fork: b.fork, ownerId: b.owner.id, ownerType: b.owner.type, ...(typeof b.default_branch === "string" ? { defaultBranch: b.default_branch } : {}) }
    : null;
const readThread = (b: any): GitHubFacts["thread"] | null => (Number.isSafeInteger(b?.number) && Number.isSafeInteger(b.user?.id) ? { number: b.number, authorId: b.user.id } : null);
/** A branch's head, from GitHub's ref for it: facts of another ref, or of no commit, are none. */
const readHead =
  (branch: string) =>
  (b: any): GitHubFacts["head"] | null =>
    b?.ref === `refs/heads/${branch}` && b.object?.type === "commit" && typeof b.object.sha === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(b.object.sha) ? { branch, sha: b.object.sha } : null;
/** A pull request as GitHub gives it: where it goes and comes from, its head, how many files it changes. */
const readPull = (b: any): GitHubFacts["pull"] | null =>
  Number.isSafeInteger(b?.number) && typeof b.base?.ref === "string" && typeof b.base?.repo?.full_name === "string" && typeof b.head?.ref === "string" && typeof b.head?.sha === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(b.head.sha) && Number.isSafeInteger(b.changed_files)
    ? { number: b.number, baseRef: b.base.ref, baseRepo: b.base.repo.full_name, headRepo: typeof b.head.repo?.full_name === "string" ? b.head.repo.full_name : "", headRef: b.head.ref, headSha: b.head.sha, changedFiles: b.changed_files }
    : null;
/** GitHub lists at most this many of a pull request's commits, and of its files: past them, what it lands isn't all said. */
const PULL_COMMITS_MAX = 250;
const PULL_FILES_MAX = 3000;
/** The events a workflow runs on that this reads (a word anywhere in its file counts: it reads more, never less). */
const WORKFLOW_EVENTS = /\b(pull_request_review_comment|pull_request_review|pull_request_target|pull_request|issue_comment|issues)\b/g;
/** A ref's path segment by segment, as GitHub's git/ref route takes a branch with slashes. */
const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");
/** The commit a done shipment's or fix's receipt says it pushed, whole ("… commit <40 hex, or 64> …"): a receipt that
 * names fewer digits names no commit of its (one written before receipts named them whole). */
const PUSHED_COMMIT = /\bcommit ([0-9a-f]{64}|[0-9a-f]{40})\b/;

/** The primary's own callers, whose calls it may approve itself (core's policy.ts primaryCaller, the rule every replica holds it to). */
const isHis = primaryCaller;

export class ConnectorService {
  private readonly now: () => number;
  /** What is being sent of each connector's, and whether the node stops (nothing more is begun then). */
  private readonly lanes = new Map<string, Promise<void>>();
  private closed = false;
  /** Sends under way in this process; an outbox row marked "sending" that isn't here is a crash. */
  private readonly inFlight = new Set<string>();
  /** Said once in the log while this node's clock reads behind what it holds (clockGoneBack). */
  private clockWarned = false;
  /** The node's gate for a ship of a task's work (gateShips), and the tasks a ship of which is being filed here now. */
  private shipGate: ShipGate | null = null;
  private readonly filing = new Set<string>();

  /** A connected app by its grant, as it is named wherever it asks (the authorization server's, once there is one). */
  appNamed: (grant: string) => string | null = () => null;

  constructor(private readonly o: ConnectorServiceOptions) {
    this.now = o.now ?? Date.now;
    o.local.exec("CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, state TEXT NOT NULL, at INTEGER NOT NULL)");
    // What a package's tool was (its pin and its package's) as an action of it was filed here: it is sent as that, or not at all.
    o.local.exec("CREATE TABLE IF NOT EXISTS action_packages (id TEXT PRIMARY KEY, digest TEXT NOT NULL)");
    // (Whose it is: the server at an address, installed as a connector. Another under its id, or it removed, isn't let.)
    o.local.exec("CREATE TABLE IF NOT EXISTS mcp_agents_read (connector TEXT NOT NULL, server TEXT NOT NULL, PRIMARY KEY (connector, server))");
    this.forgetReads();
    o.store.onApplied((events, rebuilt) => {
      // (Each change by itself: one that comes with the one that undoes it is a change all the same.)
      for (const { kind, body } of events) {
        if (kind !== "connector.set" && kind !== "connector.removed") continue;
        const set = kind === "connector.set" ? ConnectorManifest.safeParse((body as { manifest?: unknown }).manifest) : null;
        o.local.query("DELETE FROM mcp_agents_read WHERE connector = ? AND server <> ?").run((body as { id: string }).id, (set?.success && serverOf(set.data)) || "");
      }
      if (rebuilt) this.forgetReads();
    });
  }

  /** Whose each key is, as GitHub said it, by connector and key version: kept FACTS_MS, said or not. */
  private readonly githubSaid = new Map<string, { at: number; value: unknown }>();

  /**
   * GitHub's answer to a fixed read of its own (never a tool of the manifest's), with the connector's key at its pinned
   * origin, null when it didn't say; each one asked is said in the ledger, by its size and digest (never its words). Asked afresh each time, but for whose the key
   * is (`keep`), which is kept FACTS_MS for this connector and this version of its key.
   */
  private async githubRead<T>(manifest: ConnectorManifest, path: string, read: (body: unknown) => T | null, keep = false, missing?: T, raw = false): Promise<T | null> {
    const secret = manifest.auth?.secret;
    const info = secret ? this.o.vault.info(secret) : null;
    if (manifest.origin !== GITHUB_API || !secret || !info) return null;
    const key = JSON.stringify([manifest.id, secret, info.hlc, path]);
    const kept = keep ? this.githubSaid.get(key) : undefined;
    if (kept && this.now() - kept.at < FACTS_MS) return kept.value as T | null;
    let value: T | null = null;
    try {
      // (A file is asked for as itself, GitHub's raw media type: its base64 in JSON would not come back whole.)
      const headers = { ...(manifest.headers ?? {}), ...(raw ? { accept: "application/vnd.github.raw+json" } : {}) };
      const result = await this.send(manifest, { kind: "http", method: "GET", url: `${GITHUB_API}${path}`, headers, class: "read", target: `GET ${path}` }, undefined);
      // (A file cut short isn't read: what it doesn't hold can't be told from what it does.)
      value = result.ok && !(raw && result.truncated) ? read(raw ? result.body : JSON.parse(result.body)) : result.status === 404 && missing !== undefined ? missing : null;
    } catch (error) {
      this.o.log(`${manifest.label}: GET ${path} wasn't said (${(error as Error).message})`);
    }
    if (keep) this.githubSaid.set(key, { at: this.now(), value });
    // (What it read goes in as its size and its digest, never its words: a private repository's workflows, a pull
    // request's files, aren't every agent's to read, and a line within the log's limits is always recorded. A4.)
    const said = value === null ? null : JSON.stringify(value);
    this.o.ledger({ class: "read", resource: `connector.${manifest.id}`, target: `GET ${path}`, verdict: "allow", reason: "what GitHub says of your key, a repository, a thread, a branch or a pull request, before your agent may answer its own call there", detail: said === null ? "not said: nothing there is its to approve" : `said ${utf8(said).length} bytes, sha256 ${sha256B64u(said)}` });
    return value;
  }

  /**
   * What GitHub says of a call that could be its own (GitHubFacts), asked of what the call needs and nothing more: whose
   * your key is (for who opened a thread, and whose a repository is), the repository the call names (whose it is, its
   * default branch), the issue or pull request its words go on, and where the branch it is judged on stands. `given`: the
   * repository is one you gave an agent, where only its threads and its branches are asked of.
   */
  private async githubFacts(manifest: ConnectorManifest, call: OwnCall, given: boolean): Promise<GitHubFacts> {
    const { owner, repo, number } = call.args;
    if (typeof owner !== "string" || typeof repo !== "string") return {};
    const at = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const onThread = call.native === undefined && typeof number === "number";
    // An issue it would make: where the repository's workflows run on issues, its words drive them (A3).
    const issue = call.native === undefined && `${call.method} ${call.path}` === "POST /repos/{owner}/{repo}/issues";
    const facts: GitHubFacts = {};
    if (!given || onThread) {
      const user = await this.githubRead(manifest, "/user", readUser, true);
      if (!user) return {};
      facts.user = user;
    }
    // Its default branch, for a shipment or a pull request into it (a template judged on a branch is one); and outside the
    // repositories you gave an agent, whether it is yours: nothing more is asked of one that isn't.
    const intoDefault = call.native === "github.ship" || call.native === "github.merge" || (call.native === undefined && judgedBranch(call, undefined) !== undefined);
    if (!given || intoDefault || onThread || issue) {
      const named = await this.githubRead(manifest, at, readRepo);
      if (!named) return facts;
      facts.repo = named;
      if (!given && !(named.private && !named.fork && named.ownerType === "User" && named.ownerId === facts.user!.id)) return facts;
    }
    if (onThread) {
      const thread = await this.githubRead(manifest, `${at}/issues/${number}`, readThread);
      if (thread) facts.thread = thread;
      // Whether its workflows run on a comment or a review: its words on a thread would drive them (unread: unknown).
      const events = await this.workflowEvents(manifest, at, facts.repo?.defaultBranch);
      if (events) facts.commentDriven = events.has("issue_comment") || events.has("pull_request_review") || events.has("pull_request_review_comment");
    }
    if (issue) {
      // Whether its workflows run on an issue: an issue's words would drive them (unread: unknown).
      const events = await this.workflowEvents(manifest, at, facts.repo?.defaultBranch);
      if (events) facts.issueDriven = events.has("issues");
    }
    const branch = judgedBranch(call, facts.repo?.defaultBranch);
    if (branch !== undefined) {
      const head = await this.githubRead(manifest, `${at}/git/ref/heads/${refPath(branch)}`, readHead(branch));
      if (head) facts.head = head;
    }
    // A merge: the pull request as GitHub says it is now, every commit and every file of it, and its checks on its head.
    if (call.native === "github.merge" && typeof number === "number") {
      const pull = await this.githubRead(manifest, `${at}/pulls/${number}`, readPull);
      if (!pull) return facts;
      facts.pull = pull;
      const commits = await this.everyPage(manifest, `${at}/pulls/${number}/commits`, (c: any) => (typeof c?.sha === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(c.sha) ? c.sha : null), PULL_COMMITS_MAX - 1);
      if (commits) facts.pullCommits = commits;
      if (pull.changedFiles <= PULL_FILES_MAX) {
        const files = await this.everyPage(manifest, `${at}/pulls/${number}/files`, (f: any) => (typeof f?.filename === "string" ? f.filename : null), pull.changedFiles);
        if (files && files.length === pull.changedFiles) facts.pullFiles = files;
      }
      facts.checksSettled = await this.checksSettled(manifest, at, facts.repo?.defaultBranch, pull.headSha);
    }
    return facts;
  }

  /** Every page of a list GitHub gives, read whole (an item it can't read, or more than `most`: null, not all said). */
  private async everyPage(manifest: ConnectorManifest, path: string, item: (entry: unknown) => string | null, most: number): Promise<string[] | null> {
    const all: string[] = [];
    for (let page = 1; page <= Math.floor(most / 100) + 1; page++) {
      const list = await this.githubRead(manifest, `${path}?per_page=100&page=${page}`, (b) => (Array.isArray(b) ? b.map(item) : null));
      if (!list || list.some((entry) => entry === null)) return null;
      all.push(...(list as string[]));
      if (all.length > most) return null;
      if (list.length < 100) return all;
    }
    return null;
  }

  /**
   * The events the repository's workflows run on, from its default branch's .github/workflows (none there: none),
   * kept as long as whose your key is; null when they can't be read.
   */
  private async workflowEvents(manifest: ConnectorManifest, at: string, ref: string | undefined): Promise<Set<string> | null> {
    if (!ref) return null;
    const listing = await this.githubRead(manifest, `${at}/contents/.github/workflows?ref=${encodeURIComponent(ref)}`, (b) => (Array.isArray(b) ? b.filter((f: any) => f?.type === "file" && /\.ya?ml$/i.test(String(f?.name))).map((f: any) => String(f.path)) : null), true, [] as string[]);
    if (!listing) return null;
    const events = new Set<string>();
    for (const file of listing) {
      const text = await this.githubRead(manifest, `${at}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, (b) => (typeof b === "string" ? b : null), true, undefined, true);
      if (text === null) return null;
      for (const match of text.matchAll(WORKFLOW_EVENTS)) events.add(match[1]!);
    }
    return events;
  }

  /**
   * Whether what the repository's workflows run on a pull request has finished green on this head: true when none runs
   * on one; false while one runs or hasn't begun, once one didn't pass, or when it can't be read (the review of
   * 27 November, N10: a clean read before a push's checks are in mustn't merge).
   */
  private async checksSettled(manifest: ConnectorManifest, at: string, ref: string | undefined, head: string): Promise<boolean> {
    const events = await this.workflowEvents(manifest, at, ref);
    if (!events) return false;
    if (!events.has("pull_request") && !events.has("pull_request_target")) return true;
    type Run = { event: string; status: string; conclusion: string | null };
    const runs = await this.githubRead<Run[]>(manifest, `${at}/actions/runs?head_sha=${head}&per_page=100`, (b: any) => (Array.isArray(b?.workflow_runs) ? b.workflow_runs.map((r: any) => ({ event: String(r?.event), status: String(r?.status), conclusion: r?.conclusion == null ? null : String(r.conclusion) })) : null));
    const onPull = (runs ?? []).filter((r) => r.event === "pull_request" || r.event === "pull_request_target");
    return onPull.length > 0 && onPull.every((r) => r.status === "completed" && (r.conclusion === "success" || r.conclusion === "neutral" || r.conclusion === "skipped"));
  }

  /** Whether a merge's checks are still under way on its head (mergeTask waits for them, up to its deadline). */
  async mergeChecksPending(connector: string, owner: string, repo: string, head: string): Promise<boolean> {
    const manifest = this.manifest(connector);
    const at = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const named = await this.githubRead(manifest, at, readRepo);
    const events = await this.workflowEvents(manifest, at, named?.defaultBranch);
    if (!events || (!events.has("pull_request") && !events.has("pull_request_target"))) return false;
    const runs = await this.githubRead<{ event: string; status: string }[]>(manifest, `${at}/actions/runs?head_sha=${head}&per_page=100`, (b: any) => (Array.isArray(b?.workflow_runs) ? b.workflow_runs.map((r: any) => ({ event: String(r?.event), status: String(r?.status) })) : null));
    const onPull = (runs ?? []).filter((r) => r.event === "pull_request" || r.event === "pull_request_target");
    return onPull.length === 0 || onPull.some((r) => r.status !== "completed");
  }

  /**
   * The commit your agent last pushed onto a branch: the latest of its done shipments and fixes there, as each one's
   * receipt says it, whole. Undefined: it never pushed there, so the branch isn't one it shipped.
   */
  private lastPushed(owner: string, repo: string, branch: string): string | undefined {
    const pushes = new Map<string, boolean>();
    const pushesWith = (connector: string, tool: string) => {
      const key = `${connector}\u0000${tool}`;
      if (!pushes.has(key)) {
        const definition = installedConnector(this.o.store, connector)?.tools[tool];
        pushes.set(key, !!definition && !isMcpTool(definition) && (definition.native === "github.ship" || definition.native === "github.ship.update"));
      }
      return pushes.get(key)!;
    };
    let last: { hlc: string; sha: string } | undefined;
    for (const entry of this.o.store.lwwPrefix<{ id: string; connector: string; tool: string; args: Record<string, unknown> }>("action:")) {
      const asked = entry.value;
      if (asked?.args?.branch !== branch || String(asked.args.owner).toLowerCase() !== owner.toLowerCase() || String(asked.args.repo).toLowerCase() !== repo.toLowerCase()) continue;
      if (!pushesWith(asked.connector, asked.tool)) continue;
      const done = this.o.store.lww<{ ok: boolean; receipt: string }>(`action-done:${asked.id}`);
      const sha = done?.value?.ok ? PUSHED_COMMIT.exec(String(done.value.receipt))?.[1] : undefined;
      if (sha && (!last || done!.hlc > last.hlc)) last = { hlc: done!.hlc, sha };
    }
    return last?.sha;
  }

  /**
   * Whether an agent's call is its own to approve, and why (ownApproval), judged before it is filed: nothing awaits
   * between filing it and its own yes, so your answer never meets it half made. What a push changes and is built on is
   * read from its kept shipment, and the commit it last pushed onto a branch from the log; GitHub is asked only of a call
   * that could be its own were GitHub to say so, and only what that call needs.
   */
  private async ownAnswer(manifest: ConnectorManifest, name: string, cls: ConnectorRequest["class"], args: Record<string, ArgValue>, caller: Extract<Caller, { kind: "agent" }>): Promise<{ why: string; call: OwnCall; facts: GitHubFacts } | null> {
    const tool = Object.hasOwn(manifest.tools, name) ? manifest.tools[name] : undefined;
    if (!tool || isMcpTool(tool) || !isHis(caller.by) || caller.yours || inOutsideWords(caller)) return null;
    const pushes = tool.native === "github.ship" || tool.native === "github.ship.update";
    const shipment = pushes && typeof args.artifact === "string" ? (this.o.shipment?.(args.artifact) ?? null) : null;
    // A merge lands every push this node sent onto the pull request's branch: their files, from their kept shipments.
    const merged = tool.native === "github.merge" ? this.pulledFiles(args.owner, args.repo, args.number) : undefined;
    const call: OwnCall = { class: cls, origin: manifest.origin, ...(tool.native ? { native: tool.native } : {}), method: tool.method, path: tool.path, args, by: caller.by, ...(shipment ? { changes: shipment.files, base: shipment.base } : merged ? { changes: merged } : {}) };
    // A fix's own branch, a pull request's head: what it last pushed there.
    const onto = tool.native === "github.ship" ? undefined : judgedBranch(call, undefined);
    if (onto !== undefined && typeof args.owner === "string" && typeof args.repo === "string") {
      const pushed = this.lastPushed(args.owner, args.repo, onto);
      if (pushed) call.pushed = pushed;
    }
    // A fix is its own only as ci-back gives it: a verified fix task's kept work, for this repository and branch.
    if (tool.native === "github.ship.update" && typeof args.artifact === "string") {
      const fix = this.o.proven?.(args.artifact)?.fix;
      call.proven = !!fix && fix.owner.toLowerCase() === String(args.owner).toLowerCase() && fix.repo.toLowerCase() === String(args.repo).toLowerCase() && fix.branch === args.branch;
    }
    // A merge: what it lands, as this node pushed it.
    if (tool.native === "github.merge") {
      const landed = this.landed(args.owner, args.repo, args.number);
      if (landed) call.landed = landed;
    }
    const repositories = this.o.repositories?.() ?? [];
    // Its own with nothing of GitHub said (an issue in a repository you gave an agent), or not its own whatever it says.
    const now = ownApproval(call, repositories);
    if (now) return { why: now, call, facts: {} };
    if (ownApproval(call, repositories, supposedFacts(call)) === null) return null;
    const facts = await this.githubFacts(manifest, call, givenRepository(call, repositories));
    const why = ownApproval(call, repositories, facts);
    return why ? { why, call, facts } : null;
  }

  /**
   * What a merge of a pull request this node shipped would land, as it pushed it: the branch, and every push onto it,
   * oldest first, by commit. Undefined unless every push there (any node's) is this node's and proven work: its ship of a
   * verified task's kept work, and each fix a verified fix task's for this branch (the review of 27 November, N1).
   */
  private landed(owner: unknown, repo: unknown, number: unknown): { branch: string; commits: string[] } | undefined {
    if (typeof owner !== "string" || typeof repo !== "string" || typeof number !== "number") return undefined;
    const there = (a: ActionView) => String(a.args.owner).toLowerCase() === owner.toLowerCase() && String(a.args.repo).toLowerCase() === repo.toLowerCase();
    const done = this.actions(10_000).filter((a) => a.state === "done" && (a.tool === "ship" || a.tool === "ship.update") && there(a));
    const ship = done.find((a) => a.tool === "ship" && a.node === this.o.identity.id && new RegExp(`^(\\d{3} )?pull request #${number}:`).test(a.receipt ?? ""));
    if (!ship || typeof ship.args.branch !== "string") return undefined;
    const branch = ship.args.branch;
    const doneAt = (id: string) => this.o.store.lww(`action-done:${id}`)?.hlc ?? "";
    const pushes = done.filter((a) => a.args.branch === branch).sort((a, b) => (doneAt(a.id) < doneAt(b.id) ? -1 : 1));
    const commits: string[] = [];
    for (const push of pushes) {
      if (push.node !== this.o.identity.id || typeof push.args.artifact !== "string") return undefined;
      const work = this.o.proven?.(push.args.artifact);
      if (!work) return undefined;
      if (push.tool === "ship" ? push.id !== ship.id || work.fix : !work.fix || work.fix.owner.toLowerCase() !== owner.toLowerCase() || work.fix.repo.toLowerCase() !== repo.toLowerCase() || work.fix.branch !== branch) return undefined;
      const commit = PUSHED_COMMIT.exec(push.receipt ?? "")?.[1];
      if (!commit) return undefined;
      commits.push(commit);
    }
    return { branch, commits };
  }

  /**
   * What a pull request this node shipped changes, as a merge of it would land it: the files of each push it sent there
   * (its ship, and every fix since onto its branch), from their kept shipments. Undefined when this node shipped no such
   * pull request, or a push's files can't be read: then such a merge is yours.
   */
  private pulledFiles(owner: unknown, repo: unknown, number: unknown): readonly string[] | undefined {
    if (typeof owner !== "string" || typeof repo !== "string" || typeof number !== "number") return undefined;
    const there = (a: ActionView) => String(a.args.owner).toLowerCase() === owner.toLowerCase() && String(a.args.repo).toLowerCase() === repo.toLowerCase();
    const pushed = this.actions(10_000).filter((a) => a.state === "done" && a.node === this.o.identity.id && (a.tool === "ship" || a.tool === "ship.update") && there(a));
    // (A receipt opens with the status GitHub answered: "201 pull request #7: …".)
    const ship = pushed.find((a) => a.tool === "ship" && new RegExp(`^(\\d{3} )?pull request #${number}:`).test(a.receipt ?? ""));
    if (!ship) return undefined;
    const files = new Set<string>();
    for (const push of pushed.filter((a) => a.args.branch === ship.args.branch)) {
      const kept = typeof push.args.artifact === "string" ? this.o.shipment?.(push.args.artifact) : null;
      if (!kept) return undefined;
      for (const file of kept.files) files.add(file);
    }
    return [...files];
  }

  private manifest(id: string): ConnectorManifest {
    const manifest = installedConnector(this.o.store, id);
    if (!manifest) throw new ConnectorCallError(404, `no connector "${id}" is installed (invincible connector add ${id})`);
    return manifest;
  }

  /** An MCP server shipped as a package is no connected app's, nor any words' that aren't yours, whatever its tools' classes: neither called nor read. */
  private notTheirs(manifest: ConnectorManifest, caller: Caller): void {
    if (manifest.package && inOutsideWords(caller)) throw new ConnectorCallError(403, caller.kind !== "agent" || caller.through === undefined ? APP_NOT_PACKAGES : `The words came through ${caller.through}: the MCP servers you run from packages are never theirs to use.`);
  }

  /** Whether a connector's answers are your private data (PRIVATE_CONNECTORS, or its manifest says so), installed or not. */
  isPrivate(id: string): boolean {
    // (Installed now or ever, as the log says: one removed keeps its waiting calls' words yours. The re-review's B4.)
    return connectorIsPrivate(this.o.store, id);
  }

  /**
   * Whether a call's words are yours alone: a private connector's, or any call a run of a private loop makes (one that
   * your private data wakes or feeds: private-data.ts), whichever connector it goes to. `by`: who asked.
   */
  private secretCall(connector: string, by: string | undefined): boolean {
    return this.isPrivate(connector) || (by !== undefined && callerOfLoops(by, privateLoops(this.o.store)));
  }

  /** What a call's line in the ledger names it by: its request, or a private call's tool alone (no path, no word of its arguments). */
  private said(connector: string, tool: string, target: string, by: string | undefined): string {
    return this.secretCall(connector, by) ? `${connector}.${tool}` : target;
  }

  /**
   * Every ship of a task's work passes the node's gate first, whichever way it comes (your tap, your agent's team_ship, an
   * agent's own call): refused as the node refuses a second one (it went already, or one waits for your word or is being
   * sent), and while another ship of the same task is being filed here, its own approval reading GitHub before it is (the
   * lead's word, 29 November 2026). Unset (no team): none.
   */
  gateShips(gate: ShipGate): () => void {
    this.shipGate = gate;
    return () => {
      if (this.shipGate === gate) this.shipGate = null;
    };
  }

  /**
   * Whose words a piece of work that a call ships, pushes or merges was asked in, where they aren't yours: the call is made in
   * them whoever makes it (its agent by its own connector_call, the primary, another agent), but on your word. Unset: none's.
   */
  wordsOfWork(of: (native: string, args: Record<string, unknown>) => string | undefined): () => void {
    this.workWords = of;
    return () => {
      if (this.workWords === of) this.workWords = null;
    };
  }
  private workWords: ((native: string, args: Record<string, unknown>) => string | undefined) | null = null;
  private inItsWords(manifest: ConnectorManifest, input: { tool: string; args?: Record<string, ArgValue> }, caller: Caller): Caller {
    if (caller.kind !== "agent" || caller.yours || caller.through !== undefined) return caller;
    const tool = Object.hasOwn(manifest.tools, input.tool) ? manifest.tools[input.tool] : undefined;
    const through = tool && !isMcpTool(tool) && tool.native ? this.workWords?.(tool.native, input.args ?? {}) : undefined;
    return through === undefined ? caller : { ...caller, through };
  }

  /** A call of a connector's tool (callNow); a ship of a task's work through the node's gate first (gateShips). */
  async call(input: { connector: string; tool: string; args?: Record<string, ArgValue>; why?: string }, caller: Caller): Promise<CallOutcome> {
    // (Read and held before anything awaits: a second ship of the task, in that time, finds this one.)
    const gate = input.tool === "ship" ? (this.shipGate?.(input.args ?? {}) ?? null) : null;
    if (!gate) return this.callNow(input, caller);
    if (gate.refused) throw new ConnectorCallError(409, gate.refused);
    if (this.filing.has(gate.task)) throw new ConnectorCallError(409, "a ship of it is being sent already");
    this.filing.add(gate.task);
    try {
      return await this.callNow(input, caller);
    } finally {
      this.filing.delete(gate.task);
    }
  }

  /**
   * The ask this call would file, where it is still waiting for you: the same agent's, of the same tool as it is now, with the
   * same arguments, in the same words. Nothing it says besides (why) is a part of it. Whose words an ask came in, and its
   * tool as it was, are kept here alone: after a restart the next one is filed.
   */
  private readonly asked = new Map<string, { through: string | undefined; digest: string | null }>();
  private stillWaits(manifest: ConnectorManifest, tool: string, args: Record<string, ArgValue>, caller: Caller & { kind: "agent" }, digest: string | null): ActionView | undefined {
    if (this.asked.size === 0) return undefined;
    const waiting = this.actions(10_000).filter((one) => one.state === "waiting");
    for (const id of this.asked.keys()) if (!waiting.some((one) => one.id === id)) this.asked.delete(id);
    return waiting.find((one) => {
      const kept = this.asked.get(one.id);
      return kept !== undefined && kept.digest === digest && kept.through === caller.through && one.by === caller.by && one.connector === manifest.id && one.tool === tool && Bun.deepEquals(one.args, args, true);
    });
  }

  private async callNow(input: { connector: string; tool: string; args?: Record<string, ArgValue>; why?: string }, asked: Caller): Promise<CallOutcome> {
    const manifest = this.manifest(input.connector);
    const caller = this.inItsWords(manifest, input, asked);
    // One that's the primary's alone (mail): it, you, your loops and runs, and the agents you allowed; any other asks first.
    if (caller.kind === "agent" && !mayCall(manifest.access, caller.by)) {
      throw new ConnectorCallError(403, `${manifest.label} is your agent's alone: ask the owner to let you use it (connector_request), and use it once they do`);
    }
    this.notTheirs(manifest, caller);
    const args = ConnectorArgs.parse(input.args ?? {});
    // Arguments leave this machine (and approvals replicate in plaintext): no keys in them, however deep. The service's
    // own ids aren't keys (a Drive file's, an Outlook message's), where the catalog says what they look like.
    const ids = publicIds(manifest);
    if (argStrings(args).some((text) => findSecrets(text, ids ? { isPublic: ids } : {}).length)) {
      throw new ConnectorCallError(422, "an argument looks like a credential; connectors take keys from the vault, never from arguments");
    }
    let request: ConnectorRequest;
    try {
      request = buildCall(manifest, input.tool, args);
    } catch (error) {
      throw new ConnectorCallError(400, (error as Error).message);
    }
    const resource = `connector.${manifest.id}`;
    const run = caller.kind === "agent" ? caller.run : undefined;
    const by = caller.kind === "agent" ? caller.by : undefined;
    const decision = decide({ class: request.class, resource, target: request.target, ...(run ? { run } : {}) });
    if (decision.verdict === "deny") throw new ConnectorCallError(403, decision.reason);

    // A call in words that aren't yours waits for you unless it only reads: what your policy lets an agent create or change, it asks.
    const theirs = inOutsideWords(caller);
    const asks = decision.verdict === "ask" || (theirs && request.class !== "read");
    if (asks && caller.kind === "agent") {
      const id = `a_${randomId(16)}`;
      const expires = this.now() + ACTION_TTL_MS;
      const digest = toolDigest(manifest, input.tool);
      // Whether it is its own, judged before it is filed (ownAnswer); and whether an order of yours covers it, as your
      // orders stand once that is known. From here to its answer nothing awaits.
      const judged = await this.ownAnswer(manifest, input.tool, request.class, args, caller);
      const app = appOfCaller(caller.by) !== null;
      const covering = caller.through === undefined ? this.covering(manifest, { tool: input.tool, class: request.class, args, by: caller.by, digest }) : undefined;
      // (Where one like it may have gone through, neither answers it, for a day: an order, or its own approval, answered the
      // first, and knows nothing of what became of it.)
      const before = this.lostBefore(manifest, input.tool, request, !!judged || !!covering);
      const own = before ? null : judged;
      const order = before ? undefined : covering;
      const still = own || order || before ? undefined : this.stillWaits(manifest, input.tool, args, caller, digest);
      if (still) {
        this.o.ledger({ class: request.class, resource, target: this.said(manifest.id, input.tool, request.target, by), verdict: "ask", reason: decision.reason, run, detail: `action ${still.id}, asked again by ${caller.by}` });
        return { status: "asked", action: still.id, class: request.class, target: request.target, expires: still.expires, same: true };
      }
      // (Kept in an agent's, where apps from before its view's `before` read it; an app's is its own words alone.)
      const why = [app ? "" : (before?.said ?? ""), caller.through === undefined ? "" : cameThrough(caller.through), input.why ? redact(input.why) : ""].filter(Boolean).join(" ").slice(0, 500);
      if (manifest.package) this.o.local.query("INSERT INTO action_packages (id, digest) VALUES (?, ?)").run(id, digest);
      this.o.store.emit(this.o.identity, "action.requested", {
        id,
        connector: manifest.id,
        tool: input.tool,
        args,
        class: request.class,
        target: request.target,
        by: caller.by,
        ...(why ? { why } : {}),
        expires,
      });
      if (order) {
        try {
          this.o.store.emit(this.o.identity, "order.applied", { order: order.id, action: id });
        } catch (error) {
          this.o.log(`order ${order.id} not applied to ${id}: ${(error as Error).message}`);
        }
        const filed = this.actions(10_000).find((a) => a.id === id);
        if (filed?.state === "approved") {
          const sent = await this.sendApproved(filed, `under your standing order "${order.label}"`);
          if (!sent.result) throw this.notDone(sent, this.secretCall(manifest.id, by));
          // (Answered by your order or by your agent's own approval, a private connector's answer is still yours: the
          // chat's gate and a loop's record hold it as they hold any of its answers. The re-review's B3.)
          return { status: "done", class: request.class, target: request.target, result: sent.result, order: { id: order.id, label: order.label }, action: id, ...(this.secretCall(manifest.id, by) ? { private: true as const } : {}) };
        }
      }
      if (own) {
        this.o.store.emit(this.o.identity, "action.decided", { id, verdict: "approved", note: `Your agent approved it itself: ${own.why}`.slice(0, 500) }, { trust: "agent" });
        const filed = this.actions(10_000).find((a) => a.id === id);
        if (filed?.state === "approved") {
          const sent = await this.sendApproved(filed, `on your agent's own approval: ${own.why}`, { own: true, facts: own.facts, call: own.call });
          if (!sent.result) throw this.notDone(sent, this.secretCall(manifest.id, by));
          return { status: "done", class: request.class, target: request.target, result: sent.result, own: own.why, ...(own.facts.pullCommits ? { commits: [...own.facts.pullCommits] } : {}), action: id, ...(this.secretCall(manifest.id, by) ? { private: true as const } : {}) };
        }
      }
      this.asked.set(id, { through: caller.through, digest });
      this.o.ledger({ class: request.class, resource, target: this.said(manifest.id, input.tool, request.target, by), verdict: "ask", reason: decision.reason, run, detail: `action ${id}, asked by ${caller.by}` });
      // (In words that aren't yours nothing is told of the call before it, which may be anyone's: it waits for you whatever came before.)
      return { status: "asked", action: id, class: request.class, target: request.target, expires, ...(before && !theirs ? { before } : {}) };
    }

    const approved = decision.verdict === "ask"; // the owner asked: that is the approval
    // What a private connector answered stays in the answer that read it: its line says only how it went, and its size.
    const secret = this.secretCall(manifest.id, by);
    // (The one send a turn's stop may reach: an approved one, or one under an order, is sent once and left to finish.)
    const result = await this.send(manifest, request, by, undefined, currentToolCall(), theirs).catch((error: unknown) => {
      if (error instanceof ConnectorCallError && error.lost) {
        this.o.ledger({
          class: request.class,
          resource,
          target: this.said(manifest.id, input.tool, request.target, by),
          verdict: approved ? "approved" : "allow",
          reason: `${approved ? "you asked for it" : decision.reason}; what came of it is unknown`,
          run,
          detail: `${caller.kind === "owner" ? "by you" : `by ${caller.by}`} · ${error.lost.why}`,
        });
        if (error.lost.said && !secret) throw new ConnectorCallError(error.status, `${error.message} ${error.lost.said}`.slice(0, 2000), error.lost);
      }
      throw error;
    });
    this.o.ledger({
      class: request.class,
      resource,
      target: this.said(manifest.id, input.tool, request.target, by),
      verdict: approved ? "approved" : "allow",
      reason: approved ? "you asked for it" : decision.reason,
      run,
      detail: `${caller.kind === "owner" ? "by you" : `by ${caller.by}`} · ${secret ? sized(result) : excerpt(result, 300)}`.slice(0, 2000),
    });
    return { status: "done", class: request.class, target: request.target, result, ...(secret ? { private: true as const } : {}) };
  }

  /**
   * One tool's whole definition, before a call: an MCP server's read from it now (its full description and its nested
   * argument schema, which connectors lists only in short) and held to the pin it was installed with; a template's as
   * installed. Only the connector and the tool go to the server, and the request is a line in the ledger.
   */
  async describe(input: { connector: string; tool: string }, caller: Caller): Promise<ConnectorToolDefinition> {
    const manifest = this.manifest(input.connector);
    if (caller.kind === "agent" && !mayCall(manifest.access, caller.by)) {
      throw new ConnectorCallError(403, `${manifest.label} is your agent's alone: ask the owner to let you use it (connector_request), and use it once they do`);
    }
    this.notTheirs(manifest, caller);
    const tool = Object.hasOwn(manifest.tools, input.tool) ? manifest.tools[input.tool]! : null;
    if (!tool) throw new ConnectorCallError(404, `${manifest.id} has no tool "${input.tool}" (it has: ${Object.keys(manifest.tools).join(", ") || "none yet"})`);
    const held = isMcpTool(tool) ? tool.class : heldClass(manifest, tool);
    const view = { connector: manifest.id, tool: input.tool, class: held, asks: held === "outward" || held === "delete" };
    if (!isMcpTool(tool)) {
      const properties = Object.fromEntries(Object.entries(tool.params ?? {}).map(([name, p]) => [name, { type: p.type, ...(p.description ? { description: p.description } : {}), ...(p.enum ? { enum: p.enum } : {}), ...(p.pattern ? { pattern: p.pattern } : {}) }]));
      const required = Object.entries(tool.params ?? {}).filter(([name, p]) => p.required || tool.path.includes(`{${name}}`)).map(([name]) => name);
      return { ...view, description: tool.description, input: { type: "object", properties, ...(required.length ? { required } : {}) }, changed: false };
    }
    let live: Awaited<ReturnType<typeof describeMcpTool>>;
    try {
      // (A package's: what its server defines now, held to all you reviewed: a definition you haven't is read to nobody.)
      const held = manifest.package ? await this.packages(manifest, (packages) => packages.describe(manifest, input.tool)) : null;
      live = held ? { ...held, schema: tool.schema } : await describeMcpTool({ vault: this.o.vault, ...(this.o.fetch ? { fetch: this.o.fetch } : {}), oauth: { save: this.keepRotated } }, manifest, tool.remote);
    } catch (error) {
      if (error instanceof ConnectorCallError) throw error;
      if (error instanceof ConnectorError) throw new ConnectorCallError(424, error.message);
      throw new ConnectorCallError(502, `${manifest.label} unreachable: ${redact(String((error as Error).message ?? error))}`);
    }
    if (!live) throw new ConnectorCallError(404, `${manifest.label} no longer has ${tool.remote}: invincible connector refresh ${manifest.id} lists what it has now`);
    this.o.ledger({ class: "read", resource: `connector.${manifest.id}`, target: `tools/list ${tool.remote}`.slice(0, 256), verdict: "allow", reason: "a tool's whole definition, before a call", detail: caller.kind === "owner" ? "by you" : `by ${caller.by}` });
    const text = live.description.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim();
    const schema = JSON.stringify(live.inputSchema ?? {});
    return {
      ...view,
      description: text.length > 8000 ? `${text.slice(0, 7999)}…` : text,
      input: schema.length > 24_000 ? { note: `its schema is ${schema.length} characters; the first 24,000 follow`, schema: schema.slice(0, 24_000) } : (live.inputSchema ?? {}),
      changed: live.schema !== tool.schema,
    };
  }

  /** A call whose outcome nobody knows, as its caller is told it. */
  private lostCall(manifest: ConnectorManifest, lost: LostOutcome): ConnectorCallError {
    return new ConnectorCallError(502, `${manifest.label}: ${lost.why}, so it may have gone through. Look before you send it again.`, lost);
  }

  /** An approved send that wasn't done, as whoever asked for it is told: not sent, or nobody knows (it isn't theirs to send again). */
  private notDone(sent: { status?: number; receipt: string; lost?: LostOutcome }, secret: boolean): ConnectorCallError {
    if (!sent.lost) return new ConnectorCallError(sent.status ?? 502, sent.receipt);
    return new ConnectorCallError(sent.status ?? 502, `${OUTCOME_UNKNOWN}${sent.lost.why}. Don't send it again: it may have gone through, and your owner is told.${sent.lost.said && !secret ? ` ${sent.lost.said}` : ""}`.slice(0, 2000), sent.lost);
  }

  /**
   * What a call is told before it is asked of you, where one like it may have gone through within a day, or is being sent:
   * the same one (as it is built, not as it is written), whatever you answered a repeat of it (a no says nothing of what
   * became of it, and a yes is that one sending's); or, where something of yours would have answered this one unseen, any of
   * its tool's, until your yes to the same call said what to do about it. Null: none. From the log, so whichever node sent
   * it; what is being sent, from this node's own outbox. Nothing anyone wrote of why they ask says which call it repeats.
   */
  private lostBefore(manifest: ConnectorManifest, tool: string, request: ConnectorRequest, unseen: boolean, all = this.actions(10_000)): { said: string; same: boolean } | null {
    const built = cameOf(request);
    const here = all.filter((action) => action.connector === manifest.id && action.tool === tool);
    const going = here.find((action) => this.beingSent(action) && this.built(manifest, action, sentAs) === sentAs(request));
    if (going) return { said: sameCallSending(going.id), same: true };
    const lost = here.flatMap((action) => {
      const hlc = action.outcome === "unknown" ? this.o.store.lww(`action-done:${action.id}`)?.hlc : undefined;
      const at = hlc ? decodeHlc(hlc).ms : 0;
      return hlc && this.now() - at < UNKNOWN_ASKS_MS ? [{ id: action.id, at, hlc, built: this.built(manifest, action, cameOf) }] : [];
    });
    const same = lost.find((one) => one.built === built);
    if (same) return { said: sameCallLost(sentAt(same.at), same.id), same: true };
    const yours = (one: (typeof lost)[number]) => here.some((a) => a.requestedAt > one.hlc && YES.has(a.state) && !a.order && !a.self && one.built !== null && this.built(manifest, a, cameOf) === one.built);
    const any = unseen ? lost.find((one) => !yours(one)) : undefined;
    return any ? { said: toolCallLost(sentAt(any.at), any.id), same: false } : null;
  }

  /**
   * Actions as you read them: each that waits with what is said over it where one like it may have gone through
   * (ActionView.before), from the log as it is now. Where an order of yours would answer it now, any call of its tool's
   * counts, as it did as it was asked. (What your agent's own approval would have answered is judged only as it is asked,
   * with GitHub's word: its ask says it in its `why`.)
   */
  befores(actions: ActionView[]): ActionView[] {
    const all = this.actions(10_000);
    if (!all.some((action) => action.outcome === "unknown" || action.state === "approved")) return actions;
    return actions.map((action) => {
      const manifest = action.state === "waiting" ? installedConnector(this.o.store, action.connector) : null;
      if (!manifest) return action;
      try {
        const args = ConnectorArgs.parse(action.args);
        const request = buildCall(manifest, action.tool, args);
        const unseen = this.covering(manifest, { tool: action.tool, class: request.class, args, by: action.by, digest: toolDigest(manifest, action.tool) }) !== undefined;
        const before = this.lostBefore(manifest, action.tool, request, unseen, all);
        return before ? { ...action, before: before.said } : action;
      } catch {
        // (Its tool no longer makes it: it isn't sent, whatever is said of it.)
        return action;
      }
    });
  }

  /** Whether an approved action is being sent, as its outbox says: now, or as this node stopped in the middle of it. */
  private beingSent(action: ActionView): boolean {
    return action.state === "approved" && !!this.o.local.query("SELECT 1 FROM outbox WHERE id = ? AND state = 'sending'").get(action.id);
  }

  /** An action's call as it is built now, as `said` says it; null where its tool no longer makes it. */
  private built(manifest: ConnectorManifest, action: ActionView, said: (request: ConnectorRequest) => string): string | null {
    try {
      return said(buildCall(manifest, action.tool, ConnectorArgs.parse(action.args)));
    } catch {
      return null;
    }
  }

  /**
   * In Needs you: an approved send that may have gone through, as every client shows a notice. It names the service and the
   * tool, when, and how its answer was lost: never a word of what was sent, since agents read notices too.
   */
  private mayHaveGone(action: ActionView, why: string): void {
    // (A connected app's is named as the app's: never taken for your agent's.)
    const grant = appOfCaller(action.by);
    const asked = grant === null ? (saysCameThrough(action.why) ? "asked in words that came through a device others speak through, or an agent you connected" : "") : `asked by ${connectedApp(this.appNamed(grant) ?? "an app")}`;
    const label = installedConnector(this.o.store, action.connector)?.label ?? action.connector;
    const under = action.order ? "under your standing order" : action.self ? "on your agent's own approval" : "after your approval";
    try {
      this.o.store.emit(this.o.identity, "notice.raised", {
        key: `action-unknown:${action.id}`,
        severity: "warn",
        title: `It may have gone through: ${label} ${action.tool}${asked && `, ${asked}`}`.slice(0, 200),
        body: `${asked && `It was ${asked}. `}It left for ${label} ${under}, ${sentAt(this.now())}, and ${why}, so nobody knows what came of it. Look in ${label} before you send it again: nothing is sent again by itself, and a repeat asks you for a day (action ${action.id}).`,
        source: "outbox",
        at: this.now(),
      });
    } catch (error) {
      this.o.log(`action ${action.id}: that it may have gone through couldn't be said: ${(error as Error).message}`);
    }
  }

  /** One that signs in keeps a rotated sign-in sealed and pinned as before. */
  private readonly keepRotated = (name: string, value: string): void => {
    const info = this.o.vault.info(name);
    this.o.vault.set(name, value, { ...(info?.origin ? { origin: info.origin } : {}), ...(info?.provider ? { provider: info.provider } : {}), ...(info?.label ? { label: info.label } : {}) });
  };

  /** What a package's server is asked through (mcp-packages.ts), or why there is nothing. */
  private async packages<T>(manifest: ConnectorManifest, ask: (packages: NonNullable<ConnectorServiceOptions["packages"]>) => Promise<T>): Promise<T> {
    if (!this.o.packages) throw new ConnectorCallError(424, `${manifest.label} runs from a package in a sandbox of its own, and this node runs none`);
    try {
      return await ask(this.o.packages);
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number") throw new ConnectorCallError(status, (error as Error).message);
      throw error;
    }
  }

  /**
   * A request sent, and the service's answer. One that changes something and whose answer was lost throws as that (`lost`):
   * an HTTP request's or an MCP call's own, or that of a native's step that changes something, whatever the native makes of
   * it; or a native that stopped after one of its steps had. `by`: who called, where an agent did: a connected app's call
   * asks you nothing in the middle of it.
   */
  private async send(manifest: ConnectorManifest, request: ConnectorRequest, by: string | undefined, context?: NativeContext, here?: ToolCallScope, theirs = by !== undefined && appOfCaller(by) !== null): Promise<ConnectorResult> {
    const steps: { done: boolean; lost: LostOutcome | null } = { done: false, lost: null };
    const answered = (result: ConnectorResult, at: string): ConnectorResult => {
      if (result.unknown) throw this.lostCall(manifest, { why: result.unknown, at, ...(result.mcp ? {} : { status: result.status }), ...(result.body.trim() ? { said: `It said: ${excerpt(result, 400)}` } : {}) });
      return result;
    };
    try {
      const ctx = { vault: this.o.vault, ...(this.o.fetch ? { fetch: this.o.fetch } : {}), oauth: { save: this.keepRotated, ...(this.o.oauthEndpoints ? { endpoints: this.o.oauthEndpoints } : {}) } };
      if (request.kind === "native") {
        const native = this.o.natives?.[request.native];
        if (!native) throw new ConnectorCallError(501, `${request.native} isn't available on this node`);
        // Whatever a native asks to send goes to the connector's own origin, or nowhere: its key is pinned there.
        const own = new URL(manifest.origin).origin;
        const result = await native(
          manifest,
          request.args,
          async (step, how) => {
            if (new URL(step.url).origin !== own) throw new ConnectorError(`refusing a request off ${manifest.label}'s origin`);
            const counts = step.class !== "read" && !how?.unreferenced;
            try {
              const said = await sendConnectorRequest(ctx, manifest, step);
              if (counts && said.unknown) steps.lost = { why: said.unknown, at: step.target, status: said.status };
              else if (counts && said.ok) steps.done = true;
              return said;
            } catch (error) {
              if (!(error instanceof OutcomeUnknown)) throw error;
              if (!counts) throw new Error(error.message);
              steps.lost = { why: error.message, at: step.target };
              throw error;
            }
          },
          context,
        );
        if (steps.lost && !result.ok) throw this.lostCall(manifest, { ...steps.lost, said: `What it made of it: ${result.body}` });
        return result;
      }
      // An MCP server may ask you a question mid-call: it waits in your Inbox (questions.ts), answered by you alone.
      const ask = this.o.ask;
      if (request.kind === "mcp") {
        // A call of a turn's own (tool-calls.ts): how it's going goes into that turn, and you may stop it there.
        const stop = here?.stop();
        here?.progress({ done: null, total: null, message: null });
        // A package's server is reached over its sandbox's stdio (started on demand, held to the pin of the tool called).
        // (Stopped by you as it starts, which may take minutes: nothing is sent, and it goes on starting for the next call.)
        const up = manifest.package ? this.packages(manifest, (packages) => packages.transport(manifest, request.remote)) : undefined;
        const over = up && (await unlessStopped(up, stop));
        if (stop?.aborted && up) return { ok: false, status: 200, contentType: "text/plain", body: `Stopped by you before ${manifest.label} answered.`, truncated: false, durationMs: 0, mcp: true };
        // In a call in words that aren't yours a question never reaches you: nothing there shows whose call asks, so it is
        // declined at once, and the caller is told that it was.
        let declined = false;
        const elicit: Parameters<typeof callMcpTool>[0]["elicit"] = theirs ? async () => ((declined = true), { action: "decline" }) : ask ? (params, signal) => ask({ id: manifest.id, label: manifest.label, origin: manifest.origin }, params, signal) : undefined;
        const said = await callMcpTool({ ...ctx, ...(over ?? {}), ...(elicit ? { elicit } : {}), ...(here && stop ? { signal: stop, progress: here.progress } : {}), ...(request.class === "read" && theirs ? { maxWaitMs: this.o.appReadMs ?? APP_READ_MS } : {}) }, manifest, request);
        // (A package's text answer that is JSON nested past the bound, whole or over its parts, is withheld: whatever shows it would
        // indent it. What came of the call is what its server said, its words withheld or not.)
        const result = answered(manifest.package && deepJson(said.body) ? { ...said, body: `(its answer is JSON nested deeper than ${OUTSIDE_JSON_DEPTH} levels: withheld)` } : said, request.target);
        return declined ? { ...result, body: `${result.body}\n\n${APP_NOT_ASKED}`.trim() } : result;
      }
      return answered(await sendConnectorRequest(ctx, manifest, request), request.target);
    } catch (error) {
      if (error instanceof ConnectorCallError) throw error;
      // A server you signed in to wants more than you allowed it: asked of you in Needs you, never widened by itself.
      if (error instanceof McpScopeError && manifest.auth?.scheme === "oauth") this.askForMore(manifest, error.scopes);
      // (A native's step that was lost, or one that had changed something before the native stopped: part of it was done.)
      if (steps.lost) throw this.lostCall(manifest, steps.lost);
      if (steps.done) throw this.lostCall(manifest, { why: "it stopped after part of it was done", at: request.target });
      if (error instanceof OutcomeUnknown) throw this.lostCall(manifest, { why: error.message, at: request.target });
      if (error instanceof ConnectorError) {
        // Missing key: ask for it once, in the vault, never in chat.
        if (manifest.auth && keyState(this.o.vault, manifest) === "missing" && !this.o.vault.requests().some((r) => r.name === manifest.auth!.secret)) {
          try {
            this.o.vault.request(manifest.auth.secret, `The ${manifest.label} connector needs its key (for ${manifest.origin}).`, manifest.id);
          } catch {
            /* a request is a courtesy, not a requirement */
          }
        }
        throw new ConnectorCallError(424, error.message);
      }
      const message = (error as Error).name === "TimeoutError" ? "timed out" : redact(String((error as Error).message ?? error));
      throw new ConnectorCallError(502, `${manifest.label} unreachable: ${message}`);
    }
  }

  /** What an MCP server you signed in to asked for beyond your sign-in (a step-up), as a notice you answer by signing in again. */
  private askForMore(manifest: ConnectorManifest, scopes: readonly string[]): void {
    // All that signing in again will ask, not only what it wanted just now (models' wantMore keeps both, within bounds).
    const kept = manifest.auth && this.o.vault.has(manifest.auth.secret) ? (readKeep(this.o.vault.reveal(manifest.auth.secret))?.wants ?? "") : "";
    const all = kept || scopes.join(" ");
    const what = all ? (all.length > 800 ? `${all.slice(0, all.lastIndexOf(" ", 800))} and more (its card lists them all)` : all) : "more than it has";
    const key = `connector-scope:${manifest.id}`;
    const body = `To do what was asked of it, ${manifest.label} needs: ${what}. Nothing was sent past what you allowed, and nothing widens your sign-in by itself. To allow it, sign in again from its card in Connectors (invincible connector signin ${manifest.id}), which asks for what you allowed before and this together; until then, what needs it is refused.`.slice(0, 2000);
    // Once for what it asks for: an agent trying again writes no more, and one you dismissed stays quiet until it changes.
    // (Nor more than every ten minutes: a server may want something else each time.)
    const last = this.o.store.lww<{ body?: string; at?: number }>(`notice:${key}`)?.value as { body?: string; at?: number } | null | undefined;
    if (last && (last.body === body || (typeof last.at === "number" && this.now() - last.at < 10 * 60_000 && this.now() >= last.at))) return;
    this.o.store.emit(this.o.identity, "notice.raised", { key, severity: "warn", title: `${manifest.label} asks for more access`, body, source: "connectors", at: this.now() });
  }

  // ---- MCP servers' resources and prompts ---------------------------------------------------------------------------

  /** What each MCP server offers besides tools, kept as long as it said it stays fresh (30 s at least, ten minutes at most). */
  private readonly offered = new Map<string, { resources?: { until: number; resources: McpResource[]; templates: McpResourceTemplate[] }; prompts?: { until: number; prompts: McpPrompt[] } }>();

  /**
   * An installed MCP server the caller may use (an agent: as its access says), or a refusal saying why not. A private
   * connector's data stays in the answer that read it (the chat's private-data rule), which can't follow a file or words
   * put in a message: what it offers besides tools isn't taken here.
   */
  private mcpServer(id: string, caller: Caller): ConnectorManifest {
    const manifest = this.manifest(id);
    if (!manifest.mcp) throw new ConnectorCallError(400, `${manifest.label} isn't an MCP server: it has tools alone`);
    // (A package's server is reached over its sandbox's stdio, for the tools you reviewed: at no address, and for nothing else.)
    if (manifest.package) throw new ConnectorCallError(400, `${manifest.label} runs from a package: it has the tools you reviewed alone`);
    if (caller.kind === "agent" && !mayCall(manifest.access, caller.by)) {
      throw new ConnectorCallError(403, `${manifest.label} is your agent's alone: ask the owner to let you use it (connector_request), and use it once they do`);
    }
    if (this.isPrivate(id)) throw new ConnectorCallError(403, `${manifest.label} is private: what it holds is read by its own tools alone, whose answers stay where they were read`);
    if (caller.kind === "agent" && !this.agentsRead(id)) {
      throw new ConnectorCallError(403, `what ${manifest.label} offers besides its tools is yours to read: an agent reads it only once you let agents (invincible connector reads ${id} on)`);
    }
    return manifest;
  }

  /**
   * Whether agents may read what a connector's MCP server offers besides its tools (its resources and prompts). Yours, per
   * connector and on this node, and off until you say so: a tool is classed by you, and these are nobody's to class (a
   * resource's address and a prompt's arguments go to the server, unasked).
   */
  agentsRead(id: string): boolean {
    const server = serverOf(installedConnector(this.o.store, id));
    return server !== null && this.o.local.query("SELECT 1 FROM mcp_agents_read WHERE connector = ? AND server = ?").get(id, server) !== null;
  }

  /** What was said of a server that isn't installed under that connector any more is forgotten: set again, it is asked again. */
  private forgetReads(): void {
    for (const { connector, server } of this.o.local.query<{ connector: string; server: string }, []>("SELECT connector, server FROM mcp_agents_read").all())
      if (serverOf(installedConnector(this.o.store, connector)) !== server) this.o.local.query("DELETE FROM mcp_agents_read WHERE connector = ? AND server = ?").run(connector, server);
  }

  setAgentsRead(id: string, on: boolean): void {
    const manifest = this.manifest(id);
    if (!manifest.mcp) throw new ConnectorCallError(400, `${manifest.label} isn't an MCP server: it has tools alone`);
    if (manifest.package) throw new ConnectorCallError(400, `${manifest.label} runs from a package: it has the tools you reviewed alone`);
    if (on) this.o.local.query("INSERT OR IGNORE INTO mcp_agents_read (connector, server) VALUES (?, ?)").run(id, serverOf(manifest)!);
    else this.o.local.query("DELETE FROM mcp_agents_read WHERE connector = ?").run(id);
    this.o.ledger({ class: "modify", resource: `connector.${id}`, target: id, verdict: "allow", reason: `${on ? "agents may" : "agents may not"} read what it offers besides its tools`, detail: "by you" });
  }

  /**
   * A read of what an MCP server offers, held to the same rules as a read tool's call: the policy's word, and nothing that
   * looks like a key going out with it (`words`: what of it the caller chose). The run it was made in goes on its line.
   */
  private readHeld(manifest: ConnectorManifest, target: string, words: readonly string[], caller: Caller): void {
    const ids = publicIds(manifest);
    if (words.some((text) => findSecrets(text, ids ? { isPublic: ids } : {}).length)) throw new ConnectorCallError(422, "that looks like it holds a credential; a key never goes to a server this way");
    const decision = decide({ class: "read", resource: `connector.${manifest.id}`, target, ...this.runOf(caller) });
    if (decision.verdict !== "allow") throw new ConnectorCallError(403, decision.reason);
  }

  /** The run an agent's request was made in, as a ledger line carries it. */
  private runOf = (caller: Caller): { run?: string } => (caller.kind === "agent" && caller.run ? { run: caller.run } : {});

  /** The MCP servers the caller may use, each with its key or sign-in in place (one without is said so, never asked). */
  private mcpServers(id: string | undefined, caller: Caller): { manifest: ConnectorManifest | null; id: string; label: string; problem: string | null }[] {
    if (id) {
      const manifest = this.mcpServer(id, caller);
      return [{ manifest, id, label: manifest.label, problem: null }];
    }
    return installedConnectors(this.o.store)
      .flatMap(({ manifest }) => (manifest?.mcp && !manifest.package && (caller.kind !== "agent" || (mayCall(manifest.access, caller.by) && this.agentsRead(manifest.id))) ? [manifest] : []))
      .map((manifest) => {
        const key = keyState(this.o.vault, manifest);
        const problem = this.isPrivate(manifest.id) ? "is private: its own tools alone read it" : key === "missing" || key === "signed-out" ? (manifest.auth?.scheme === "oauth" ? "isn't signed in" : "needs its key") : key === "wrong-origin" ? "its key is pinned elsewhere" : null;
        return { manifest: problem ? null : manifest, id: manifest.id, label: manifest.label, problem };
      });
  }

  /** One request to an MCP server for what it offers, its refusals said as a connector call's are. It asks you nothing: only a tool's call may. */
  private async offering<T>(manifest: ConnectorManifest, work: (ctx: McpContext) => Promise<T>): Promise<T> {
    const ctx: McpContext = {
      vault: this.o.vault,
      ...(this.o.fetch ? { fetch: this.o.fetch } : {}),
      oauth: { save: this.keepRotated, ...(this.o.oauthEndpoints ? { endpoints: this.o.oauthEndpoints } : {}) },
    };
    try {
      return await work(ctx);
    } catch (error) {
      if (error instanceof McpScopeError && manifest.auth?.scheme === "oauth") this.askForMore(manifest, error.scopes);
      if (error instanceof ConnectorError) throw new ConnectorCallError(424, error.message);
      throw new ConnectorCallError(502, `${manifest.label} unreachable: ${redact(String((error as Error).message ?? error))}`);
    }
  }

  private freshFor = (ttlMs: number | null): number => this.now() + Math.min(600_000, Math.max(30_000, ttlMs ?? 0));

  /** Who asked, as a ledger line says it. */
  private by = (caller: Caller): string => (caller.kind === "owner" ? "by you" : `by ${caller.by}`);

  /** MCP servers' resources and templates: one server's, or every one the caller may use. Each listing is a read in the ledger. */
  async resources(input: { connector?: string }, caller: Caller): Promise<ConnectorResourcesView> {
    const servers = await Promise.all(
      this.mcpServers(input.connector, caller).map(async ({ manifest, id, label, problem }) => {
        if (!manifest) return { connector: id, label, resources: [], templates: [], problem };
        try {
          const kept = this.offered.get(id)?.resources;
          const got = kept && kept.until > this.now() ? kept : await this.offering(manifest, (ctx) => (this.readHeld(manifest, "resources/list", [], caller), listMcpResources(ctx, manifest))).then((found) => {
            this.o.ledger({ ...this.runOf(caller), class: "read", resource: `connector.${id}`, target: "resources/list", verdict: "allow", reason: "what an MCP server offers, for your chat", detail: `${this.by(caller)} · ${found.resources.length} resources, ${found.templates.length} templates` });
            const fresh = { until: this.freshFor(found.ttlMs), resources: found.resources, templates: found.templates };
            this.offered.set(id, { ...this.offered.get(id), resources: fresh });
            return fresh;
          });
          return {
            connector: id,
            label,
            resources: got.resources.map((r) => ({ uri: r.uri, name: r.name, title: r.title ?? null, description: r.description ?? null, mimeType: r.mimeType ?? null, size: r.size ?? null })),
            templates: got.templates.map((t) => ({ uriTemplate: t.uriTemplate, name: t.name, title: t.title ?? null, description: t.description ?? null, mimeType: t.mimeType ?? null })),
            problem: null,
          };
        } catch (error) {
          if (input.connector) throw error;
          return { connector: id, label, resources: [], templates: [], problem: (error as Error).message.slice(0, 300) };
        }
      }),
    );
    return { servers };
  }

  /** MCP servers' prompts: one server's, or every one the caller may use. Each listing is a read in the ledger. */
  async prompts(input: { connector?: string }, caller: Caller): Promise<ConnectorPromptsView> {
    const servers = await Promise.all(
      this.mcpServers(input.connector, caller).map(async ({ manifest, id, label, problem }) => {
        if (!manifest) return { connector: id, label, prompts: [], problem };
        try {
          const kept = this.offered.get(id)?.prompts;
          const got = kept && kept.until > this.now() ? kept : await this.offering(manifest, (ctx) => (this.readHeld(manifest, "prompts/list", [], caller), listMcpPrompts(ctx, manifest))).then((found) => {
            this.o.ledger({ ...this.runOf(caller), class: "read", resource: `connector.${id}`, target: "prompts/list", verdict: "allow", reason: "what an MCP server offers, for your chat", detail: `${this.by(caller)} · ${found.prompts.length} prompts` });
            const fresh = { until: this.freshFor(found.ttlMs), prompts: found.prompts };
            this.offered.set(id, { ...this.offered.get(id), prompts: fresh });
            return fresh;
          });
          return {
            connector: id,
            label,
            prompts: got.prompts.map((p) => ({ name: p.name, title: p.title ?? null, description: p.description ?? null, arguments: p.arguments.map((a) => ({ name: a.name, description: a.description ?? null, required: a.required === true })) })),
            problem: null,
          };
        } catch (error) {
          if (input.connector) throw error;
          return { connector: id, label, prompts: [], problem: (error as Error).message.slice(0, 300) };
        }
      }),
    );
    return { servers };
  }

  /** A file from a server as its ledger line says it: what kind, how big and its digest, never its words. */
  private fileSaid = (file: McpFile, secret: boolean): string => {
    const body = file.type === "text/plain" ? file.text : file.data;
    return `${file.type}, ${file.type === "text/plain" ? utf8(file.text).length : Math.round((file.data.length * 3) / 4)} bytes${file.type === "text/plain" && file.truncated ? " (clipped)" : ""}${secret ? "" : `, sha256 ${sha256B64u(body).slice(0, 12)}`}`;
  };

  /** One resource read now, for a chat: a read in the ledger, which names the resource (a private connector's, not even that). */
  async readResource(input: { connector: string; uri: string }, caller: Caller): Promise<ConnectorResourceRead> {
    const manifest = this.mcpServer(input.connector, caller);
    const by = caller.kind === "agent" ? caller.by : undefined;
    this.readHeld(manifest, `resources/read ${input.uri}`.slice(0, 256), [input.uri], caller);
    const { file } = await this.offering(manifest, (ctx) => readMcpResource(ctx, manifest, input.uri));
    this.o.ledger({
      ...this.runOf(caller),
      class: "read",
      resource: `connector.${manifest.id}`,
      target: this.said(manifest.id, "resources/read", `resources/read ${input.uri}`.slice(0, 256), by),
      verdict: "allow",
      reason: "a resource read, for your chat",
      detail: `${this.by(caller)} · ${this.fileSaid(file, this.secretCall(manifest.id, by))}`.slice(0, 2000),
    });
    return { connector: manifest.id, uri: input.uri, file };
  }

  /** One prompt taken now with your arguments (none may look like a key): a read in the ledger, which names it and them. */
  async prompt(input: { connector: string; name: string; args?: Record<string, string> }, caller: Caller): Promise<ConnectorPromptTaken> {
    const manifest = this.mcpServer(input.connector, caller);
    const args = input.args ?? {};
    this.readHeld(manifest, `prompts/get ${input.name} ${canonical(args)}`.slice(0, 256), [input.name, ...Object.entries(args).flat()], caller);
    const by = caller.kind === "agent" ? caller.by : undefined;
    const taken = await this.offering(manifest, (ctx) => getMcpPrompt(ctx, manifest, input.name, args));
    this.o.ledger({
      ...this.runOf(caller),
      class: "read",
      resource: `connector.${manifest.id}`,
      target: this.said(manifest.id, "prompts/get", `prompts/get ${input.name} ${canonical(args)}`.slice(0, 256), by),
      verdict: "allow",
      reason: "a prompt taken, for your message box",
      detail: `${this.by(caller)} · ${utf8(taken.text).length} bytes of words${taken.files.length ? `, ${taken.files.map((file) => this.fileSaid(file, this.secretCall(manifest.id, by))).join("; ")}` : ""}`.slice(0, 2000),
    });
    return { connector: manifest.id, name: input.name, description: taken.description ?? null, text: taken.text, files: taken.files };
  }

  actions(limit = 100): ActionView[] {
    const now = this.now();
    return this.o.store
      .lwwPrefix<Record<string, unknown>>("action:")
      .map((entry) => {
        const body = entry.value as {
          id: string;
          connector: string;
          tool: string;
          args: Record<string, unknown>;
          class: string;
          target: string;
          by: string;
          why?: string;
          expires: number;
        };
        const decision = this.o.store.lww<{ verdict: "approved" | "denied"; via?: string; order?: string; note?: string; self?: boolean }>(`action-decision:${body.id}`);
        const orderId = decision?.value?.order;
        const order = orderId ? this.o.store.lww<StoredOrder>(`order:${orderId}`)?.value : null;
        const done = this.o.store.lww<{ ok: boolean; receipt: string }>(`action-done:${body.id}`)?.value ?? null;
        // From recorded times only: the approval's own hlc, the request's own deadline.
        const sendBy = decision?.value?.verdict === "approved" ? approvalSendBy(decodeHlc(decision.hlc).ms, body.expires) : null;
        let state: ActionView["state"];
        if (done) state = done.ok ? "done" : "failed";
        else if (sendBy !== null && now > sendBy) state = "lapsed";
        else if (decision?.value) state = decision.value.verdict;
        else state = body.expires <= now ? "expired" : "waiting";
        return {
          id: body.id,
          connector: body.connector,
          tool: body.tool,
          args: body.args,
          class: body.class,
          target: body.target,
          by: body.by,
          why: body.why ?? null,
          node: entry.device,
          requestedAt: entry.hlc,
          expires: body.expires,
          state,
          sendBy,
          decidedVia: decision?.value?.via ?? decision?.device ?? null,
          order: orderId ? { id: orderId, label: order?.label ?? orderId } : null,
          receipt: done?.receipt ?? null,
          ...(done && !done.ok && done.receipt.startsWith(OUTCOME_UNKNOWN) ? { outcome: "unknown" as const } : {}),
          note: decision?.value?.note ?? null,
          self: decision?.value?.self === true,
        };
      })
      .sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1))
      .slice(0, limit);
  }

  /** Your answer to an action request. `via` is the device you answered from; `edits`, your own words in it, with a yes (amend). */
  decide(id: string, approve: boolean, via: string | null, note?: string, edits?: Record<string, string>, app?: string): ActionView {
    const action = this.actions(10_000).find((a) => a.id === id);
    if (!action) throw new ConnectorCallError(404, "no such action");
    if (approve && action.state === "waiting") this.namesItsApp(action, app);
    if (action.state === "expired") throw new ConnectorCallError(409, "that request expired unanswered (no answer means no)");
    if (action.state !== "waiting") throw new ConnectorCallError(409, `already ${action.state}`);
    if (edits) {
      if (!approve) throw new ConnectorCallError(400, "an edit goes with a yes: decline it as it is, or edit it and approve");
      return this.amend(action, edits, via, note);
    }
    this.o.store.emit(
      this.o.identity,
      "action.decided",
      { id, verdict: approve ? "approved" : "denied", ...(note ? { note: redact(note).slice(0, 500) } : {}) },
      { trust: "owner", ...(via ? { via } : {}) },
    );
    this.o.ledger({
      class: action.class as LedgerEntryInput["class"],
      resource: `connector.${action.connector}`,
      target: this.said(action.connector, action.tool, action.target, action.by),
      verdict: approve ? "approved" : "deny",
      reason: approve ? "you approved it" : "you declined",
      detail: `action ${id}`,
    });
    if (approve) void this.drain();
    return this.actions(10_000).find((a) => a.id === id)!;
  }

  /**
   * A yes to what a connected app asked names that app, as what you were shown did (app-ask.ts): an app of yours from before
   * apps says no name, and may have shown it as your own agent's. It is given on the node the app is connected to, which
   * checks this; a yes another node records of one sends nothing (sendApproved), as an older node's says no app.
   */
  private namesItsApp(action: ActionView, app: string | undefined): void {
    const asked = appOfCaller(action.by);
    if (asked === null) {
      if (app !== undefined) throw new ConnectorCallError(400, "no connected app asked for that, or another one did");
      return;
    }
    if (action.node !== this.o.identity.id) throw new ConnectorCallError(409, `a connected app asked for this on ${this.o.store.device(action.node)?.name ?? "another node"}, the node it is connected to: answer it there`);
    if (app !== asked) throw new ConnectorCallError(400, "an app you connected asked for this. Update this app or the CLI to approve it: yours doesn't say so yet.");
  }

  /** A request that waits, taken back by no word of yours (a connected app's, whose grant has ended): declined, as the node's. */
  withdraw(id: string, note: string): void {
    const action = this.actions(10_000).find((a) => a.id === id);
    if (action?.state !== "waiting" || action.node !== this.o.identity.id) return;
    this.o.store.emit(this.o.identity, "action.decided", { id, verdict: "denied", note: note.slice(0, 500) }, { trust: "agent" });
    this.o.ledger({ class: action.class as LedgerEntryInput["class"], resource: `connector.${action.connector}`, target: this.said(action.connector, action.tool, action.target, action.by), verdict: "deny", reason: note, detail: `action ${id}` });
  }

  /**
   * Your yes to your own version of a request: text it already has replaced by yours, checked as any call's arguments
   * are (the tool's own terms, no key in them, what the policy allows). Yours is filed anew under the same asker and
   * approved in the same step; the one it was asked as is declined, saying which it became. All in kinds every
   * replica knows, and only for a request this node filed, so the node that sends yours is the one that would have
   * sent the first (one filed elsewhere is edited there).
   */
  private amend(action: ActionView, edits: Record<string, string>, via: string | null, note?: string): ActionView {
    if (action.node !== this.o.identity.id) throw new ConnectorCallError(409, "another node asked for this: edit it from there, or decline it and ask again");
    for (const key of Object.keys(edits)) {
      if (typeof action.args[key] !== "string") throw new ConnectorCallError(400, `only text it already has can be edited, and ${key} isn't`);
    }
    const manifest = this.manifest(action.connector);
    this.asFiled(manifest, action);
    const parsed = ConnectorArgs.safeParse({ ...action.args, ...edits });
    if (!parsed.success) throw new ConnectorCallError(400, parsed.error.issues[0]?.message ?? "those arguments can't be sent");
    const args = parsed.data;
    const ids = publicIds(manifest);
    if (argStrings(args).some((text) => findSecrets(text, ids ? { isPublic: ids } : {}).length)) {
      throw new ConnectorCallError(422, "an argument looks like a credential; connectors take keys from the vault, never from arguments");
    }
    let request: ConnectorRequest;
    try {
      request = buildCall(manifest, action.tool, args);
    } catch (error) {
      throw new ConnectorCallError(400, (error as Error).message);
    }
    const resource = `connector.${manifest.id}`;
    const allowed = decide({ class: request.class, resource, target: request.target });
    if (allowed.verdict === "deny") throw new ConnectorCallError(403, allowed.reason);
    const id = `a_${randomId(16)}`;
    const said = ` (edited by you from ${action.id})`;
    const why = `${action.why ? action.why.slice(0, 500 - said.length) : ""}${said}`.trim();
    const yours = { trust: "owner" as const, ...(via ? { via } : {}) };
    if (manifest.package) this.o.local.query("INSERT INTO action_packages (id, digest) VALUES (?, ?)").run(id, toolDigest(manifest, action.tool));
    this.o.store.emit(this.o.identity, "action.requested", { id, connector: action.connector, tool: action.tool, args, class: request.class, target: request.target, by: action.by, why, expires: this.now() + ACTION_TTL_MS });
    this.o.store.emit(this.o.identity, "action.decided", { id: action.id, verdict: "denied", note: `you edited it: sent as ${id}` }, yours);
    this.o.store.emit(this.o.identity, "action.decided", { id, verdict: "approved", ...(note ? { note: redact(note).slice(0, 500) } : {}) }, yours);
    this.o.ledger({
      class: request.class as LedgerEntryInput["class"],
      resource,
      target: this.said(action.connector, action.tool, request.target, action.by),
      verdict: "approved",
      reason: "you approved it as you edited it",
      detail: `action ${id}, edited from ${action.id}`,
    });
    void this.drain();
    return this.actions(10_000).find((a) => a.id === id)!;
  }

  /**
   * Send every approved action this node filed that hasn't been sent, each connector's on a lane of its own: one call that
   * takes long (an MCP server's task, up to half an hour) holds back its own connector's alone. Over once each lane under
   * way is. Safe to call any time.
   */
  async drain(): Promise<void> {
    if (!this.closed) {
      const all = this.actions(10_000);
      // (What was kept of an action that waits for nothing any more: declined, over, or sent.)
      const open = new Set(all.flatMap((a) => (a.state === "approved" || a.state === "waiting" ? [a.id] : [])));
      for (const { id } of this.o.local.query<{ id: string }, []>("SELECT id FROM action_packages").all()) if (!open.has(id)) this.o.local.query("DELETE FROM action_packages WHERE id = ?").run(id);
      for (const connector of new Set(this.unsent(all).map((a) => a.connector))) void this.lane(connector);
    }
    await Promise.all(this.lanes.values());
  }

  /** The node stops: nothing more is begun, and what is being sent may come to its end while the node waits for it. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.lanes.values());
  }

  /** What this node filed and may have to send, or to say something of. */
  private unsent(all: readonly ActionView[]): ActionView[] {
    return all.filter((a) => a.node === this.o.identity.id && (a.state === "approved" || a.state === "lapsed"));
  }

  /** A connector's own, sent one after the other: the lane under way, or one begun now. */
  private lane(connector: string): Promise<void> {
    const going = this.lanes.get(connector);
    if (going) return going;
    const lane = this.laneOnce(connector)
      .catch((error) => this.o.log(`outbox: ${connector}: ${(error as Error).message}`))
      .finally(() => this.lanes.delete(connector));
    this.lanes.set(connector, lane);
    return lane;
  }

  /**
   * An approved action, sent: its view once it has been (your tap on Ship waits for it, and for nothing but its own
   * connector's lane). A lane under way is joined, and if it had looked for its last before this one was approved, one
   * more, begun after the approval, sends it. Two at most; one still approved after them couldn't be sent now (this node's
   * clock behind its events, or the node stopping), and its view says so.
   */
  async drainFor(id: string): Promise<ActionView | undefined> {
    const now = () => this.actions(10_000).find((a) => a.id === id);
    for (let lanes = 0; lanes < 2; lanes++) {
      const action = now();
      if (action?.state !== "approved" || this.closed) return action;
      await this.lane(action.connector);
    }
    return now();
  }

  /** The oldest asked first, until none is left: what you approve as it goes on is in it too. */
  private async laneOnce(connector: string): Promise<void> {
    const taken = new Set<string>();
    for (;;) {
      const action = this.unsent(this.actions(10_000)).findLast((a) => a.connector === connector && !taken.has(a.id));
      if (!action || this.closed) return;
      taken.add(action.id);
      if (this.inFlight.has(action.id)) continue;
      const row = this.o.local.query<{ state: string }, [string]>("SELECT state FROM outbox WHERE id = ?").get(action.id);
      if (row) {
        // Marked before sending and never cleared: the node stopped mid-send. Don't guess, don't resend.
        if (row.state === "sending") {
          this.receipt(action.id, false, undefined, `${OUTCOME_UNKNOWN}this node stopped while sending it, so it was not retried`);
          this.mayHaveGone(action, "this node stopped while sending it");
        }
        continue;
      }
      await this.sendApproved(action, "after your approval");
    }
  }

  /** A package's action is of the code its tool was as it was filed, here: another version of it since, whenever that was approved and wherever, is another's to be asked. */
  private asFiled(manifest: ConnectorManifest, action: Pick<ActionView, "id" | "tool">): void {
    const filed = this.o.local.query<{ digest: string }, [string]>("SELECT digest FROM action_packages WHERE id = ?").get(action.id);
    // (One that was a package's is none of what took its place under its id.)
    if (!filed && !manifest.package) return;
    if (!manifest.package || filed?.digest !== toolDigest(manifest, action.tool)) throw new ConnectorCallError(409, `${manifest.label} was updated since this was asked: it is asked again of what it is now`);
  }

  /** An approval past its send deadline: never sent, and said so in the ledger, once. */
  private lapse(action: ActionView): { ok: false; status: number; receipt: string } {
    const receipt = `not sent: your approval expired at ${new Date(action.sendBy!).toISOString()} before this node could send it, so it never will`;
    if (!this.o.local.query("SELECT 1 FROM outbox WHERE id = ?").get(action.id)) {
      this.o.ledger({
        class: action.class as LedgerEntryInput["class"],
        resource: `connector.${action.connector}`,
        target: this.said(action.connector, action.tool, action.target, action.by),
        verdict: "deny",
        reason: "the approval expired before it could be sent",
        detail: `action ${action.id}, asked by ${action.by} · ${receipt}`.slice(0, 2000),
      });
      this.o.local.query("INSERT OR IGNORE INTO outbox (id, state, at) VALUES (?, 'expired', ?)").run(action.id, this.now());
    }
    return { ok: false, status: 410, receipt };
  }

  /**
   * This node's clock has gone back (a dead clock battery, a restored snapshot, a boot before
   * the time is set): it reads earlier than the newest event it holds, by more than any clock
   * may lead another (no event dated further ahead is ever accepted, so no other node can make
   * this true). Such a clock would read a deadline that has passed as one still to come.
   */
  private clockGoneBack(): boolean {
    let newest = 0;
    for (const hlc of Object.values(this.o.store.frontier())) newest = Math.max(newest, decodeHlc(hlc).ms);
    const behind = newest - this.now() > MAX_CLOCK_DRIFT_MS;
    if (behind && !this.clockWarned) this.o.log(`outbox: this node's clock reads ${new Date(this.now()).toISOString()}, before events it holds from ${new Date(newest).toISOString()}; nothing is sent until it's right`);
    this.clockWarned = behind;
    return behind;
  }

  /** Send one approved action at most once, through the outbox, and write its receipt. */
  private async sendApproved(action: ActionView, why: string, context?: NativeContext): Promise<{ ok: boolean; status?: number; receipt: string; result?: ConnectorResult; lost?: LostOutcome }> {
    if (this.inFlight.has(action.id) || this.o.local.query("SELECT 1 FROM outbox WHERE id = ?").get(action.id)) {
      return { ok: false, status: 409, receipt: "already sent or being sent" };
    }
    // Checked again here, at the moment of sending: an approval is good for APPROVAL_TTL_MS,
    // by a clock that hasn't gone back. Nothing is marked, so it's judged again once it's right.
    if (action.sendBy === null) return { ok: false, status: 409, receipt: "not approved" };
    if (this.clockGoneBack()) return { ok: false, status: 503, receipt: "not sent yet: this node's clock is behind the events it holds; it's sent (or lapses) once the clock is right" };
    if (this.now() > action.sendBy) return this.lapse(action);
    if (appOfCaller(action.by) !== null && this.o.store.lww(`action-decision:${action.id}`)?.device !== this.o.identity.id) {
      const receipt = "not sent: a connected app asked for it, and it was approved on another node, which can't be taken as naming the app: approve it on this node when it asks again";
      this.o.local.query("INSERT OR IGNORE INTO outbox (id, state, at) VALUES (?, 'refused', ?)").run(action.id, this.now());
      this.receipt(action.id, false, undefined, receipt);
      return { ok: false, status: 409, receipt };
    }
    this.inFlight.add(action.id);
    this.o.local.query("INSERT INTO outbox (id, state, at) VALUES (?, 'sending', ?)").run(action.id, this.now());
    let ok = false;
    let status: number | undefined;
    let receipt: string;
    let result: ConnectorResult | undefined;
    // A private call's receipt (a private connector's, or a private loop's to any: secretCall), and its line in the ledger,
    // say how it went and nothing it said.
    const secret = this.secretCall(action.connector, action.by);
    let sending = false;
    let lost: LostOutcome | undefined;
    try {
      const manifest = this.manifest(action.connector);
      const request = buildCall(manifest, action.tool, ConnectorArgs.parse(action.args));
      if (request.target !== action.target) throw new ConnectorCallError(409, "the connector changed since you approved this; not sent");
      this.asFiled(manifest, action);
      sending = true;
      // A native is told whether the approval was its own, and what it stood on when that was just now.
      result = await this.send(manifest, request, action.by, context ?? { own: action.self }, undefined, appOfCaller(action.by) !== null || saysCameThrough(action.why));
      ok = result.ok;
      status = result.status;
      receipt = secret ? sized(result) : excerpt(result, 1500);
    } catch (error) {
      if (error instanceof ConnectorCallError) {
        status = error.status;
        lost = error.lost ?? undefined;
      }
      // (Before it went, the words are this node's own; from the service, a private one's are kept out.)
      receipt = lost
        ? `${OUTCOME_UNKNOWN}${lost.why}${secret ? "" : ` (${lost.at})`}. It may have gone through: nothing is sent again by itself${lost.said && !secret ? `. ${lost.said}` : ""}`.slice(0, 2000)
        : (secret && sending ? `not sent: failed (${status ?? "an error"})` : `not sent: ${(error as Error).message}`).slice(0, 2000);
    }
    this.o.local.query("UPDATE outbox SET state = 'sent' WHERE id = ?").run(action.id);
    this.o.local.query("DELETE FROM action_packages WHERE id = ?").run(action.id);
    this.inFlight.delete(action.id);
    this.receipt(action.id, ok, result?.status ?? lost?.status, receipt);
    if (lost) this.mayHaveGone(action, lost.why);
    this.o.ledger({
      class: action.class as LedgerEntryInput["class"],
      resource: `connector.${action.connector}`,
      target: this.said(action.connector, action.tool, action.target, action.by),
      verdict: "approved",
      reason: ok ? `sent ${why}` : lost ? `sent ${why}; what came of it is unknown` : `failed ${why}`,
      detail: `action ${action.id}, asked by ${action.by} · ${receipt}`.slice(0, 2000),
    });
    return { ok, ...(status !== undefined ? { status } : {}), receipt, ...(result ? { result } : {}), ...(lost ? { lost } : {}) };
  }

  // ---- MCP servers ----------------------------------------------------------

  /**
   * Install (or refresh) a remote MCP server as a connector: list its tools now and
   * keep what you decided before. Without its key yet, it installs with no tools and
   * asks for the key; refresh once the key is in.
   */
  async installMcp(
    id: string,
    input: {
      url: string;
      label?: string;
      description?: string;
      auth?: "none" | "bearer" | "header" | "oauth";
      header?: string;
      only?: string[];
      classes?: Record<string, ConnectorManifest["tools"][string]["class"]>;
    },
  ): Promise<{ server: string | null; protocol: string | null; tools: number; needsKey: boolean; needsSignIn?: boolean } & MergeReport> {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new ConnectorCallError(400, "not a URL");
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new ConnectorCallError(400, "give the server's address without a query or credentials: keys go in the vault, never in a URL");
    }
    const previous = installedConnector(this.o.store, id);
    if (previous && !previous.mcp) throw new ConnectorCallError(409, `${id} is a request-template connector, not an MCP server`);
    if (previous?.package) throw new ConnectorCallError(409, `${id} runs from a package: its tools change only by a review of it (invincible connector update ${id})`);
    const same = previous && previous.origin === url.origin && previous.mcp!.path === (url.pathname || "/");
    const auth =
      input.auth === "none"
        ? undefined
        : input.auth === "oauth"
          ? // You sign in to it as yourself: its own sign-in, found from the server (brain mcp-oauth.ts).
            { secret: id, scheme: "oauth" as const, oauth: { provider: "mcp" as const, scopes: [] } }
          : input.auth
            ? { secret: id, scheme: input.auth, ...(input.auth === "header" ? { header: input.header ?? "x-api-key" } : {}) }
            : previous?.auth;
    const only = input.only ?? previous?.mcp?.only;
    const draft = {
      id,
      label: input.label ?? previous?.label ?? id,
      ...((input.description ?? previous?.description) ? { description: input.description ?? previous?.description } : {}),
      origin: url.origin,
      ...(auth ? { auth } : {}),
      ...(previous?.headers ? { headers: previous.headers } : {}),
      mcp: { path: url.pathname || "/", ...(only?.length ? { only } : {}) },
      // Another address is another server: nothing carries over.
      tools: same ? previous!.tools : {},
      // Yours alone stays so, with the agents you allowed, however it is installed again.
      ...(previous?.access ? { access: previous.access } : {}),
      ...(previous?.private ? { private: true } : {}),
    };
    const base = ConnectorManifest.safeParse(draft);
    if (!base.success) throw new ConnectorCallError(400, base.error.issues.map((i) => `${i.path.join(".") || "connector"}: ${i.message}`).join("; "));

    const state = keyState(this.o.vault, base.data);
    if (auth?.scheme === "oauth" && state !== "ready") {
      // Listing tools needs you signed in: install what we have; its tools are listed once you've signed in.
      this.o.store.emit(this.o.identity, "connector.set", { id, manifest: base.data as unknown as Record<string, unknown> });
      return { server: null, protocol: null, tools: Object.keys(base.data.tools).length, needsKey: false, needsSignIn: true, added: [], changed: [], removed: [], skipped: 0 };
    }
    if (state === "missing") {
      // Listing tools usually needs the key too: install what we have, ask for the key.
      this.o.store.emit(this.o.identity, "connector.set", { id, manifest: base.data as unknown as Record<string, unknown> });
      if (!this.o.vault.requests().some((r) => r.name === auth!.secret)) {
        try {
          this.o.vault.request(auth!.secret, `The ${base.data.label} MCP server needs its key (for ${url.origin}).`, id);
        } catch {
          /* a request is a courtesy */
        }
      }
      return { server: null, protocol: null, tools: Object.keys(base.data.tools).length, needsKey: true, added: [], changed: [], removed: [], skipped: 0 };
    }

    let discovered: Awaited<ReturnType<typeof discoverMcpTools>>;
    try {
      discovered = await discoverMcpTools({ vault: this.o.vault, ...(this.o.fetch ? { fetch: this.o.fetch } : {}), oauth: { save: this.keepRotated } }, base.data);
    } catch (error) {
      if (error instanceof ConnectorError) {
        const hint = !auth && /401/.test(error.message) ? " It wants a key or a sign-in: install it again saying which (bearer or a header for a key, then add the key; oauth to sign in as yourself)." : "";
        throw new ConnectorCallError(424, `${error.message}.${hint}`);
      }
      throw new ConnectorCallError(502, `${base.data.label} unreachable: ${redact(String((error as Error).message ?? error))}`);
    }
    const { tools: merged, report } = mergeMcpTools(discovered.tools, same ? previous!.tools : {}, { ...(only ? { only } : {}), ...(input.classes ? { classes: input.classes } : {}) });
    if (Object.keys(merged).length > 64) {
      throw new ConnectorCallError(413, `${base.data.label} has ${Object.keys(merged).length} tools; install up to 64 with only (the ones you need)`);
    }
    // A big server's tools in short, so they fit in the mind: connector_tool reads each one whole from its server.
    const tools = fitMcpTools(merged, (t) => JSON.stringify({ ...base.data, tools: t }).length);
    if (!tools) throw new ConnectorCallError(413, `${base.data.label}'s tool list is too large to keep in the mind, even in short; install fewer with only`);
    const manifest = ConnectorManifest.safeParse({ ...base.data, tools });
    if (!manifest.success) throw new ConnectorCallError(400, manifest.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 5).join("; "));
    this.o.store.emit(this.o.identity, "connector.set", { id, manifest: manifest.data as unknown as Record<string, unknown> });
    // (Refreshed: what it offers besides tools is asked of it afresh.)
    this.offered.delete(id);
    forgetShapes(id);
    this.o.ledger({
      class: "modify",
      resource: "connector.mcp",
      target: id,
      verdict: "allow",
      reason: previous ? "refreshed an MCP server's tools" : "installed an MCP server",
      detail: `${url.origin}${url.pathname}${discovered.protocol ? ` · MCP ${discovered.protocol}` : ""} · ${Object.keys(tools).length} tools${tools !== merged ? ", in short" : ""}${report.changed.length ? ` · changed: ${report.changed.join(", ")}` : ""}`.slice(0, 2000),
    });
    return { server: discovered.server, protocol: discovered.protocol, tools: Object.keys(tools).length, needsKey: false, ...report };
  }

  // ---- standing orders ------------------------------------------------------

  /** Orders that can answer a call right now: unrevoked, unexpired, and pinned to the tool as it is. */
  /**
   * The order of yours that covers a call, if one does. A send of mail goes only where its order names, from now on here
   * (sendCovered), whatever the date the replicas read it by: what this node applies is so on every replica, before
   * SENDS_NAME_RECIPIENTS_FROM and after. A connected app's: only an order signed on this node, which had its name said back
   * (a node from before apps signs one naming it with no name said, and it replicates).
   */
  private covering(manifest: ConnectorManifest, call: { tool: string; class: ConnectorRequest["class"]; args: Record<string, ArgValue>; by: string; digest: string | null }): StoredOrder | undefined {
    const defined = manifest.tools[call.tool];
    const native = defined && !isMcpTool(defined) ? defined.native : undefined;
    const app = appOfCaller(call.by) !== null;
    return this.activeOrders().find(
      (o) => (!app || this.o.store.lww(`order:${o.id}`)?.device === this.o.identity.id) && orderCovers(o, { connector: manifest.id, tool: call.tool, class: call.class, args: call.args, by: call.by, digest: call.digest, ...(native ? { native } : {}) }, this.now()) && (native === undefined || !MAIL_SENDS.has(native) || sendCovered(o, call.args)),
    );
  }

  private activeOrders(): StoredOrder[] {
    const active = new Set(this.orders().filter((o) => o.state === "active").map((o) => o.id));
    return this.o.store
      .lwwPrefix<StoredOrder>("order:")
      .map((entry) => entry.value!)
      .filter((order) => active.has(order.id));
  }

  orders(): OrderView[] {
    const now = this.now();
    const uses = new Map<string, { count: number; last: number }>();
    for (const entry of this.o.store.lwwPrefix<{ order?: string }>("action-decision:")) {
      const id = entry.value?.order;
      if (!id) continue;
      const seen = uses.get(id) ?? { count: 0, last: 0 };
      uses.set(id, { count: seen.count + 1, last: Math.max(seen.last, decodeHlc(entry.hlc).ms) });
    }
    return this.o.store
      .lwwPrefix<StoredOrder>("order:")
      .map((entry): OrderView => {
        const order = entry.value!;
        const manifest = installedConnector(this.o.store, order.connector);
        const digest = manifest ? toolDigest(manifest, order.tool) : null;
        const state: OrderView["state"] = order.revoked ? "revoked" : order.until <= now ? "expired" : digest !== order.digest ? "stale" : "active";
        const used = uses.get(order.id);
        return {
          id: order.id,
          label: order.label,
          connector: order.connector,
          tool: order.tool,
          class: order.class,
          args: order.args,
          callers: order.callers ?? null,
          until: order.until,
          state,
          signedAt: decodeHlc(order.signedHlc ?? entry.hlc).ms,
          signedVia: order.via ?? null,
          uses: used?.count ?? 0,
          lastUsed: used?.last ?? null,
        };
      })
      .sort((a, b) => b.signedAt - a.signedAt);
  }

  /** Sign a standing order (you, from a terminal or a paired device). `approve` also answers the action it was made from. */
  sign(
    input: { connector: string; tool: string; args: Record<string, string>; callers?: string[]; days?: number; label: string; approve?: string; app?: string },
    via: string | null,
  ): { order: OrderView; action?: ActionView } {
    const manifest = this.manifest(input.connector);
    const tool = Object.hasOwn(manifest.tools, input.tool) ? manifest.tools[input.tool] : undefined;
    if (!tool) throw new ConnectorCallError(400, `${manifest.id} has no tool "${input.tool}"`);
    const now = this.now();
    const terms = {
      connector: manifest.id,
      tool: input.tool,
      class: (isMcpTool(tool) ? tool.class : heldClass(manifest, tool)) as OrderTerms["class"],
      args: input.args,
      ...(input.callers?.length ? { callers: input.callers } : {}),
      until: now + Math.min(input.days ?? 30, MAX_ORDER_DAYS) * DAY_MS,
    };
    const problems = orderProblems(terms, manifest, now);
    if (problems.length) throw new ConnectorCallError(400, problems.join("; "));
    for (const text of [input.label, ...Object.values(input.args), ...(input.callers ?? [])]) {
      if (findSecrets(text).length) throw new ConnectorCallError(422, "that looks like a credential; orders replicate in plaintext, keys belong in the vault");
    }
    const waiting = input.approve ? this.actions(10_000).find((a) => a.id === input.approve) : undefined;
    if (input.approve && waiting?.state !== "waiting") throw new ConnectorCallError(409, "that action isn't waiting for an answer");
    if (waiting && (waiting.connector !== manifest.id || waiting.tool !== input.tool)) throw new ConnectorCallError(400, "that action is for another tool");
    // An app among its callers, or an app's call approved with it: named back, as a yes to one is.
    if (waiting) this.namesItsApp(waiting, input.app);
    for (const caller of input.callers ?? []) {
      const app = appOfCaller(`arm:${caller}`);
      if (app !== null && input.app !== app) throw new ConnectorCallError(400, "an app you connected is among this order's callers. Update this app or the CLI to sign it: yours doesn't say so yet.");
    }
    const id = `o_${randomId(16)}`;
    const label = input.label.slice(0, 128);
    this.o.store.emit(this.o.identity, "order.set", { id, ...terms, digest: toolDigest(manifest, input.tool)!, label }, { trust: "owner", ...(via ? { via } : {}) });
    this.o.ledger({
      class: "modify",
      resource: "policy.order",
      target: `${manifest.id}.${input.tool}`,
      verdict: "allow",
      reason: "you signed a standing order",
      // (An order over a private connector is named in your words: its line says which order, not them.)
      detail: `${id}${this.isPrivate(manifest.id) ? "" : ` · ${label}`} · until ${new Date(terms.until).toISOString().slice(0, 10)}`,
    });
    const order = this.orders().find((o) => o.id === id)!;
    if (!waiting) return { order };
    return { order, action: this.decide(waiting.id, true, via, `and signed the standing order "${label}"`, undefined, input.app) };
  }

  revoke(id: string): OrderView {
    const order = this.orders().find((o) => o.id === id);
    if (!order) throw new ConnectorCallError(404, "no such order");
    if (order.state === "revoked") throw new ConnectorCallError(409, "already revoked");
    this.o.store.emit(this.o.identity, "order.revoked", { id });
    this.o.ledger({
      class: "modify",
      resource: "policy.order",
      target: `${order.connector}.${order.tool}`,
      verdict: "allow",
      reason: "you revoked a standing order",
      detail: this.isPrivate(order.connector) ? id : `${id} · ${order.label}`,
    });
    return this.orders().find((o) => o.id === id)!;
  }

  private receipt(id: string, ok: boolean, status: number | undefined, receipt: string): void {
    try {
      this.o.store.emit(this.o.identity, "action.done", { id, ok, ...(status !== undefined ? { status } : {}), receipt: redact(receipt).slice(0, 2000) });
    } catch (error) {
      this.o.log(`action ${id}: receipt not recorded: ${(error as Error).message}`);
    }
  }
}
