import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import {
  A2A_CARD_PATH,
  A2A_ERRORS,
  A2A_JSON_TYPE,
  A2A_LIMITS,
  A2A_TERMINAL,
  A2A_VERSION,
  A2A_VERSION_HEADER,
  type A2AErrorName,
  type A2AExposeInput,
  A2AListTasksRequest,
  type A2AMessage,
  A2APushConfig,
  A2ARpcRequest,
  A2ASendRequest,
  type A2AServeStatus,
  type A2AStreamResponse,
  type A2ATask,
  type A2ATaskState,
  a2aRestError,
  a2aRpcError,
  holdsSecret,
  INVINCIBLE_RECEIPT_EXTENSION,
  type InvincibleReceipt,
  nestsWithin,
} from "@invincible/core/a2a";
import { APP_ANSWERED_ONLINE, appArm, appName, asShown, b64u, canonical, CONNECTED_APP, type NodeIdentity, plainLine, plainText, sameOrigin, signingPublicKey, type TeamTask } from "@invincible/core";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { z } from "zod";
import { encoded } from "../jwks.ts";
import { nodeJwk, signCard, thumbprint } from "./jws.ts";
import { A2ANetError, mayCall, open, readCapped, type Resolve, systemResolve } from "./net.ts";

/*
 * Your agents over A2A (A2A, slice 2): the node serves a signed Agent Card and the protocol's operations, and
 * maps each onto your agents' tasks.
 *
 *  - Off until you turn it on, and served only with an agent you chose to offer (none by default) and with connected apps
 *    on, at the node's public origin. Otherwise every address here answers 404.
 *  - A caller is a connected app (docs/CONNECTED-APPS.md), on a grant for this resource alone (`/a2a`): the node's
 *    authorization server answers whose a bearer is, before anything else is read. It is `app.<grant>` in the ledger and
 *    on every task it asks for, and held to what connected apps hold it to (its scopes, the agents it may ask, its day's
 *    money, its limits): none of it is counted here.
 *  - A message becomes a task asked of the agent it names, which you must offer and its grant must name: a proposal that
 *    waits for you, as any app's is. Anything else is a 403 in the same words, whatever exists. The same message sent
 *    again is the task it was. Its words reach your agent fenced, as every app's do.
 *  - What comes back: the task's state in the protocol's words and fixed ones of the node's; once it ended, whether it was
 *    proven, and of what was, what the agent said, as artifacts. Never its progress, its errors, its commands or its files.
 *  - Push notifications go to https addresses on the internet alone, at the address that was checked, with the caller's
 *    own credentials, and only while its grant lives. A stream ends with its grant too.
 *  - Another grant's task is a task that doesn't exist, to it: nothing says otherwise.
 */

/** What A2A registers with the node's authorization server: its path, the scopes it may grant, and which wait for you. */
export const A2A_RESOURCE = { path: "/a2a", scopes: ["chat"], waiting: [], label: "A2A", answered: true } as const;
/** The scope a grant needs to ask for work here. */
const ASK_SCOPE = "chat";

/** A grant, as the authorization server hands it (auth-server.ts Grant: what A2A reads of it). */
export interface A2AGrant {
  id: string;
  client: { id: string; name: string };
  scopes: readonly string[];
  /** The agents it may ask for work (none by default). */
  agents: readonly string[];
  /** Who it is when it acts in the node: `app.<grant>`. */
  principal: string;
  expiresAt: number;
}

/** The node's authorization server, as A2A uses it (AuthServer is one). */
export interface A2AAuthority {
  /** Whether a bearer is a live grant's for this resource (its path): never another resource's, nor an ended grant's. */
  verify(bearer: string, resource: string): { ok: true; grant: A2AGrant } | { ok: false; why: string };
  grant(id: string): A2AGrant | null;
  alive(grant: A2AGrant): boolean;
  /** Where a resource's protected resource metadata is (RFC 9728), as a 401 names it. */
  resourceMetadataUrl(origin: string, path: string): string;
}

/** Connected apps' own rules, the same for every app whatever resource its grant is for (apps.ts). */
export interface A2AApps {
  on(): boolean;
  /** Counts a call against its grant's limits: why it is past them, or null. */
  count(grant: A2AGrant): string | null;
  /** Asks one of your agents for a task, as `teamAsk` does: a proposal, its budget charged against the grant's day. */
  ask(grant: A2AGrant, input: { agent: string; title: string; goal: string; budgetUsd: number }): { ok: true; task: TeamTask } | { ok: false; status: number; why: string };
  /** The ledger line of one call, as every app's is written: by its name and how it ended, and no word of its. */
  record(grant: A2AGrant, line: A2ALine): void;
}

/** One call of an app's, as its ledger line says it. */
export interface A2ALine {
  class: "create" | "modify";
  name: string;
  outcome: "ok" | "failed" | "refused";
  agent?: string;
  usd?: number;
  status?: number;
}

/** Your agents, as A2A reads them and stops a task a caller asked for (TeamService, through server.ts). */
export interface A2ATeam {
  agent(id: string): { id: string; name: string; role: string; keys: boolean; sensitive: boolean } | null;
  task(id: string): TeamTask | null;
  /** A task taken back by the app that asked for it: it ends, and nobody takes it up again. */
  cancel(id: string): void;
}

/** What the node gives its A2A server, as its routes start: without all of them nothing is served. */
export interface A2APorts {
  team: () => A2ATeam | null;
  authority: () => A2AAuthority | null;
  apps: () => A2AApps | null;
}

export interface ServeDeps {
  path: string;
  identity: NodeIdentity;
  /** This node's public https origin (Easy Connect's), the only one it serves A2A at; null: none set. */
  origin: () => Promise<string | null> | string | null;
  ledger?: (entry: LedgerEntryInput) => void;
  fetch?: typeof fetch;
  resolve?: Resolve;
  now?: () => number;
  /** How long a call's body may take to come (SERVE_LIMITS.bodyMs, unless a test says). */
  bodyMs?: number;
  log: (line: string) => void;
}

export class ServeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const SERVE_LIMITS = {
  body: 256 * 1024,
  bodyMs: 10_000,
  /** How long this node's public origin, once found, is taken as it was. */
  originMs: 5000,
  goal: 7000,
  perTaskUsd: 3,
  defaultTaskUsd: 1,
  description: 300,
  pushPerTask: 3,
  pushPerGrant: 60,
  /** How long a push address's host may take to look up, as it is asked for. */
  lookupMs: 5000,
  /** Push addresses told at once, and how long one that fails is let be (doubling), three failures and it is let go of. */
  pushAtOnce: 8,
  pushAtOncePerGrant: 2,
  pushFailures: 3,
  streamMs: 10 * 60_000,
  streamsPerGrant: 4,
  streamsInAll: 32,
  /** The tasks a list looks through, and the rejected ones a grant keeps. */
  listed: 500,
  rejected: 20,
} as const;

interface ServedRow {
  id: string;
  grant: string;
  message: string;
  context: string;
  agent: string;
  team_task: string | null;
  rejected: string | null;
  created_at: number;
}

interface PushRow {
  id: string;
  task: string;
  grant: string;
  url: string;
  token: string | null;
  scheme: string | null;
  credentials: string | null;
  last: string | null;
  failures: number;
  next: number;
  /** Which of those put under its id this is: one told is settled only while it is still the one that was told. */
  ver: string;
}

