import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  A2A_INTERRUPTED,
  A2A_LIMITS,
  A2A_TERMINAL,
  type A2AAgentCard,
  type A2AArtifact,
  type A2AMessage,
  type A2ASendRequest,
  type A2AStreamResponse,
  type A2ATask,
  artifactView,
  chooseInterface,
  holdsSecret,
  INVINCIBLE_RECEIPT_EXTENSION,
  InvincibleReceipt,
  messageWords,
  OUTSIDE_ENDED,
  type OutsideAddInput,
  type OutsideAgentView,
  type OutsideAnswerInput,
  type OutsideArtifactView,
  outsideCardUrl,
  type OutsideDecideInput,
  type OutsideGiveInput,
  outsideHandle,
  outsideHost,
  outsideKeyProvider,
  type OutsideSetInput,
  type OutsideSignature,
  outsideState,
  type OutsideTaskState,
  type OutsideTaskView,
  signInAddress,
  unseenNamed,
} from "@invincible/core/a2a";
import { appName, type AskingApp, asShown, b64u, canonical, connectedApp, plainLine, shownExactly } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { A2ACallError, A2AClient, A2ADepthError, type Hide, readCard, type Target, type Wire, without } from "./client.ts";
import { CardSignatureError } from "./jws.ts";
import { A2ANetError, type Resolve, systemResolve } from "./net.ts";

/*
 * Outside agents as delegates (A2A, slice 1): agents of someone else's, added by their address, given tasks as your
 * agents are, their answers brought back as the task's result with a receipt.
 *
 *  - Added by you alone (the routes say so), its card read over https from its own origin and checked: its service at
 *    that origin or it is refused, its signature verified when it has one (and its key pinned), shown unsigned when not.
 *  - Sending is outward: a task waits for your yes unless you allowed that agent (your standing word, which you take back
 *    with one switch), and always where its words are a connected app's. Exactly its words are sent, and nothing else of
 *    yours: no name, no node, no memory.
 *  - What it says back is data: kept plain and bounded, never an instruction to your agent (who reads it fenced).
 *    Its question (input-required) waits for your answer in Needs you; its sign-in (auth-required) is yours to do, at
 *    its address, and it goes on once you say you have.
 *  - Its key, where you gave one, is the vault's, pinned to its origin and entered for it alone, put into each call at the
 *    moment it goes, and never anywhere else: not to a service its row doesn't say, not in what is kept of an answer.
 *  - Bounded: four tasks in hand with an agent, fifty sent its address a day, two hundred to all of them; a week of
 *    following one, whatever it answers.
 *
 * Kept in the node's private a2a.db (never replicated): the agents, their tasks, what was sent and what came back.
 */

export type Giver = "owner" | "primary";

export class OutsideError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    // (A card's or an answer's words may be in it: plain, a line, whatever it is printed on.)
    super(line(message, 1000));
  }
}

export interface OutsideDeps {
  path: string;
  vault: Pick<Vault, "info" | "reveal" | "unlocked">;
  ledger?: (entry: LedgerEntryInput) => void;
  fetch?: typeof fetch;
  resolve?: Resolve;
  now?: () => number;
  log: (line: string) => void;
  render?: (artifact: A2AArtifact) => OutsideArtifactView;
}

/** How long an ask waits for your answer before it lapses (unsent), and how long a task sent is followed. */
const ASK_TTL_MS = 24 * 3600_000;
const FOLLOW_MS = 7 * 24 * 3600_000;
const DAY_MS = 24 * 3600_000;
/** Between looks at a task under way: from 2 s, doubling to a minute; one waiting on you (its question, a sign-in), five. */
const LOOK_MIN_MS = 2000;
const LOOK_MAX_MS = 60_000;
const LOOK_WAITING_MS = 5 * 60_000;
/** A task being followed is written this often at most, however much its agent says, and so much a second of it. */
const WRITE_MS = 1000;
const WRITE_BYTES_A_SECOND = 8 * 1024;
/** Where nothing of yours waits to go: what an agent says of a task is nothing while an answer of yours does. */
const NOTHING_WAITS = " AND pending IS NULL";

interface AgentRow {
  id: string;
  name: string;
  origin: string;
  card_url: string;
  card: string;
  digest: string;
  signature: string;
  endpoint: string;
  binding: "JSONRPC" | "HTTP+JSON";
  tenant: string | null;
  network: number;
  allowed: number;
  key_secret: string | null;
  key_header: string | null;
  changes: string | null;
  added_at: number;
  refreshed_at: number;
  added_by: string;
}

interface TaskRow {
  id: string;
  agent: string;
  agent_name: string;
  host: string;
  title: string;
  goal: string;
  state: OutsideTaskState;
  given_by: Giver;
  conversation: string | null;
  remote_task: string | null;
  remote_context: string | null;
  said: string | null;
  question: string | null;
  sign_in: string | null;
  pending: string | null;
  skill: string | null;
  sent: string;
  sent_digest: string | null;
  got_digest: string | null;
  digest_note: string | null;
  card_digest: string;
  cost_usd: number | null;
  proof: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  ended_at: number | null;
  next_look: number | null;
  looks: number;
  /** The connected app whose words it is in (an AskingApp, as JSON), or null: no app's. */
  app: string | null;
}

/** What waits for your yes in a connected app's words, as withdrawing it reads it. */
export type AppsWaiting = Pick<OutsideTaskView, "id" | "goal"> & { app: AskingApp };

const digest = (value: unknown): string => b64u(createHash("sha256").update(canonical(value)).digest());
/** A digest taken once, as what it is of happens: null where it can't be (canonical() recurses), never thrown. */
const digestOrNull = (value: unknown): string | null => {
  try {
    return digest(value);
  } catch {
    return null;
  }
};
const taskId = (): string => `ot_${b64u(randomBytes(9))}`;
const line = (text: string, max: number): string => {
  const plain = plainLine(text);
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
};

/** Beside who gave it, the connected app whose words it is in. */
const askedBy = (app: AskingApp | undefined): string => (app ? `, asked for by ${connectedApp(app.name)}` : "");

export class OutsideAgents {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly wire: Wire;
  /** Each task whose next step is under way, and what ends it: never two at once for one task. */
  private readonly driving = new Map<string, { done: Promise<void>; stop: AbortController }>();
  private readonly listeners = new Set<() => void>();
  private readonly stopping = new AbortController();
  /** Writes since it opened, after when it opened: what the live stream's stamp says of it. */
  private writes = 0;
  private readonly opened = Date.now().toString(36);

