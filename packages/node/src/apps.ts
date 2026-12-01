import type { Database } from "bun:sqlite";
import {
  APP_APPROVAL_SCOPES,
  APP_LIMITS,
  APP_SCOPES,
  APP_SPEND_NONE,
  type AppApproveInput,
  type AppClientView,
  type AppConsentInput,
  type AppConsentView,
  type AppGrantView,
  type AppLimitInput,
  type AppReads,
  type AppRequestView,
  type AppScope,
  type AppsView,
  appArm,
  appConnectedNotice,
  appLimitNotice,
  appName,
  appReusedNotice,
  appWaitingNotice,
  metadataUrlProblem,
  type Scope,
  sameOrigin,
} from "@invincible/core";
import { type AuthClient, type AuthEvent, type AuthServer, type Grant, type ProtectedResource, resourceLabel, returnOf } from "./auth-server.ts";
import { type PrimaryTool, toolScopes, toolsFor } from "./tools.ts";

/*
 * Connected apps (docs/CONNECTED-APPS.md): what an app you allowed is to the node, above the authorization server. A
 * grant's terms (what it reads, which agents it may ask for work, what it may commit a day), the rules of your consent,
 * approval, limit and revocation, the tools it is offered, its rate limits, its ledger lines and its notices. Who asks is
 * checked here too: every route of these is your devices' alone (a paired device, or the admin), never an agent's or a
 * node's, whatever its scopes.
 */

/** The MCP endpoint, as the authorization server knows it: a protected resource whose wider scopes wait for you. */
export const APP_RESOURCE: ProtectedResource = { path: "/mcp", scopes: [...APP_SCOPES], waiting: [...APP_APPROVAL_SCOPES], name: "Invincible", label: "MCP" };

/**
 * Whether an app's doors (the metadata, OAuth's endpoints, the MCP endpoint) answer on this listener: the proxied one
 * alone, which is what the node's public origin reaches (tailscale serve, a tunnel). Never loopback, which takes the
 * admin token and an arm's, nor the tailnet's, a sandbox's or the fabric's.
 */
export const servesApps = (listener: string): boolean => listener === "proxied";

/** Who asks, as the routes know it (server.ts's Principal). */
export interface Asker {
  kind: "admin" | "node" | "client" | "arm";
  device: string;
  scopes: readonly Scope[];
  label?: string;
}

/** What the MCP endpoint keeps of a grant's own (its agents and its day are the grant's, in the module): what it reads. */
export interface AppTerms {
  reads: AppReads;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Tools an app is never offered: `decide` spends model money outside any budget (the lead's word, 30 November 2026); and
 * what puts an ask before you that is kept by a name, or beside your agent's own (the review's M3): a key asked for again
 * replaces yours, a loop drafted again your agent's, a connector asked for again its ask, and a skill waits among its own.
 */
export const APP_HELD_BACK: ReadonlySet<string> = new Set(["decide", "request_secret", "loop_draft", "connector_request", "skill_write"]);
/**
 * The primary's tools an app may be offered, each within its grant's scopes: a list, so a tool added later reaches no
 * connected app until it is put here (a test holds every tool to this list or the one above).
 */
export const APP_OFFERED: ReadonlySet<string> = new Set([
  ...["recall", "fleet", "compute", "place", "ledger", "connectors", "artifacts", "artifact_read", "loops", "notices", "archive_search", "archive_read", "skills", "skill_read"],
  ...["remember", "note_idea"],
  ...["web_search", "connector_tool", "connector_call"],
  ...["sandbox_run", "sandbox_create", "sandbox_exec", "sandbox_destroy", "sandbox_save"],
]);
/** What it writes there is indexed by the archive, later, by the embedder: where that is a paid model, writing spends. */
const INDEXED = new Set(["remember", "note_idea", "sandbox_save"]);
/** With the ledger alone (`reads: "ledger"`), the only reads of the mind it is offered: the ledger, and what needs you. */
const LEDGER_READS = new Set(["ledger", "notices", "needs_you"]);

export interface AppsOptions {
  db: Database;
  auth: AuthServer;
  origin: () => Promise<string | null> | string | null;
  /** A device of yours by its name, or null. */
  nameOf?: (device: string) => string | null;
  /** Your agents, to name which an app may ask for work. */
  agents: () => { id: string; name: string }[];
  /** Whether what an app asks of an agent at a resource that answers may be on that agent's own network. Absent: never. */
  online?: (agent: string) => boolean;
  /** The tools an app may be given, beyond the primary's own: its own (team_ask, team_asked, needs_you). */
  ownTools: readonly PrimaryTool[];
  /** Whether what is written into the archive is indexed by a model that isn't on a machine of yours (it spends). */
  indexed: () => boolean;
  ledger: (line: { class: "read" | "create" | "modify" | "outward" | "delete"; target: string; verdict: "allow" | "deny"; run?: string; reason?: string; detail?: string }) => void;
  notice: (key: string, severity: "info" | "warn" | "alert", title: string, body: string) => void;
  clearNotice: (key: string) => void;
  /** What apps whose grant has ended have open is withdrawn (asked as each ends). */
  withdraw?: () => void;
  now?: () => number;
}

const day = (now: number): number => Math.floor(now / 86_400_000);

export class Apps {
  private readonly now: () => number;
  /** Calls in the current minute, per grant (in memory: a restart forgets a minute's count, never a day's). */
  private readonly minute = new Map<string, { at: number; n: number }>();
  /** The day each of a grant's limits was last told of: a notice replicates to every node, so each is told once a day. */
  private readonly told = new Map<string, number>();