/** A caller asking for what it may not reach: a 403 in either binding, in the same words whatever exists. */
class Forbidden extends Error {
  constructor() {
    super("no such skill is offered to this caller");
  }
}

/** A call whose grant ended while it was read: a 401, as one that came after it. */
class Ended extends Error {
  constructor() {
    super("its grant has ended");
  }
}

/** A protocol error, carried up to the binding that says it. */
class ProtocolError extends Error {
  constructor(
    readonly name_: A2AErrorName,
    message?: string,
  ) {
    super(message ?? A2A_ERRORS[name_].message);
  }
}

export class A2AServer {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly resolve: Resolve;
  private readonly fetch: typeof fetch;
  private readonly listeners = new Set<() => void>();
  private readonly streams = new Map<string, number>();
  /** The push addresses being told now, and whose each is. */
  private readonly told = new Map<string, string>();
  private ports: Partial<A2APorts> = {};
  private signed: { of: string; body: string; etag: string } | null = null;
  /** The node's own key as it publishes it, and its name, worked out once. */
  private published: { jwk: ReturnType<typeof nodeJwk>; kid: string } | null = null;
  private found: { origin: string; at: number } | null = null;
  private finding: Promise<string | null> | null = null;
  /** The tasks whose words were withheld, each said in the log once. */
  private readonly withheld = new Set<string>();

