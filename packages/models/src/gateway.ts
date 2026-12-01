import type { Database } from "bun:sqlite";
import { isReservedGatewayScope, randomId, redact, redactAnswer, sha256B64u, type Usage } from "@invincible/core";
import type { LedgerStore, Vault } from "@invincible/ledger";
import { usageReader } from "./gateway-usage.ts";
import { askedOf } from "./plain-answers.ts";
import { gatewaySession, keyHeaders, planOf, preset, resolveProvider } from "./providers.ts";
import { refusedKeysOf } from "./refused-keys.ts";
import { type Pacer, WAITED, waitingOutBursts } from "./bursts.ts";
import { clockUtc, retryAfterAt, spanWords, windowScope, windowsOf, type SpentWindow, type SpentWindows } from "./windows.ts";

/*
 * The model gateway: how arms (OpenCode, Claude Code, Codex, Hermes, sandboxes)
 * use your API keys without ever seeing them.
 *
 *   OPENAI_BASE_URL    = http://127.0.0.1:<port>/gw/deepseek
 *   ANTHROPIC_BASE_URL = http://127.0.0.1:<port>/gw/anthropic
 *   *_API_KEY          = gw_…  (scoped to providers, expires, capped, revocable)
 *
 * The gateway injects the real key on the way out. A prompt-injected arm can at
 * worst burn its own capped token; it can never exfiltrate the provider key.
 * Tokens are node-local (never replicated) and stored only as hashes.
 */

export interface TokenScope {
  label: string;
  providers?: string[];
  /** The models it is good for alone, as `provider/model`, whatever its providers serve (a lease for work in sensitive mode). */
  models?: string[];
  ttlMinutes: number;
  maxRequests: number;
}

export interface TokenInfo {
  hash: string;
  label: string;
  providers: string[] | null;
  models: string[] | null;
  expiresAt: number;
  maxRequests: number;
  used: number;
}