  constructor(private readonly opts: AppsOptions) {
    this.now = opts.now ?? Date.now;
    opts.db.exec("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    opts.db.exec("CREATE TABLE IF NOT EXISTS app_calls (grant_id TEXT NOT NULL, day INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (grant_id, day))");
  }

  /** Whether apps may connect to this node: off until you turn it on. */
  on(): boolean {
    return this.opts.db.query<{ value: string }, [string]>("SELECT value FROM app_settings WHERE key = ?").get("on")?.value === "1";
  }

  /** What the authorization server tells the resource's owner: a code or a refresh token used twice, a limit, or the app's sign-out. */
  event(event: AuthEvent): void {
    const grant = event.grant;
    if (event.kind === "limit") {
      this.limitReached(grant, "spend", `reached its spend limit ($${grant.dailyUsd.toFixed(2)} a day; $${event.left.toFixed(2)} left). Raise its limit in Settings → Permissions → Connected apps if you want it to do more.`);
      return;
    }
    if (event.kind === "ended") {
      this.opts.ledger({ class: "delete", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} ended: ${event.why}` });
      this.clear(grant.id);
      this.opts.withdraw?.();
      return;
    }
    if (event.kind === "undone") {
      this.opts.ledger({ class: "modify", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} undone=${event.scopes.join(",") || "-"} usd/day=${grant.dailyUsd} (the device that gave it was removed)` });
      if (grant.waiting.length) this.waitingNotice(grant);
      return;
    }
    if (event.kind === "reused") {
      this.opts.ledger({ class: "modify", target: grant.id, verdict: "deny", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} ${event.what} used twice: its grant ended` });
      this.opts.notice(appReusedNotice(grant.id), "alert", `${appName(grant.client.name)} had its sign-in used twice`, `A ${event.what} of the app ${appName(grant.client.name)} was used twice, so someone else may hold one: its grant has ended, with every token it had, and it must be allowed again to connect.`);
    } else {
      this.opts.ledger({ class: "modify", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} signed out: its grant ended` });
      this.clear(grant.id);
    }
  }

  // ---- Your devices' routes ------------------------------------------------

  /** Your devices alone: a paired device of yours, or the admin. Never an agent, an app, or another node. */
  private yours(p: Asker): void {
    if (p.kind !== "client" && p.kind !== "admin") throw new AppError(403, "connected apps are yours alone: an agent, an app or a node can't reach them");
  }

  async list(p: Asker): Promise<AppsView> {
    this.yours(p);
    const origin = await this.opts.origin();
    return {
      on: this.on(),
      origin,
      endpoint: origin ? `${origin}${APP_RESOURCE.path}` : null,
      // Every app's, whichever resource it is for (an A2A endpoint's too), each saying which.
      grants: this.opts.auth.grants().map((g) => this.view(g)),
    };
  }