  constructor(private readonly deps: ServeDeps) {
    if (deps.path !== ":memory:" && !existsSync(deps.path)) closeSync(openSync(deps.path, "wx", 0o600));
    this.db = new Database(deps.path);
    this.db.exec("PRAGMA secure_delete = ON; PRAGMA busy_timeout = 2000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS serve_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS exposed (agent TEXT PRIMARY KEY, description TEXT NOT NULL, exposed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS served (
        id TEXT PRIMARY KEY, grant TEXT NOT NULL, message TEXT NOT NULL, context TEXT NOT NULL, agent TEXT NOT NULL,
        team_task TEXT, rejected TEXT, created_at INTEGER NOT NULL, UNIQUE (grant, message));
      CREATE INDEX IF NOT EXISTS served_by_grant ON served (grant, created_at);
      CREATE INDEX IF NOT EXISTS served_by_task ON served (team_task);
      CREATE TABLE IF NOT EXISTS served_push (
        id TEXT NOT NULL, task TEXT NOT NULL, grant TEXT NOT NULL, url TEXT NOT NULL, token TEXT, scheme TEXT,
        credentials TEXT, last TEXT, failures INTEGER NOT NULL DEFAULT 0, next INTEGER NOT NULL DEFAULT 0, ver TEXT NOT NULL, PRIMARY KEY (task, id));`);
    // (Offered before there was a choice: its tasks reach no network.)
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(exposed)").all().map((c) => c.name));
    if (!columns.has("online")) this.db.exec("ALTER TABLE exposed ADD COLUMN online INTEGER NOT NULL DEFAULT 0");
    this.now = deps.now ?? Date.now;
    this.resolve = deps.resolve ?? systemResolve;
    this.fetch = deps.fetch ?? fetch;
  }

  close(): void {
    this.db.close();
  }

  /** What the node gives it, as each starts: your agents (server.ts), the authorization server and connected apps. */
  attach(ports: Partial<A2APorts>): void {
    this.ports = { ...this.ports, ...ports };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  // ---- yours: on or off, and which agents are offered ---------------------------------------------------------------

  on(): boolean {
    return this.db.query<{ value: string }, []>("SELECT value FROM serve_settings WHERE key = 'on'").get()?.value === "1";
  }

  setOn(on: boolean): void {
    this.db.query("INSERT INTO serve_settings (key, value) VALUES ('on', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(on ? "1" : "0");
    this.deps.ledger?.({ class: "modify", resource: "a2a.serve", target: "this node", verdict: "allow", reason: on ? "you turned on serving the agents you offer over A2A" : "you turned off serving over A2A", detail: on ? "on" : "off" });
    this.changed();
  }

  exposed(): { agent: string; description: string; online: boolean; exposedAt: number }[] {
    return this.db.query<{ agent: string; description: string; online: number; exposed_at: number }, []>("SELECT * FROM exposed ORDER BY exposed_at, agent").all().map((r) => ({ agent: r.agent, description: r.description, online: r.online === 1, exposedAt: r.exposed_at }));
  }

  /** Offer one of your agents (or take it back). One you gave keys to, or that works in sensitive mode, never is. */
  expose(input: A2AExposeInput): void {
    if (!input.on) {
      this.db.query("DELETE FROM exposed WHERE agent = ?").run(input.agent);
      this.deps.ledger?.({ class: "modify", resource: "a2a.serve", target: input.agent, verdict: "allow", reason: "you took an agent back from connected apps", detail: input.agent });
      this.changed();
      return;
    }
    const agent = this.ports.team?.()?.agent(input.agent);
    if (!agent) throw new ServeError(404, `there is no agent ${input.agent}`);
    if (agent.keys) throw new ServeError(422, `${agent.name} holds keys of yours: an agent connected apps may ask is never given one (take its keys away first)`);
    if (agent.sensitive) throw new ServeError(422, `${agent.name} works in sensitive mode, on your private data: it is never offered to connected apps`);
    const description = plainLine(input.description ?? "") || `${agent.name}, an agent with a computer of its own: its work is checked by commands and an independent reviewer.`;
    // (Its tasks' network is said each time it is offered: left out, they reach none but their models'.)
    const online = input.online === true;
    this.db.query("INSERT INTO exposed (agent, description, online, exposed_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent) DO UPDATE SET description = excluded.description, online = excluded.online").run(input.agent, description.slice(0, SERVE_LIMITS.description), online ? 1 : 0, this.now());
    this.deps.ledger?.({ class: "modify", resource: "a2a.serve", target: input.agent, verdict: "allow", reason: "you offered an agent to connected apps over A2A", detail: `${input.agent}; its tasks ${online ? APP_ANSWERED_ONLINE.replace(/^it /, "") : "reach their models and no other network"}` });
    this.changed();
  }

  /** The agents it offers now: those you chose that are still yours, hold no keys and don't work in sensitive mode. */
  private offered(): { agent: NonNullable<ReturnType<A2ATeam["agent"]>>; description: string; online: boolean }[] {
    const team = this.ports.team?.();
    return this.exposed().flatMap((e) => {
      const agent = team?.agent(e.agent);
      return agent && !agent.keys && !agent.sensitive ? [{ agent, description: e.description, online: e.online }] : [];
    });
  }

  /** Whether an answered task of an agent's may be on that agent's own network: one it offers now, where you allowed it. */
  online(agent: string): boolean {
    return this.offered().some((o) => o.agent.id === agent && o.online);
  }

  /** Whether an agent is one it offers now. */
  private offers(agent: string): boolean {
    return this.offered().some((o) => o.agent.id === agent);
  }

  /** Why a task whose answer goes back to an app isn't started now, or null where it may be, or is none of those: the agent
   * it is for came to hold a key of yours, or to work on your private data, or was taken back, since it was asked. (By what
   * the task itself says, whatever is kept of it here. Thrown where nothing can say what is offered.) */
  mayStart(task: Pick<TeamTask, "app" | "assignee">): string | null {
    if (!task.app?.answered) return null;
    if (!this.ports.team?.()) throw new Error("this node's agents can't be read yet");
    return this.offers(task.assignee) ? null : "A connected app asked for this of an agent that is no longer offered to connected apps, so it isn't started: give the work in your own words.";
  }

  /** Whether it would be served, where this node is found: the authorization server grants for it then, and only then. */
  open(): boolean {
    return this.shut() === null;
  }

  /** Why nothing is served, as far as this node knows without looking for where it is; null where that is all that is left. */
  private shut(): string | null {
    const apps = this.ports.apps?.();
    if (!this.ports.authority?.() || !apps) return "this node has no authorization server (connected apps): no caller could be authorized, so nothing is served";
    if (!this.ports.team?.()) return "this node runs no agents";
    if (!apps.on()) return "connected apps are off: turn them on first";
    if (!this.on()) return "it is off";
    return this.offered().length ? null : "no agent is offered";
  }

  /** This node's public origin: those who ask together share one look for it, and one found is kept a little. */
  private origin(): Promise<string | null> {
    if (this.found && Math.abs(this.now() - this.found.at) < SERVE_LIMITS.originMs) return Promise.resolve(this.found.origin);
    this.finding ??= (async () => {
      const raw = await this.deps.origin();
      const origin = raw ? raw.replace(/\/$/, "") : null;
      this.found = origin ? { origin, at: this.now() } : null;
      return origin;
    })().finally(() => {
      this.finding = null;
    });
    return this.finding;
  }

  /** Where it is served, or null: nothing is looked for while it is shut, so asking costs nothing then. */
  private async serving(): Promise<string | null> {
    return this.shut() === null ? this.origin() : null;
  }

  /** Where it stands, as Settings and the CLI say it. */
  async status(): Promise<A2AServeStatus> {
    const origin = await this.origin();
    const why = this.shut() ?? (origin ? null : "this node has no public origin (Easy Connect's): set one first");
    return { on: this.on(), served: why === null, why, origin, card: origin ? `${origin}${A2A_CARD_PATH}` : null, exposed: this.exposed() };
  }

  // ---- the card -----------------------------------------------------------------------------------------------------

  private key(): { jwk: ReturnType<typeof nodeJwk>; kid: string } {
    if (!this.published) {
      const key = signingPublicKey(this.deps.identity.signSecret);
      const kid = thumbprint(nodeJwk(key, ""));
      this.published = { jwk: nodeJwk(key, kid), kid };
    }
    return this.published;
  }

  /** The card, signed by the node's key, once for what it says: anyone may ask for it, and asking costs a read. */
  private card(origin: string): { body: string; etag: string } {
    const card = {
      name: "Invincible",
      description: "Agents of an Invincible node, each with a computer of its own; each task waits for its owner's yes, and its work is checked by commands and an independent reviewer. Name one by its skill's id in the message's metadata (skill).",
      supportedInterfaces: [
        { url: `${origin}${A2A_RESOURCE.path}/rpc`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION },
        { url: `${origin}${A2A_RESOURCE.path}`, protocolBinding: "HTTP+JSON", protocolVersion: A2A_VERSION },
      ],
      version: "1.0.0",
      capabilities: { streaming: true, pushNotifications: true, extensions: [{ uri: INVINCIBLE_RECEIPT_EXTENSION, description: "Whether an ended task was proven, and its cost, in its metadata under this address." }] },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain", "application/json"],
      skills: this.offered().map(({ agent, description }) => ({ id: agent.id, name: plainLine(agent.name).slice(0, 80), description, tags: ["agent"] })),
      securitySchemes: {
        invincible: {
          oauth2SecurityScheme: {
            description: "OAuth 2.1 with PKCE, at this node: its owner allows each app, and which agents it may ask.",
            flows: { authorizationCode: { authorizationUrl: `${origin}/oauth/authorize`, tokenUrl: `${origin}/oauth/token`, refreshUrl: `${origin}/oauth/token`, scopes: { [ASK_SCOPE]: "Ask the agents you were allowed for work, and read the tasks you asked for" }, pkceRequired: true } },
            oauth2MetadataUrl: `${origin}/.well-known/oauth-authorization-server`,
          },
        },
      },
      securityRequirements: [{ schemes: { invincible: { list: [ASK_SCOPE] } } }],
    };
    const of = canonical(card);
    if (this.signed?.of !== of) {
      const body = JSON.stringify(signCard(card, (message) => this.deps.identity.sign(message), this.key().kid, `${origin}${A2A_RESOURCE.path}/jwks.json`));
      this.signed = { of, body, etag: `"${b64u(createHash("sha256").update(body).digest()).slice(0, 22)}"` };
    }
    return this.signed;
  }

  // ---- the protocol -------------------------------------------------------------------------------------------------

  /** Whether an address is A2A's: the card, its keys and both bindings. */
  static owns(path: string): boolean {
    return path === A2A_CARD_PATH || path === A2A_RESOURCE.path || path.startsWith(`${A2A_RESOURCE.path}/`);
  }

  /** A call, answered. `lasts`: an answer that goes on (a stream), so whoever listens lets it outlast its idle timer. */
  async handle(req: Request, lasts: (answer: Response) => void = () => {}): Promise<Response> {
    const url = new URL(req.url);
    const rpc = url.pathname === `${A2A_RESOURCE.path}/rpc`;
    try {
      return await this.answer(req, url, rpc, lasts);
    } catch (error) {
      // (Whatever failed, and wherever: what was thrown is this node's alone to read.)
      this.deps.log(`a2a serve: ${why(error)}`);
      return rpc ? rpcAnswer(null, { error: a2aRpcError("internal") }) : restError("internal");
    }
  }

  private async answer(req: Request, url: URL, rpc: boolean, lasts: (answer: Response) => void): Promise<Response> {
    const origin = await this.serving();
    const authority = this.ports.authority?.();
    const apps = this.ports.apps?.();
    if (!origin || !authority || !apps) return said(404, { error: "not found" });
    if (url.pathname === A2A_CARD_PATH && req.method === "GET") {
      const card = this.card(origin);
      const headers = { "content-type": "application/json", "cache-control": "public, max-age=300", etag: card.etag, ...SECURITY };
      return req.headers.get("if-none-match") === card.etag ? new Response(null, { status: 304, headers }) : new Response(card.body, { headers });
    }
    if (url.pathname === `${A2A_RESOURCE.path}/jwks.json` && req.method === "GET") {
      return said(200, { keys: [this.key().jwk] }, { "cache-control": "public, max-age=300" });
    }
    // Every call is authorized before anything else of it is read: a token that isn't a live grant's for this resource is
    // a 401, which names where to learn how to get one; a grant without the scope, a 403; a page of another site's, too.
    const page = req.headers.get("origin");
    if (page !== null && !sameOrigin(page, origin)) return said(403, a2aRestError("invalidRequest", "this page's origin isn't the node's own"));
    const challenge = `Bearer resource_metadata="${authority.resourceMetadataUrl(origin, A2A_RESOURCE.path)}", scope="${ASK_SCOPE}"`;
    const bearer = /^Bearer\s+(\S{1,4096})$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const verified = bearer ? authority.verify(bearer, A2A_RESOURCE.path) : null;
    if (!verified?.ok) return said(401, a2aRestError("invalidRequest", "this call needs a token this node's authorization server gave for this resource"), { "www-authenticate": bearer ? `${challenge}, error="invalid_token"` : challenge });
    const grant = verified.grant;
    if (grant.expiresAt <= this.now()) return said(401, a2aRestError("invalidRequest", "its grant has ended"), { "www-authenticate": `${challenge}, error="invalid_token"` });
    if (!grant.scopes.includes(ASK_SCOPE)) return said(403, a2aRestError("invalidRequest", `this grant doesn't hold ${ASK_SCOPE}, which asking for work here needs`));
    const limited = apps.count(grant);
    if (limited) return said(429, a2aRestError("invalidRequest", limited), { "retry-after": "60" });
    if (encoded(req.headers)) return said(415, a2aRestError("contentType", "send the body as it is, not compressed"));
    const version = (req.headers.get(A2A_VERSION_HEADER) ?? url.searchParams.get(A2A_VERSION_HEADER) ?? "").trim();
    if (version !== A2A_VERSION) {
      const message = `this node speaks A2A ${A2A_VERSION} (an empty or absent ${A2A_VERSION_HEADER} means 0.3)`;
      return rpc ? rpcAnswer(null, { error: a2aRpcError("versionNotSupported", message) }) : restError("versionNotSupported", message);
    }
    try {
      const answer = rpc ? await this.jsonRpc(req, grant) : await this.rest(req, url, grant);
      if (answer.headers.get("content-type") === EVENTS) lasts(answer);
      return answer;
    } catch (error) {
      if (error instanceof Forbidden) return said(403, a2aRestError("invalidRequest", error.message));
      if (error instanceof Ended) return said(401, a2aRestError("invalidRequest", error.message), { "www-authenticate": `${challenge}, error="invalid_token"` });
      if (error instanceof ProtocolError) return rpc ? rpcAnswer(null, { error: a2aRpcError(error.name_, error.message) }) : restError(error.name_, error.message);
      throw error;
    }
  }