  constructor(private readonly deps: OutsideDeps) {
    if (deps.path !== ":memory:" && !existsSync(deps.path)) closeSync(openSync(deps.path, "wx", 0o600));
    this.db = new Database(deps.path);
    this.db.exec("PRAGMA secure_delete = ON; PRAGMA busy_timeout = 1000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, origin TEXT NOT NULL, card_url TEXT NOT NULL, card TEXT NOT NULL,
        digest TEXT NOT NULL, signature TEXT NOT NULL, endpoint TEXT NOT NULL, binding TEXT NOT NULL, tenant TEXT,
        network INTEGER NOT NULL, allowed INTEGER NOT NULL, key_secret TEXT, key_header TEXT, changes TEXT,
        added_at INTEGER NOT NULL, refreshed_at INTEGER NOT NULL, added_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, agent_name TEXT NOT NULL, host TEXT NOT NULL, title TEXT NOT NULL,
        goal TEXT NOT NULL, state TEXT NOT NULL, given_by TEXT NOT NULL, conversation TEXT,
        remote_task TEXT, remote_context TEXT, said TEXT, question TEXT, sign_in TEXT,
        pending TEXT, skill TEXT,
        sent TEXT NOT NULL DEFAULT '[]', sent_digest TEXT, got_digest TEXT, digest_note TEXT, card_digest TEXT NOT NULL, cost_usd REAL, proof TEXT, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sent_at INTEGER, ended_at INTEGER,
        next_look INTEGER, looks INTEGER NOT NULL DEFAULT 0, app TEXT);
      -- (What came back of each, as it is shown and as it came, apart from where the task stands: SQLite writes a row whole,
      -- so a status a second beside a megabyte it holds would write the megabyte each time.)
      CREATE TABLE IF NOT EXISTS results (task TEXT PRIMARY KEY, views TEXT NOT NULL, raw TEXT NOT NULL);
      -- (Each task sent, where and when: the day's bounds count these, whatever becomes of the task's own row, or of its
      -- agent's: removed and added again under another name, it is the same address.)
      CREATE TABLE IF NOT EXISTS sends (origin TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sends_by_at ON sends (at);
      CREATE INDEX IF NOT EXISTS tasks_by_state ON tasks (state, next_look);
      CREATE INDEX IF NOT EXISTS tasks_by_agent ON tasks (agent, created_at);`);
    this.apart();
    if (!this.db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'app'").get()) this.db.exec("ALTER TABLE tasks ADD COLUMN app TEXT");
    this.now = deps.now ?? Date.now;
    this.wire = { fetch: deps.fetch ?? fetch, resolve: deps.resolve ?? systemResolve, signal: this.stopping.signal };
  }

  /** A database made before: what a task may name (its skill) is added, and a task's artifacts, once in its own row, are
   * put where they now are. */
  private apart(): void {
    const columns = new Set(this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('tasks')").all().map((c) => c.name));
    if (!columns.has("skill")) this.db.exec("ALTER TABLE tasks ADD COLUMN skill TEXT");
    if (!columns.has("artifacts") || !columns.has("raw_artifacts")) return;
    this.db.transaction(() => {
      this.db.exec("INSERT OR IGNORE INTO results (task, views, raw) SELECT id, artifacts, raw_artifacts FROM tasks WHERE artifacts != '[]' OR raw_artifacts != '[]'");
      this.db.exec("ALTER TABLE tasks DROP COLUMN artifacts; ALTER TABLE tasks DROP COLUMN raw_artifacts;");
    })();
  }

  /** An artifact as it is kept (core's artifactView; a test counts it). Each is rendered once, as it comes or changes. */
  private render(artifact: A2AArtifact): OutsideArtifactView {
    return (this.deps.render ?? artifactView)(artifact);
  }

  /** Told after every write (the live stream). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    this.writes++;
    for (const listener of this.listeners) listener();
  }

  /** Changes whenever anything of it is written. */
  version(): string {
    return `${this.opened}.${this.writes}`;
  }

  /** The node stops: every call under way ends (a task is looked at again when it starts), then the database closes. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled([...this.driving.values()].map((d) => d.done));
    this.db.close();
  }

  // ---- the agents ---------------------------------------------------------------------------------------------------

  private row(id: string): AgentRow {
    const row = this.db.query<AgentRow, [string]>("SELECT * FROM agents WHERE id = ?").get(id);
    if (!row) throw new OutsideError(404, `there is no outside agent ${id}`);
    return row;
  }

  private keyOf(row: AgentRow): OutsideAgentView["key"] {
    if (!row.key_secret) return null;
    const header = row.key_header ?? "authorization";
    const info = this.deps.vault.info(row.key_secret);
    const why = !info
      ? `${row.key_secret} isn't in the vault`
      : info.origin !== row.origin
        ? `${row.key_secret} is pinned to ${info.origin ?? "no address"}, not ${row.origin}: it is never sent there`
        : info.provider !== outsideKeyProvider(row.id)
          ? `${row.key_secret} wasn't entered for this agent (set it again with invincible a2a key ${row.id})`
          : !this.deps.vault.unlocked()
            ? "the vault is locked on this node"
            : null;
    return { secret: row.key_secret, header, ready: why === null, why };
  }

  private view(row: AgentRow): OutsideAgentView {
    const card = JSON.parse(row.card) as A2AAgentCard;
    const since = this.now() - DAY_MS;
    const inHand = this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM tasks WHERE agent = ? AND state NOT IN ('declined','completed','failed','canceled','rejected','unreachable')`).get(row.id)!.n;
    const sentToday = this.db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM sends WHERE origin = ? AND at >= ?").get(row.origin, since)!.n;
    return {
      id: row.id,
      name: line(card.name, 120),
      description: line(card.description, 1000),
      host: outsideHost(row.origin),
      origin: row.origin,
      cardUrl: row.card_url,
      endpoint: row.endpoint,
      binding: row.binding,
      version: line(card.version, 64),
      provider: card.provider ? { organization: line(card.provider.organization, 120), url: webAddress(card.provider.url) ?? "" } : null,
      documentationUrl: card.documentationUrl ? webAddress(card.documentationUrl) : null,
      skills: card.skills.map((s) => ({ id: line(s.id, 120), name: line(s.name, 120), description: line(s.description, 600), tags: s.tags.map((t) => line(t, 40)).slice(0, 12), examples: (s.examples ?? []).map((e) => line(e, 200)).slice(0, 6) })),
      streaming: card.capabilities.streaming === true,
      pushNotifications: card.capabilities.pushNotifications === true,
      security: Object.entries(card.securitySchemes ?? {}).map(([name, s]) => ({ name: line(name, 64), ...schemeWords(s) })),
      signature: plainSignature(JSON.parse(row.signature) as OutsideSignature),
      digest: row.digest,
      allowed: row.allowed === 1,
      changes: row.changes ? (JSON.parse(row.changes) as string[]) : null,
      network: row.network === 1,
      key: this.keyOf(row),
      addedAt: row.added_at,
      refreshedAt: row.refreshed_at,
      inHand,
      sentToday,
    };
  }

  agents(): OutsideAgentView[] {
    return this.db.query<AgentRow, []>("SELECT * FROM agents ORDER BY added_at, id").all().map((row) => this.view(row));
  }

  agent(id: string): OutsideAgentView {
    return this.view(this.row(id));
  }

  /** Reads and checks its card: where it is, its service at its origin, its signature. */
  private async read(cardUrl: string, origin: string, network: boolean): Promise<{ card: A2AAgentCard; digest: string; signature: OutsideSignature; endpoint: string; binding: "JSONRPC" | "HTTP+JSON"; tenant: string | null }> {
    let read;
    try {
      read = await readCard(cardUrl, origin, network, this.wire);
    } catch (error) {
      if (error instanceof A2ANetError || error instanceof A2ACallError || error instanceof CardSignatureError) throw new OutsideError(error instanceof A2ANetError ? error.status : 400, `${outsideHost(origin)}: ${error.message}`);
      throw error;
    }
    const chosen = chooseInterface(read.card, origin);
    if ("refused" in chosen) throw new OutsideError(400, `${outsideHost(origin)}: ${chosen.refused}`);
    return { card: read.card, digest: read.digest, signature: read.signature, endpoint: chosen.url, binding: chosen.binding, tenant: chosen.tenant };
  }

  async add(input: OutsideAddInput, by: string): Promise<OutsideAgentView> {
    const at = outsideCardUrl(input.url);
    if ("refused" in at) throw new OutsideError(400, at.refused);
    const room = () => {
      const count = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM agents").get()!.n;
      if (count >= A2A_LIMITS.agents) throw new OutsideError(409, `a node keeps ${A2A_LIMITS.agents} outside agents at most: remove one first`);
      const same = this.db.query<{ id: string }, [string]>("SELECT id FROM agents WHERE card_url = ?").get(at.card);
      if (same) throw new OutsideError(409, `it is already added, as ${same.id}`);
    };
    room();
    const network = input.network === true;
    const read = await this.read(at.card, at.origin, network);
    // (Looked at again: another may have been added while its card was read.)
    room();
    const taken = new Set(this.db.query<{ id: string }, []>("SELECT id FROM agents").all().map((r) => r.id));
    const id = outsideHandle(read.card.name, taken);
    const now = this.now();
    this.db
      .query("INSERT INTO agents (id, name, origin, card_url, card, digest, signature, endpoint, binding, tenant, network, allowed, key_secret, key_header, added_at, refreshed_at, added_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)")
      .run(id, line(read.card.name, 120), at.origin, at.card, JSON.stringify(read.card), read.digest, JSON.stringify(read.signature), read.endpoint, read.binding, read.tenant, network ? 1 : 0, 0, now, now, by);
    this.deps.ledger?.({ class: "create", resource: "a2a.agent", target: outsideHost(at.origin), verdict: "allow", reason: "you added an outside agent", detail: `${id} · ${read.signature.state} · card ${read.digest}` });
    this.changed();
    return this.agent(id);
  }

  /** Reads its card again from where it was added: its service still at its origin, its signing key still the one pinned. */
  async refresh(id: string): Promise<OutsideAgentView> {
    const asked = this.row(id);
    const read = await this.read(asked.card_url, asked.origin, asked.network === 1);
    const before = JSON.parse(asked.signature) as OutsideSignature;
    // (It may say back, on its card, the key it was called with: taken out where this node can read it now.)
    const hide = without(this.keyNow(asked));
    read.card = cardWithout(read.card, hide);
    read.signature = hide.value(read.signature) as OutsideSignature;
    if (before.state === "verified" && (read.signature.state !== "verified" || read.signature.thumbprint !== before.thumbprint)) {
      throw new OutsideError(409, `${outsideHost(asked.origin)}: its card is no longer signed by the key pinned when you added it: remove it and add it again to trust it as it is now`);
    }
    // What changed of what it is or does: any of it means it is no longer the agent you allowed, so it asks again, and
    // Needs you says what changed.
    const changes = cardChanges({ card: JSON.parse(asked.card) as A2AAgentCard, signature: before, endpoint: asked.endpoint, binding: asked.binding, tenant: asked.tenant }, read);
    // (What you did while it was read stands: whether it may be sent tasks, and what you answered of its changes, are
    // taken as they now are; and it is written only where it is still the agent, and the card, it was read for.)
    const now = this.db.query<Pick<AgentRow, "allowed" | "changes">, [string]>("SELECT allowed, changes FROM agents WHERE id = ?").get(id);
    const kept = changes.length ? [...new Set([...(now?.changes ? (JSON.parse(now.changes) as string[]) : []), ...changes])] : null;
    const wrote = this.db
      .query("UPDATE agents SET card = ?, digest = ?, signature = ?, endpoint = ?, binding = ?, tenant = ?, refreshed_at = ?, allowed = CASE WHEN ? THEN 0 ELSE allowed END, changes = COALESCE(?, changes) WHERE id = ? AND added_at = ? AND card_url = ? AND digest = ?")
      .run(JSON.stringify(read.card), read.digest, JSON.stringify(read.signature), read.endpoint, read.binding, read.tenant, this.now(), changes.length ? 1 : 0, kept ? JSON.stringify(kept) : null, id, asked.added_at, asked.card_url, asked.digest);
    if (!wrote.changes) throw new OutsideError(409, `${id} changed while it was read: read it again`);
    if (read.digest !== asked.digest) {
      this.deps.ledger?.({ class: "modify", resource: "a2a.agent", target: outsideHost(asked.origin), verdict: changes.length ? "ask" : "allow", reason: `its card changed: ${changes.length ? changes.join(", ") : "only its version, links or examples"}${changes.length && now?.allowed ? "; it is no longer sent tasks without asking" : ""}`, detail: `${id} · card ${asked.digest} → ${read.digest}` });
    }
    this.changed();
    return this.agent(id);
  }

  set(input: OutsideSetInput): OutsideAgentView {
    const row = this.row(input.id);
    // (Your word on it, either way, is your answer to what its card changed.)
    if (input.allow !== undefined && row.changes) this.db.query("UPDATE agents SET changes = NULL WHERE id = ?").run(row.id);
    if (input.allow !== undefined && (input.allow ? 1 : 0) !== row.allowed) {
      this.db.query("UPDATE agents SET allowed = ? WHERE id = ?").run(input.allow ? 1 : 0, row.id);
      this.deps.ledger?.({ class: "modify", resource: "a2a.agent", target: outsideHost(row.origin), verdict: "allow", reason: input.allow ? "you allowed it to be sent tasks without asking" : "sending to it asks you again", detail: row.id });
    }
    if (input.key === null) this.db.query("UPDATE agents SET key_secret = NULL, key_header = NULL WHERE id = ?").run(row.id);
    else if (input.key) {
      const header = input.key.header ?? keyHeader(JSON.parse(row.card) as A2AAgentCard);
      this.db.query("UPDATE agents SET key_secret = ?, key_header = ? WHERE id = ?").run(input.key.secret, header, row.id);
    }
    this.changed();
    return this.agent(row.id);
  }

  /** Gone from the list; its tasks stay, as they ended (one under way is let go of, never sent again). */
  remove(id: string): void {
    const row = this.row(id);
    this.db.query("DELETE FROM agents WHERE id = ?").run(id);
    for (const task of this.db.query<{ id: string; state: OutsideTaskState }, [string]>("SELECT id, state FROM tasks WHERE agent = ? AND ended_at IS NULL").all(id)) this.letLoose(task.id, { state: task.state === "asks" ? "declined" : "unreachable", error: "its agent was removed" });
    this.deps.ledger?.({ class: "delete", resource: "a2a.agent", target: outsideHost(row.origin), verdict: "approved", reason: "you removed an outside agent", detail: id });
    this.changed();
  }

  // ---- its tasks ----------------------------------------------------------------------------------------------------

  private taskRow(id: string): TaskRow {
    const row = this.db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(id);
    if (!row) throw new OutsideError(404, `there is no task ${id} given to an outside agent`);
    return row;
  }

  private taskView(row: TaskRow, views: string | null): OutsideTaskView {
    const proof = row.proof ? (JSON.parse(row.proof) as { verified: boolean; line: string }) : null;
    return {
      id: row.id,
      agent: row.agent,
      agentName: row.agent_name,
      host: row.host,
      // (Where a node of before kept them as they came: what the title hides is taken out, what the goal does is said.)
      title: line(row.title, 200),
      goal: shownExactly(row.goal),
      skill: row.skill === null ? null : shownExactly(row.skill),
      state: row.state,
      givenBy: row.given_by,
      ...(row.app ? { app: JSON.parse(row.app) as AskingApp } : {}),
      conversation: row.conversation,
      remote: row.remote_task ? { taskId: plainLine(row.remote_task), contextId: row.remote_context === null ? null : plainLine(row.remote_context) } : null,
      said: row.said,
      question: row.question,
      signIn: row.sign_in ? (JSON.parse(row.sign_in) as { what: string; url: string | null }) : null,
      artifacts: views ? (JSON.parse(views) as OutsideArtifactView[]) : [],
      // (Its digests as they were taken, never worked out again here: a row that couldn't be digested still lists.)
      receipt: { sent: row.sent_digest, got: row.got_digest, note: row.digest_note, card: row.card_digest, costUsd: row.cost_usd, proof, endedAt: row.ended_at },
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** The latest, and every one that hasn't ended, in short (task() says one in full): so many bytes of what it says of
   * itself and of its first artifacts' words, and no file; of one that waits for you, what it waits for is whole (exactly
   * what would go, its question, its sign-in). */
  tasks(limit = 100): OutsideTaskView[] {
    const rows = this.db.query<TaskRow & { views: string | null }, [number]>("SELECT tasks.*, results.views FROM tasks LEFT JOIN results ON results.task = tasks.id WHERE ended_at IS NULL OR id IN (SELECT id FROM tasks ORDER BY created_at DESC, id LIMIT ?) ORDER BY created_at DESC, id").all(limit);
    const short = (text: string) => bytesOf(text, A2A_LIMITS.listedLine);
    const shortOr = (text: string | null) => (text === null ? null : short(text));
    return rows.map(({ views, ...row }) => {
      const view = this.taskView(row, views);
      const waits = view.state === "asks" || view.state === "input-required" || view.state === "auth-required";
      let left: number = A2A_LIMITS.listed;
      return {
        ...view,
        agentName: short(view.agentName),
        title: short(view.title),
        goal: waits ? view.goal : short(view.goal),
        skill: waits ? view.skill : shortOr(view.skill),
        remote: view.remote && { taskId: short(view.remote.taskId), contextId: shortOr(view.remote.contextId) },
        said: shortOr(view.said),
        question: waits ? view.question : null,
        signIn: waits ? view.signIn : null,
        error: shortOr(view.error),
        artifacts: view.artifacts.slice(0, 2).map((a) => {
          const text = bytesOf(a.text, left);
          left = Math.max(0, left - Buffer.byteLength(text));
          return { id: short(a.id), name: shortOr(a.name), text, cut: a.cut || text !== a.text || a.files.length > 0, files: [] };
        }),
      };
    });
  }

  task(id: string): OutsideTaskView {
    return this.taskView(this.taskRow(id), this.results(id)?.views ?? null);
  }

  private results(id: string): { views: string; raw: string } | null {
    return this.db.query<{ views: string; raw: string }, [string]>("SELECT views, raw FROM results WHERE task = ?").get(id);
  }

  private update(id: string, fields: Partial<Omit<TaskRow, "id">>, where = ""): boolean {
    const entries = Object.entries({ ...fields, updated_at: this.now() });
    const wrote = this.db.query(`UPDATE tasks SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?${where}`).run(...(entries.map(([, v]) => v) as (string | number | null)[]), id).changes > 0;
    if (wrote) this.changed();
    return wrote;
  }

  /** Written only while it hasn't ended: what an agent says of a task you canceled, or whose agent you removed, is nothing. */
  private updateLive(id: string, fields: Partial<Omit<TaskRow, "id">>, and = ""): boolean {
    return this.update(id, fields, ` AND state NOT IN (${[...OUTSIDE_ENDED].map((state) => `'${state}'`).join(", ")})${and}`);
  }

  /**
   * Words for an outside agent, as they are kept, shown and sent: the same each time (asShown). Refused where they hold what
   * can't be seen, which would go and never be shown, and then where they hold a secret.
   */
  private words(given: string): string {
    const { text, unseen } = asShown(given);
    const key = holdsSecret(given) ? "it looks like it holds a key or a password: a key goes in the vault, never in what an outside agent is sent" : null;
    const hidden = unseen.length ? `it holds characters that can't be seen (${unseenNamed(unseen)}): exactly what is shown is what's sent, so write it again without them` : null;
    if (hidden || key) throw new OutsideError(422, [hidden, key].filter(Boolean).join("; and besides, "));
    return text;
  }

  /**
   * A task for one, given by you, or by your agent: `app`, where its words are a connected app's (TeamService.appsWords).
   * Those wait for your yes whatever you allowed: you allowed your agent's words to go without asking, never an app's.
   */
  give(input: OutsideGiveInput, by: Giver, app?: AskingApp): OutsideTaskView {
    const agent = this.row(input.agent);
    const goal = this.words(input.goal);
    if (input.skill !== undefined) this.words(input.skill);
    // (A skill it names goes out with its words, so it is one its card offers: never words of anyone's own.)
    if (input.skill !== undefined && !offers(JSON.parse(agent.card) as A2AAgentCard, input.skill)) throw new OutsideError(422, "its card offers no skill by that id");
    const view = this.view(agent);
    if (view.inHand >= A2A_LIMITS.inHand) throw new OutsideError(429, `${view.name} has ${view.inHand} tasks in hand already (${A2A_LIMITS.inHand} at most): one must end first`);
    this.withinDay(agent);
    const id = taskId();
    const now = this.now();
    const state: OutsideTaskState = agent.allowed === 1 && !app ? "sending" : "asks";
    const title = line(input.title ?? "", 200) || line(goal.split("\n")[0]!, 80);
    this.db
      .query("INSERT INTO tasks (id, agent, agent_name, host, title, goal, state, given_by, conversation, pending, skill, card_digest, created_at, updated_at, app) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, agent.id, agent.name, outsideHost(agent.origin), title, goal, state, by, input.conversation ?? null, goal, input.skill ?? null, agent.digest, now, now, app ? JSON.stringify(app) : null);
    const target = `${agent.id} ${outsideHost(agent.origin)}`;
    const detail = `${id} · given by ${by === "owner" ? "you" : "your agent"}${askedBy(app)}${input.skill === undefined ? "" : ` · skill ${input.skill}`}`;
    if (state === "asks") this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "ask", reason: "sending a task to an outside agent waits for your yes", detail });
    else this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "allow", reason: "you allowed this agent to be sent tasks without asking", detail });
    this.changed();
    if (state === "sending") void this.drive(id);
    return this.task(id);
  }

  /** Fifty sent to one address in 24 hours, two hundred to all of them: what bounds its cost when it bills a key of yours. */
  private withinDay(agent: AgentRow): void {
    const since = this.now() - DAY_MS;
    // (What was sent, kept apart from the tasks and by address, so neither forgetting one nor removing its agent gives a
    // place back; and what waits to be.)
    const one = this.db.query<{ n: number }, [string, number, string]>("SELECT (SELECT COUNT(*) FROM sends WHERE origin = ? AND at >= ?) + (SELECT COUNT(*) FROM tasks JOIN agents ON agents.id = tasks.agent WHERE agents.origin = ? AND tasks.sent_at IS NULL AND tasks.state IN ('asks','sending')) AS n").get(agent.origin, since, agent.origin)!.n;
    if (one >= A2A_LIMITS.perAgentDaily) throw new OutsideError(429, `${line(agent.name, 120)} was sent ${A2A_LIMITS.perAgentDaily} tasks in the last 24 hours, the most a day`);
    const all = this.db.query<{ n: number }, [number]>("SELECT (SELECT COUNT(*) FROM sends WHERE at >= ?) + (SELECT COUNT(*) FROM tasks WHERE sent_at IS NULL AND state IN ('asks','sending')) AS n").get(since)!.n;
    if (all >= A2A_LIMITS.perNodeDaily) throw new OutsideError(429, `outside agents were sent ${A2A_LIMITS.perNodeDaily} tasks in the last 24 hours, the most a day`);
  }

  /**
   * Your yes or no to sending it; `always`: and allow this agent from now on. Yours alone (the route says so). A yes to a
   * connected app's words says whose they are (`app`), as any of its asks' does, and is for these alone.
   */
  decide(input: OutsideDecideInput, by: string): OutsideTaskView {
    const row = this.taskRow(input.task);
    if (row.state !== "asks") throw new OutsideError(409, `${row.id} doesn't wait for your yes (it is ${row.state})`);
    const target = `${row.agent} ${row.host}`;
    if (!input.approve) {
      this.end(row.id, { state: "declined" });
      this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "deny", reason: "you said no: it was never sent", detail: `${row.id} · ${by}` });
      return this.task(row.id);
    }
    const app = row.app ? (JSON.parse(row.app) as AskingApp) : undefined;
    if (app && input.app !== app.id) throw new OutsideError(400, `${appName(app.name)}, an app you connected, asked for this. Update this app or the CLI to approve it: yours doesn't say so yet.`);
    if (!app && input.app !== undefined) throw new OutsideError(400, "no connected app asked for that: your yes names one");
    if (app && input.always) throw new OutsideError(400, "A connected app's words are asked each time: your yes is for these alone (what you allow an agent to be sent is your agent's).");
    const agent = this.row(row.agent);
    if (input.always) this.set({ id: agent.id, allow: true });
    this.update(row.id, { state: "sending" });
    this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "approved", reason: "you said yes to sending it", detail: `${row.id} · ${by}${askedBy(app)}` });
    void this.drive(row.id);
    return this.task(row.id);
  }

  /** What waits for your yes in a connected app's words. */
  appsWaiting(): AppsWaiting[] {
    return this.db
      .query<{ id: string; goal: string; app: string }, []>("SELECT id, goal, app FROM tasks WHERE state = 'asks' AND app IS NOT NULL")
      .all()
      .map((row) => ({ ...row, app: JSON.parse(row.app) as AskingApp }));
  }

  /** One that waits for your yes, taken back by no word of yours (its app's access has ended): it is never sent. */
  withdraw(id: string, why: string): void {
    const row = this.taskRow(id);
    if (row.state !== "asks") return;
    this.end(id, { state: "declined", error: why });
    this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "deny", reason: why, detail: id });
  }

  /** Your answer to its question (or to what its sign-in asked): your own words, sent as the task's next message. */
  async answer(input: OutsideAnswerInput, by: string): Promise<OutsideTaskView> {
    const row = this.taskRow(input.task);
    if (row.state !== "input-required" && row.state !== "auth-required") throw new OutsideError(409, `${row.id} isn't waiting for an answer (it is ${row.state})`);
    const text = this.words(input.text);
    this.update(row.id, { state: "sending", pending: text, error: null, looks: 0 });
    this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "your answer to its question, in your words", detail: `${row.id} · ${by}` });
    void this.anew(row.id);
    return this.task(row.id);
  }

  /** You signed in where it asked: it is looked at again now. */
  signedIn(input: { task: string }, by: string): OutsideTaskView {
    const row = this.taskRow(input.task);
    if (row.state !== "auth-required") throw new OutsideError(409, `${row.id} isn't waiting for a sign-in (it is ${row.state})`);
    this.update(row.id, { next_look: this.now(), looks: 0 });
    this.deps.log(`a2a: ${by} signed in for ${row.id}; looking at it again`);
    void this.anew(row.id);
    return this.task(row.id);
  }

  /** Forget a task that ended: its row is gone from a2a.db (its ledger lines stay). Yours alone (the route says so). */
  forget(input: { task: string }, by: string): void {
    const row = this.taskRow(input.task);
    if (!OUTSIDE_ENDED.has(row.state)) throw new OutsideError(409, `${row.id} hasn't ended (it is ${row.state}): cancel it first`);
    this.db.query("DELETE FROM tasks WHERE id = ?").run(row.id);
    this.db.query("DELETE FROM results WHERE task = ?").run(row.id);
    this.deps.ledger?.({ class: "delete", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "you forgot a task given to an outside agent", detail: `${row.id} · ${by}` });
    this.changed();
  }

  async cancel(input: { task: string }, by: string): Promise<OutsideTaskView> {
    const row = this.taskRow(input.task);
    if (OUTSIDE_ENDED.has(row.state)) throw new OutsideError(409, `${row.id} has ended (${row.state})`);
    if (row.state === "asks" || !row.remote_task) {
      this.letLoose(row.id, { state: row.state === "asks" ? "declined" : "canceled" });
      return this.task(row.id);
    }
    let answer: A2ATask;
    const client = this.client(this.row(row.agent));
    try {
      answer = await client.cancel(row.remote_task);
    } catch (error) {
      throw new OutsideError(502, `${row.host} didn't cancel it: ${(error as Error).message}`);
    }
    // (Held only now: what its stream brought while it was asked stays.)
    const held = this.hold(row.id);
    held.hide = () => client.hide;
    this.apply(held, { task: answer });
    this.write(held);
    if (held.end) this.driving.get(row.id)?.stop.abort();
    this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "you canceled it", detail: `${row.id} · ${by}` });
    return this.task(row.id);
  }

  // ---- the work: sending and following ------------------------------------------------------------------------------

  /**
   * The key an agent's calls carry, read as one goes, or null where it has none: never what `agent` was read as alone.
   * Its row as it now is says which key and which origin, and the service called must be at that origin.
   */
  private carried(agent: AgentRow): { header: string; value: string; key: string } | null {
    const row = this.db.query<AgentRow, [string]>("SELECT * FROM agents WHERE id = ?").get(agent.id);
    if (!agent.key_secret && !row?.key_secret) return null;
    const refuse = (why: string): never => {
      throw new OutsideError(424, `its key isn't ready: ${why}`);
    };
    if (!row || new URL(agent.endpoint).origin !== row.origin) return refuse("it isn't where it was when this began");
    const key = this.keyOf(row);
    if (!key) return null;
    if (!key.ready) return refuse(key.why ?? "it can't be read");
    let value: string;
    try {
      value = this.deps.vault.reveal(key.secret).trim();
    } catch {
      // (In words of its own: what the vault threw isn't said.)
      return refuse("the vault couldn't give it");
    }
    if (!/^[\x21-\x7e]+$/.test(value)) return refuse("it holds a character a call can't carry: enter it again");
    return { header: key.header, value: key.header === "authorization" ? `Bearer ${value}` : value, key: value };
  }

  /** An agent's key, where it has one this node can read now. */
  private keyNow(agent: AgentRow): string | undefined {
    try {
      return this.carried(agent)?.key;
    } catch {
      return undefined;
    }
  }

  private client(agent: AgentRow, stop?: AbortSignal): A2AClient {
    const target: Target = {
      origin: agent.origin,
      endpoint: agent.endpoint,
      binding: agent.binding,
      tenant: agent.tenant,
      network: agent.network === 1,
      auth: () => this.carried(agent),
    };
    return new A2AClient(target, stop ? { ...this.wire, signal: AbortSignal.any([this.stopping.signal, stop]) } : this.wire);
  }

  /**
   * Moves what is due: an ask unanswered for a day lapses; what waits to be sent is sent; what is under way is looked at
   * when its look is due (`force`: now). Resolves when the work it started has rested.
   */
  async tick(opts: { force?: boolean; wait?: boolean } = {}): Promise<void> {
    if (this.stopping.signal.aborted) return;
    const now = this.now();
    const lapsed = this.db.query<{ id: string }, [number]>("SELECT id FROM tasks WHERE state = 'asks' AND created_at <= ?").all(now - ASK_TTL_MS);
    for (const { id } of lapsed) this.end(id, { state: "declined", error: "no answer within a day: it was never sent" });
    // (Whatever a look at it is doing, or that it has none to come: a task is followed a week and no longer.)
    const over = this.db.query<{ id: string }, [number]>("SELECT id FROM tasks WHERE ended_at IS NULL AND sent_at IS NOT NULL AND sent_at <= ?").all(now - FOLLOW_MS);
    for (const { id } of over) this.letLoose(id, { state: "unreachable", error: "it hadn't ended after a week, so it is no longer followed" });
    const due = this.db
      .query<{ id: string }, [number]>(`SELECT id FROM tasks WHERE state = 'sending' OR (state IN ('submitted','working','input-required','auth-required') AND remote_task IS NOT NULL AND next_look IS NOT NULL AND next_look <= ?) ORDER BY updated_at`)
      .all(opts.force ? Number.MAX_SAFE_INTEGER : now)
      .filter(({ id }) => !this.driving.has(id));
    for (const { id } of due) void this.drive(id);
    if (opts.wait !== false) await Promise.all([...this.driving.values()].map((d) => d.done));
  }

  /** One task's next step: its words sent, or a look at it. Never two at once for one task. */
  private drive(id: string): Promise<void> {
    const under = this.driving.get(id);
    if (under) return under.done;
    if (this.stopping.signal.aborted) return Promise.resolve();
    const stop = new AbortController();
    const done = this.step(id, stop.signal).finally(() => this.driving.delete(id));
    this.driving.set(id, { done, stop });
    return done;
  }

  /** Its next step from now: what is under way for it is let go of first (a look may hold its stream open an hour). */
  private async anew(id: string): Promise<void> {
    const under = this.driving.get(id);
    if (under) {
      under.stop.abort();
      await under.done;
    }
    await this.drive(id);
  }

  /** A task ends: what waited to go, its next look and what came back raw are kept no longer, whoever ended it. */
  private end(id: string, fields: Partial<Omit<TaskRow, "id">>): boolean {
    const wrote = this.updateLive(id, { pending: null, next_look: null, ended_at: this.now(), ...fields });
    if (!wrote) return false;
    this.db.query("UPDATE results SET raw = '[]' WHERE task = ? AND raw != '[]'").run(id);
    this.letGo();
    return true;
  }

  /** It ends here, whatever its agent does: the call under way for it is let go of too. */
  private letLoose(id: string, fields: Partial<Omit<TaskRow, "id">>): void {
    this.end(id, fields);
    this.driving.get(id)?.stop.abort();
  }

  private async step(id: string, stop: AbortSignal): Promise<void> {
    try {
      const row = this.taskRow(id);
      if (OUTSIDE_ENDED.has(row.state)) return;
      const agent = this.db.query<AgentRow, [string]>("SELECT * FROM agents WHERE id = ?").get(row.agent);
      if (!agent) {
        this.end(id, { state: "unreachable", error: "its agent was removed" });
        return;
      }
      if (row.state === "sending") await this.send(row, agent, stop);
      else await this.look(row, agent, stop);
    } catch (error) {
      this.deps.log(`a2a: ${id}: ${(error as Error).message}`);
    }
  }

  private async send(row: TaskRow, agent: AgentRow, stop: AbortSignal): Promise<void> {
    // (Its words went out before this node stopped, and it never came to the answer: never sent twice, whatever it was.)
    if (row.pending === null) return this.cutOff(row);
    const first = !row.remote_task;
    let words: string;
    // (A key it names that isn't ready sends nothing, nor do words kept by a node that took them as they were: said, and
    // nothing is recorded as sent.)
    try {
      words = this.words(row.pending);
      this.carried(agent);
    } catch (error) {
      const why = line((error as Error).message, 400);
      if (first) this.end(row.id, { state: "unreachable", error: why });
      else this.waitAgain(row.id, `your answer wasn't sent: ${why}`);
      return;
    }
    const message: A2AMessage = {
      messageId: randomUUID(),
      role: "ROLE_USER",
      parts: [{ text: words }],
      ...(row.skill && !row.remote_task ? { metadata: { skill: row.skill } } : {}),
      ...(row.remote_task ? { taskId: row.remote_task, ...(row.remote_context ? { contextId: row.remote_context } : {}) } : {}),
    };
    const card = JSON.parse(agent.card) as A2AAgentCard;
    // (Read again since it was given, its card may no longer offer the skill you were shown.)
    if (first && row.skill !== null && !offers(card, row.skill)) {
      this.end(row.id, { state: "unreachable", error: "its card no longer offers the skill this names: it wasn't sent" });
      return;
    }
    const request: A2ASendRequest = { message, configuration: { returnImmediately: true, historyLength: 0, acceptedOutputModes: ["text/plain", "application/json"] } };
    // What goes, when, and to which card, is kept before it goes, and what waited to go is let go of: a call that fails
    // after the agent read it still counts in the day's bounds, its receipt says what went, and a node that stops here
    // never sends it again.
    const sent = [...(JSON.parse(row.sent) as string[]), words];
    const now = this.now();
    this.db.transaction(() => {
      if (first) {
        this.db.query("DELETE FROM sends WHERE at < ?").run(now - 2 * DAY_MS);
        this.db.query("INSERT INTO sends (origin, at) VALUES (?, ?)").run(agent.origin, now);
      }
      this.update(row.id, { sent: JSON.stringify(sent), sent_digest: digestOrNull(row.skill === null ? sent : { skill: row.skill, sent }), sent_at: row.sent_at ?? now, card_digest: first ? agent.digest : row.card_digest, pending: null });
    })();
    const held = this.hold(row.id);
    try {
      const client = this.client(agent, stop);
      held.hide = () => client.hide;
      if (card.capabilities.streaming === true) await this.follow(held, client.stream(request));
      else {
        const answer = await client.send(request);
        this.apply(held, answer.task ? { task: answer.task } : { message: answer.message! });
        this.write(held);
      }
      if (!held.heard) throw new A2ACallError("what it answered was nothing, or of another task");
      this.schedule(row.id);
    } catch (error) {
      this.write(held);
      const why = line((error as Error).message, 400);
      const at = this.taskRow(row.id);
      if (OUTSIDE_ENDED.has(at.state)) return;
      if (error instanceof A2ADepthError) this.end(row.id, { state: "unreachable", error: why });
      else if (!first && !held.heard) this.waitAgain(row.id, `your answer couldn't be sent (it may have reached it): ${why}`);
      // (A stream that broke after the task was heard of: it is followed from here.)
      else if (at.remote_task) this.update(row.id, { ...(at.state === "sending" ? { state: "working" as const } : {}), error: null, next_look: this.now() + LOOK_MIN_MS });
      else this.end(row.id, { state: "unreachable", error: line(`${why} (what was sent may have reached it)`, 500) });
    }
  }

  /** A send this node was stopped in the middle of: its words may have reached the agent, and are never sent again. */
  private cutOff(row: TaskRow): void {
    const why = "this node stopped while it was being sent: what was sent may have reached it, and is never sent twice";
    if (row.remote_task) this.waitAgain(row.id, why);
    else this.end(row.id, { state: "unreachable", error: why });
  }

  /** An answer of yours that didn't go, or may not have: it waits for you again, saying why, and is looked at meanwhile. */
  private waitAgain(id: string, why: string): void {
    const row = this.taskRow(id);
    this.update(id, { state: row.question ? "input-required" : row.sign_in ? "auth-required" : "working", pending: null, error: line(why, 500), next_look: this.now() + LOOK_MIN_MS });
  }

  /** A look at a task under way: it as it stands (GetTask), and while its agent works on it and streams, its events from
   * then. (Never only its events: A2A refuses a subscription to a task that ended, which would never be brought back.) */
  private async look(row: TaskRow, agent: AgentRow, stop: AbortSignal): Promise<void> {
    const card = JSON.parse(agent.card) as A2AAgentCard;
    const held = this.hold(row.id);
    try {
      const client = this.client(agent, stop);
      held.hide = () => client.hide;
      const on = this.apply(held, { task: await client.get(row.remote_task!) });
      if (on && this.write(held) && card.capabilities.streaming === true) await this.follow(held, client.subscribe(row.remote_task!));
      this.write(held);
      this.updateLive(row.id, { looks: row.looks + 1, error: null });
    } catch (error) {
      this.write(held);
      // (Let go of, for an answer of yours or its end: that says what becomes of it.)
      if (stop.aborted) return;
      if (error instanceof A2ADepthError) this.end(row.id, { state: "unreachable", error: line(error.message, 300) });
      else if (error instanceof A2ACallError && error.reason === "TASK_NOT_FOUND") this.end(row.id, { state: "unreachable", error: "it no longer knows this task" });
      else this.updateLive(row.id, { looks: row.looks + 1, error: `couldn't look at it: ${line((error as Error).message, 300)}` });
    }
    this.schedule(row.id);
  }

  /** When it is next looked at: soon while it works, every five minutes while it waits on you, never once it ended. */
  private schedule(id: string): void {
    const row = this.db.query<Pick<TaskRow, "state" | "remote_task" | "next_look" | "looks">, [string]>("SELECT state, remote_task, next_look, looks FROM tasks WHERE id = ?").get(id);
    if (!row) return;
    if (OUTSIDE_ENDED.has(row.state) || !row.remote_task) {
      if (row.next_look !== null) this.update(id, { next_look: null });
      return;
    }
    const waiting = row.state === "input-required" || row.state === "auth-required";
    const delay = waiting ? LOOK_WAITING_MS : Math.min(LOOK_MAX_MS, LOOK_MIN_MS * 2 ** Math.min(row.looks, 10));
    this.update(id, { next_look: this.now() + delay });
  }

  // ---- what the agent says of a task ---------------------------------------------------------------------------------

  /**
   * A stream of a task's events, held in memory as they come and written at most once a second (and as it ends or waits
   * on you): an event costs what it carries, never what the task already holds. What waits its turn is written then, though
   * nothing more came. It is let go of once the task ended or waits on you (a stream left open would hold your answer
   * back), after A2A_LIMITS.events of them, and the node goes on answering meanwhile. Whether anything came.
   */
  private async follow(held: Held, stream: AsyncGenerator<A2AStreamResponse>): Promise<boolean> {
    let n = 0;
    let turn: ReturnType<typeof setTimeout> | undefined;
    const dueAt = () => (held.dirty ? held.nextWrite : held.results ? Math.max(held.nextWrite, held.nextResults) : null);
    /** Writes what is due; false where the task ended meanwhile. */
    const flush = (): boolean => {
      const at = dueAt();
      if (at === null || this.now() < at) return true;
      return this.write(held, this.now() >= held.nextResults);
    };
    const later = (): void => {
      const at = dueAt();
      if (turn || at === null) return;
      turn = setTimeout(() => {
        turn = undefined;
        try {
          if (flush()) later();
        } catch (error) {
          // (The database was held by something else: what waits is written at its next turn.)
          this.deps.log(`a2a: ${held.id} couldn't be written: ${(error as Error).message}`);
          held.nextWrite = this.now() + WRITE_MS;
          later();
        }
      }, Math.max(1, at - this.now()));
    };
    try {
      for await (const event of stream) {
        const on = this.apply(held, event);
        if (!on || ++n >= A2A_LIMITS.events || !flush()) break;
        later();
        if (n % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      clearTimeout(turn);
    }
    this.write(held);
    return held.heard;
  }

  /** A task as it is being followed: what the database holds of it, read once. */
  private hold(id: string): Held {
    const row = this.taskRow(id);
    const kept = this.results(id);
    const raw = (kept ? JSON.parse(kept.raw) : []) as A2AArtifact[];
    const sizes = raw.map((a) => JSON.stringify(a).length);
    return {
      id,
      state: row.state,
      remoteTask: row.remote_task,
      remoteContext: row.remote_context,
      said: row.said,
      question: row.question,
      signIn: row.sign_in,
      raw,
      at: new Map(raw.map((a, i) => [a.artifactId, i])),
      sizes,
      total: sizes.reduce((sum, n) => sum + n, 0),
      views: (kept ? JSON.parse(kept.views) : []) as OutsideArtifactView[],
      changed: new Set(),
      hide: () => without(undefined),
      heard: false,
      dirty: false,
      results: false,
      base: row.goal.length + row.sent.length,
      nextWrite: this.now() + WRITE_MS,
      nextResults: this.now() + WRITE_MS,
      end: null,
    };
  }

  /** What the agent said of the task, taken into what is held of it: its state, its words, its artifacts. Only events of
   * this task are taken, and none once it ended. Whether to go on listening (not once it ended or waits on you). */
  private apply(held: Held, event: A2AStreamResponse | { task: A2ATask } | { message: A2AMessage }): boolean {
    if (held.end) return false;
    if ("task" in event && event.task) {
      const task = event.task;
      if (held.remoteTask && task.id !== held.remoteTask) return true;
      this.known(held, task.id, task.contextId ?? held.remoteContext);
      if (task.artifacts) this.takeArtifacts(held, task.artifacts);
      return this.status(held, task.status.state, task.status.message, task.metadata);
    }
    if ("message" in event && event.message) {
      if (held.remoteTask && event.message.taskId !== undefined && event.message.taskId !== held.remoteTask) return true;
      const words = messageWords(event.message, A2A_LIMITS.artifactText);
      held.heard = held.dirty = true;
      held.said = words ? line(words, A2A_LIMITS.said) : held.said;
      if (held.remoteTask) {
        if (held.state !== "sending") return true;
        // (Your answer, answered with words and no task: the task goes on, and where it stands is looked at.)
        held.state = "working";
        held.question = held.signIn = null;
        return false;
      }
      // (It answered at once, with no task: its answer is the result.)
      this.takeArtifacts(held, [{ artifactId: "answer", name: "Its answer", parts: event.message.parts }]);
      held.end = { state: "completed", metadata: event.message.metadata };
      return false;
    }
    if ("statusUpdate" in event && event.statusUpdate) {
      const update = event.statusUpdate;
      if (held.remoteTask && update.taskId !== held.remoteTask) return true;
      this.known(held, update.taskId, update.contextId);
      return this.status(held, update.status.state, update.status.message, update.metadata);
    }
    if ("artifactUpdate" in event && event.artifactUpdate) {
      const update = event.artifactUpdate;
      if (held.remoteTask && update.taskId !== held.remoteTask) return true;
      this.known(held, update.taskId, update.contextId);
      this.takeUpdate(held, update.artifact, update.append === true);
    }
    return true;
  }

  /** The task is known by its id there: kept at once, and when it is next looked at, so a node that is killed follows it
   * again. Once for a task, or for an answer of yours (its context is the first it gave): nothing else is written as it comes. */
  private known(held: Held, task: string, context: string | null): void {
    held.heard = true;
    if (held.remoteTask !== null && held.state !== "sending") return;
    held.remoteTask = task;
    held.remoteContext ??= context;
    if (held.state === "sending") held.state = "submitted";
    held.nextWrite = this.now() + WRITE_MS;
    this.updateLive(held.id, { remote_task: task, remote_context: held.remoteContext, state: held.state, next_look: this.now() + LOOK_MIN_MS }, NOTHING_WAITS);
  }

  /** All its artifacts, as a task carries them: rendered, and written, only where they changed. */
  private takeArtifacts(held: Held, artifacts: readonly A2AArtifact[]): void {
    if (artifacts.length === held.raw.length && artifacts.every((a, i) => JSON.stringify(a) === JSON.stringify(held.raw[i]))) return;
    const before = new Map(held.raw.map((a, i) => [JSON.stringify(a), held.views[i]]));
    held.raw = [...artifacts];
    held.at = new Map(held.raw.map((a, i) => [a.artifactId, i]));
    held.sizes = held.raw.map((a) => JSON.stringify(a).length);
    held.total = held.sizes.reduce((sum, n) => sum + n, 0);
    held.views = held.raw.map((a) => before.get(JSON.stringify(a)) ?? this.render(a));
    held.changed.clear();
    held.results = true;
  }

  /** One artifact as a stream brings it, new, in place of it or after what it held: within what an answer may hold. */
  private takeUpdate(held: Held, artifact: A2AArtifact, append: boolean): void {
    const size = JSON.stringify(artifact).length;
    const at = held.at.get(artifact.artifactId);
    if (at === undefined) {
      if (held.raw.length >= A2A_LIMITS.artifacts || held.total + size > A2A_LIMITS.answerBytes) return;
      held.at.set(artifact.artifactId, held.raw.length);
      held.raw.push({ ...artifact, parts: [...artifact.parts] });
      held.sizes.push(size);
      held.total += size;
      held.changed.add(held.raw.length - 1);
    } else if (append) {
      const parts = held.raw[at]!.parts;
      const room = A2A_LIMITS.parts - parts.length;
      if (room <= 0 || held.total + size > A2A_LIMITS.answerBytes) return;
      parts.push(...artifact.parts.slice(0, room));
      held.sizes[at]! += size;
      held.total += size;
      held.changed.add(at);
    } else {
      if (held.total - held.sizes[at]! + size > A2A_LIMITS.answerBytes) return;
      held.raw[at] = { ...artifact, parts: [...artifact.parts] };
      held.total += size - held.sizes[at]!;
      held.sizes[at] = size;
      held.changed.add(at);
    }
    held.results = true;
  }

  /** Its state, and what it says of it. Whether to go on listening. */
  private status(held: Held, state: A2ATask["status"]["state"], message: A2AMessage | undefined, metadata: Record<string, unknown> | undefined): boolean {
    const words = messageWords(message);
    held.said = words ? line(words, A2A_LIMITS.said) : held.said;
    held.state = outsideState(state);
    held.question = state === "TASK_STATE_INPUT_REQUIRED" ? (words ?? "It asks for more, without saying what.") : null;
    held.signIn = state === "TASK_STATE_AUTH_REQUIRED" ? JSON.stringify({ what: words ?? "It asks you to sign in, without saying where.", url: keyless(signInAddress(message), held.hide()) }) : null;
    held.dirty = true;
    if (A2A_TERMINAL.has(state)) {
      held.end = { state: held.state, metadata };
      return false;
    }
    return !A2A_INTERRUPTED.has(state);
  }

  /**
   * What is held of it, written: where it stands, and what changed of its artifacts (`results`), each rendered once, and
   * its end, where it ended. Each waits its turn while a stream goes on: a second, and longer the more it wrote
   * (WRITE_BYTES_A_SECOND). False where the task ended meanwhile (you canceled it, or removed its agent): what comes after
   * is nothing to it.
   */
  private write(held: Held, results = true): boolean {
    if (!held.dirty && !held.results) return true;
    const fields = { state: held.state, remote_task: held.remoteTask, remote_context: held.remoteContext, said: held.said, question: held.question, sign_in: held.signIn };
    const after = (bytes: number) => this.now() + Math.max(WRITE_MS, (bytes / WRITE_BYTES_A_SECOND) * 1000);
    const wait = (bytes: number) => void (held.nextWrite = after(held.base + bytes));
    const keep = (raw: readonly A2AArtifact[]): void => {
      for (const at of held.changed) held.views[at] = this.render(held.raw[at]!);
      held.changed.clear();
      const views = JSON.stringify(withinText(held.views));
      const whole = JSON.stringify(raw);
      this.db.query("INSERT INTO results (task, views, raw) VALUES (?, ?, ?) ON CONFLICT(task) DO UPDATE SET views = excluded.views, raw = excluded.raw").run(held.id, views, whole);
      held.nextResults = after(views.length + whole.length);
    };
    const now = results && held.results;
    /** Written, or nothing to it any more: no longer waiting (one that couldn't be written still is). */
    const written = (): void => {
      held.dirty = false;
      if (now) held.results = false;
    };
    if (!held.end) {
      const live = this.db.transaction(() => {
        if (!this.updateLive(held.id, fields, NOTHING_WAITS)) return false;
        wait(JSON.stringify(fields).length);
        if (now) keep(held.raw);
        return true;
      })();
      written();
      return live;
    }
    // It ended: its receipt's cost and proof read from what it said (Invincible's receipt extension), and what came back
    // digested once. Its raw artifacts aren't kept past it: its words are, and the digest of the rest.
    const receipt = InvincibleReceipt.safeParse(held.end.metadata?.[INVINCIBLE_RECEIPT_EXTENSION]);
    const done = held.end.state === "completed";
    const got = done ? digestOrNull(held.raw) : null;
    const end = { state: held.end.state, got_digest: got, digest_note: done && got === null ? "what came back couldn't be digested" : null, error: null };
    const said = receipt.success ? { cost_usd: receipt.data.costUsd, proof: JSON.stringify({ verified: receipt.data.verified, line: line(receipt.data.line, 200) }) } : {};
    const wrote = this.db.transaction(() => {
      if (!this.end(held.id, { ...fields, ...end, ...said })) return false;
      if (now) keep([]);
      return true;
    })();
    written();
    if (!wrote) return false;
    const row = this.taskRow(held.id);
    this.deps.ledger?.({ class: "read", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "allow", reason: `an outside agent's task ended: ${held.end.state}`, detail: `${held.id} · got ${got ?? (done ? "an answer that couldn't be digested" : "nothing")}${row.cost_usd !== null ? ` · it says $${row.cost_usd}` : ""}` });
    return true;
  }

  /** The ended tasks past the latest A2A_LIMITS.kept aren't kept (their ledger lines are). */
  private letGo(): void {
    this.db.query("DELETE FROM tasks WHERE ended_at IS NOT NULL AND id NOT IN (SELECT id FROM tasks WHERE ended_at IS NOT NULL ORDER BY ended_at DESC, id LIMIT ?)").run(A2A_LIMITS.kept);
    this.db.query("DELETE FROM results WHERE task NOT IN (SELECT id FROM tasks)").run();
  }
}

/** A task as it is followed: what is known of it, its artifacts by their ids, and what waits to be written. */
interface Held {
  id: string;
  state: OutsideTaskState;
  remoteTask: string | null;
  remoteContext: string | null;
  said: string | null;
  question: string | null;
  signIn: string | null;
  raw: A2AArtifact[];
  at: Map<string, number>;
  sizes: number[];
  total: number;
  views: OutsideArtifactView[];
  changed: Set<number>;
  /** What takes the key its calls carry out of what is made of an answer. */
  hide: () => Hide;
  /** Anything of the task came. */
  heard: boolean;
  /** Where it stands, and what came back, as they wait to be written. */
  dirty: boolean;
  results: boolean;
  /** What its row weighs beside what is written of it: its words and what was sent. */
  base: number;
  /** When where it stands, and what came back, may next be written. */
  nextWrite: number;
  nextResults: number;
  end: { state: OutsideTaskState; metadata: Record<string, unknown> | undefined } | null;
}

/** Whether a card offers a skill by this id, and the id is one that can be shown as it is sent: plain, a line, not long. */
const offers = (card: A2AAgentCard, skill: string): boolean => line(skill, 120) === skill && card.skills.some((s) => s.id === skill);

/** Text of at most so many bytes: cut where a character ends, saying so. */
function bytesOf(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  return `${Buffer.from(text).subarray(0, Math.max(0, max - 3)).toString().replace(/\ufffd$/, "")}…`;
}

/** An address as it is written out, or null where that says the key (a backslash is a slash there, and `/./` nothing). */
const keyless = (address: string | null, hide: Hide): string | null => (address !== null && hide.text(address) === address ? address : null);

/** A card of an agent called with a key, the key taken out of it, its addresses as they are written out among it. */
function cardWithout(card: A2AAgentCard, hide: Hide): A2AAgentCard {
  const taken = hide.value(card) as A2AAgentCard;
  const link = (address: string) => {
    const written = webAddress(address);
    return written !== null && keyless(written, hide) === null ? "" : address;
  };
  return {
    ...taken,
    ...(taken.provider ? { provider: { ...taken.provider, url: link(taken.provider.url) } } : {}),
    ...(taken.documentationUrl !== undefined ? { documentationUrl: link(taken.documentationUrl) } : {}),
  };
}

/** A web address an agent's card gives, as a link may be: http or https, plain; null where it is none. */
function webAddress(text: string): string | null {
  try {
    const url = new URL(plainLine(text));
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Its card's signature as it is shown: its key's name is the card's own. */
const plainSignature = (s: OutsideSignature): OutsideSignature => (s.state === "verified" ? { ...s, kid: line(s.kid, 256) } : s);

/** Its artifacts' words and files, all of them within A2A_LIMITS.taskText and A2A_LIMITS.files: the first that don't fit
 * cut, the rest without. */
function withinText(views: readonly OutsideArtifactView[], max: number = A2A_LIMITS.taskText, named: number = A2A_LIMITS.files): OutsideArtifactView[] {
  let left = max;
  let room = named;
  return views.map((view) => {
    const text = view.text.slice(0, left);
    const files = view.files.slice(0, room);
    left -= text.length;
    room -= files.length;
    return text.length === view.text.length && files.length === view.files.length ? view : { ...view, text, files, cut: true };
  });
}

/** What a card read again changed of what the agent is or does, in words. Its version, its links, its examples and tags
 * and its modes alone are cosmetic. */
function cardChanges(before: { card: A2AAgentCard; signature: OutsideSignature; endpoint: string; binding: string; tenant: string | null }, after: { card: A2AAgentCard; signature: OutsideSignature; endpoint: string; binding: string; tenant: string | null }): string[] {
  const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
  const skills = (card: A2AAgentCard) => card.skills.map((s) => [s.id, s.name, s.description]);
  const called = (card: A2AAgentCard) => [card.securitySchemes ?? null, card.securityRequirements ?? null];
  const can = (card: A2AAgentCard) => [card.capabilities.streaming === true, card.capabilities.pushNotifications === true, card.capabilities.extensions ?? null];
  const key = (s: OutsideSignature) => (s.state === "verified" ? [s.state, s.thumbprint] : [s.state]);
  const out: string[] = [];
  if (before.card.name !== after.card.name) out.push("its name");
  if (before.card.description !== after.card.description) out.push("what it says it is");
  if (!same(before.card.provider, after.card.provider)) out.push("who runs it");
  if (before.endpoint !== after.endpoint || before.binding !== after.binding || before.tenant !== after.tenant) out.push("its service");
  if (!same(skills(before.card), skills(after.card))) out.push("its skills");
  if (!same(called(before.card), called(after.card))) out.push("how it is called");
  if (!same(can(before.card), can(after.card))) out.push("what it can do");
  if (!same(key(before.signature), key(after.signature))) out.push("its signature");
  return out;
}

/** A security scheme in words, as an agent's page shows it. */
function schemeWords(s: NonNullable<A2AAgentCard["securitySchemes"]>[string]): { kind: string; detail: string } {
  if (s.apiKeySecurityScheme) return { kind: "API key", detail: `in its ${s.apiKeySecurityScheme.location} ${line(s.apiKeySecurityScheme.name, 64)}` };
  if (s.httpAuthSecurityScheme) return { kind: "HTTP", detail: `${line(s.httpAuthSecurityScheme.scheme, 32)} in Authorization` };
  if (s.oauth2SecurityScheme) return { kind: "OAuth 2", detail: Object.keys(s.oauth2SecurityScheme.flows).join(", ") || "no flow named" };
  if (s.openIdConnectSecurityScheme) return { kind: "OpenID Connect", detail: line(s.openIdConnectSecurityScheme.openIdConnectUrl, 200) };
  if (s.mtlsSecurityScheme) return { kind: "Mutual TLS", detail: "a client certificate (not sent by Invincible)" };
  return { kind: "Unknown", detail: "a scheme this version doesn't know" };
}

/** Where a key goes in its calls, as its card says: Authorization (a bearer), or the header its API-key scheme names. */
function keyHeader(card: A2AAgentCard): string {
  for (const scheme of Object.values(card.securitySchemes ?? {})) {
    const api = scheme.apiKeySecurityScheme;
    if (!api) continue;
    if (api.location !== "header") throw new OutsideError(422, `its card asks for its key in its ${api.location}: Invincible sends a key in a header only`);
    const name = api.name.toLowerCase();
    if (!/^(authorization|api-key|x-[a-z0-9-]{1,60})$/.test(name)) throw new OutsideError(422, `its card asks for its key in ${api.name}: Invincible sends a key in Authorization, api-key or an x-… header only`);
    return name;
  }
  return "authorization";
}