export class GatewayTokens {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS gw_tokens (
      hash TEXT PRIMARY KEY, label TEXT NOT NULL, providers TEXT, expires_at INTEGER NOT NULL,
      max_requests INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, models TEXT)`);
    // (A token from before a lease could be held to models has none: good for any model of its providers, as it was.)
    if (!db.query<{ name: string }, []>("PRAGMA table_info(gw_tokens)").all().some((column) => column.name === "models")) db.exec("ALTER TABLE gw_tokens ADD COLUMN models TEXT");
  }

  mint(scope: TokenScope): { token: string; info: TokenInfo } {
    const token = `gw_${randomId(32)}`;
    const hash = sha256B64u(token);
    const expiresAt = this.now() + scope.ttlMinutes * 60_000;
    this.db
      .query("INSERT INTO gw_tokens (hash, label, providers, models, expires_at, max_requests, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hash, scope.label, scope.providers ? JSON.stringify(scope.providers) : null, scope.models?.length ? JSON.stringify(scope.models) : null, expiresAt, scope.maxRequests, this.now());
    return { token, info: this.info(hash)! };
  }

  /** Atomically checks scope and consumes one request. */
  consume(token: string, provider: string): { ok: true } | { ok: false; reason: string } {
    if (!/^gw_[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, reason: "not a gateway token" };
    const hash = sha256B64u(token);
    const info = this.info(hash);
    if (!info) return { ok: false, reason: "unknown token" };
    if (info.expiresAt <= this.now()) return { ok: false, reason: "token expired" };
    // (The gateway's own scopes, a repository of yours, a connector's or an account's, and search, are had by naming them
    // alone: a token that names none covers the model providers it was minted for, never those (the security review of
    // 29 November 2026, F3).)
    if (info.providers ? !info.providers.includes(provider) : isReservedGatewayScope(provider)) return { ok: false, reason: `token not valid for ${provider}` };
    const updated = this.db
      .query("UPDATE gw_tokens SET used = used + 1 WHERE hash = ? AND used < max_requests")
      .run(hash).changes;
    return updated ? { ok: true } : { ok: false, reason: "token request budget exhausted" };
  }

  revoke(hash: string): boolean {
    return this.db.query("DELETE FROM gw_tokens WHERE hash = ?").run(hash).changes > 0;
  }

  /**
   * The same token, valid `ttlMinutes` more from now and with `maxRequests` more than it has used: a lease kept while its
   * work runs, so whatever holds it works on. Never one that has lapsed or was revoked (false).
   */
  extend(hash: string, scope: { ttlMinutes: number; maxRequests: number }): boolean {
    const now = this.now();
    return this.db.query("UPDATE gw_tokens SET expires_at = ?, max_requests = used + ? WHERE hash = ? AND expires_at > ?").run(now + scope.ttlMinutes * 60_000, scope.maxRequests, hash, now).changes > 0;
  }

  list(): TokenInfo[] {
    return this.db
      .query<TokenRow, []>("SELECT * FROM gw_tokens ORDER BY created_at DESC")
      .all()
      .map(toInfo);
  }

  /** The label of a token that is good now (not expired, requests left), without spending it; null otherwise. */
  liveLabel(token: string): string | null {
    if (!/^gw_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const info = this.info(sha256B64u(token));
    return info && info.expiresAt > this.now() && info.used < info.maxRequests ? info.label : null;
  }

  /** The label a token was minted with (e.g. "sandbox:<id>"), without spending it; null if it isn't one. */
  labelOf(token: string): string | null {
    if (!/^gw_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return this.info(sha256B64u(token))?.label ?? null;
  }

  /** Everything a token is scoped to (its providers, a repository's git:…, a key's key:…); null: not a token, or one good for any. */
  scopesOf(token: string): string[] | null {
    if (!/^gw_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return this.info(sha256B64u(token))?.providers ?? null;
  }

  /** The models a token is good for alone (a lease for work in sensitive mode); null: any of its providers'. */
  modelsOf(token: string): string[] | null {
    if (!/^gw_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return this.info(sha256B64u(token))?.models ?? null;
  }

  private info(hash: string): TokenInfo | null {
    const row = this.db.query<TokenRow, [string]>("SELECT * FROM gw_tokens WHERE hash = ?").get(hash);
    return row ? toInfo(row) : null;
  }
}

interface TokenRow {
  hash: string;
  label: string;
  providers: string | null;
  models: string | null;
  expires_at: number;
  max_requests: number;
  used: number;
}

const toInfo = (row: TokenRow): TokenInfo => ({
  hash: row.hash,
  label: row.label,
  providers: row.providers ? (JSON.parse(row.providers) as string[]) : null,
  models: row.models ? (JSON.parse(row.models) as string[]) : null,
  expiresAt: row.expires_at,
  maxRequests: row.max_requests,
  used: row.used,
});

const FORWARDED_HEADERS = ["content-type", "accept", "anthropic-version", "anthropic-beta", "openai-beta", "user-agent"];

export interface GatewayContext {
  store: LedgerStore;
  vault: Vault;
  tokens: GatewayTokens;
  fetch?: typeof fetch;
  /**
   * Each model call a tool made through the gateway, once its answer has ended: who called (its token's label), the
   * provider and the model it asked for, and its tokens as the answer said them (null: it said none). Read as the
   * answer is forwarded (gateway-usage.ts), never changing or holding back a byte of it.
   */
  onUsage?(call: { label: string; provider: string; model: string; usage: Usage | null }): void;
  /** Waits out a burst before a model call is asked again (bursts.ts; tests count the waits instead). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The node's one pacer (bursts.ts Pacer), shared with its chat(): a provider with a pace is called within it. Absent: none kept. */
  pacer?: Pacer;
  /** How long a call whose client went once its answer was generated is read on for its provider's usage (READ_ON_MS; tests shorten it). */
  drainMs?: number;
}

/** A call's `model`, when it is one a model's name may be, or "unknown". */
const modelNamed = (model: unknown): string => (typeof model === "string" && /^[\x21-\x7e]{1,200}$/.test(model) ? model : "unknown");

/** The model a call asks for, from its body (JSON with a `model`), or "unknown". */
function modelOf(body: ArrayBuffer | undefined): string {
  if (!body || body.byteLength > 4 << 20) return "unknown";
  try {
    return modelNamed((JSON.parse(new TextDecoder().decode(body)) as { model?: unknown }).model);
  } catch {
    return "unknown";
  }
}

const json = (status: number, error: string) =>
  Response.json({ error: { type: "invincible_gateway", message: error } }, { status });

/*
 * A stored object of yours a call names by its id, which the provider reads with your key (the fifth fabric review's
 * R5-5): a stored response or conversation it goes on from, a stored prompt, a file (OpenAI's input_file and file parts,
 * Anthropic's file sources), a vector store, a stored response's item (Responses' item_reference), a thread the provider
 * keeps of yours (Anthropic's `previous_message_id`). Named anywhere in the body, so a part nested in a message is
 * found. A held lease's call names none: what it works with it sends itself.
 */
const STORED = new Set(["previous_response_id", "conversation", "file_id", "vector_store_ids", "previous_message_id"]);
function storedNamed(call: Record<string, unknown>): string | null {
  // A stored prompt: Responses' `prompt` names one by its id.
  const prompt = call.prompt;
  if (prompt && typeof prompt === "object" && "id" in prompt) return "prompt";
  const look = (value: unknown, depth: number): string | null => {
    if (depth > 64 || !value || typeof value !== "object") return null;
    if (!Array.isArray(value) && (value as { type?: unknown }).type === "item_reference") return "item_reference";
    for (const [key, inner] of Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value)) {
      if (!Array.isArray(value) && STORED.has(key) && inner !== null && inner !== undefined) return key;
      const found = look(inner, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return look(call, 0);
}

/*
 * What a lease held to models (work in sensitive mode, another node's task) may ask of a provider with your key: its
 * models' calls and their listing, nothing else (the fourth fabric review's R4-3). So no file, stored response, batch or
 * vector store of yours is read through it, nor a batch made, by any method. By the provider's protocol, each after an
 * optional `v1/`, as its base URL may or may not hold it. Embeddings are a model's call too (the fifth review's R5-7:
 * sensitive mode's work embeds, on its own local provider among others).
 */
const EMBEDDINGS = /^(?:v1\/)?embeddings$/;
const MODEL_CALLS: Record<"openai" | "anthropic", RegExp> = {
  openai: /^(?:v1\/)?(?:chat\/completions|completions|responses|embeddings)$/,
  anthropic: /^(?:v1\/)?messages(?:\/count_tokens)?$/,
};
const MODEL_LISTING = /^(?:v1\/)?models(?:\/[A-Za-z0-9._:@/-]+)?$/;
const heldMay = (method: string, kind: "openai" | "anthropic", rest: string): boolean =>
  method === "GET" || method === "HEAD" ? MODEL_LISTING.test(rest) : method === "POST" && MODEL_CALLS[kind].test(rest);

/*
 * What a held lease's budget can't count (the fifth fabric review's R5-4): its bound, every byte a token, holds only for
 * what is in the answer, at the price table's prices. So a held call goes without what is billed past its tokens where
 * the call means the same without it, and is refused where it doesn't.
 * - Taken out: the providers' own tools, billed per use or run by another model (OpenAI's built-ins: web search, file
 *   search, code interpreter, image generation, remote MCP; Anthropic's server tools: web search and fetch, code
 *   execution with its container and skills, tool search, the MCP connector with its servers, an advisor), a fallback
 *   to another model (Anthropic's `fallbacks`), and a dearer speed or tier (OpenAI's priority and scale tiers,
 *   Anthropic's fast mode, at twice the price). The model works on without them: Codex declares OpenAI's web search in
 *   every call (0.172.0, captured on 27 November 2026), and goes on with its own tools.
 * - Refused: a background response, which runs on after its answer; chat's web search (`web_search_options`), which
 *   its search models run whether asked or not; a tool_choice for a tool taken out; and US-only inference (Anthropic's
 *   `inference_geo`, at 1.1 times the price), which can't be taken out without the call being run elsewhere than it
 *   asked.
 * A call's own tools, which it runs itself and pays for in tokens alone, stay: OpenAI's functions (in a namespace too),
 * custom tools, local shell and computer use; Anthropic's tools without a type or of a type its client runs (a shell, an
 * editor, a computer, its memory). Claude Code (2.1.326, captured the same day) declares those alone.
 */
const OPENAI_OWN_TOOLS = new Set(["function", "custom", "local_shell", "computer_use_preview"]);
const ANTHROPIC_CLIENT_TOOLS = /^(?:custom|bash_\d+|text_editor_\d+|computer_\d+|computer_toolset_\d+|memory_\d+)$/;

/** Why a held call is refused, or null, its uncountable parts taken out of it (R5-4). */
function heldToCount(call: Record<string, unknown>, kind: "openai" | "anthropic"): string | null {
  const field = (value: unknown, key: string): unknown => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined);
  if (kind === "openai" && call.background === true) return "a background response, which runs on after its answer";
  if (kind === "openai" && call.web_search_options !== undefined) return "chat's web search, which its search models run whether asked or not";
  if (kind === "anthropic" && call.inference_geo !== undefined && call.inference_geo !== "global") return "inference held to one geography, priced past the price table";
  if (call.tools !== undefined && !Array.isArray(call.tools)) return "tools that aren't a list";
  // The provider's own tools go, wherever they are declared (in an OpenAI namespace too); Anthropic's by their names.
  const named = new Set<string>();
  const own = (tool: unknown): boolean => {
    const type = field(tool, "type");
    return kind === "openai" ? typeof type === "string" && OPENAI_OWN_TOOLS.has(type) : type === undefined || (typeof type === "string" && ANTHROPIC_CLIENT_TOOLS.test(type));
  };
  const kept = (tools: unknown[], top: boolean): unknown[] =>
    tools.filter((tool) => {
      const inner = field(tool, "tools");
      if (kind === "openai" && top && field(tool, "type") === "namespace" && Array.isArray(inner)) {
        (tool as { tools: unknown[] }).tools = kept(inner, false);
        return true;
      }
      if (own(tool)) return true;
      if (typeof field(tool, "name") === "string") named.add(field(tool, "name") as string);
      return false;
    });
  if (Array.isArray(call.tools)) call.tools = kept(call.tools, true);
  // (A tool_choice for one of them would be another call without it: OpenAI's names a tool by its type, Anthropic's by its name.)
  const choice = call.tool_choice;
  const asked = field(choice, "type") === "allowed_tools" && Array.isArray(field(choice, "tools")) ? (field(choice, "tools") as unknown[]) : [choice];
  const takenOut = (tool: unknown): boolean => {
    const type = field(tool, "type");
    if (kind === "openai") return typeof type === "string" && type !== "allowed_tools" && !OPENAI_OWN_TOOLS.has(type);
    return type === "tool" && typeof field(tool, "name") === "string" && named.has(field(tool, "name") as string);
  };
  if (asked.some(takenOut)) return "a tool_choice for a tool of the provider's own, which this lease's calls go without";
  // A dearer speed or tier goes, so the call is answered at the standard one; and what would run another model.
  if (kind === "openai" && (call.service_tier === "priority" || call.service_tier === "scale")) delete call.service_tier;
  if (kind === "anthropic") {
    if (call.speed !== undefined && call.speed !== "standard") delete call.speed;
    // (A container and MCP servers serve the tools taken out alone.)
    for (const key of ["container", "mcp_servers", "fallbacks"]) delete call[key];
  }
  return null;
}

/** The most of a held call that is read: as much as the node takes of any request (daemon.ts, MAX_REQUEST_BODY). */
const HELD_READ = 8 << 20;

/** A held call as it is sent: its model, why it is refused (or null), and its body. */
interface HeldCall {
  model: string;
  refused: string | null;
  call: Record<string, unknown> | null;
  body: ArrayBuffer;
}

/*
 * A held call, read once (heldCall): its model, then what its budget can't count taken out of it, or the call refused
 * (R5-4, heldToCount). Its usage is never left unsaid (the fourth fabric review's I-l): its budget, a handed task's, is
 * what bounds another node's spending of yours. A streamed OpenAI-style completion says its usage only when asked, so
 * the gateway asks (`stream_options.include_usage`); Anthropic's messages and OpenAI's Responses always say it. One whose
 * answer says none all the same is counted at the most it could have been (heldUsage). And it is sent as it was parsed,
 * serialized again (the fifth review's I-f): what leaves is what was checked, so a provider whose JSON parser keeps a
 * duplicate key's first value sees the model, the tools and the fields the gateway saw.
 */
function heldCall(body: ArrayBuffer, kind: "openai" | "anthropic", rest: string): HeldCall {
  let call: Record<string, unknown> | null = null;
  try {
    const parsed = body.byteLength <= HELD_READ ? (JSON.parse(new TextDecoder().decode(body)) as unknown) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) call = parsed as Record<string, unknown>;
  } catch {
    // (Not JSON: it names no model of the lease's.)
  }
  const model = modelNamed(call?.model);
  if (!call) return { model, refused: "a call that isn't a JSON object", call, body };
  const refused = heldToCount(call, kind);
  if (refused) return { model, refused, call, body };
  if (kind === "openai" && /^(?:v1\/)?(?:chat\/)?completions$/.test(rest) && call.stream === true) {
    const given = call.stream_options;
    const options = given && typeof given === "object" && !Array.isArray(given) ? (given as Record<string, unknown>) : {};
    if (options.include_usage !== true) call.stream_options = { ...options, include_usage: true };
  }
  return { model, refused: null, call, body: new TextEncoder().encode(JSON.stringify(call)).buffer as ArrayBuffer };
}

/**
 * A held call's usage when its answer said none: every byte it sent an input token, every byte it was answered with an
 * output token. More than any tokenizer makes of them, so its budget never counts it as less than it was: marked so
 * (atMost), as every word on it says.
 */
const heldUsage = (sent: number, answered: number): Usage => ({ input: sent, output: answered, atMost: true });

/**
 * A held call cut before its answer ended (its client gone, or the answer broken: the fifth fabric review's R5-2): the
 * provider bills what it was sent and what it generated all the same, the rest of a call not streamed among it. So it is
 * counted at its most from what was sent: each byte sent an input token, and as many output tokens as the call allowed
 * itself (its max_tokens), or as were said or answered, whichever is more.
 */
const cutUsage = (said: Usage | null, sent: number, answered: number, allowed: number): Usage => ({
  input: Math.max(said?.input ?? 0, sent),
  output: Math.max(said?.output ?? 0, answered, allowed),
  atMost: true,
});

/**
 * The most output a call allows itself, by any of the protocols' words for it, or 0 where it names none: as many times
 * over as it asks for answers (chat's `n`, at most 128), each up to its cap.
 */
function allowedOutput(call: Record<string, unknown> | null): number {
  const caps = [call?.max_tokens, call?.max_completion_tokens, call?.max_output_tokens].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
  const answers = typeof call?.n === "number" && Number.isInteger(call.n) && call.n > 1 ? Math.min(call.n, 128) : 1;
  return caps.length ? Math.floor(Math.max(...caps)) * answers : 0;
}

/*
 * A plan's allowance spent, as a tool hears it. Told by its provider to try again in a day and a half, OpenCode 2.3.0
 * waits fifteen minutes and asks again, for as long as that lasts, and Codex 0.169.0 waits all of it; told 402, each ends
 * within seconds, as Claude Code does either way, and the next model on an agent's list takes over (measured 21 Nov
 * 2026). So a window that ends later than WAIT_OUT_MS is said as a spent quota, with no time to wait for, in words that
 * Hermes too takes as final (it reads "usage limit" or "quota" beside "resets in" as a wait). A shorter one stays the
 * provider's 429 and retry-after, for the tool's own retry on the same model; and too many calls at once (a 429 that
 * names no allowance, its wait a minute at most) is waited out here first and asked again (bursts.ts), then said as that.
 */
const WAIT_OUT_MS = 60_000;
const spent = (provider: string, window: SpentWindow, windows: SpentWindows) =>
  json(402, `${provider}'s allowance is spent until ${clockUtc(window.until)} UTC (${spanWords(window.until - windows.now())} from now), as its provider said: the gateway passes it over until then.`);

/** Handles `/gw/<provider>/<rest>` by forwarding to the provider with the real key. */
export async function handleGateway(request: Request, ctx: GatewayContext): Promise<Response> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/gw\/([A-Za-z0-9._:-]+)\/(.+)$/);
  if (!match) return json(404, "use /gw/<provider>/<path>");
  const [, providerId, rest] = match as unknown as [string, string, string];
  if (rest.split("/").some((segment) => segment === ".." || segment === ".")) return json(400, "bad path");

  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const token = bearer ?? request.headers.get("x-api-key") ?? "";
  const verdict = ctx.tokens.consume(token, providerId);
  if (!verdict.ok) return json(401, verdict.reason);

  // A plan for interactive use only is lent to a tool you run yourself (invincible run), never to unattended work.
  if (planOf(providerId)?.allows.tools === "interactive" && !(ctx.tokens.labelOf(token) ?? "").startsWith("run:")) {
    return json(403, `${providerId} is a coding plan for interactive use only (its vendor's terms): it is lent to a tool you run yourself (invincible run), never to an agent's or a run's unattended work`);
  }
  // A look (deskd's `desktop look`, by its own user agent) is our own code calling the model, however its model was
  // named: a plan's only where its terms let the primary call it itself (providers.ts mayBeEyes).
  if (/^invincible-desktop\//.test(request.headers.get("user-agent") ?? "") && planOf(providerId) && !planOf(providerId)!.allows.native) {
    return json(403, `${providerId}'s terms keep the primary's own calls off it, and a look is one: it can't be a VM's eyes (it is lent to a coding tool calling as itself alone)`);
  }
  // The one place a coding plan's key is handed over: to a tool, calling as itself.
  const provider = resolveProvider(ctx.store, ctx.vault, providerId, "tool");
  if (!provider) return json(404, `provider ${providerId} is not configured`);
  if (!provider.apiKey && !provider.local) return json(424, `provider ${providerId} has no key on this fleet`);

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // A plan that routes a conversation by its session refuses a call without one: the tool's own goes on as it
  // sent it, and a tool that sent none is given its VM's.
  const session = planOf(providerId)?.session;
  if (session) {
    const own = request.headers.get(session);
    headers.set(session, own && /^[\x21-\x7e]{1,128}$/.test(own) ? own : gatewaySession(token));
  }
  for (const [name, value] of Object.entries(keyHeaders(provider))) headers.set(name, value);
  const target = `${provider.baseUrl.replace(/\/$/, "")}/${rest}${url.search}`;
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  // A lease held to models (work in sensitive mode, or another node's task on the models its budget counts) is good for
  // them alone: any other, on this provider or another, is refused before a byte of the call leaves (a provider that
  // serves others' models too, as NEAR AI's does, serves only those).
  const held = ctx.tokens.modelsOf(token);
  if (held && !heldMay(request.method, provider.kind, rest)) return json(403, `this lease is for model calls alone (${held.join(", ")}): ${request.method} ${rest.slice(0, 80)} isn't one`);
  // (A held call is read once, heldCall: its model, then what its budget can't count, R5-4; it is sent as it was read.)
  const shaped = held && body ? heldCall(body, provider.kind, rest) : null;
  if (held && shaped && !held.includes(`${providerId}/${shaped.model}`)) return json(403, `this lease is for ${held.join(", ")} alone`);
  if (shaped?.refused) return json(403, `this lease's budget can't count ${shaped.refused}: it isn't asked on this lease`);
  const stored = shaped?.call ? storedNamed(shaped.call) : null;
  if (stored) return json(403, `this lease's calls name no stored object of yours (${stored}): the provider would read it with your key`);
  const model = shaped?.model ?? modelOf(body);
  // A plan whose allowance is spent past the next minute (windows.ts) isn't asked a model call again until it resets;
  // nor is a model of any other provider's that was told to wait that long (its others are asked as ever).
  const windows = windowsOf(ctx.store);
  const ref = `${providerId}/${model}`;
  const open = request.method === "POST" ? windows.spentFor(ref) : null;
  if (open && open.until - windows.now() > WAIT_OUT_MS) return spent(open.provider, open, windows);
  const sent = shaped ? shaped.body : body;
  const report = ctx.onUsage;
  const call = { label: ctx.tokens.labelOf(token) ?? "unknown", provider: providerId, model };
  // (A model call that meets too many calls at once is waited out and asked again: bursts.ts. A local runtime's, on
  // your own machine, isn't anyone's plan: its refusals are said as they come.)
  const asking =
    request.method === "POST" && !provider.local
      ? waitingOutBursts(askedOf(provider, ctx.fetch), { provider: providerId, now: () => windows.now(), ...(ctx.sleep ? { sleep: ctx.sleep } : {}), ...(ctx.pacer && preset(providerId)?.pace ? { pace: { pacer: ctx.pacer, perMinute: preset(providerId)!.pace! } } : {}) })
      : askedOf(provider, ctx.fetch);
  let upstream: Response;
  // The provider's call has an end of its own. Until its answer starts, its client's going ends it, as ever; once a
  // counted answer has started, the going is weighed below (read on for the provider's last word on usage, or cut).
  const upstreamCut = new AbortController();
  const cutUpstream = () => upstreamCut.abort();
  if (request.signal.aborted) upstreamCut.abort();
  else request.signal.addEventListener("abort", cutUpstream, { once: true });
  try {
    upstream = await asking(target, {
      method: request.method,
      headers,
      body: sent,
      // The key is pinned to this provider's origin: it never chases a Location header to another host.
      redirect: "manual",
      signal: upstreamCut.signal,
    });
  } catch (error) {
    // (A held call cut before any answer came, by its client or the network: counted at its most all the same. R5-2.)
    if (report && held && request.method === "POST") report({ ...call, usage: cutUsage(null, sent?.byteLength ?? 0, 0, allowedOutput(shaped?.call ?? null)) });
    throw error;
  }
  const responseHeaders = new Headers();
  for (const name of ["content-type", "cache-control", "request-id", "x-request-id", "retry-after", WAITED]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (!upstream.ok) {
    // Error bodies are small; scrub them in case the provider echoes the key back.
    const text = redactAnswer(await upstream.text(), [provider.apiKey]);
    // A refusal that says the allowance is spent, and until when (in its words, or a 429's retry-after), is remembered
    // as chat's are: the node's other calls pass it over, and its usage meter says it.
    // (A listing names no model: only a plan's refusal of one says anything of its window.)
    const scope = request.method === "POST" || planOf(providerId) ? windowScope(ref) : null;
    const window = scope ? windows.note(scope, `${providerId} → ${upstream.status} ${text}`, upstream.status === 429 ? retryAfterAt(upstream.headers.get("retry-after"), windows.now()) : null) : null;
    // A provider that refused its key (a 401, or a 403 that says so) is remembered, as a spent allowance is: the doctor
    // and the Inbox say it.
    // (A local runtime has no key to refuse: its 401 is said of it, not remembered here.)
    if (request.method === "POST" && !provider.local) refusedKeysOf(ctx.store).note(providerId, `${upstream.status} ${text}`);
    if (window && window.until - windows.now() > WAIT_OUT_MS) return spent(window.provider, window, windows);
    return new Response(text, { status: upstream.status, headers: responseHeaders });
  }
  // A model call that got through means the key works: a refusal of it is forgotten. (Not a listing: some providers
  // list their models to anyone, with a key or none.)
  if (request.method === "POST") refusedKeysOf(ctx.store).forget(providerId);
  // A model call (a POST) is counted as its answer goes by; a listing or a lookup isn't one.
  if (!report || request.method !== "POST" || !upstream.body) return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  const reader = usageReader(provider.kind, EMBEDDINGS.test(rest));
  const allowed = held ? allowedOutput(shaped?.call ?? null) : 0;
  let answered = 0;
  let told = false;
  // Counted once, however its answer ends: read to its end, cut by its client, or broken (R5-2). The provider's own
  // last word on its usage is what it bills, however its client went: a client that reads to [DONE] and goes before
  // the stream's end, as OpenCode does, cut nothing. Without that word, a held call cut is counted at its most from
  // what was sent, and any other at what its answer said by then.
  const tell = (whole: boolean) => {
    if (told) return;
    told = true;
    try {
      const said = reader.end();
      report({ ...call, usage: reader.final() ? said : whole ? (said ?? (held ? heldUsage(sent?.byteLength ?? 0, answered) : null)) : held ? cutUsage(said, sent?.byteLength ?? 0, answered, allowed) : said });
    } catch {
      /* nor does the one told of it */
    }
  };
  const source = upstream.body.getReader();
  const drainMs = ctx.drainMs ?? READ_ON_MS;
  let left = false;
  // Its client has gone. With the answer generated, only the provider's last word on usage, and the stream's end, may
  // be still to come: it is read on for, for at most drainMs and READ_ON_BYTES, then the call is counted. In the
  // middle of an answer the call is cut at once: reading on would have its provider generate what no one reads, and it
  // is counted at its most (R5-2).
  const leave = () => {
    if (left || told) return;
    left = true;
    request.signal.removeEventListener("abort", leave);
    const end = () => {
      source.cancel().catch(() => {});
      upstreamCut.abort();
    };
    if (reader.final() || !reader.finished()) {
      tell(false);
      end();
      return;
    }
    void (async () => {
      const until = Date.now() + drainMs;
      let read = 0;
      let whole = false;
      try {
        while (!reader.final() && read <= READ_ON_BYTES) {
          const next = await within(source.read(), until - Date.now());
          if (!next) break;
          if (next.done) {
            whole = true;
            break;
          }
          read += next.value.byteLength;
          answered += next.value.byteLength;
          try {
            reader.feed(next.value);
          } catch {
            /* counting never gets in the way */
          }
        }
      } catch {
        /* its answer broke while it was read on */
      }
      tell(whole);
      end();
    })();
  };
  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof source.read>>;
      try {
        next = await source.read();
      } catch (error) {
        tell(false);
        try {
          controller.error(error);
        } catch {
          /* its client has gone */
        }
        return;
      }
      if (next.done) {
        tell(true);
        try {
          controller.close();
        } catch {
          /* its client has gone */
        }
        return;
      }
      answered += next.value.byteLength;
      try {
        reader.feed(next.value);
      } catch {
        /* counting never gets in the answer's way */
      }
      try {
        controller.enqueue(next.value);
      } catch {
        /* its client has gone: what it read was counted all the same */
      }
    },
    cancel() {
      leave();
    },
  });
  // (A client that goes may never cancel an answer it stops reading: its request's end says so too.) From here, its
  // going is weighed as above, not cut at once.
  request.signal.removeEventListener("abort", cutUpstream);
  if (request.signal.aborted) leave();
  else request.signal.addEventListener("abort", leave, { once: true });
  return new Response(counted, { status: upstream.status, headers: responseHeaders });
}

/** A call whose client went once its answer was generated is read on for its usage this long, at most, and this much. */
const READ_ON_MS = 5_000;
const READ_ON_BYTES = 64 * 1024;

/** What `promise` gives within `ms`, or null when the time runs out first (its timer cleared either way). */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