  /** A call's body: bounded in size and in depth over its text, before anything is made of it. A grant that ended while it came in says nothing more. */
  private async body(req: Request, grant: A2AGrant): Promise<unknown> {
    let text: string;
    try {
      text = await readCapped(req as unknown as Response, SERVE_LIMITS.body, this.deps.bodyMs ?? SERVE_LIMITS.bodyMs);
    } catch {
      throw new ProtocolError("invalidRequest", `a call's body is ${SERVE_LIMITS.body / 1024} KB at most, and comes within ${SERVE_LIMITS.bodyMs / 1000} seconds`);
    }
    this.anew(grant);
    if (!nestsWithin(text, A2A_LIMITS.depth)) throw new ProtocolError("invalidRequest", `a call's body nests ${A2A_LIMITS.depth} levels deep at most`);
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new ProtocolError("parse");
    }
  }

  private async jsonRpc(req: Request, grant: A2AGrant): Promise<Response> {
    const call = A2ARpcRequest.safeParse(await this.body(req, grant));
    if (!call.success) return rpcAnswer(null, { error: a2aRpcError("invalidRequest") });
    const id = call.data.id ?? null;
    const params = call.data.params ?? {};
    const wrap = (event: A2AStreamResponse) => ({ jsonrpc: "2.0", id, result: event });
    const one = () => parse(OneTask, params).id;
    try {
      switch (call.data.method) {
        case "SendMessage":
          return rpcAnswer(id, { result: { task: this.view(await this.send(parse(A2ASendRequest, params), grant)) } });
        case "SendStreamingMessage":
          return await this.stream(grant, wrap, () => this.send(parse(A2ASendRequest, params), grant));
        case "GetTask":
          return rpcAnswer(id, { result: this.view(this.mine(one(), grant)) });
        case "ListTasks":
          return rpcAnswer(id, { result: this.list(parse(A2AListTasksRequest, params), grant) });
        case "CancelTask":
          return rpcAnswer(id, { result: this.cancel(one(), grant) });
        case "SubscribeToTask":
          return await this.stream(grant, wrap, () => this.under(this.mine(one(), grant)));
        case "CreateTaskPushNotificationConfig":
          return rpcAnswer(id, { result: await this.pushCreate(parse(A2APushConfig, params), grant) });
        case "GetTaskPushNotificationConfig": {
          const p = parse(OnePush, params);
          return rpcAnswer(id, { result: this.pushGet(p.taskId, p.id, grant) });
        }
        case "ListTaskPushNotificationConfigs":
          return rpcAnswer(id, { result: { configs: this.pushList(parse(z.object({ taskId: z.string().max(256) }), params).taskId, grant), nextPageToken: "" } });
        case "DeleteTaskPushNotificationConfig": {
          const p = parse(OnePush, params);
          this.pushDelete(p.taskId, p.id, grant);
          return rpcAnswer(id, { result: {} });
        }
        case "GetExtendedAgentCard":
          throw new ProtocolError("unsupportedOperation", "this node has no extended card");
        default:
          return rpcAnswer(id, { error: a2aRpcError("methodNotFound") });
      }
    } catch (error) {
      if (error instanceof ProtocolError) return rpcAnswer(id, { error: a2aRpcError(error.name_, error.message) });
      throw error;
    }
  }

  private async rest(req: Request, url: URL, grant: A2AGrant): Promise<Response> {
    const at = url.pathname.slice(A2A_RESOURCE.path.length);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": A2A_JSON_TYPE, ...SECURITY } });
    const bare = (event: A2AStreamResponse) => event;
    if (req.method === "POST" && at === "/message:send") return ok({ task: this.view(await this.send(parse(A2ASendRequest, await this.body(req, grant)), grant)) });
    if (req.method === "POST" && at === "/message:stream") return this.stream(grant, bare, async () => this.send(parse(A2ASendRequest, await this.body(req, grant)), grant));
    if (req.method === "GET" && at === "/tasks") {
      const q = Object.fromEntries(url.searchParams.entries());
      const number = (v: string | undefined) => (v === undefined ? {} : Number(v));
      return ok(this.list(parse(A2AListTasksRequest, { ...q, ...(q.pageSize !== undefined ? { pageSize: number(q.pageSize) } : {}), ...(q.historyLength !== undefined ? { historyLength: number(q.historyLength) } : {}), ...(q.includeArtifacts !== undefined ? { includeArtifacts: q.includeArtifacts === "true" } : {}) }), grant));
    }
    if (req.method === "GET" && at === "/extendedAgentCard") throw new ProtocolError("unsupportedOperation", "this node has no extended card");
    const part = (raw: string): string => {
      try {
        return decodeURIComponent(raw);
      } catch {
        throw new ProtocolError("taskNotFound");
      }
    };
    const push = /^\/tasks\/([^/:]+)\/pushNotificationConfigs(?:\/([^/]+))?$/.exec(at);
    if (push) {
      const task = part(push[1]!);
      const config = push[2] ? part(push[2]) : null;
      if (req.method === "POST" && !config) return ok(await this.pushCreate(parse(A2APushConfig, { ...((await this.body(req, grant)) as object), taskId: task }), grant));
      if (req.method === "GET") return ok(config ? this.pushGet(task, config, grant) : { configs: this.pushList(task, grant), nextPageToken: "" });
      if (req.method === "DELETE" && config) {
        this.pushDelete(task, config, grant);
        return ok({});
      }
    }
    const one = /^\/tasks\/([^/:]+)(:cancel|:subscribe)?$/.exec(at);
    if (one && req.method === "GET" && !one[2]) return ok(this.view(this.mine(part(one[1]!), grant)));
    if (one && req.method === "POST" && one[2] === ":cancel") return ok(this.cancel(part(one[1]!), grant));
    if (one && req.method === "POST" && one[2] === ":subscribe") return this.stream(grant, bare, () => this.under(this.mine(part(one[1]!), grant)));
    return restError("methodNotFound");
  }

  /** A task of this grant's, or none: another grant's is one that doesn't exist, to it. */
  private mine(id: string, grant: A2AGrant): ServedRow {
    const row = this.db.query<ServedRow, [string, string]>("SELECT * FROM served WHERE id = ? AND grant = ?").get(id, grant.id);
    if (!row) throw new ProtocolError("taskNotFound");
    return row;
  }

  /** A task that hasn't ended: one that has can't be subscribed to (A2A §3.1.6; GetTask says how it ended). */
  private under(row: ServedRow): ServedRow {
    if (A2A_TERMINAL.has(this.view(row, false).status.state)) throw new ProtocolError("unsupportedOperation", "that task has ended: read it (GetTask)");
    return row;
  }

  /**
   * SendMessage: a task asked of the agent it names, as connected apps ask (a proposal that waits for you, its budget
   * charged against its grant's day). The same message again is the task it was, so a caller that tries again asks once.
   */
  private async send(request: z.infer<typeof A2ASendRequest>, held: A2AGrant): Promise<ServedRow> {
    let grant = this.anew(held);
    const message = request.message;
    if (message.role !== "ROLE_USER") throw new ProtocolError("invalidParams", "a caller's message is the user's (ROLE_USER)");
    if (message.taskId) {
      const ended = A2A_TERMINAL.has(this.view(this.mine(message.taskId, grant)).status.state);
      throw new ProtocolError("unsupportedOperation", ended ? "that task has ended: send a new message for new work" : "a task here takes no more messages once it is asked: its agent works from what it was asked, and its owner alone may steer it");
    }
    const again = () => this.db.query<ServedRow, [string, string]>("SELECT * FROM served WHERE grant = ? AND message = ?").get(grant.id, message.messageId);
    const before = again();
    if (before) return before;
    // (As they are shown to you: nothing your agent reads in them is what you can't see.)
    const words = asShown(message.parts.filter((p) => typeof p.text === "string").map((p) => p.text!).join("\n\n")).text.trim();
    if (!words) throw new ProtocolError("contentType", "this node takes text: a message with no text part is refused");
    if (words.length > SERVE_LIMITS.goal) throw new ProtocolError("invalidParams", `a task's words are ${SERVE_LIMITS.goal} characters at most`);
    // The agent it names (its skill), else the first offered that its grant names: the protocol has no way to name one, so
    // a caller that names none still reaches one. Anything it may not reach is the same refusal, whatever exists.
    const named = [message.metadata?.skill, request.metadata?.skill].find((s): s is string => typeof s === "string");
    const reached = (): string => {
      const reachable = this.offered().map((o) => o.agent.id).filter((id) => grant.agents.includes(id));
      const agent = named === undefined ? reachable[0] : reachable.find((id) => id === named);
      if (agent !== undefined) return agent;
      this.record(grant, { class: "create", name: "SendMessage", outcome: "refused", ...(named !== undefined && this.ports.team?.()?.agent(named) ? { agent: named } : {}), status: 403 });
      throw new Forbidden();
    };
    let agent = reached();
    const push = request.configuration?.taskPushNotificationConfig;
    if (push) {
      await this.pushable(push.url, grant);
      // (What it may ask, and what you offer, as they are now that its address was looked up.)
      grant = this.anew(held);
      agent = reached();
    }
    const usd = request.metadata?.budgetUsd;
    const budgetUsd = typeof usd === "number" && usd > 0 ? Math.round(Math.min(usd, SERVE_LIMITS.perTaskUsd) * 100) / 100 || 0.01 : SERVE_LIMITS.defaultTaskUsd;
    // (Nothing is waited on from here to the row: a message sent twice at once is asked for once.)
    const apps = this.ports.apps?.();
    if (!apps) throw new Ended();
    const raced = again();
    if (raced) return raced;
    // (Its push address has a place, or nothing is asked: none can be taken between here and where it is kept.)
    if (push) this.pushRoom(grant);
    const id = randomUUID();
    const context = message.contextId ?? randomUUID();
    // (Kept as asked before it is, so one this node stops in the middle of is never asked again: the same message is told so.)
    this.db.query("INSERT INTO served (id, grant, message, context, agent, team_task, rejected, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)").run(id, grant.id, message.messageId, context, agent, REJECTED.unknown, this.now());
    const asked = this.asking(grant, () => apps.ask(grant, {
      agent,
      // (This node's own words: a stranger's first line would be read in your lists as your agent's.)
      title: `Asked by ${appCalled(grant.client.name)}`,
      budgetUsd,
      // (And the goal is the app's alone: the words you approve, the words the primary is held off while you haven't (it
      // would find none of these under this node's own), and what your agent is given, fenced as the app's.)
      goal: words,
    }));
    this.db.query("UPDATE served SET team_task = ?, rejected = ? WHERE id = ?").run(asked.ok ? asked.task.id : null, asked.ok ? null : asked.said, id);
    if (!asked.ok) this.db.query("DELETE FROM served WHERE grant = ?1 AND rejected IS NOT NULL AND id NOT IN (SELECT id FROM served WHERE grant = ?1 AND rejected IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?2)").run(grant.id, SERVE_LIMITS.rejected);
    this.record(grant, { class: "create", name: "SendMessage", agent, ...(asked.ok ? { outcome: "ok", usd: budgetUsd } : { outcome: asked.status === 403 || asked.status === 429 ? "refused" : "failed", status: asked.status }) });
    this.changed();
    const row = this.mine(id, grant);
    if (push && asked.ok) this.pushKeep(row, grant, push);
    return row;
  }

  /** An ask, made as connected apps make it: the task, or which of this node's fixed words say it wasn't. Why is yours
   * to read, in this node's log: it can name a grant, its money, an agent's node or a path. */
  private asking(grant: A2AGrant, ask: () => ReturnType<A2AApps["ask"]>): { ok: true; task: TeamTask } | { ok: false; said: string; status: number } {
    let reason: string;
    let said: string;
    let status: number;
    try {
      const asked = ask();
      if (asked.ok) return asked;
      [reason, said, status] = [why(asked.why), REJECTED.limits, asked.status];
    } catch (error) {
      const thrown = (error as { status?: unknown } | null)?.status;
      [reason, said, status] = [why(error), REJECTED.failed, Number.isInteger(thrown) ? (thrown as number) : 500];
    }
    this.deps.log(`a2a serve: ${grant.principal} asked, and wasn't taken: ${reason}`);
    return { ok: false, said, status };
  }

  /** A line of connected apps' own. (One that can't be written stops nothing: what it says was done, or refused, is.) */
  private record(grant: A2AGrant, line: A2ALine): void {
    try {
      this.ports.apps?.()?.record(grant, line);
    } catch (error) {
      this.deps.log(`a2a serve: a line of ${grant.principal}'s wasn't written: ${why(error)}`);
    }
  }

  /** A served task as the protocol says it: its state, and words of the node's own alone, until it ended. */
  private view(row: ServedRow, artifacts = true): A2ATask {
    const team = this.ports.team?.() ?? null;
    const found = row.team_task ? (team?.task(row.team_task) ?? null) : null;
    // (Said to nobody but the app whose own ask it is, as the task itself says.)
    const task = found?.app?.answered && found.app.id === row.grant ? found : null;
    const at = new Date(task?.updatedAt ?? row.created_at).toISOString();
    const status = (state: A2ATaskState, words: string) => ({ state, message: { messageId: `${row.id}-${state}`, role: "ROLE_AGENT", parts: [{ text: words }], taskId: row.id, contextId: row.context } satisfies A2AMessage, timestamp: at });
    const base = { id: row.id, contextId: row.context };
    if (row.rejected) return { ...base, status: status(row.rejected === REJECTED.unknown ? "TASK_STATE_FAILED" : "TASK_STATE_REJECTED", row.rejected) };
    if (!task) return { ...base, status: status("TASK_STATE_FAILED", "Its task is no longer on this node.") };
    const state = stateOf(task);
    if (!A2A_TERMINAL.has(state)) return { ...base, status: status(state, STATUS[task.status]) };
    const proof = proofOf(task);
    // (What its work cost is yours to know: the extension's own field says nothing.)
    const receipt: InvincibleReceipt = { verified: proof.verified, line: proof.line, costUsd: null };
    // What its agent said goes only while it is one you may offer (what one that came to hold a key of yours, or to work on
    // your private data, says goes to nobody), and only of what was proven: of a run that ended otherwise what is kept can be
    // the node's own words of why, with a command and what it printed.
    const given = artifacts && this.offers(task.assignee);
    const words = given && state === "TASK_STATE_COMPLETED" ? this.spoken(row, task) : null;
    return {
      ...base,
      status: status(state, task.status === "done" && !task.verified ? "Ended, not proven." : STATUS[task.status]),
      ...(given
        ? {
            artifacts: [
              ...(words ? [{ artifactId: "result", name: "What it said", parts: [{ text: words }] }] : []),
              { artifactId: "proof", name: "What proves it", parts: [{ text: proof.line }, { data: proof, mediaType: "application/json" }] },
            ],
          }
        : {}),
      metadata: { [INVINCIBLE_RECEIPT_EXTENSION]: receipt },
    };
  }

  /** What its agent said, as it goes to whoever asked, cut at 20,000 characters: not what looks like it holds a key, whole or
   * at the cut. */
  private spoken(row: ServedRow, task: TeamTask): string | null {
    const words = said_(task);
    if (words === null) return null;
    if (!holdsSecret(words)) return words.length > A2A_LIMITS.artifactText ? `${words.slice(0, A2A_LIMITS.artifactText - 1)}…` : words;
    if (!this.withheld.has(row.id)) {
      this.withheld.add(row.id);
      this.deps.log(`a2a serve: what ${row.agent} said of ${task.id} (asked for as ${row.id}) looks like it holds a key: withheld from the app that asked`);
    }
    return WITHHELD;
  }

  private list(input: z.infer<typeof A2AListTasksRequest>, grant: A2AGrant): { tasks: A2ATask[]; nextPageToken: string; pageSize: number; totalSize: number } {
    const size = input.pageSize ?? 50;
    const offset = input.pageToken && /^\d{1,4}$/.test(input.pageToken) ? Number(input.pageToken) : 0;
    const rows = this.db.query<ServedRow, [string, number]>("SELECT * FROM served WHERE grant = ? ORDER BY created_at DESC, id LIMIT ?").all(grant.id, SERVE_LIMITS.listed).filter((r) => !input.contextId || r.context === input.contextId);
    const tasks = rows
      .map((row) => ({ row, task: this.view(row, false) }))
      .filter(({ task: t }) => (!input.status || t.status.state === input.status) && (!input.statusTimestampAfter || t.status.timestamp! >= input.statusTimestampAfter))
      .sort(({ task: a }, { task: b }) => (a.status.timestamp! < b.status.timestamp! ? 1 : a.status.timestamp! > b.status.timestamp! ? -1 : 0));
    // (Their artifacts, of the page's alone: each is read through as it is given.)
    const page = tasks.slice(offset, offset + size).map(({ row, task }) => (input.includeArtifacts ? this.view(row) : task));
    return { tasks: page, nextPageToken: offset + size < tasks.length ? String(offset + size) : "", pageSize: size, totalSize: tasks.length };
  }

  private cancel(id: string, grant: A2AGrant): A2ATask {
    const row = this.mine(id, grant);
    if (A2A_TERMINAL.has(this.view(row).status.state)) throw new ProtocolError("taskNotCancelable", "that task has ended");
    this.ports.team?.()?.cancel(row.team_task!);
    this.record(grant, { class: "modify", name: "CancelTask", outcome: "ok", agent: row.agent });
    this.changed();
    return this.view(row);
  }

  /** Whether a grant still stands, read anew: a stream and a push notification end with it. */
  private stands(id: string): boolean {
    const authority = this.ports.authority?.();
    const grant = authority?.grant(id);
    return !!authority && !!grant && authority.alive(grant) && grant.expiresAt > this.now() && grant.scopes.includes(ASK_SCOPE);
  }

  /** A grant as it is now, read again after anything was waited on (what it may ask may have changed): one that ended, or
   * whose calls are no longer served, says nothing more. */
  private anew(held: A2AGrant): A2AGrant {
    const grant = this.ports.authority?.()?.grant(held.id);
    if (!grant || this.shut() !== null || !this.stands(held.id)) throw new Ended();
    return grant;
  }

  /** A stream's place, kept from before anything is asked for with it until it ends (what this returns gives it back). */
  private place(grant: A2AGrant): () => void {
    const inAll = [...this.streams.values()].reduce((sum, n) => sum + n, 0);
    if ((this.streams.get(grant.id) ?? 0) >= SERVE_LIMITS.streamsPerGrant || inAll >= SERVE_LIMITS.streamsInAll) throw new ProtocolError("unsupportedOperation", `too many streams are open (${SERVE_LIMITS.streamsPerGrant} for one app): send without one (SendMessage), and read the task (GetTask)`);
    this.streams.set(grant.id, (this.streams.get(grant.id) ?? 0) + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const n = (this.streams.get(grant.id) ?? 1) - 1;
      if (n > 0) this.streams.set(grant.id, n);
      else this.streams.delete(grant.id);
    };
  }

  /** A stream of a task's events: the task as it stands, then each change, until it ends, its grant does, or its time is
   * up. `of`: the task, asked for or found, once the stream has its place. */
  private async stream(grant: A2AGrant, wrap: (event: A2AStreamResponse) => unknown, of: () => ServedRow | Promise<ServedRow>): Promise<Response> {
    const back = this.place(grant);
    let row: ServedRow;
    try {
      row = await of();
    } catch (error) {
      back();
      throw error;
    }
    let stopped = false;
    const ended = () => {
      stopped = true;
      back();
    };
    const encoder = new TextEncoder();
    const until = Date.now() + SERVE_LIMITS.streamMs;
    const body = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const send = (event: A2AStreamResponse) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(wrap(event))}\n\n`));
        try {
          let task = this.view(row);
          send({ task });
          let last = canonical(task.status);
          for (let quiet = 0; !stopped && !A2A_TERMINAL.has(task.status.state) && Date.now() < until; ) {
            await Bun.sleep(1000);
            if (stopped || (await this.serving()) === null || stopped || !this.stands(grant.id)) break;
            task = this.view(row);
            const now = canonical(task.status);
            if (now === last) {
              // (A comment every five quiet seconds, which a client passes over: a listener or a proxy ends a response
              // that says nothing for a while, Bun's own after ten.)
              if (++quiet % 5 === 0) controller.enqueue(encoder.encode(": still here\n\n"));
              continue;
            }
            last = now;
            quiet = 0;
            for (const artifact of task.artifacts ?? []) send({ artifactUpdate: { taskId: task.id, contextId: row.context, artifact, lastChunk: true } });
            send({ statusUpdate: { taskId: task.id, contextId: row.context, status: task.status, ...(task.metadata ? { metadata: task.metadata } : {}) } });
          }
        } catch (error) {
          if (!stopped) this.deps.log(`a2a serve: a stream ended: ${why(error)}`);
        } finally {
          ended();
          try {
            controller.close();
          } catch {
            // (Its caller went first.)
          }
        }
      },
      cancel: ended,
    });
    return new Response(body, { headers: { "content-type": EVENTS, "cache-control": "no-store", ...SECURITY } });
  }

  // ---- push notifications --------------------------------------------------------------------------------------------

  /** An address a push notification may go to: https, on the internet, nothing in it but the address. Refused otherwise. */
  private async pushable(raw: string, grant: A2AGrant): Promise<URL> {
    try {
      const url = new URL(raw);
      await mayCall(url, { yours: false, resolve: this.resolve, signal: AbortSignal.timeout(SERVE_LIMITS.lookupMs) });
      return url;
    } catch (error) {
      // (One sentence, whatever it is refused for: which names resolve here, and to what, is this node's alone to know.)
      this.deps.log(`a2a serve: ${grant.principal} asked to be told at an address that is refused: ${why(error)}`);
      throw new ProtocolError("invalidParams", "a push notification goes to an https address on the internet alone");
    }
  }

  private async pushCreate(config: z.infer<typeof A2APushConfig>, held: A2AGrant): Promise<z.infer<typeof A2APushConfig>> {
    this.mine(config.taskId ?? "", held);
    await this.pushable(config.url, held);
    const grant = this.anew(held);
    return this.pushKeep(this.mine(config.taskId ?? "", grant), grant, config);
  }

  private pushRoom(grant: A2AGrant): void {
    if (this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM served_push WHERE grant = ?").get(grant.id)!.n >= SERVE_LIMITS.pushPerGrant) throw new ProtocolError("invalidParams", `an app has ${SERVE_LIMITS.pushPerGrant} push addresses at most, over all its tasks`);
  }

  private pushKeep(row: ServedRow, grant: A2AGrant, config: z.infer<typeof A2APushConfig>): z.infer<typeof A2APushConfig> {
    const id = config.id && /^[A-Za-z0-9._-]{1,64}$/.test(config.id) ? config.id : randomUUID();
    const others = this.db.query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM served_push WHERE task = ? AND id != ?").get(row.id, id)!.n;
    if (others >= SERVE_LIMITS.pushPerTask) throw new ProtocolError("invalidParams", `a task takes ${SERVE_LIMITS.pushPerTask} push addresses at most`);
    if (!this.pushRow(row.id, id)) this.pushRoom(grant);
    const url = new URL(config.url);
    this.db
      .query("INSERT INTO served_push (id, task, grant, url, token, scheme, credentials, ver) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(task, id) DO UPDATE SET url = excluded.url, token = excluded.token, scheme = excluded.scheme, credentials = excluded.credentials, last = NULL, failures = 0, next = 0, ver = excluded.ver")
      .run(id, row.id, grant.id, url.href, config.token ?? null, config.authentication?.scheme ?? null, config.authentication?.credentials ?? null, randomUUID());
    this.record(grant, { class: "modify", name: "CreateTaskPushNotificationConfig", outcome: "ok", agent: row.agent });
    return this.pushView(this.pushRow(row.id, id)!);
  }

  private pushRow(task: string, id: string): PushRow | null {
    return this.db.query<PushRow, [string, string]>("SELECT * FROM served_push WHERE task = ? AND id = ?").get(task, id);
  }

  private pushView(row: PushRow): z.infer<typeof A2APushConfig> {
    // (Its credentials are the caller's: never said back.)
    return { id: row.id, taskId: row.task, url: row.url, ...(row.scheme ? { authentication: { scheme: row.scheme } } : {}) };
  }

  private pushGet(task: string, id: string, grant: A2AGrant): z.infer<typeof A2APushConfig> {
    const row = this.pushRow(this.mine(task, grant).id, id);
    if (!row) throw new ProtocolError("taskNotFound", "no such push configuration");
    return this.pushView(row);
  }

  private pushList(task: string, grant: A2AGrant): z.infer<typeof A2APushConfig>[] {
    return this.db.query<PushRow, [string]>("SELECT * FROM served_push WHERE task = ?").all(this.mine(task, grant).id).map((row) => this.pushView(row));
  }

  private pushDelete(task: string, id: string, grant: A2AGrant): void {
    const row = this.mine(task, grant);
    if (this.db.query("DELETE FROM served_push WHERE task = ? AND id = ?").run(row.id, id).changes > 0) this.record(grant, { class: "modify", name: "DeleteTaskPushNotificationConfig", outcome: "ok", agent: row.agent });
  }

  /**
   * Tells each push address of a task that moved (every two seconds, from the daemon): a few at once, so one that answers
   * slowly holds up no other; only while it is served and its grant stands; let go of once its task ended or it failed
   * three times. Resolves once each it began is told.
   */
  async push(): Promise<void> {
    this.letGo();
    if (!this.db.query("SELECT 1 FROM served_push LIMIT 1").get() || (await this.serving()) === null) return;
    const due = this.db.query<PushRow, [number]>("SELECT * FROM served_push WHERE next <= ? ORDER BY next, rowid").all(this.now());
    const begun: Promise<void>[] = [];
    for (const p of due) {
      const key = `${p.task}/${p.id}/${p.ver}`;
      if (this.told.has(key)) continue;
      if (this.told.size >= SERVE_LIMITS.pushAtOnce) break;
      if ([...this.told.values()].filter((grant) => grant === p.grant).length >= SERVE_LIMITS.pushAtOncePerGrant) continue;
      const row = this.db.query<ServedRow, [string]>("SELECT * FROM served WHERE id = ?").get(p.task);
      if (!row) {
        this.db.query("DELETE FROM served_push WHERE task = ? AND id = ?").run(p.task, p.id);
        continue;
      }
      const task = this.view(row);
      if (p.last === task.status.state) continue;
      this.told.set(key, p.grant);
      begun.push(this.tell(p, row, task).finally(() => this.told.delete(key)));
    }
    await Promise.all(begun);
  }

  /** The push addresses of grants that ended, with the credentials they gave, kept no longer, served or not. (Where
   * nothing says which grants stand, none is taken as ended.) */
  private letGo(): void {
    if (!this.ports.authority?.()) return;
    for (const { grant } of this.db.query<{ grant: string }, []>("SELECT DISTINCT grant FROM served_push").all()) {
      if (!this.stands(grant)) this.db.query("DELETE FROM served_push WHERE grant = ?").run(grant);
    }
  }

  /** Whether a push address is still to be told: its grant stands, it is served, and it is the one that was read. */
  private wanted(p: PushRow): boolean {
    return this.shut() === null && this.stands(p.grant) && this.pushRow(p.task, p.id)?.ver === p.ver;
  }

  private async tell(p: PushRow, row: ServedRow, task: A2ATask): Promise<void> {
    const ok = await this.deliver(p, { statusUpdate: { taskId: task.id, contextId: row.context, status: task.status, ...(task.metadata ? { metadata: task.metadata } : {}) } });
    if (!ok && !this.wanted(p)) return;
    const failures = ok ? 0 : p.failures + 1;
    if ((ok && A2A_TERMINAL.has(task.status.state)) || failures >= SERVE_LIMITS.pushFailures) this.db.query("DELETE FROM served_push WHERE task = ? AND id = ? AND ver = ?").run(p.task, p.id, p.ver);
    else this.db.query("UPDATE served_push SET last = ?, failures = ?, next = ? WHERE task = ? AND id = ? AND ver = ?").run(ok ? task.status.state : p.last, failures, ok ? 0 : this.now() + 30_000 * 2 ** failures, p.task, p.id, p.ver);
  }

  private async deliver(p: PushRow, event: A2AStreamResponse): Promise<boolean> {
    const host = new URL(p.url).host;
    try {
      const response = await open(
        p.url,
        { method: "POST", headers: { "content-type": A2A_JSON_TYPE, ...(p.scheme ? { authorization: `${p.scheme} ${p.credentials ?? ""}`.trim() } : {}), ...(p.token ? { "x-a2a-notification-token": p.token } : {}) }, body: JSON.stringify(event) },
        { fetch: this.fetch, resolve: this.resolve, yours: false, timeoutMs: 10_000, still: () => this.wanted(p) },
      );
      await response.body?.cancel().catch(() => {});
      this.deps.ledger?.({ class: "outward", resource: "a2a", target: `${appArm(p.grant)} ${host}`, verdict: "allow", run: appArm(p.grant), reason: "a connected app told of its task, where it asked", detail: `${p.task} · ${response.status}` });
      return response.status >= 200 && response.status < 300;
    } catch (error) {
      this.deps.log(`a2a push to ${host}: ${why(error)}`);
      return false;
    }
  }
}

// ---- how a task of yours is said in A2A ---------------------------------------------------------------------------

/** What a connected app is called: what it is, then its own name, quoted (an outside agent is “Outside agent …”: the two
 * never read alike, whatever either calls itself). */
const appCalled = (name: string): string => `${CONNECTED_APP} ${appName(plainLine(name))}`;

/** Why something failed, as this node's log has it: a line, plain, whatever was thrown. */
const why = (error: unknown): string => plainLine(String((error as Error | null)?.message ?? error)).slice(0, 300);

/** What a caller is told of an ask that wasn't taken: these words and no others. */
const REJECTED = {
  limits: "It is past what this node's owner allows this app now.",
  failed: "It can't be taken now.",
  unknown: "This node stopped as it was asked, so it may have been asked. Look with its owner before you ask it in a new message.",
} as const;
/** What a caller is told in place of what its agent said, where that looks like it holds a key. */
const WITHHELD = "What it said is kept for this node's owner.";
const EVENTS = "text/event-stream";

const SECURITY = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } as const;
const said = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...SECURITY, ...headers } });
const restError = (name: A2AErrorName, message?: string) => new Response(JSON.stringify(a2aRestError(name, message)), { status: A2A_ERRORS[name].http, headers: { "content-type": A2A_JSON_TYPE, ...SECURITY } });
const rpcAnswer = (id: unknown, body: { result: unknown } | { error: unknown }) => said(200, { jsonrpc: "2.0", id, ...body });

const OneTask = z.object({ id: z.string().max(256) });
const OnePush = z.object({ taskId: z.string().max(256), id: z.string().max(128) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ProtocolError("invalidParams", issue ? plainLine(`${issue.path.join(".") || "params"}: ${issue.message}`).slice(0, 300) : undefined);
  }
  return parsed.data;
}

/** A task of yours, in the protocol's states: waiting (proposed, queued, cut off) is submitted; at work, working. */
export function stateOf(task: Pick<TeamTask, "status" | "verified">): A2ATaskState {
  switch (task.status) {
    case "proposed":
    case "queued":
    case "interrupted":
      return "TASK_STATE_SUBMITTED";
    case "running":
      return "TASK_STATE_WORKING";
    case "done":
      return task.verified ? "TASK_STATE_COMPLETED" : "TASK_STATE_FAILED";
    case "failed":
      return "TASK_STATE_FAILED";
    case "stopped":
      return "TASK_STATE_CANCELED";
  }
}

/** What a caller is told of a task: these words and no others, never its agent's progress or its errors. */
const STATUS: Record<TeamTask["status"], string> = {
  proposed: "It waits for its owner's yes.",
  queued: "Queued: its agent takes it when it is free.",
  interrupted: "Cut off: it waits for its owner to take it up again.",
  running: "Working.",
  done: "Done, and proven.",
  failed: "It failed.",
  stopped: "Stopped.",
};

/** What its agent said once it ended (its output, its review's line taken off); null where what is kept is this node's own
 * words of how it ended, or nothing says whose they are. */
function said_(task: TeamTask): string | null {
  if (task.record?.said !== "agent") return null;
  const summary = plainText(task.output.split("\n\nReview:")[0]!).trim();
  return !summary || summary.startsWith("Review:") ? null : summary;
}

/** Whether it was proven: how many of its gates passed, and its reviewer's verdict (never the gates' commands). */
function proofOf(task: TeamTask): { verified: boolean; line: string; gates: number; passed: number; review: "pass" | "revise" | null; sameModel: boolean | null } {
  const proof = task.record?.proof;
  const gates = task.gates.length;
  const passed = proof?.after.filter((code) => code === 0).length ?? 0;
  const verified = task.status === "done" && task.verified;
  const review = proof?.review ?? null;
  const line = verified ? `Proven · ${gates ? `${passed} of ${gates} gate${gates === 1 ? "" : "s"} passed` : "no gates"}${review === "pass" ? ` · an independent reviewer passed it${proof?.sameModel ? " (the same model)" : ""}` : ""}` : "Not proven";
  return { verified, line, gates, passed, review, sameModel: proof?.sameModel ?? null };
}
