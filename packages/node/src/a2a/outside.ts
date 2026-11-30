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
} from "@invincible/core/a2a";
import { b64u, canonical, findSecrets, plainLine } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { A2ACallError, A2AClient, A2ADepthError, readCard, type Target, type Wire } from "./client.ts";
import { CardSignatureError } from "./jws.ts";
import { A2ANetError, type Resolve, systemResolve } from "./net.ts";

/*
 * Outside agents as delegates (A2A, slice 1): agents of someone else's, added by their address, given tasks as your
 * agents are, their answers brought back as the task's result with a receipt.
 *
 *  - Added by you alone (the routes say so), its card read over https from its own origin and checked: its service at
 *    that origin or it is refused, its signature verified when it has one (and its key pinned), shown unsigned when not.
 *  - Sending is outward: a task waits for your yes unless you allowed that agent (your standing word, which you take back
 *    with one switch). Exactly its words are sent, and nothing else of yours: no name, no node, no memory.
 *  - What it says back is data: kept plain and bounded, never an instruction to your agent (who reads it fenced).
 *    Its question (input-required) waits for your answer in Needs you; its sign-in (auth-required) is yours to do, at
 *    its address, and it goes on once you say you have.
 *  - Its key, where you gave one, is the vault's, pinned to its origin and entered for it alone, put into each call at the
 *    moment it goes, and never anywhere else.
 *  - Bounded: four tasks in hand with an agent, fifty sent it a day, two hundred to all of them; a week of following one.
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
  artifacts: string;
  raw_artifacts: string;
  pending: string | null;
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
}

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

export class OutsideAgents {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly wire: Wire;
  /** Each task whose next step is under way, and its promise: never two at once for one task. */
  private readonly driving = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly stopping = new AbortController();
  /** Writes since it opened, after when it opened: what the live stream's stamp says of it. */
  private writes = 0;
  private readonly opened = Date.now().toString(36);

  constructor(private readonly deps: OutsideDeps) {
    if (deps.path !== ":memory:" && !existsSync(deps.path)) closeSync(openSync(deps.path, "wx", 0o600));
    this.db = new Database(deps.path);
    this.db.exec("PRAGMA secure_delete = ON;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, origin TEXT NOT NULL, card_url TEXT NOT NULL, card TEXT NOT NULL,
        digest TEXT NOT NULL, signature TEXT NOT NULL, endpoint TEXT NOT NULL, binding TEXT NOT NULL, tenant TEXT,
        network INTEGER NOT NULL, allowed INTEGER NOT NULL, key_secret TEXT, key_header TEXT, changes TEXT,
        added_at INTEGER NOT NULL, refreshed_at INTEGER NOT NULL, added_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, agent_name TEXT NOT NULL, host TEXT NOT NULL, title TEXT NOT NULL,
        goal TEXT NOT NULL, state TEXT NOT NULL, given_by TEXT NOT NULL, conversation TEXT,
        remote_task TEXT, remote_context TEXT, said TEXT, question TEXT, sign_in TEXT,
        artifacts TEXT NOT NULL DEFAULT '[]', raw_artifacts TEXT NOT NULL DEFAULT '[]', pending TEXT,
        sent TEXT NOT NULL DEFAULT '[]', sent_digest TEXT, got_digest TEXT, digest_note TEXT, card_digest TEXT NOT NULL, cost_usd REAL, proof TEXT, error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sent_at INTEGER, ended_at INTEGER,
        next_look INTEGER, looks INTEGER NOT NULL DEFAULT 0);
      -- (Each task sent, and when: the day's bounds count these, whatever becomes of the task's own row.)
      CREATE TABLE IF NOT EXISTS sends (agent TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sends_by_at ON sends (at);
      CREATE INDEX IF NOT EXISTS tasks_by_state ON tasks (state, next_look);
      CREATE INDEX IF NOT EXISTS tasks_by_agent ON tasks (agent, created_at);`);
    this.now = deps.now ?? Date.now;
    this.wire = { fetch: deps.fetch ?? fetch, resolve: deps.resolve ?? systemResolve, signal: this.stopping.signal };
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
    await Promise.allSettled([...this.driving.values()]);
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
    const sentToday = this.db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM sends WHERE agent = ? AND at >= ?").get(row.id, since)!.n;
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
      provider: card.provider ? { organization: line(card.provider.organization, 120), url: card.provider.url } : null,
      documentationUrl: card.documentationUrl ?? null,
      skills: card.skills.map((s) => ({ id: line(s.id, 120), name: line(s.name, 120), description: line(s.description, 600), tags: s.tags.map((t) => line(t, 40)).slice(0, 12), examples: (s.examples ?? []).map((e) => line(e, 200)).slice(0, 6) })),
      streaming: card.capabilities.streaming === true,
      pushNotifications: card.capabilities.pushNotifications === true,
      security: Object.entries(card.securitySchemes ?? {}).map(([name, s]) => ({ name: line(name, 64), ...schemeWords(s) })),
      signature: JSON.parse(row.signature) as OutsideSignature,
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
    const count = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM agents").get()!.n;
    if (count >= A2A_LIMITS.agents) throw new OutsideError(409, `a node keeps ${A2A_LIMITS.agents} outside agents at most: remove one first`);
    const same = this.db.query<{ id: string }, [string]>("SELECT id FROM agents WHERE card_url = ?").get(at.card);
    if (same) throw new OutsideError(409, `it is already added, as ${same.id}`);
    const network = input.network === true;
    const read = await this.read(at.card, at.origin, network);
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
    const row = this.row(id);
    const read = await this.read(row.card_url, row.origin, row.network === 1);
    const before = JSON.parse(row.signature) as OutsideSignature;
    if (before.state === "verified" && (read.signature.state !== "verified" || read.signature.thumbprint !== before.thumbprint)) {
      throw new OutsideError(409, `${outsideHost(row.origin)}: its card is no longer signed by the key pinned when you added it: remove it and add it again to trust it as it is now`);
    }
    // What changed of what it is or does: any of it means it is no longer the agent you allowed, so it asks again, and
    // Needs you says what changed.
    const changes = cardChanges({ card: JSON.parse(row.card) as A2AAgentCard, signature: before, endpoint: row.endpoint, binding: row.binding, tenant: row.tenant }, read);
    const allowed = changes.length ? 0 : row.allowed;
    const kept = changes.length ? [...new Set([...(row.changes ? (JSON.parse(row.changes) as string[]) : []), ...changes])] : null;
    this.db
      .query("UPDATE agents SET card = ?, digest = ?, signature = ?, endpoint = ?, binding = ?, tenant = ?, refreshed_at = ?, allowed = ?, changes = COALESCE(?, changes) WHERE id = ?")
      .run(JSON.stringify(read.card), read.digest, JSON.stringify(read.signature), read.endpoint, read.binding, read.tenant, this.now(), allowed, kept ? JSON.stringify(kept) : null, id);
    if (read.digest !== row.digest) {
      this.deps.ledger?.({ class: "modify", resource: "a2a.agent", target: outsideHost(row.origin), verdict: changes.length ? "ask" : "allow", reason: `its card changed: ${changes.length ? changes.join(", ") : "only its version, links or examples"}${changes.length && row.allowed ? "; it is no longer sent tasks without asking" : ""}`, detail: `${id} · card ${row.digest} → ${read.digest}` });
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
    this.db.query(`UPDATE tasks SET state = CASE WHEN state = 'asks' THEN 'declined' ELSE 'unreachable' END, error = 'its agent was removed', pending = NULL, next_look = NULL, ended_at = ?, updated_at = ? WHERE agent = ? AND state NOT IN ('declined','completed','failed','canceled','rejected','unreachable')`).run(this.now(), this.now(), id);
    this.deps.ledger?.({ class: "delete", resource: "a2a.agent", target: outsideHost(row.origin), verdict: "approved", reason: "you removed an outside agent", detail: id });
    this.changed();
  }

  // ---- its tasks ----------------------------------------------------------------------------------------------------

  private taskRow(id: string): TaskRow {
    const row = this.db.query<TaskRow, [string]>("SELECT * FROM tasks WHERE id = ?").get(id);
    if (!row) throw new OutsideError(404, `there is no task ${id} given to an outside agent`);
    return row;
  }

  private taskView(row: TaskRow): OutsideTaskView {
    const proof = row.proof ? (JSON.parse(row.proof) as { verified: boolean; line: string }) : null;
    return {
      id: row.id,
      agent: row.agent,
      agentName: row.agent_name,
      host: row.host,
      title: row.title,
      goal: row.goal,
      state: row.state,
      givenBy: row.given_by,
      conversation: row.conversation,
      remote: row.remote_task ? { taskId: row.remote_task, contextId: row.remote_context } : null,
      said: row.said,
      question: row.question,
      signIn: row.sign_in ? (JSON.parse(row.sign_in) as { what: string; url: string | null }) : null,
      artifacts: JSON.parse(row.artifacts) as OutsideArtifactView[],
      // (Its digests as they were taken, never worked out again here: a row that couldn't be digested still lists.)
      receipt: { sent: row.sent_digest, got: row.got_digest, note: row.digest_note, card: row.card_digest, costUsd: row.cost_usd, proof, endedAt: row.ended_at },
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  tasks(limit = 100): OutsideTaskView[] {
    return this.db.query<TaskRow, [number]>("SELECT * FROM tasks ORDER BY created_at DESC, id LIMIT ?").all(limit).map((row) => this.taskView(row));
  }

  task(id: string): OutsideTaskView {
    return this.taskView(this.taskRow(id));
  }

  private update(id: string, fields: Partial<Omit<TaskRow, "id">>): void {
    const entries = Object.entries({ ...fields, updated_at: this.now() });
    this.db.query(`UPDATE tasks SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...(entries.map(([, v]) => v) as (string | number | null)[]), id);
    this.changed();
  }

  /** Why words can't be sent to an outside agent, or null. */
  private wordsRefused(text: string): string | null {
    return findSecrets(text).length ? "it looks like it holds a key or a password: a key goes in the vault, never in what an outside agent is sent" : null;
  }

  give(input: OutsideGiveInput, by: Giver): OutsideTaskView {
    const agent = this.row(input.agent);
    const refused = this.wordsRefused(input.goal);
    if (refused) throw new OutsideError(422, refused);
    const view = this.view(agent);
    if (view.inHand >= A2A_LIMITS.inHand) throw new OutsideError(429, `${view.name} has ${view.inHand} tasks in hand already (${A2A_LIMITS.inHand} at most): one must end first`);
    this.withinDay(agent.id, view.name);
    const id = taskId();
    const now = this.now();
    const state: OutsideTaskState = agent.allowed === 1 ? "sending" : "asks";
    const title = input.title ?? line(input.goal.split("\n")[0]!, 80);
    this.db
      .query("INSERT INTO tasks (id, agent, agent_name, host, title, goal, state, given_by, conversation, pending, card_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, agent.id, agent.name, outsideHost(agent.origin), title, input.goal, state, by, input.conversation ?? null, input.goal, agent.digest, now, now);
    const target = `${agent.id} ${outsideHost(agent.origin)}`;
    if (state === "asks") this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "ask", reason: "sending a task to an outside agent waits for your yes", detail: `${id} · given by ${by === "owner" ? "you" : "your agent"}` });
    else this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "allow", reason: "you allowed this agent to be sent tasks without asking", detail: `${id} · given by ${by === "owner" ? "you" : "your agent"}` });
    this.changed();
    if (state === "sending") void this.drive(id);
    return this.task(id);
  }

  /** Fifty sent to one agent in 24 hours, two hundred to all of them: what bounds its cost when it bills a key of yours. */
  private withinDay(agent: string, name: string): void {
    const since = this.now() - DAY_MS;
    // (What was sent, kept apart from the tasks, so forgetting one gives no place back; and what waits to be.)
    const one = this.db.query<{ n: number }, [string, number, string]>("SELECT (SELECT COUNT(*) FROM sends WHERE agent = ? AND at >= ?) + (SELECT COUNT(*) FROM tasks WHERE agent = ? AND sent_at IS NULL AND state IN ('asks','sending')) AS n").get(agent, since, agent)!.n;
    if (one >= A2A_LIMITS.perAgentDaily) throw new OutsideError(429, `${name} was sent ${A2A_LIMITS.perAgentDaily} tasks in the last 24 hours, the most a day`);
    const all = this.db.query<{ n: number }, [number]>("SELECT (SELECT COUNT(*) FROM sends WHERE at >= ?) + (SELECT COUNT(*) FROM tasks WHERE sent_at IS NULL AND state IN ('asks','sending')) AS n").get(since)!.n;
    if (all >= A2A_LIMITS.perNodeDaily) throw new OutsideError(429, `outside agents were sent ${A2A_LIMITS.perNodeDaily} tasks in the last 24 hours, the most a day`);
  }

  /** Your yes or no to sending it; `always`: and allow this agent from now on. Yours alone (the route says so). */
  decide(input: OutsideDecideInput, by: string): OutsideTaskView {
    const row = this.taskRow(input.task);
    if (row.state !== "asks") throw new OutsideError(409, `${row.id} doesn't wait for your yes (it is ${row.state})`);
    const target = `${row.agent} ${row.host}`;
    if (!input.approve) {
      this.update(row.id, { state: "declined", pending: null, ended_at: this.now() });
      this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "deny", reason: "you said no: it was never sent", detail: `${row.id} · ${by}` });
      return this.task(row.id);
    }
    const agent = this.row(row.agent);
    if (input.always) this.set({ id: agent.id, allow: true });
    this.update(row.id, { state: "sending" });
    this.deps.ledger?.({ class: "outward", resource: "a2a", target, verdict: "approved", reason: "you said yes to sending it", detail: `${row.id} · ${by}` });
    void this.drive(row.id);
    return this.task(row.id);
  }

  /** Your answer to its question (or to what its sign-in asked): your own words, sent as the task's next message. */
  async answer(input: OutsideAnswerInput, by: string): Promise<OutsideTaskView> {
    const row = this.taskRow(input.task);
    if (row.state !== "input-required" && row.state !== "auth-required") throw new OutsideError(409, `${row.id} isn't waiting for an answer (it is ${row.state})`);
    const refused = this.wordsRefused(input.text);
    if (refused) throw new OutsideError(422, refused);
    this.update(row.id, { state: "sending", pending: input.text, error: null });
    this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "your answer to its question, in your words", detail: `${row.id} · ${by}` });
    void this.drive(row.id);
    return this.task(row.id);
  }

  /** You signed in where it asked: it is looked at again now. */
  signedIn(input: { task: string }, by: string): OutsideTaskView {
    const row = this.taskRow(input.task);
    if (row.state !== "auth-required") throw new OutsideError(409, `${row.id} isn't waiting for a sign-in (it is ${row.state})`);
    this.update(row.id, { next_look: this.now(), looks: 0 });
    this.deps.log(`a2a: ${by} signed in for ${row.id}; looking at it again`);
    return this.task(row.id);
  }

  /** Forget a task that ended: its row is gone from a2a.db (its ledger lines stay). Yours alone (the route says so). */
  forget(input: { task: string }, by: string): void {
    const row = this.taskRow(input.task);
    if (!OUTSIDE_ENDED.has(row.state)) throw new OutsideError(409, `${row.id} hasn't ended (it is ${row.state}): cancel it first`);
    this.db.query("DELETE FROM tasks WHERE id = ?").run(row.id);
    this.deps.ledger?.({ class: "delete", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "you forgot a task given to an outside agent", detail: `${row.id} · ${by}` });
    this.changed();
  }

  async cancel(input: { task: string }, by: string): Promise<OutsideTaskView> {
    const row = this.taskRow(input.task);
    if (OUTSIDE_ENDED.has(row.state)) throw new OutsideError(409, `${row.id} has ended (${row.state})`);
    if (row.state === "asks" || !row.remote_task) {
      this.update(row.id, { state: row.state === "asks" ? "declined" : "canceled", pending: null, ended_at: this.now(), next_look: null });
      return this.task(row.id);
    }
    try {
      const task = await this.client(this.row(row.agent)).cancel(row.remote_task);
      this.apply(row.id, { task });
    } catch (error) {
      throw new OutsideError(502, `${row.host} didn't cancel it: ${(error as Error).message}`);
    }
    this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "approved", reason: "you canceled it", detail: `${row.id} · ${by}` });
    return this.task(row.id);
  }

  // ---- the work: sending and following ------------------------------------------------------------------------------

  private client(agent: AgentRow): A2AClient {
    const key = this.keyOf(agent);
    const target: Target = {
      origin: agent.origin,
      endpoint: agent.endpoint,
      binding: agent.binding,
      tenant: agent.tenant,
      network: agent.network === 1,
      auth: () => {
        if (!key) return {};
        // (Read at the moment of the call, and only while it is still pinned to this origin, for this agent.)
        const now = this.keyOf(agent);
        if (!now?.ready) throw new OutsideError(424, `its key isn't ready: ${now?.why ?? "none"}`);
        const value = this.deps.vault.reveal(now.secret);
        return { [now.header]: now.header === "authorization" ? `Bearer ${value}` : value };
      },
    };
    return new A2AClient(target, this.wire);
  }

  /**
   * Moves what is due: an ask unanswered for a day lapses; what waits to be sent is sent; what is under way is looked at
   * when its look is due (`force`: now). Resolves when the work it started has rested.
   */
  async tick(opts: { force?: boolean; wait?: boolean } = {}): Promise<void> {
    if (this.stopping.signal.aborted) return;
    const now = this.now();
    const lapsed = this.db.query<{ id: string }, [number]>("SELECT id FROM tasks WHERE state = 'asks' AND created_at <= ?").all(now - ASK_TTL_MS);
    for (const { id } of lapsed) this.update(id, { state: "declined", pending: null, error: "no answer within a day: it was never sent", ended_at: now });
    const due = this.db
      .query<{ id: string }, [number]>(`SELECT id FROM tasks WHERE state = 'sending' OR (state IN ('submitted','working','input-required','auth-required') AND remote_task IS NOT NULL AND next_look IS NOT NULL AND next_look <= ?) ORDER BY updated_at`)
      .all(opts.force ? Number.MAX_SAFE_INTEGER : now)
      .filter(({ id }) => !this.driving.has(id));
    for (const { id } of due) void this.drive(id);
    if (opts.wait !== false) await Promise.all([...this.driving.values()]);
  }

  /** One task's next step: its words sent, or a look at it. Never two at once for one task. */
  private drive(id: string): Promise<void> {
    const under = this.driving.get(id);
    if (under) return under;
    if (this.stopping.signal.aborted) return Promise.resolve();
    const step = this.step(id).finally(() => this.driving.delete(id));
    this.driving.set(id, step);
    return step;
  }

  private async step(id: string): Promise<void> {
    try {
      const row = this.taskRow(id);
      const agent = this.db.query<AgentRow, [string]>("SELECT * FROM agents WHERE id = ?").get(row.agent);
      if (!agent) {
        this.update(id, { state: "unreachable", error: "its agent was removed", pending: null, ended_at: this.now(), next_look: null });
        return;
      }
      if (row.state === "sending") await this.send(row, agent);
      else await this.look(row, agent);
    } catch (error) {
      this.deps.log(`a2a: ${id}: ${(error as Error).message}`);
    }
  }

  private async send(row: TaskRow, agent: AgentRow): Promise<void> {
    const words = row.pending ?? row.goal;
    const message: A2AMessage = {
      messageId: randomUUID(),
      role: "ROLE_USER",
      parts: [{ text: words }],
      ...(row.remote_task ? { taskId: row.remote_task, ...(row.remote_context ? { contextId: row.remote_context } : {}) } : {}),
    };
    const card = JSON.parse(agent.card) as A2AAgentCard;
    const request: A2ASendRequest = { message, configuration: { returnImmediately: true, historyLength: 0, acceptedOutputModes: ["text/plain", "application/json"] } };
    const first = !row.remote_task;
    const sent = [...(JSON.parse(row.sent) as string[]), words];
    // (A key it names that isn't ready sends nothing: said, and nothing is recorded as sent.)
    const key = this.keyOf(agent);
    if (key && !key.ready) {
      this.update(row.id, first ? { state: "unreachable", pending: null, error: `its key isn't ready: ${key.why}`, ended_at: this.now(), next_look: null } : { state: row.question ? "input-required" : "auth-required", pending: null, error: `your answer wasn't sent: its key isn't ready: ${key.why}` });
      return;
    }
    // What goes, and when, is kept before it goes: a call that fails after the agent read it still counts in the day's
    // bounds, and the receipt says what went.
    if (first) {
      this.db.query("DELETE FROM sends WHERE at < ?").run(this.now() - 2 * DAY_MS);
      this.db.query("INSERT INTO sends (agent, at) VALUES (?, ?)").run(agent.id, this.now());
    }
    this.update(row.id, { sent: JSON.stringify(sent), sent_digest: digestOrNull(sent), sent_at: row.sent_at ?? this.now() });
    try {
      const client = this.client(agent);
      if (card.capabilities.streaming === true) {
        let any = false;
        for await (const event of client.stream(request)) {
          if (!any) this.update(row.id, { pending: null, state: "submitted" });
          any = true;
          this.apply(row.id, event);
        }
        if (!any) throw new A2ACallError("its stream ended with nothing in it");
      } else {
        const answer = await client.send(request);
        this.update(row.id, { pending: null, state: "submitted" });
        this.apply(row.id, answer.task ? { task: answer.task } : { message: answer.message! });
      }
      this.schedule(row.id);
    } catch (error) {
      const why = (error as Error).message;
      const now = this.taskRow(row.id);
      if (now.remote_task && !first) {
        // (An answer of yours that didn't go: it waits again, saying why, for you to try again.)
        this.update(row.id, { state: now.question ? "input-required" : now.sign_in ? "auth-required" : now.state === "sending" ? "working" : now.state, pending: null, error: `your answer couldn't be sent: ${line(why, 300)}`, next_look: this.now() + LOOK_MIN_MS });
      } else if (error instanceof A2ADepthError) {
        this.update(row.id, { state: "unreachable", pending: null, error: line(why, 500), ended_at: this.now(), next_look: null });
      } else if (now.remote_task) {
        // (A stream that broke after the task began: it is followed from here.)
        this.update(row.id, { error: null, next_look: this.now() + LOOK_MIN_MS });
      } else {
        // (Its words went, and may have reached it: what went is in its receipt, and counts in the day's bounds.)
        this.update(row.id, { state: "unreachable", pending: null, error: line(`${why} (what was sent may have reached it)`, 500), ended_at: this.now(), next_look: null });
      }
    }
  }

  private async look(row: TaskRow, agent: AgentRow): Promise<void> {
    if (row.sent_at !== null && this.now() - row.sent_at > FOLLOW_MS) {
      this.update(row.id, { state: "unreachable", error: "it hadn't ended after a week, so it is no longer followed", ended_at: this.now(), next_look: null });
      return;
    }
    const card = JSON.parse(agent.card) as A2AAgentCard;
    try {
      const client = this.client(agent);
      if (card.capabilities.streaming === true) for await (const event of client.subscribe(row.remote_task!)) this.apply(row.id, event);
      else this.apply(row.id, { task: await client.get(row.remote_task!) });
      this.update(row.id, { looks: row.looks + 1, error: null });
    } catch (error) {
      if (error instanceof A2ADepthError) {
        this.update(row.id, { state: "unreachable", error: line(error.message, 300), ended_at: this.now(), next_look: null });
        return;
      }
      if (error instanceof A2ACallError && error.reason === "TASK_NOT_FOUND") {
        this.update(row.id, { state: "unreachable", error: "it no longer knows this task", ended_at: this.now(), next_look: null });
        return;
      }
      this.update(row.id, { looks: row.looks + 1, error: `couldn't look at it: ${line((error as Error).message, 300)}` });
    }
    this.schedule(row.id);
  }

  /** When it is next looked at: soon while it works, every five minutes while it waits on you, never once it ended. */
  private schedule(id: string): void {
    const row = this.taskRow(id);
    if (OUTSIDE_ENDED.has(row.state) || !row.remote_task) {
      if (row.next_look !== null) this.update(id, { next_look: null });
      return;
    }
    const waiting = row.state === "input-required" || row.state === "auth-required";
    const delay = waiting ? LOOK_WAITING_MS : Math.min(LOOK_MAX_MS, LOOK_MIN_MS * 2 ** Math.min(row.looks, 10));
    this.update(id, { next_look: this.now() + delay });
  }

  /** What the agent said of the task: its state, its words, its artifacts. Only events of this task are taken. */
  private apply(id: string, event: A2AStreamResponse | { task: A2ATask } | { message: A2AMessage }): void {
    const row = this.taskRow(id);
    if ("message" in event && event.message && !("task" in event && event.task)) {
      const words = messageWords(event.message, A2A_LIMITS.artifactText);
      if (!row.remote_task) {
        // (It answered at once, with no task: its answer is the result.)
        const artifact: A2AArtifact = { artifactId: "answer", name: "Its answer", parts: event.message.parts };
        this.finish(id, "completed", { said: words ? line(words, A2A_LIMITS.said) : null, artifacts: [artifact], metadata: event.message.metadata });
      } else if (words) this.update(id, { said: line(words, A2A_LIMITS.said) });
      return;
    }
    if ("task" in event && event.task) {
      const task = event.task;
      if (row.remote_task && task.id !== row.remote_task) return;
      const fields: Partial<TaskRow> = { remote_task: task.id, remote_context: task.contextId ?? row.remote_context };
      this.update(id, fields);
      // (Rendered only where they changed: the same artifacts brought back by each look are taken as they were.)
      if (task.artifacts) {
        const raw = JSON.stringify(task.artifacts);
        if (raw !== this.taskRow(id).raw_artifacts) this.update(id, { raw_artifacts: raw, artifacts: JSON.stringify(task.artifacts.map((a) => this.render(a))) });
      }
      this.status(id, task.status.state, task.status.message, task.metadata);
      return;
    }
    if ("statusUpdate" in event && event.statusUpdate) {
      if (row.remote_task && event.statusUpdate.taskId !== row.remote_task) return;
      if (!row.remote_task) this.update(id, { remote_task: event.statusUpdate.taskId, remote_context: event.statusUpdate.contextId });
      this.status(id, event.statusUpdate.status.state, event.statusUpdate.status.message, event.statusUpdate.metadata);
      return;
    }
    if ("artifactUpdate" in event && event.artifactUpdate) {
      const update = event.artifactUpdate;
      if (row.remote_task && update.taskId !== row.remote_task) return;
      const raw = JSON.parse(row.raw_artifacts) as A2AArtifact[];
      const views = JSON.parse(row.artifacts) as OutsideArtifactView[];
      let at = raw.findIndex((a) => a.artifactId === update.artifact.artifactId);
      if (at < 0) {
        if (raw.length >= A2A_LIMITS.artifacts) return;
        raw.push(update.artifact);
        at = raw.length - 1;
      } else if (update.append) raw[at] = { ...raw[at]!, parts: [...raw[at]!.parts, ...update.artifact.parts].slice(0, A2A_LIMITS.parts) };
      else raw[at] = update.artifact;
      const kept = JSON.stringify(raw);
      if (kept.length > A2A_LIMITS.answerBytes) return;
      // (Only the one it changed is rendered again.)
      views[at] = this.render(raw[at]!);
      this.update(id, { raw_artifacts: kept, artifacts: JSON.stringify(views) });
    }
  }

  private status(id: string, state: A2ATask["status"]["state"], message: A2AMessage | undefined, metadata: Record<string, unknown> | undefined): void {
    const ours = outsideState(state);
    const words = messageWords(message);
    const said = words ? line(words, A2A_LIMITS.said) : null;
    if (A2A_TERMINAL.has(state)) {
      this.finish(id, ours, { said, metadata });
      return;
    }
    const fields: Partial<TaskRow> = { state: ours, said: said ?? this.taskRow(id).said };
    if (A2A_INTERRUPTED.has(state)) {
      if (state === "TASK_STATE_INPUT_REQUIRED") Object.assign(fields, { question: words ?? "It asks for more, without saying what.", sign_in: null });
      else Object.assign(fields, { sign_in: JSON.stringify({ what: words ?? "It asks you to sign in, without saying where.", url: signInAddress(message) }), question: null });
    } else Object.assign(fields, { question: null, sign_in: null });
    this.update(id, fields);
  }

  /** It ended: its result kept, its receipt's cost and proof read from what it said (Invincible's receipt extension). */
  private finish(id: string, state: OutsideTaskState, how: { said: string | null; artifacts?: A2AArtifact[]; metadata?: Record<string, unknown> | undefined }): void {
    const row = this.taskRow(id);
    const receipt = InvincibleReceipt.safeParse(how.metadata?.[INVINCIBLE_RECEIPT_EXTENSION]);
    const fields: Partial<TaskRow> = {
      state,
      said: how.said ?? row.said,
      question: null,
      sign_in: null,
      ended_at: this.now(),
      next_look: null,
      ...(how.artifacts ? { raw_artifacts: JSON.stringify(how.artifacts), artifacts: JSON.stringify(how.artifacts.map((a) => this.render(a))) } : {}),
      ...(receipt.success ? { cost_usd: receipt.data.costUsd, proof: JSON.stringify({ verified: receipt.data.verified, line: line(receipt.data.line, 200) }) } : {}),
    };
    this.update(id, fields);
    // (What came back, digested once as it ended and kept; one that can't be is said so, and still lists.)
    const got = state === "completed" ? digestOrNull(JSON.parse(this.taskRow(id).raw_artifacts)) : null;
    this.update(id, { got_digest: got, digest_note: state === "completed" && got === null ? "what came back couldn't be digested" : null });
    const after = this.taskRow(id);
    this.deps.ledger?.({ class: "read", resource: "a2a", target: `${row.agent} ${row.host}`, verdict: "allow", reason: `an outside agent's task ended: ${state}`, detail: `${id} · got ${after.got_digest ?? (state === "completed" ? "an answer that couldn't be digested" : "nothing")}${after.cost_usd !== null ? ` · it says $${after.cost_usd}` : ""}` });
  }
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