  setOn(p: Asker, on: boolean): Promise<AppsView> {
    this.yours(p);
    this.opts.db.query("INSERT INTO app_settings (key, value) VALUES ('on', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(on ? "1" : "0");
    this.opts.ledger({ class: "modify", target: "apps", verdict: "allow", reason: on ? "apps may connect to this node" : "apps may no longer connect to this node", detail: `by=${p.device}` });
    return this.list(p);
  }

  request(p: Asker, id: string): AppRequestView {
    this.yours(p);
    const pending = this.opts.auth.request(id);
    if (!pending) throw new AppError(404, "that request to connect has ended, or never was: start again from the app");
    const resource = this.opts.auth.resourceOf(pending.resource)!;
    return {
      id: pending.id,
      client: clientView(pending.client, pending.redirect),
      resource: { path: resource.path, label: resourceLabel(resource), ...(resource.answered ? { answered: true } : {}) },
      offered: APP_SCOPES.filter((s) => resource.scopes.includes(s)),
      waits: APP_SCOPES.filter((s) => resource.waiting.includes(s)),
      asked: pending.asked.filter((s): s is AppScope => (APP_SCOPES as readonly string[]).includes(s)),
      unknown: pending.unknown,
      startedAt: pending.createdAt,
      expiresAt: pending.expiresAt,
      holds: APP_SCOPES.filter((s) => p.scopes.includes(s)),
      admin: p.scopes.includes("fleet:admin"),
      agents: this.opts.agents().map((a) => (resource.answered && this.opts.online?.(a.id) ? { ...a, online: true as const } : a)),
      device: this.opts.nameOf?.(p.device) ?? "this device",
    };
  }

  /**
   * Your consent, from a page at the node's public origin (its `Origin`, which a browser sends with every post). It grants
   * only what this device holds itself; the wider scopes wait for your approval; a spend limit above $0 only from a device
   * that holds fleet:admin, as money is yours.
   */
  async consent(p: Asker, input: AppConsentInput, page: string | null): Promise<AppConsentView> {
    this.yours(p);
    const origin = await this.opts.origin();
    if (!origin || !this.on()) throw new AppError(409, "apps can't connect to this node now");
    if (page === null || !sameOrigin(page, origin)) throw new AppError(403, `allow an app only from Invincible at your node's own address (${origin})`);
    if (!input.allow) return { redirect: this.opts.auth.consent(input.request, { allow: false }, origin).redirect, grant: null };
    const pending = this.opts.auth.request(input.request);
    if (!pending) throw new AppError(404, "that request to connect has ended: start again from the app");
    if (!this.opts.auth.serves(pending.resource)) throw new AppError(409, "what it asks to reach isn't served by this node now: turn it on, then allow it");
    // What its resource may grant: the rest of it waits for your approval, as that resource says (the MCP endpoint's
    // wider scopes; an A2A endpoint may leave none waiting).
    const resource = this.opts.auth.resourceOf(pending.resource)!;
    const chosen = [...new Set(input.scopes ?? pending.asked.filter((s): s is AppScope => (APP_SCOPES as readonly string[]).includes(s)))].filter((s) => resource.scopes.includes(s));
    const now = chosen.filter((s) => !resource.waiting.includes(s));
    const waiting = chosen.filter((s) => resource.waiting.includes(s));
    const lacking = now.filter((s) => !p.scopes.includes(s));
    if (lacking.length) throw new AppError(403, `this device doesn't hold ${lacking.join(", ")}, so it can't give it to an app`);
    const dailyUsd = input.dailyUsd ?? 0;
    if (dailyUsd > 0 && !p.scopes.includes("fleet:admin")) throw new AppError(403, "a spend limit above $0 is set from a device that holds fleet:admin: money is yours");
    const known = new Set(this.opts.agents().map((a) => a.id));
    const strangers = (input.agents ?? []).filter((a) => !known.has(a));
    if (strangers.length) throw new AppError(400, `no agent named ${strangers.join(", ")}`);
    const terms: AppTerms = { reads: input.reads ?? "memory" };
    const agents = [...new Set(input.agents ?? [])];
    const days = input.days ?? APP_LIMITS.defaultDays;
    const { redirect, grant } = this.opts.auth.consent(input.request, { allow: true, scopes: now, waiting, agents, dailyUsd, terms: { ...terms }, expiresAt: this.now() + days * 86_400_000, by: p.device }, origin);
    if (!grant) return { redirect, grant: null };
    const name = appName(grant.client.name);
    this.opts.ledger({ class: "create", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: name, detail: `app=${grant.id} client=${clientPlace(grant)} resource=${grant.resource} connected by=${p.device} scopes=${now.join(",") || "-"} waiting=${waiting.join(",") || "-"} reads=${resource.scopes.includes("mind:read") ? terms.reads : "-"} agents=${agents.join(",") || "-"} usd/day=${dailyUsd} days=${days}` });
    this.opts.notice(appConnectedNotice(grant.id), "alert", `${name} connected to your node`, `An app calling itself ${name} (${clientPlace(grant)}) was allowed to reach this node through its ${resourceLabel(resource)} endpoint, for ${days} days, with ${now.join(", ") || "nothing"} now${waiting.length ? ` and ${waiting.join(", ")} waiting for your approval` : ""}. If that wasn't you, revoke it in Settings → Permissions → Connected apps.`);
    if (waiting.length) this.waitingNotice(grant);
    return { redirect, grant: this.view(grant) };
  }

  /** Approve or decline what a grant waits for: each scope approved must be held by the device approving it. */
  approve(p: Asker, input: AppApproveInput): AppGrantView {
    this.yours(p);
    const grant = this.live(input.id);
    const deciding = (input.scopes ?? grant.waiting).filter((s) => grant.waiting.includes(s));
    if (!deciding.length) throw new AppError(409, "it waits for none of those");
    if (input.approve) {
      const lacking = deciding.filter((s) => !p.scopes.includes(s as Scope));
      if (lacking.length) throw new AppError(403, `this device doesn't hold ${lacking.join(", ")}, so it can't approve it for an app`);
    }
    const after = this.opts.auth.decide(grant.id, deciding, input.approve, p.device);
    this.opts.ledger({ class: "modify", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} ${input.approve ? "approved" : "declined"}=${deciding.join(",")} by=${p.device}` });
    if (after.waiting.length) this.waitingNotice(after);
    else this.opts.clearNotice(appWaitingNotice(grant.id));
    return this.view(after);
  }

  limit(p: Asker, input: AppLimitInput): AppGrantView {
    this.yours(p);
    const grant = this.live(input.id);
    const after = this.opts.auth.setDaily(grant.id, input.dailyUsd, p.device);
    this.opts.ledger({ class: "modify", target: grant.id, verdict: "allow", run: appArm(grant.id), reason: appName(grant.client.name), detail: `app=${grant.id} usd/day=${input.dailyUsd} by=${p.device}` });
    this.opts.clearNotice(appLimitNotice(grant.id));
    this.told.delete(`${grant.id}:spend`);
    return this.view(after);
  }

  revoke(p: Asker, id: string): AppGrantView {
    this.yours(p);
    const grant = this.opts.auth.grant(id);
    if (!grant) throw new AppError(404, "no such app");
    if (this.opts.auth.end(id, "you")) this.opts.ledger({ class: "delete", target: id, verdict: "allow", run: appArm(id), reason: appName(grant.client.name), detail: `app=${id} revoked by=${p.device}` });
    this.clear(id);
    return this.view(this.opts.auth.grant(id)!);
  }

  private clear(id: string): void {
    for (const key of [appConnectedNotice(id), appWaitingNotice(id), appLimitNotice(id), appReusedNotice(id)]) this.opts.clearNotice(key);
    for (const kind of ["minute", "day", "spend"]) this.told.delete(`${id}:${kind}`);
  }

  private waitingNotice(grant: Grant): void {
    this.opts.notice(appWaitingNotice(grant.id), "warn", `${appName(grant.client.name)} waits for your approval`, `The app ${appName(grant.client.name)} asks for more than it was given at once: ${grant.waiting.join(", ")}. Approve or decline it in Settings → Permissions → Connected apps, from a device that holds fleet:admin. It works with what it holds meanwhile.`);
  }

  private live(id: string): Grant {
    const grant = this.opts.auth.grant(id);
    if (!grant) throw new AppError(404, "no such app");
    if (!this.opts.auth.alive(grant)) throw new AppError(409, "that app's grant has ended");
    return grant;
  }

  view(grant: Grant): AppGrantView {
    const terms = termsOf(grant);
    const resource = this.opts.auth.resourceOf(grant.resource);
    return {
      id: grant.id,
      client: clientView({ id: grant.client.id, kind: grant.client.kind, name: grant.client.name, redirectUris: [grant.client.redirect] }, grant.client.redirect),
      resource: { path: grant.resource, label: resource ? resourceLabel(resource) : resourceLabel({ path: grant.resource }) },
      scopes: grant.scopes as AppScope[],
      waiting: grant.waiting as AppScope[],
      reads: terms.reads,
      agents: grant.agents,
      dailyUsd: grant.dailyUsd,
      committedUsd: this.opts.auth.committed(grant.id),
      createdAt: grant.createdAt,
      by: grant.by,
      byName: this.opts.nameOf?.(grant.by) ?? null,
      expiresAt: grant.expiresAt,
      lastUsedAt: grant.usedAt,
      callsToday: this.opts.db.query<{ n: number }, [string, number]>("SELECT n FROM app_calls WHERE grant_id = ? AND day = ?").get(grant.id, day(this.now()))?.n ?? 0,
      state: this.opts.auth.alive(grant) ? "active" : grant.revokedAt === null && grant.expiresAt <= this.now() ? "expired" : "revoked",
    };
  }

  // ---- An app at work --------------------------------------------------------

  /** An app's principal: an agent of its own (`arm:app.<grant>`), holding its grant's scopes now. */
  principal(grant: Grant): Asker & { label: string } {
    return { device: `arm:${grant.principal}`, kind: "arm", label: grant.principal, scopes: grant.scopes as Scope[] };
  }

  /** What an agent may reach where it works for an app (a conversation the app's words began): the app's own principal and tools, or null once its grant has ended. */
  reach(id: string): (Asker & { label: string; tools: PrimaryTool[] }) | null {
    const grant = this.opts.auth.grant(id);
    return grant && this.opts.auth.alive(grant) ? { ...this.principal(grant), tools: this.tools(grant) } : null;
  }

  /** The tools an app is offered: the primary's own cut to its scopes and what it reads, `decide` held back, and its own. */
  tools(grant: Grant): PrimaryTool[] {
    const terms = termsOf(grant);
    const holds = (t: PrimaryTool) => toolScopes(t).every((s) => grant.scopes.includes(s));
    const offered = [...toolsFor(grant.scopes).filter((t) => APP_OFFERED.has(t.name)), ...this.opts.ownTools.filter((t) => holds(t) && (t.name !== "team_ask" || grant.agents.length > 0))];
    // The ledger alone: no tool that reads the mind but the ledger's and what needs you.
    return terms.reads === "ledger" ? offered.filter((t) => !toolScopes(t).includes("mind:read") || LEDGER_READS.has(t.name)) : offered;
  }

  /**
   * One call of its, counted before it runs: within a minute's and a day's calls, or why not (and, the first time in a
   * window, a notice). The day's count is kept, so a restart doesn't reset it.
   */
  count(grant: Grant): string | null {
    const now = this.now();
    const minute = Math.floor(now / 60_000);
    const seen = this.minute.get(grant.id);
    const inMinute = seen?.at === minute ? seen.n + 1 : 1;
    this.minute.set(grant.id, { at: minute, n: inMinute });
    const today = (this.opts.db.query<{ n: number }, [string, number]>("SELECT n FROM app_calls WHERE grant_id = ? AND day = ?").get(grant.id, day(now))?.n ?? 0) + 1;
    if (inMinute > APP_LIMITS.callsPerMinute || today > APP_LIMITS.callsPerDay) {
      const daily = today > APP_LIMITS.callsPerDay;
      const which = daily ? `${APP_LIMITS.callsPerDay.toLocaleString("en")} calls a day` : `${APP_LIMITS.callsPerMinute} calls a minute`;
      this.limitReached(grant, daily ? "day" : "minute", `reached its ${which}. It is refused until the limit resets.`);
      return `this app reached its ${which}: try again later`;
    }
    this.opts.db.query("INSERT INTO app_calls (grant_id, day, n) VALUES (?, ?, 1) ON CONFLICT (grant_id, day) DO UPDATE SET n = n + 1").run(grant.id, day(now));
    this.opts.db.query("DELETE FROM app_calls WHERE day < ?").run(day(now) - 30);
    this.opts.auth.touch(grant.id);
    return null;
  }

  /** It reached a limit: told once a day for each kind of limit, however often it runs into it (a raised one, told anew). */
  private limitReached(grant: Grant, kind: "minute" | "day" | "spend", words: string): void {
    const key = `${grant.id}:${kind}`;
    const today = day(this.now());
    if (this.told.get(key) === today) return;
    this.told.set(key, today);
    this.opts.notice(appLimitNotice(grant.id), "warn", `${appName(grant.client.name)} reached a limit`, `The app ${appName(grant.client.name)} ${words}`);
  }

  /**
   * The ledger line of one call: the app, the tool, the agent it asked, what it committed and how it ended, by its status
   * alone. Never its arguments, and no word of an error, which may quote them: the line replicates to every node. (A call
   * that is none of a tool's, as one over A2A, says its class itself.)
   */
  record(grant: Grant, tool: PrimaryTool | "create" | "modify" | null, name: string, outcome: "ok" | "failed" | "refused", extra: { agent?: string; usd?: number; status?: number } = {}): void {
    const cls = typeof tool === "string" ? tool : !tool ? "read" : tool.annotations?.readOnlyHint ? "read" : tool.annotations?.destructiveHint ? "delete" : tool.name === "team_ask" ? "create" : "modify";
    this.opts.ledger({
      class: cls,
      target: name,
      verdict: outcome === "refused" ? "deny" : "allow",
      run: appArm(grant.id),
      reason: appName(grant.client.name),
      detail: `app=${grant.id} client=${clientPlace(grant)} tool=${name} agent=${extra.agent ?? "-"} usd=${(extra.usd ?? 0).toFixed(2)} ${outcome}${extra.status === undefined ? "" : ` ${extra.status}`}`,
    });
  }

  /**
   * Why a tool may not run on a grant that may commit nothing ($0 a day): what it writes would be indexed by a paid
   * embedder, so it would spend. Null where it may. (What else an app can do costs nothing: its archive searches go by
   * words alone, its sandboxes reach no model, and the tasks it asks for are charged as they are asked.)
   */
  spendRefusal(grant: Grant, tool: string): string | null {
    return grant.dailyUsd <= 0 && INDEXED.has(tool) && this.opts.indexed() ? APP_SPEND_NONE.replace("<id>", grant.id) : null;
  }

  /**
   * A task an app asks for, asked: of an agent its grant names, its budget charged against the grant's day (the module's
   * one count, whichever resource the grant acts at), and `make` run only once it fits (it makes the proposal, and
   * returns the task's id, which the charge is kept under: declined, it is given back). Why not, or null.
   */
  ask(grant: Grant, agent: string, budgetUsd: number, make: () => string): string | null {
    if (!grant.agents.includes(agent)) return `this app may ask only ${grant.agents.length ? grant.agents.join(", ") : "none of your agents"} for work`;
    if (grant.dailyUsd <= 0) return APP_SPEND_NONE.replace("<id>", grant.id);
    const charged = this.opts.auth.charge(grant, budgetUsd, "team_ask", make);
    if (charged.ok) return null;
    return `that budget ($${budgetUsd.toFixed(2)}) is more than this app has left of its $${charged.dailyUsd.toFixed(2)} a day ($${charged.left.toFixed(2)}): ask for less, or the owner raises its limit in Settings → Permissions → Connected apps (\`invincible apps limit ${grant.id} <dollars>\`)`;
  }

  terms(grant: Grant): AppTerms {
    return termsOf(grant);
  }
}

/**
 * Why a connected app's task couldn't run on this node, or null: it has a VM of its own (team-runtime's handedVm), made
 * beside its agent's on the node the app is connected to, on a Linux host with Docker. Said as it asks, before you are.
 */
export function appTaskUnrun(here: { makes: boolean; agent: string; elsewhere: string | null; whose?: "app" | "device" }): string | null {
  const whose = here.whose === "device" ? "a task that came through a device others speak through" : "an app's task";
  if (!here.makes) return `${whose} needs a Linux node with Docker, to run in a VM of its own, and this node isn't one: the user's own agent can take it`;
  return here.elsewhere === null ? null : `${here.agent}'s VM is on ${here.elsewhere}, and ${whose} runs only where its agent's VM is on the node ${here.whose === "device" ? "it came to" : "the app is connected to"}: ask an agent whose VM is here, or the user`;
}

/** What the MCP endpoint keeps of a grant's own, read strictly: the ledger alone where it says so, else memory and the ledger. */
export function termsOf(grant: Grant): AppTerms {
  const t = grant.terms as Partial<AppTerms>;
  return { reads: t.reads === "ledger" ? "ledger" : "memory" };
}

/** Where a grant's app is from, as a ledger line says it: its metadata document's host, or the id this node registered. */
function clientPlace(grant: Grant): string {
  return metadataUrlProblem(grant.client.id) === null ? new URL(grant.client.id).host : grant.client.id;
}

function clientView(client: AuthClient, redirect: string): AppClientView {
  return {
    id: client.id,
    kind: client.kind,
    name: client.name,
    idHost: client.kind === "metadata" ? new URL(client.id).host : null,
    redirect,
    ...returnOf(redirect),
  };
}
