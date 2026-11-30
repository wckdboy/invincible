import { Database } from "bun:sqlite";
import {
  b64u,
  B64u32,
  buildConnectUrl,
  CLOUDFLARE_ACCESS_PATH,
  CLOUDFLARE_BYPASS_PATHS,
  CLOUDFLARE_MAX_IAT_AGE_SEC,
  CLOUDFLARE_REUSED_TOKEN,
  CloudflareVerifyInput,
  type ConnectInfoResponse,
  type ConnectMethodsResponse,
  equalBytes,
  fitLedger,
  formatCompletionCode,
  MAX_REQUEST_SKEW_MS,
  type NodeIdentity,
  nodeProofInput,
  NonceCache,
  type Prov,
  randomBytes,
  type ReturnTarget,
  sameOrigin,
  type Scope,
  sha256B64u,
  shortId,
  SSO_DEFAULT_SCOPES,
  SSO_MAX_PENDING,
  SSO_MAX_PENDING_PER_SOURCE,
  SSO_JWT_SKEW_SEC,
  SSO_PROVIDERS,
  SSO_TICKET_TTL_MS,
  SSO_TX_TTL_MS,
  SSO_WEB_ELSEWHERE,
  type SsoCallbackErrorCode,
  type SsoConfigResponse,
  type SsoAwaitingApproval,
  ssoEnrolledNoticeKey,
  SsoFinishInput,
  type SsoFinishResponse,
  ssoPolicyDigest,
  ssoPolicyFromInput,
  type SsoProvider,
  ssoScopesSplit,
  ssoSecretName,
  type SsoSetInput,
  SsoStartInput,
  type SsoStartResponse,
  type SsoVaultPolicy,
  TxId,
  utf8,
  verifySsoFinishSignature,
  verifySsoStartSignature,
} from "@invincible/core";
import {
  deleteSsoVaultRecord,
  enrollDevice,
  type LedgerStore,
  readVerifiedSsoConfig,
  type Vault,
  writeSsoVaultRecord,
} from "@invincible/ledger";
import { PackedAnswer, plainly, PRIMARY_NAME } from "@invincible/models";
import { JwksCache, JwtVerifyError, readBoundedText } from "./jwks.ts";

/*
 * Easy Connect SSO engine:
 *   - 3-step callback-hijack & Login-CSRF resistant enrollment handshake (start -> IdP callback -> finish)
 *   - Hardened verifiers for Google OIDC (RS256 + PKCE + nonce + email_verified + optional sub pin),
 *     Cloudflare Access (RS256 + iss + aud + a person's app token + allowlist; rejects service tokens), and
 *     GitHub OAuth (PKCE + api.github.com/user immutable numeric id + type==="User").
 *   - Enrolls exclusively `kind: "client"` devices (never full nodes, never `gateway:mint`), with the everyday scopes at
 *     once: fleet:admin, vault:write and brain:write wait for your approval, as a pairing does (core's SSO_APPROVAL_SCOPES).
 *   - Zero tokens, codes, tickets, or raw emails ever logged or persisted in the replicated ledger; a refused sign-in is
 *     counted on its node alone (local.db), so a stranger's attempts cost the fleet's log nothing.
 */

export const CONNECT_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

const CONNECT_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const MAX_CONNECT_BODY_BYTES = 16 * 1024;
const MAX_UPSTREAM_BODY_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;
const GOOGLE_MAX_IAT_AGE_SEC = 600; // 10 minutes
const REFUSALS_KEPT_MS = 30 * 24 * 60 * 60_000; // a refused sign-in's hourly count is kept 30 days on its node
const SUB_ALERT_EVERY_MS = 60 * 60_000; // "another account signed in as your email": once an hour at most, per email
const RATE_WINDOW_MS = 60_000;
const MAX_RATE_IPS = 4096;

const RATE_LIMITS = {
  methods: { ip: 30, global: 120 },
  start: { ip: 10, global: 30 },
  callback: { ip: 20, global: 60 },
  finish: { ip: 15, global: 45 },
} as const;
type RateBucket = keyof typeof RATE_LIMITS;

export interface SsoEndpoints {
  googleAuthorize: string;
  googleToken: string;
  googleJwks: string;
  githubAuthorize: string;
  githubToken: string;
  githubApi: string;
  /** Override Cloudflare certs origin in tests (issuer check ALWAYS enforces https://<team>.cloudflareaccess.com). */
  cloudflareOrigin?: (teamDomain: string) => string;
}

const DEFAULT_ENDPOINTS: SsoEndpoints = {
  googleAuthorize: "https://accounts.google.com/o/oauth2/v2/auth",
  googleToken: "https://oauth2.googleapis.com/token",
  googleJwks: "https://www.googleapis.com/oauth2/v3/certs",
  githubAuthorize: "https://github.com/login/oauth/authorize",
  githubToken: "https://github.com/login/oauth/access_token",
  githubApi: "https://api.github.com",
};

export interface OriginInfo {
  origin: string | null;
  source: "config" | "env" | "tailscale" | null;
}

export class SsoError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** Easy Connect's node-local state (local.db, never replicated): the Google account IDs pinned here, alerts' last times. */
export class SsoLocalStore {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS sso_observed_subs (email TEXT PRIMARY KEY, sub TEXT NOT NULL, observed_at INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS sso_alerts (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS sso_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS sso_used_tokens (hash TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    db.exec(
      "CREATE TABLE IF NOT EXISTS sso_refusals (provider TEXT NOT NULL, reason TEXT NOT NULL, hour INTEGER NOT NULL, count INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (provider, reason, hour))",
    );
  }

  /** Your own pin (the allowlist's `sub`) is this node's pin too: it replaces whatever was seen here first. */
  recordObservedSub(email: string, sub: string, now = Date.now()): void {
    this.db
      .query(
        "INSERT INTO sso_observed_subs (email, sub, observed_at) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET sub = excluded.sub, observed_at = excluded.observed_at",
      )
      .run(email.trim().toLowerCase(), sub, now);
  }

  /**
   * An allowlisted email with no `sub` of yours: the first Google account ID seen for it on this node is kept, never
   * overwritten. "changed": this one isn't it (another account now holds that address), and is refused.
   */
  pinFirstSub(email: string, sub: string, now = Date.now()): "pinned" | "same" | "changed" {
    const key = email.trim().toLowerCase();
    const inserted = this.db.query("INSERT INTO sso_observed_subs (email, sub, observed_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING").run(key, sub, now);
    if (inserted.changes === 1) return "pinned";
    return this.observedSub(key) === sub ? "same" : "changed";
  }

  /** One more refused sign-in, in its hour's row; the count that hour now holds. Rows past REFUSALS_KEPT_MS go. */
  recordRefusal(provider: SsoProvider, reason: string, now = Date.now()): number {
    const hour = Math.floor(now / 3_600_000);
    this.db.query("DELETE FROM sso_refusals WHERE hour < ?").run(Math.floor((now - REFUSALS_KEPT_MS) / 3_600_000));
    const row = this.db
      .query<{ count: number }, [string, string, number, number]>(
        "INSERT INTO sso_refusals (provider, reason, hour, count, last_at) VALUES (?, ?, ?, 1, ?4) ON CONFLICT (provider, reason, hour) DO UPDATE SET count = count + 1, last_at = ?4 RETURNING count",
      )
      .get(provider, reason.slice(0, 200), hour, now);
    return row?.count ?? 1;
  }

  /** A provider's refusals in the last 24 hours (by the hour), and when the last was. */
  refusals(provider: SsoProvider, now = Date.now()): { lastDay: number; lastAt: number | null } {
    const since = Math.floor((now - 24 * 3_600_000) / 3_600_000);
    const row = this.db
      .query<{ n: number | null; last: number | null }, [string, number]>("SELECT SUM(count) AS n, MAX(last_at) AS last FROM sso_refusals WHERE provider = ? AND hour > ?")
      .get(provider, since);
    return { lastDay: row?.n ?? 0, lastAt: row?.last ?? null };
  }

  /** A node-local Easy Connect setting (null: unset). */
  setting(key: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM sso_settings WHERE key = ?").get(key)?.value ?? null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.query("DELETE FROM sso_settings WHERE key = ?").run(key);
    else this.db.query("INSERT INTO sso_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /**
   * A credential's first use (its SHA-256, kept until `until`, after which it is refused for its age anyway): true the
   * first time, false for every use after. Survives a restart.
   */
  /** Whether a credential's one use was spent already (and is still remembered: see claimOnce). */
  isClaimed(hash: string, now = Date.now()): boolean {
    const row = this.db.query<{ until: number }, [string]>("SELECT until FROM sso_used_tokens WHERE hash = ?").get(hash);
    return row != null && row.until >= now;
  }

  claimOnce(hash: string, until: number, now = Date.now()): boolean {
    this.db.query("DELETE FROM sso_used_tokens WHERE until < ?").run(now);
    return this.db.query("INSERT INTO sso_used_tokens (hash, until) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING").run(hash, until).changes === 1;
  }

  /** Whether an alert under `key` may be raised now: at most one per `everyMs` (then it is marked raised). */
  alertDue(key: string, now: number, everyMs: number): boolean {
    const last = this.db.query<{ at: number }, [string]>("SELECT at FROM sso_alerts WHERE key = ?").get(key)?.at;
    if (last !== undefined && now - last < everyMs) return false;
    this.db.query("INSERT INTO sso_alerts (key, at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET at = excluded.at").run(key, now);
    return true;
  }

  observedSub(email: string): string | null {
    return (
      this.db
        .query<{ sub: string }, [string]>("SELECT sub FROM sso_observed_subs WHERE email = ?")
        .get(email.trim().toLowerCase())?.sub ?? null
    );
  }

  clearObservedSubs(): void {
    this.db.exec("DELETE FROM sso_observed_subs");
  }
}

interface SsoTx {
  tx: string;
  /** Where its start came from (sourceOf): the pending cap is per source. */
  source: string;
  provider: SsoProvider;
  device: string;
  name: string;
  returnTo: ReturnTarget;
  loopbackPort?: number;
  clientCommitment: string;
  policyDigest: string;
  createdAt: number;
  expiresAt: number;
  oauthState?: string;
  pkceVerifier?: string;
  oidcNonce?: string;
  redirectUri?: string;
  /** confirming: the provider said who you are; the node's page waits for you to confirm the device (confirmHash). */
  state: "pending" | "verifying" | "confirming" | "verified";
  confirmHash?: string;
  /** A Cloudflare sign-in's token, verified when its page was shown: spent by Connect (claimOnce), never by the page. */
  cfOnce?: { hash: string; until: number };
  ticketHash?: string;
  ticketExpiresAt?: number;
  subjectHash?: string;
}

class SlidingWindowLimiter {
  private readonly globalHits: Record<RateBucket, number[]> = {
    methods: [],
    start: [],
    callback: [],
    finish: [],
  };
  private readonly ipHits: Record<RateBucket, Map<string, number[]>> = {
    methods: new Map(),
    start: new Map(),
    callback: new Map(),
    finish: new Map(),
  };

  check(bucket: RateBucket, ip: string, now: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const limits = RATE_LIMITS[bucket];
    const cutoff = now - RATE_WINDOW_MS;

    const g = this.globalHits[bucket];
    while (g.length > 0 && g[0]! <= cutoff) g.shift();
    if (g.length >= limits.global) {
      const retryAfterSec = Math.max(1, Math.ceil((g[0]! + RATE_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    const byIp = this.ipHits[bucket];
    let list = byIp.get(ip);
    if (list) {
      while (list.length > 0 && list[0]! <= cutoff) list.shift();
      // Emptied: gone from the map, and forgotten here too, or this request's stamp would go into a list no one reads.
      if (list.length === 0) {
        byIp.delete(ip);
        list = undefined;
      }
    }
    if (list && list.length >= limits.ip) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0]! + RATE_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    if (byIp.size >= MAX_RATE_IPS && !byIp.has(ip)) {
      for (const [key, stamps] of byIp) {
        while (stamps.length > 0 && stamps[0]! <= cutoff) stamps.shift();
        if (stamps.length === 0) byIp.delete(key);
        if (byIp.size < MAX_RATE_IPS) break;
      }
      if (byIp.size >= MAX_RATE_IPS) {
        const oldestKey = byIp.keys().next().value;
        if (oldestKey !== undefined) byIp.delete(oldestKey);
      }
    }

    if (!list) {
      list = [];
      byIp.set(ip, list);
    }
    list.push(now);
    g.push(now);
    return { allowed: true };
  }
}

export interface SsoServiceOptions {
  identity: NodeIdentity;
  nodeName: string;
  store: LedgerStore;
  vault: Vault;
  local?: SsoLocalStore | null;
  getOrigin: () => Promise<OriginInfo> | OriginInfo;
  setOrigin?: (origin: string | null) => Promise<OriginInfo> | OriginInfo;
  fetch?: typeof fetch;
  endpoints?: Partial<SsoEndpoints>;
  now?: () => number;
  log: (message: string) => void;
  onEnrolled?: () => void;
  /**
   * Addresses of the proxies in front of this node whose forwarded client address is believed (INVINCIBLE_TRUSTED_PROXIES).
   * Name one only when every request reaching it from there came through that proxy. Default: none.
   */
  trustedProxies?: readonly string[];
  /**
   * Where what a sign-in never grants by itself waits for your approval: pairing's own asks (link's PairingHost), listed
   * and decided with the pairings. Absent: those scopes are never granted by a sign-in.
   */
  approvals?: { awaitScopes(req: { device: string; name: string; via: SsoProvider; scopes: Scope[] }): { code: string; expiresAt: number } };
}

const PROVIDER_TITLES: Record<SsoProvider, string> = {
  google: "Google",
  cloudflare: "Cloudflare Access",
  github: "GitHub",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function connectJson(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...CONNECT_HEADERS, ...extraHeaders },
  });
}

/**
 * `formAction`: the confirmation page's form posts to this node, and its answer goes on to the sign-in's own return
 * (browsers hold a form's redirect to form-action too), so the CSP names exactly those. Every other page posts nowhere.
 * Its referrer policy is strict-origin, so the browser sends the Origin its post is checked by (no-referrer sends "null").
 */
function connectHtml(title: string, bodyHtml: string, status = 200, formAction: string | null = null): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} — Invincible</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;margin:0;padding:40px 20px;color:#0a0a0b;background:#fafafa}@media(prefers-color-scheme:dark){body{color:#ededef;background:#09090b}}main{max-width:440px;margin:0 auto}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0 0 16px;color:#52525b}@media(prefers-color-scheme:dark){p{color:#a1a1aa}}pre{font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;padding:12px 14px;border:1px solid #e4e4e7;border-radius:8px;background:#fff;word-break:break-all;user-select:all;margin:0 0 16px}@media(prefers-color-scheme:dark){pre{border-color:#27272a;background:#111113}}.hint{font-size:13px}dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 16px}dt{color:#71717a}dd{margin:0;word-break:break-word;font-variant-numeric:tabular-nums}.warn{color:#b45309;font-weight:600}@media(prefers-color-scheme:dark){.warn{color:#fbbf24}}form{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}button{font:inherit;min-height:44px;padding:10px 16px;border-radius:8px;border:1px solid #d4d4d8;background:#fff;color:#0a0a0b;cursor:pointer}button.primary{background:#0a0a0b;color:#fafafa;border-color:#0a0a0b}@media(prefers-color-scheme:dark){button{background:#18181b;color:#ededef;border-color:#3f3f46}button.primary{background:#ededef;color:#09090b;border-color:#ededef}}</style><main><h1>${escapeHtml(title)}</h1>${bodyHtml}</main>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": formAction === null ? CONNECT_HTML_CSP : CONNECT_HTML_CSP.replace("form-action 'none'", `form-action ${formAction}`),
      ...CONNECT_HEADERS,
      ...(formAction === null ? {} : { "referrer-policy": "strict-origin" }),
    },
  });
}

/** 302 for a provider's return; 303 for the answer to the confirmation page's post (the next request is a GET). */
function connectRedirect(location: string, status: 302 | 303 = 302): Response {
  return new Response(null, {
    status,
    headers: { location, ...CONNECT_HEADERS },
  });
}

/** How the confirmation page says where a request came from (sourceOf). */
function placeOf(source: string): string {
  if (source === "unknown") return "an address this node can't see";
  if (source === "127.0.0.1" || source === "::1" || source === "::ffff:127.0.0.1") return "this node's own machine (or a proxy in front of it that isn't named as trusted)";
  return source;
}

const isAddress = (source: string): boolean => placeOf(source) === source;

function agoOf(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} seconds ago`;
  return `${Math.round(s / 60)} minutes ago`;
}

const ADDRESS = /^[0-9A-Fa-f:.]{2,45}$/;

/**
 * Where a request came from, for rate limits and the pending cap: the address that connected (`peer`), unless that is a
 * proxy you named (INVINCIBLE_TRUSTED_PROXIES): then the client address it forwarded (CF-Connecting-IP, else the last
 * X-Forwarded-For hop, the one it added). Anyone else's forwarding headers are their own words and are ignored.
 */
export function sourceOf(req: Request, peer: string | null, trusted: ReadonlySet<string>): string {
  if (peer && trusted.has(peer)) {
    const cf = req.headers.get("cf-connecting-ip")?.trim();
    if (cf && ADDRESS.test(cf)) return cf;
    const hops = req.headers.get("x-forwarded-for")?.split(",") ?? [];
    const last = hops[hops.length - 1]?.trim();
    if (last && ADDRESS.test(last)) return last;
  }
  return peer ?? "unknown";
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const v = part.slice(idx + 1).trim();
      return v.length > 0 ? v : null;
    }
  }
  return null;
}

/**
 * The Access JWT Cloudflare's edge puts on every request it lets through to an Access application. Never the
 * CF_Authorization cookie: that is whatever the client chose to send (a token lifted from anywhere), and the edge sends
 * the header whenever there is one to send. Never Cf-Access-Authenticated-User-Email either.
 */
function extractCloudflareJwt(req: Request): string | null {
  return req.headers.get("cf-access-jwt-assertion")?.trim() || null;
}

/** For the sign-in screen's "Already signed in" hint alone: an Access session may be there. Nothing is trusted on it. */
/**
 * Whether a browser's post came from a page at `origin`, this node's own public address: its Origin, which every browser
 * sends on a post, is that address (core's sameOrigin). One that names none, or "null", is from no page of this node's.
 */
function pageAt(req: Request, origin: string): boolean {
  const page = req.headers.get("origin");
  return page !== null && sameOrigin(page, origin);
}

function mayHaveAccessSession(req: Request): boolean {
  return extractCloudflareJwt(req) !== null || readCookie(req.headers.get("cookie"), "CF_Authorization") !== null;
}

function constantEqual(a: string, b: string): boolean {
  return equalBytes(utf8(a), utf8(b));
}

export class SsoService {
  private readonly txs = new Map<string, SsoTx>();
  private readonly limiter = new SlidingWindowLimiter();
  private readonly startNonces: NonceCache;
  private readonly jwks: JwksCache;
  private readonly endpoints: SsoEndpoints;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  /** local.db's Easy Connect tables; in memory where the node gave none (tests). */
  private readonly local: SsoLocalStore;
  private readonly trusted: ReadonlySet<string>;

  constructor(private readonly opts: SsoServiceOptions) {
    this.local = opts.local ?? new SsoLocalStore(new Database(":memory:"));
    this.trusted = new Set(opts.trustedProxies ?? []);
    // (A provider's answers are taken plain: what comes compressed is refused before a byte of it is read.)
    this.doFetch = plainly(opts.fetch);
    this.now = opts.now ?? Date.now;
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...opts.endpoints };
    this.startNonces = new NonceCache(this.now() - MAX_REQUEST_SKEW_MS);
    this.jwks = new JwksCache({ fetch: this.doFetch, now: this.now });
  }

  private subjectHash(provider: SsoProvider, subject: string): string {
    const fleet = this.opts.store.fleet ?? "";
    return sha256B64u(`${fleet}|sso|${provider}|${subject}`).slice(0, 16);
  }

  private sweep(now: number): void {
    for (const [id, tx] of this.txs) {
      if (now > tx.expiresAt || (tx.ticketExpiresAt !== undefined && now > tx.ticketExpiresAt)) {
        this.txs.delete(id);
      }
    }
  }

  private checkRate(bucket: RateBucket, source: string): Response | null {
    const result = this.limiter.check(bucket, source, this.now());
    if (result.allowed) return null;
    return connectJson({ error: "too many requests, try again shortly" }, 429, {
      "retry-after": String(result.retryAfterSec),
    });
  }

  private purgeProvider(provider: SsoProvider): void {
    for (const [id, tx] of this.txs) {
      if (tx.provider === provider) this.txs.delete(id);
    }
    this.jwks.clear(provider);
  }

  private callbackUrlFor(provider: SsoProvider, origin: string | null): string | null {
    if (!origin) return null;
    if (provider === "cloudflare") return `${origin}/connect/sso/cloudflare/complete`;
    return `${origin}/connect/sso/callback/${provider}`;
  }

  /**
   * A sign-in refused: counted on this node alone (local.db, by provider, reason and hour), never in the replicated log.
   * Anyone can start one, so what they cost the fleet is a counter here, not an event every node keeps for ever; the
   * first of each hour's kind is logged.
   */
  private refuse(provider: SsoProvider, reason: string): void {
    try {
      if (this.local.recordRefusal(provider, reason, this.now()) === 1) this.opts.log(`connect.sso: refused a ${provider} sign-in (${reason})`);
    } catch {
      /* never fail a refusal because its count couldn't be kept */
    }
  }

  /** What you did, and a device that enrolled: in the replicated log, for every node. */
  private recordLedger(entry: {
    target: string;
    verdict: "allow";
    reason: string;
    detail?: string;
  }): void {
    try {
      this.opts.store.emit(
        this.opts.identity,
        "ledger.recorded",
        fitLedger({
          class: "modify",
          resource: "connect.sso",
          target: entry.target,
          verdict: entry.verdict,
          reason: entry.reason,
          ...(entry.detail ? { detail: entry.detail } : {}),
        }),
      );
    } catch {
      /* never fail an error response if ledger emit fails */
    }
  }

  private isProviderActive(provider: SsoProvider, origin: string | null): boolean {
    if (!origin) return false;
    const cfg = readVerifiedSsoConfig(this.opts.store, this.opts.vault, provider);
    if (cfg.status !== "ok" || !cfg.enabled) return false;
    return provider !== "cloudflare" || this.cloudflareAudHere(cfg.policy) !== null;
  }

  /**
   * The AUD of this node's own Access application, where you turned Cloudflare sign-in on for this node (local.db) and
   * the fleet's policy still names it; else null. A policy that reached this node from the fleet turns nothing on here.
   */
  private cloudflareAudHere(policy: SsoVaultPolicy): string | null {
    if (policy.provider !== "cloudflare") return null;
    const aud = this.local.setting("cloudflare.aud");
    return aud !== null && policy.aud.includes(aud) ? aud : null;
  }

  // ---- Authenticated owner operations (/api/connect/*) --------------------

  async getConfig(): Promise<SsoConfigResponse> {
    const { origin, source } = await this.opts.getOrigin();

    const googleRes = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "google");
    const googleMeta = this.opts.store.ssoProvider("google");
    const googlePolicy = googleRes.status === "ok" && googleRes.policy.provider === "google" ? googleRes.policy : null;

    const cfRes = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "cloudflare");
    const cfMeta = this.opts.store.ssoProvider("cloudflare");
    const cfPolicy = cfRes.status === "ok" && cfRes.policy.provider === "cloudflare" ? cfRes.policy : null;
    const cfHere = cfPolicy ? this.cloudflareAudHere(cfPolicy) : null;

    const ghRes = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "github");
    const ghMeta = this.opts.store.ssoProvider("github");
    const ghPolicy = ghRes.status === "ok" && ghRes.policy.provider === "github" ? ghRes.policy : null;

    return {
      publicOrigin: origin,
      originSource: source,
      providers: {
        google: {
          provider: "google",
          configured: googleMeta !== null,
          enabled: googleMeta?.enabled ?? false,
          healthy: googleRes.status === "ok" && origin !== null,
          issue:
            googleRes.status === "locked" || googleRes.status === "invalid"
              ? googleRes.reason
              : googleMeta?.enabled && !origin
                ? "public origin is not set on this node"
                : null,
          clientId: googlePolicy?.clientId ?? null,
          hasSecret: googleRes.status === "ok" && Boolean(googleRes.clientSecret),
          allowed: (googlePolicy?.allowed ?? []).map((entry) => ({
            email: entry.email,
            sub: entry.sub ?? null,
            observedSub: this.local.observedSub(entry.email),
          })),
          scopes: googleMeta?.scopes ?? [...SSO_DEFAULT_SCOPES],
          callbackUrl: this.callbackUrlFor("google", origin),
          refusals: this.local.refusals("google", this.now()),
        },
        cloudflare: {
          provider: "cloudflare",
          configured: cfMeta !== null,
          enabled: cfMeta?.enabled ?? false,
          healthy: cfRes.status === "ok" && origin !== null && cfHere !== null,
          issue:
            cfRes.status === "locked" || cfRes.status === "invalid"
              ? cfRes.reason
              : cfMeta?.enabled && !origin
                ? "public origin is not set on this node"
                : cfMeta?.enabled && cfPolicy && cfHere === null
                  ? "Cloudflare sign-in is off on this node: name this node's own Access application (its AUD) to turn it on here"
                  : null,
          thisNode: cfHere,
          teamDomain: cfPolicy?.teamDomain ?? null,
          aud: cfPolicy?.aud ?? [],
          allowedEmails: cfPolicy?.allowedEmails ?? [],
          scopes: cfMeta?.scopes ?? [...SSO_DEFAULT_SCOPES],
          callbackUrl: this.callbackUrlFor("cloudflare", origin),
          refusals: this.local.refusals("cloudflare", this.now()),
          accessPath: CLOUDFLARE_ACCESS_PATH,
          bypassPaths: CLOUDFLARE_BYPASS_PATHS,
        },
        github: {
          provider: "github",
          configured: ghMeta !== null,
          enabled: ghMeta?.enabled ?? false,
          healthy: ghRes.status === "ok" && origin !== null,
          issue:
            ghRes.status === "locked" || ghRes.status === "invalid"
              ? ghRes.reason
              : ghMeta?.enabled && !origin
                ? "public origin is not set on this node"
                : null,
          clientId: ghPolicy?.clientId ?? null,
          hasSecret: ghRes.status === "ok" && Boolean(ghRes.clientSecret),
          allowed: (ghPolicy?.allowed ?? []).map((entry) => ({
            id: entry.id,
            label: entry.label ?? null,
          })),
          scopes: ghMeta?.scopes ?? [...SSO_DEFAULT_SCOPES],
          callbackUrl: this.callbackUrlFor("github", origin),
          refusals: this.local.refusals("github", this.now()),
        },
      },
    };
  }

  async setProvider(
    input: SsoSetInput,
    callerScopes: readonly Scope[],
    prov: Prov,
  ): Promise<{ provider: SsoProvider; enabled: boolean; callbackUrl: string | null }> {
    if (!callerScopes.includes("vault:write")) {
      throw new SsoError(403, "requires scope vault:write to seal SSO configuration");
    }
    const requestedScopes: Scope[] = input.scopes ? [...input.scopes] : [...SSO_DEFAULT_SCOPES];
    if (requestedScopes.includes("gateway:mint")) {
      throw new SsoError(400, "SSO cannot grant gateway:mint");
    }
    const beyond = requestedScopes.filter((s) => !callerScopes.includes(s));
    if (beyond.length > 0) {
      throw new SsoError(403, `SSO cannot grant scopes this device does not hold: ${beyond.join(", ")}`);
    }

    const policy = ssoPolicyFromInput(input);
    let clientSecret: string | undefined;
    if (input.provider === "google" || input.provider === "github") {
      if (input.clientSecret) {
        clientSecret = input.clientSecret;
      } else {
        const existing = readVerifiedSsoConfig(this.opts.store, this.opts.vault, input.provider);
        if (existing.status === "ok" && existing.clientSecret) {
          clientSecret = existing.clientSecret;
        } else {
          throw new SsoError(400, `clientSecret is required when setting up ${PROVIDER_TITLES[input.provider]} SSO`);
        }
      }
    }

    // Seal policy (+ secret) in vault before emitting sso.set so replicas never see a dangling policyDigest.
    writeSsoVaultRecord(this.opts.vault, { policy, ...(clientSecret !== undefined ? { clientSecret } : {}) });
    const policyDigest = ssoPolicyDigest(policy);

    this.opts.store.emit(
      this.opts.identity,
      "sso.set",
      {
        provider: input.provider,
        enabled: input.enabled,
        scopes: requestedScopes,
        policyDigest,
        secret: ssoSecretName(input.provider),
      },
      prov,
    );

    // Cloudflare sign-in on this node: yours to turn on per node, for that node's own Access application (local.db).
    if (input.provider === "cloudflare" && input.thisNode !== undefined) this.local.setSetting("cloudflare.aud", input.thisNode);

    // Purge any in-flight transactions & cached JWKS immediately on policy change (TOCTOU defense).
    this.purgeProvider(input.provider);

    const identitiesCount =
      policy.provider === "cloudflare" ? policy.allowedEmails.length : policy.allowed.length;
    this.recordLedger({
      target: input.provider,
      verdict: "allow",
      reason: "updated by owner",
      detail: `enabled=${input.enabled} identities=${identitiesCount} scopes=${requestedScopes.length}`,
    });
    this.opts.log(`connect.sso: updated ${input.provider} (enabled=${input.enabled}, identities=${identitiesCount})`);

    const { origin } = await this.opts.getOrigin();
    return {
      provider: input.provider,
      enabled: input.enabled,
      callbackUrl: this.callbackUrlFor(input.provider, origin),
    };
  }

  removeProvider(provider: SsoProvider, callerScopes: readonly Scope[], prov: Prov): { removed: true } {
    if (!callerScopes.includes("vault:write")) {
      throw new SsoError(403, "requires scope vault:write to remove SSO configuration");
    }
    this.purgeProvider(provider);
    deleteSsoVaultRecord(this.opts.vault, provider);
    if (provider === "google") this.local.clearObservedSubs();
    if (provider === "cloudflare") this.local.setSetting("cloudflare.aud", null);
    this.opts.store.emit(this.opts.identity, "sso.removed", { provider }, prov);
    this.recordLedger({
      target: provider,
      verdict: "allow",
      reason: "removed by owner",
    });
    this.opts.log(`connect.sso: removed ${provider}`);
    return { removed: true };
  }

  async resolveGithubUser(username: string): Promise<{ id: number; login: string; name: string | null; createdAt: string | null }> {
    const url = `${this.endpoints.githubApi}/users/${encodeURIComponent(username)}`;
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method: "GET",
        headers: { accept: "application/vnd.github+json", "user-agent": "Invincible" },
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new SsoError(502, error instanceof PackedAnswer ? `GitHub API: ${error.message}` : "could not reach GitHub API to look up username");
    }
    if (response.status === 404) throw new SsoError(404, `GitHub user "${username}" not found`);
    if (!response.ok) throw new SsoError(502, `GitHub API returned ${response.status}`);
    let text: string;
    try {
      text = await readBoundedText(response, MAX_UPSTREAM_BODY_BYTES);
    } catch {
      throw new SsoError(502, "GitHub API response unreadable");
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new SsoError(502, "GitHub API returned invalid JSON");
    }
    if (parsed.type !== "User" || typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id) || parsed.id <= 0 || typeof parsed.login !== "string") {
      throw new SsoError(400, `"${username}" is not a GitHub user account`);
    }
    return {
      id: parsed.id,
      login: parsed.login,
      name: typeof parsed.name === "string" ? parsed.name : null,
      createdAt: typeof parsed.created_at === "string" ? parsed.created_at : null,
    };
  }

  async getConnectInfo(): Promise<ConnectInfoResponse> {
    const { origin, source } = await this.opts.getOrigin();
    return {
      publicOrigin: origin,
      originSource: source,
      connectUrl: origin ? buildConnectUrl(origin) : null,
      sso: {
        google: this.isProviderActive("google", origin),
        cloudflare: this.isProviderActive("cloudflare", origin),
        github: this.isProviderActive("github", origin),
      },
    };
  }

  async setPublicOrigin(origin: string | null): Promise<{ publicOrigin: string | null; originSource: OriginInfo["source"] }> {
    if (!this.opts.setOrigin) {
      throw new SsoError(400, "this node does not support persisting publicOrigin");
    }
    const updated = await this.opts.setOrigin(origin);
    return { publicOrigin: updated.origin, originSource: updated.source };
  }

  // ---- Unauthenticated /connect/* HTTP endpoints --------------------------

  /** `peer`: the address that connected (the server's requestIP), null where unknown. */
  async handleRequest(req: Request, path: string, peer: string | null = null): Promise<Response | null> {
    const source = sourceOf(req, peer, this.trusted);
    if (req.method === "GET" && path === "/connect/methods") return this.handleMethods(req, source);
    if (req.method === "POST" && path === "/connect/sso/start") return this.handleStart(req, source);
    if (req.method === "GET" && path === "/connect/sso/callback/google") return this.handleGoogleCallback(req, source);
    if (req.method === "GET" && path === "/connect/sso/callback/github") return this.handleGithubCallback(req, source);
    if (req.method === "GET" && (path === "/connect/sso/cloudflare/complete" || path === "/connect/sso/cloudflare/start")) {
      return this.handleCloudflareComplete(req, source);
    }
    if (req.method === "POST" && path === "/connect/sso/cloudflare/verify") return this.handleCloudflareVerify(req, source);
    if (req.method === "POST" && path === "/connect/sso/confirm") return this.handleConfirm(req, source);
    if (req.method === "POST" && path === "/connect/sso/finish") return this.handleFinish(req, source);
    return null;
  }

  /**
   * Room for one more pending sign-in from `source`, never by refusing it: past SSO_MAX_PENDING_PER_SOURCE its own
   * oldest goes; with every slot taken, the oldest of the source holding the most. One client can't lock you out. Only
   * sign-ins still pending (not yet back from their provider) count, and only they make room: one past its provider,
   * on its confirmation page or holding its ticket, is someone who signed in, and no stranger's start pushes it out (the
   * re-check of 29 November 2026, N2: behind a proxy you haven't named, every request is one source).
   */
  private makeRoom(source: string): void {
    const bySource = new Map<string, SsoTx[]>();
    let pending = 0;
    for (const tx of this.txs.values()) {
      if (tx.state !== "pending") continue;
      pending++;
      const list = bySource.get(tx.source) ?? [];
      list.push(tx);
      bySource.set(tx.source, list);
    }
    const own = bySource.get(source) ?? [];
    if (own.length >= SSO_MAX_PENDING_PER_SOURCE) {
      const oldest = own.reduce((a, b) => (b.createdAt < a.createdAt ? b : a));
      this.txs.delete(oldest.tx);
      return;
    }
    if (pending < SSO_MAX_PENDING) return;
    let busiest: SsoTx[] = [];
    for (const list of bySource.values()) if (list.length > busiest.length) busiest = list;
    const oldest = busiest.reduce((a, b) => (b.createdAt < a.createdAt ? b : a));
    this.txs.delete(oldest.tx);
  }

  private async readJsonBody(req: Request): Promise<unknown> {
    const text = await readBoundedText(req as unknown as Response, MAX_CONNECT_BODY_BYTES).catch(() => {
      throw new SsoError(413, "request body too large");
    });
    try {
      return JSON.parse(text);
    } catch {
      throw new SsoError(400, "invalid JSON");
    }
  }

  private async handleMethods(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("methods", source);
    if (limited) return limited;
    this.sweep(this.now());

    const { origin } = await this.opts.getOrigin();
    const google = this.isProviderActive("google", origin);
    const cloudflare = this.isProviderActive("cloudflare", origin);
    const github = this.isProviderActive("github", origin);
    const cloudflareHint = cloudflare && mayHaveAccessSession(req);

    const payload: ConnectMethodsResponse = {
      v: 1,
      pair: true,
      google,
      cloudflare,
      github,
      cloudflareHint,
    };
    return connectJson(payload);
  }

  private async handleStart(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("start", source);
    if (limited) return limited;

    const now = this.now();
    this.sweep(now);

    let raw: unknown;
    try {
      raw = await this.readJsonBody(req);
    } catch (error) {
      if (error instanceof SsoError) return connectJson({ error: error.message }, error.status, error.headers);
      throw error;
    }

    const parsed = SsoStartInput.safeParse(raw);
    if (!parsed.success) {
      return connectJson({ error: "invalid SSO start request", issues: parsed.error.issues }, 400);
    }
    const input = parsed.data;

    if (Math.abs(now - input.ts) > MAX_REQUEST_SKEW_MS) {
      return connectJson({ error: "clock skew exceeds 60 s" }, 401, { date: new Date(now).toUTCString() });
    }
    if (!verifySsoStartSignature(input)) {
      return connectJson({ error: "invalid device signature" }, 401);
    }
    if (!this.startNonces.claim(input.device, input.challenge, now, input.ts)) {
      return connectJson({ error: "replayed SSO start request" }, 401);
    }
    if (this.opts.store.device(input.device)) {
      return connectJson({ error: "device is already enrolled" }, 409);
    }

    const { origin } = await this.opts.getOrigin();
    if (!origin) {
      return connectJson({ error: "node public origin is not configured" }, 503);
    }
    // The web app's sign-in returns to this node's own address, so it starts only from a page there (a browser's post
    // says which page sent it): a page at another address would be shown no code of its own, and could take the one this
    // address showed (docs/SECURITY.md, "a relay").
    if (input.returnTo === "web" && !pageAt(req, origin)) {
      return connectJson({ error: SSO_WEB_ELSEWHERE }, 403);
    }

    const verified = readVerifiedSsoConfig(this.opts.store, this.opts.vault, input.provider);
    if (verified.status !== "ok" || !verified.enabled || (input.provider === "cloudflare" && this.cloudflareAudHere(verified.policy) === null)) {
      return connectJson({ error: "SSO provider is not enabled" }, 403);
    }

    this.makeRoom(source);

    const txId = b64u(randomBytes(24));
    const expiresAt = now + SSO_TX_TTL_MS;
    const tx: SsoTx = {
      tx: txId,
      source,
      provider: input.provider,
      device: input.device,
      name: input.name,
      returnTo: input.returnTo,
      ...(input.loopbackPort !== undefined ? { loopbackPort: input.loopbackPort } : {}),
      clientCommitment: input.clientCommitment,
      policyDigest: verified.policyDigest,
      createdAt: now,
      expiresAt,
      state: "pending",
    };

    let authorizeUrl: string;
    if (input.provider === "google" && verified.policy.provider === "google") {
      const oauthState = b64u(randomBytes(32));
      const pkceVerifier = b64u(randomBytes(32));
      const oidcNonce = b64u(randomBytes(24));
      const redirectUri = `${origin}/connect/sso/callback/google`;
      tx.oauthState = oauthState;
      tx.pkceVerifier = pkceVerifier;
      tx.oidcNonce = oidcNonce;
      tx.redirectUri = redirectUri;
      const params = new URLSearchParams({
        client_id: verified.policy.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state: oauthState,
        nonce: oidcNonce,
        code_challenge: sha256B64u(pkceVerifier),
        code_challenge_method: "S256",
        prompt: "select_account",
      });
      authorizeUrl = `${this.endpoints.googleAuthorize}?${params.toString()}`;
    } else if (input.provider === "github" && verified.policy.provider === "github") {
      const oauthState = b64u(randomBytes(32));
      const pkceVerifier = b64u(randomBytes(32));
      const redirectUri = `${origin}/connect/sso/callback/github`;
      tx.oauthState = oauthState;
      tx.pkceVerifier = pkceVerifier;
      tx.redirectUri = redirectUri;
      const params = new URLSearchParams({
        client_id: verified.policy.clientId,
        redirect_uri: redirectUri,
        scope: "read:user",
        state: oauthState,
        code_challenge: sha256B64u(pkceVerifier),
        code_challenge_method: "S256",
      });
      authorizeUrl = `${this.endpoints.githubAuthorize}?${params.toString()}`;
    } else if (input.provider === "cloudflare") {
      authorizeUrl = `${origin}/connect/sso/cloudflare/complete?tx=${encodeURIComponent(txId)}`;
    } else {
      return connectJson({ error: "SSO provider configuration mismatch" }, 500);
    }

    this.txs.set(txId, tx);
    const proof = b64u(this.opts.identity.sign(nodeProofInput(input.challenge)));
    const response: SsoStartResponse = {
      tx: txId,
      authorizeUrl,
      expiresAt,
      node: this.opts.identity.id,
      proof,
    };
    return connectJson(response);
  }

  /** Constant-time search for a pending OAuth transaction by `oauthState` (at most 64 entries). */
  private consumeOAuthState(provider: "google" | "github", stateParam: string | null): { tx: SsoTx; pkceVerifier: string; oidcNonce?: string; redirectUri: string } | null {
    if (!stateParam || stateParam.length > 128) return null;
    const now = this.now();
    this.sweep(now);

    let matched: SsoTx | null = null;
    for (const candidate of this.txs.values()) {
      if (candidate.provider !== provider || candidate.state !== "pending" || !candidate.oauthState) continue;
      if (constantEqual(candidate.oauthState, stateParam)) {
        matched = candidate;
      }
    }
    if (!matched || !matched.pkceVerifier || !matched.redirectUri) return null;

    // Consume immediately before any async upstream call so a callback can never be replayed.
    const pkceVerifier = matched.pkceVerifier;
    const oidcNonce = matched.oidcNonce;
    const redirectUri = matched.redirectUri;
    matched.oauthState = undefined;
    matched.pkceVerifier = undefined;
    matched.oidcNonce = undefined;
    matched.state = "verifying";
    return { tx: matched, pkceVerifier, ...(oidcNonce !== undefined ? { oidcNonce } : {}), redirectUri };
  }

  /**
   * The answer's way back. An app's and inv's name this node's own public address (`&origin=`): this page is served by
   * the node itself, to a browser that came here from the provider's redirect_uri (or, for Cloudflare, through this
   * host's own Access edge), so a relay a link named, which the app or inv asked instead, can't rewrite it; and they take
   * the answer only where it names the address they asked (docs/SECURITY.md, "a relay"). The web's lands on this origin.
   */
  private async callbackOutcome(tx: SsoTx, result: { ok: true; ticket: string } | { ok: false; error: SsoCallbackErrorCode; words?: string }, status: 302 | 303 = 302): Promise<Response> {
    const { origin } = await this.opts.getOrigin();
    const at = origin ? `&origin=${encodeURIComponent(origin)}` : "";
    if (!result.ok) {
      this.txs.delete(tx.tx);
      if (tx.returnTo === "native") {
        return connectRedirect(`invincible://sso-callback?tx=${encodeURIComponent(tx.tx)}&error=${result.error}${at}`, status);
      }
      if (tx.returnTo === "cli-loopback" && tx.loopbackPort !== undefined) {
        return connectRedirect(`http://127.0.0.1:${tx.loopbackPort}/sso-callback?tx=${encodeURIComponent(tx.tx)}&error=${result.error}${at}`, status);
      }
      if (tx.returnTo === "web" && origin) {
        return connectRedirect(`${origin}/#sso-error=${result.error}`, status);
      }
      const words = result.words ? `<p class="warn">${escapeHtml(result.words)}.</p>` : "";
      return connectHtml("Could not sign in", `<p>Sign-in did not complete (${escapeHtml(result.error)}). Return to Invincible and try again.</p>${words}`, 403);
    }

    if (tx.returnTo === "native") {
      return connectRedirect(`invincible://sso-callback?tx=${encodeURIComponent(tx.tx)}&ticket=${encodeURIComponent(result.ticket)}${at}`, status);
    }
    if (tx.returnTo === "cli-loopback" && tx.loopbackPort !== undefined) {
      return connectRedirect(`http://127.0.0.1:${tx.loopbackPort}/sso-callback?tx=${encodeURIComponent(tx.tx)}&ticket=${encodeURIComponent(result.ticket)}${at}`, status);
    }
    if (tx.returnTo === "web" && origin) {
      // Fragment keeps ticket out of server logs and Referer headers; cleared immediately via history.replaceState.
      return connectRedirect(`${origin}/#sso=${encodeURIComponent(tx.tx)}.${encodeURIComponent(result.ticket)}`, status);
    }
    // `code` (SSH / headless CLI manual paste or fallback). It names this node's own address, which this page (served by
    // the node itself, to a browser the provider sent here) writes, so inv takes it only where it asked that address: a
    // relay that started the sign-in can't finish it through itself (core's formatCompletionCode; docs/SECURITY.md).
    if (!origin) {
      this.txs.delete(tx.tx);
      return connectHtml("Could not sign in", "<p>This node has no public address set, so it can't show a code. Return to Invincible and try again once it has one.</p>", 403);
    }
    const code = formatCompletionCode({ tx: tx.tx, ticket: result.ticket, origin });
    return connectHtml(
      "Sign-in confirmed",
      `<p>Paste this one-time completion code into Invincible on <strong>${escapeHtml(tx.name)}</strong> within 90 seconds:</p><pre>${escapeHtml(code)}</pre><p class="warn">Don't share this code with anyone. Whoever pastes it first connects their device to your fleet.</p><p class="hint">It works once, for the device that started this sign-in, and only where it was given this node's address, ${escapeHtml(new URL(origin).host)}.</p>`,
      200,
    );
  }

  /** Where a sign-in's answer may go after its confirmation: this node, and the return it named. */
  private async formActionFor(tx: SsoTx): Promise<string> {
    const { origin } = await this.opts.getOrigin();
    if (tx.returnTo === "native") return "'self' invincible:";
    if (tx.returnTo === "cli-loopback" && tx.loopbackPort !== undefined) return `'self' http://127.0.0.1:${tx.loopbackPort}`;
    if (tx.returnTo === "web" && origin) return `'self' ${origin}`;
    return "'self'";
  }

  /**
   * The provider said who you are; nothing is issued yet. The node's own page names the device that started this
   * sign-in, when and from where (and where this browser is), and issues the ticket only when you confirm it here, by a
   * same-origin post carrying this page's one-time token (handleConfirm). A sign-in someone else started and sent you
   * the link to ends here, unless you choose to connect their device.
   */
  private async confirmPage(tx: SsoTx, subjectHash: string, browser: string): Promise<Response> {
    const now = this.now();
    const confirm = b64u(randomBytes(32));
    tx.confirmHash = sha256B64u(confirm);
    tx.subjectHash = subjectHash;
    tx.state = "confirming";
    const startedAt = `${new Date(tx.createdAt).toISOString().slice(11, 19)} UTC`;
    const elsewhere = isAddress(tx.source) && isAddress(browser) && tx.source !== browser;
    const body = [
      `<p>A device asks to join your Invincible fleet with your ${escapeHtml(PROVIDER_TITLES[tx.provider])} sign-in. Connect it only if you started this yourself, on that device, just now.</p>`,
      "<dl>",
      `<dt>Device</dt><dd><strong>${escapeHtml(tx.name)}</strong></dd>`,
      `<dt>Started</dt><dd>${escapeHtml(startedAt)}, ${escapeHtml(agoOf(now - tx.createdAt))}</dd>`,
      `<dt>From</dt><dd>${escapeHtml(placeOf(tx.source))}</dd>`,
      `<dt>This browser</dt><dd>${escapeHtml(placeOf(browser))}</dd>`,
      "</dl>",
      elsewhere ? `<p class="warn">It was started from a different address than this browser's. If someone sent you this link, choose "It wasn't me".</p>` : "",
      `<form method="post" action="/connect/sso/confirm"><input type="hidden" name="tx" value="${escapeHtml(tx.tx)}"><input type="hidden" name="confirm" value="${escapeHtml(confirm)}"><button class="primary" type="submit" name="action" value="connect">Connect ${escapeHtml(tx.name)}</button><button type="submit" name="action" value="cancel">It wasn't me</button></form>`,
      `<p class="hint">Nothing is connected until you choose. If someone sent you this link, don't connect it, and don't share any code that follows.</p>`,
    ].join("");
    return connectHtml("Connect this device?", body, 200, await this.formActionFor(tx));
  }

  /** A same-origin request (Sec-Fetch-Site, else an Origin of this node's), or why not. */
  private async crossSite(req: Request): Promise<string | null> {
    const { origin: publicOrigin } = await this.opts.getOrigin();
    const fetchSite = req.headers.get("sec-fetch-site")?.toLowerCase() ?? null;
    const reqOrigin = req.headers.get("origin");
    if (fetchSite !== null && fetchSite !== "same-origin") return "cross-site request rejected";
    if (reqOrigin !== null && (!publicOrigin || reqOrigin !== publicOrigin)) return "origin mismatch";
    if (fetchSite !== "same-origin" && (!publicOrigin || reqOrigin !== publicOrigin)) return "same-origin proof required";
    return null;
  }

  /** The confirmation page's post: its token, from this node's own page, then the ticket (or nothing, on "It wasn't me"). */
  private async handleConfirm(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("callback", source);
    if (limited) return limited;
    const now = this.now();
    this.sweep(now);

    const mediaType = (req.headers.get("content-type")?.toLowerCase() ?? "").split(";")[0]?.trim();
    if (mediaType !== "application/x-www-form-urlencoded") return connectHtml("Not confirmed", "<p>Confirm from the sign-in page itself.</p>", 415);
    const why = await this.crossSite(req);
    if (why) return connectHtml("Not confirmed", "<p>Confirm from the sign-in page this node showed you, not from another site.</p>", 403);

    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBoundedText(req as unknown as Response, MAX_CONNECT_BODY_BYTES));
    } catch {
      return connectHtml("Not confirmed", "<p>That request was too large.</p>", 413);
    }
    const one = (key: string): string | null => (form.getAll(key).length === 1 ? form.get(key) : null);
    const txId = TxId.safeParse(one("tx"));
    const confirm = B64u32.safeParse(one("confirm"));
    const action = one("action");
    const expired = connectHtml("Sign-in expired", "<p>This sign-in expired or was already confirmed. Return to Invincible and try again.</p>", 400);
    if (!txId.success || !confirm.success || (action !== "connect" && action !== "cancel")) return expired;
    const tx = this.txs.get(txId.data);
    if (!tx || tx.state !== "confirming" || !tx.confirmHash || !tx.subjectHash || now > tx.expiresAt || !constantEqual(sha256B64u(confirm.data), tx.confirmHash)) return expired;
    tx.confirmHash = undefined;

    if (action === "cancel") {
      this.refuse(tx.provider, "declined on the confirmation page");
      if (tx.returnTo === "code") {
        this.txs.delete(tx.tx);
        return connectHtml("Not connected", `<p>${escapeHtml(tx.name)} was not connected. Nothing was issued for it.</p>`, 200);
      }
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" }, 303);
    }
    if (tx.cfOnce && !this.spend(tx.cfOnce)) return this.callbackOutcome(tx, { ok: false, error: "access_denied" }, 303);
    const ticket = this.issueTicket(tx, tx.subjectHash);
    return this.callbackOutcome(tx, { ok: true, ticket }, 303);
  }

  private issueTicket(tx: SsoTx, subjectHash: string): string {
    const now = this.now();
    const ticket = b64u(randomBytes(32));
    tx.ticketHash = sha256B64u(ticket);
    tx.ticketExpiresAt = now + SSO_TICKET_TTL_MS;
    tx.subjectHash = subjectHash;
    tx.state = "verified";
    return ticket;
  }

  private async handleGoogleCallback(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("callback", source);
    if (limited) return limited;

    const url = new URL(req.url);
    const consumed = this.consumeOAuthState("google", url.searchParams.get("state"));
    if (!consumed) {
      return connectHtml("Sign-in expired", "<p>This sign-in link has expired or was already used. Return to Invincible and try again.</p>", 400);
    }
    const { tx, pkceVerifier, oidcNonce, redirectUri } = consumed;

    const upstreamErr = url.searchParams.get("error");
    if (upstreamErr) {
      return this.callbackOutcome(tx, { ok: false, error: upstreamErr === "access_denied" ? "access_denied" : "provider_error" });
    }
    const code = url.searchParams.get("code");
    if (!code || !oidcNonce) {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    const cfg = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "google");
    if (cfg.status !== "ok" || !cfg.enabled || cfg.policy.provider !== "google" || !cfg.clientSecret) {
      return this.callbackOutcome(tx, { ok: false, error: "not_configured" });
    }

    let idToken: string;
    try {
      const tokenRes = await this.doFetch(this.endpoints.googleToken, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: cfg.policy.clientId,
          client_secret: cfg.clientSecret,
          redirect_uri: redirectUri,
          code_verifier: pkceVerifier,
        }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!tokenRes.ok) {
        return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
      }
      const text = await readBoundedText(tokenRes, MAX_UPSTREAM_BODY_BYTES);
      const tokenJson = JSON.parse(text) as Record<string, unknown>;
      if (typeof tokenJson.id_token !== "string" || tokenJson.id_token.length === 0) {
        return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
      }
      // Immediately discard access_token / refresh_token: only verify id_token.
      idToken = tokenJson.id_token;
    } catch {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    let claims: Record<string, unknown>;
    try {
      const verified = await this.jwks.verifyRs256Jwt(idToken, {
        providerKey: "google",
        jwksUrl: this.endpoints.googleJwks,
        requireIat: true,
        maxIatAgeSec: GOOGLE_MAX_IAT_AGE_SEC,
      });
      claims = verified.claims;
    } catch (error) {
      const codeName = error instanceof JwtVerifyError ? error.code : "verify_failed";
      this.opts.log(`connect.sso: google id_token rejected (${codeName})`);
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    // Strict Google OIDC claims checks
    if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }
    const audOk =
      claims.aud === cfg.policy.clientId ||
      (Array.isArray(claims.aud) && claims.aud.includes(cfg.policy.clientId) && claims.azp === cfg.policy.clientId);
    if (!audOk) {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }
    if (typeof claims.nonce !== "string" || !constantEqual(claims.nonce, oidcNonce)) {
      return this.callbackOutcome(tx, { ok: false, error: "invalid_state" });
    }
    if (claims.email_verified !== true || typeof claims.email !== "string" || typeof claims.sub !== "string" || !claims.sub) {
      this.refuse("google", "Google account email not verified");
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }

    const normalizedEmail = claims.email.trim().toLowerCase();
    const subHash = this.subjectHash("google", claims.sub);
    const allowEntry = cfg.policy.allowed.find((e) => e.email === normalizedEmail);
    if (!allowEntry) {
      this.refuse("google", "identity not in allowlist");
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }
    if (allowEntry.sub !== undefined && !constantEqual(claims.sub, allowEntry.sub)) {
      this.refuse("google", "Google account ID mismatch");
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }

    if (allowEntry.sub !== undefined) {
      // Your pin matched: it is this node's too.
      this.local.recordObservedSub(normalizedEmail, claims.sub, this.now());
    } else if (this.local.pinFirstSub(normalizedEmail, claims.sub, this.now()) === "changed") {
      // Not the Google account first seen for this address here: a reassigned Workspace address, or a new account that
      // took it. Refused, and you're told (once an hour at most; the email itself never goes in the log).
      this.refuse("google", "Google account ID differs from the one first seen for this email");
      const emailHash = this.subjectHash("google", `email:${normalizedEmail}`);
      if (this.local.alertDue(`sso-sub-changed:google:${emailHash}`, this.now(), SUB_ALERT_EVERY_MS)) {
        try {
          this.opts.store.emit(this.opts.identity, "notice.raised", {
            key: `sso-sub-changed:google:${emailHash}`,
            severity: "alert",
            title: "Another Google account signed in with one of your Easy Connect emails",
            body: `Refused on ${this.opts.nodeName}: its Google account ID isn't the one first seen for that address here. If you made that account yourself, pin its ID in Easy Connect's Google allowlist.`,
            source: "connect.sso",
            node: this.opts.identity.id,
            at: this.now(),
          });
        } catch {
          /* the refusal stands whether or not the alert could be written */
        }
      }
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }

    return this.confirmPage(tx, subHash, source);
  }

  private async handleGithubCallback(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("callback", source);
    if (limited) return limited;

    const url = new URL(req.url);
    const consumed = this.consumeOAuthState("github", url.searchParams.get("state"));
    if (!consumed) {
      return connectHtml("Sign-in expired", "<p>This sign-in link has expired or was already used. Return to Invincible and try again.</p>", 400);
    }
    const { tx, pkceVerifier, redirectUri } = consumed;

    const upstreamErr = url.searchParams.get("error");
    if (upstreamErr) {
      return this.callbackOutcome(tx, { ok: false, error: upstreamErr === "access_denied" ? "access_denied" : "provider_error" });
    }
    const code = url.searchParams.get("code");
    if (!code) {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    const cfg = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "github");
    if (cfg.status !== "ok" || !cfg.enabled || cfg.policy.provider !== "github" || !cfg.clientSecret) {
      return this.callbackOutcome(tx, { ok: false, error: "not_configured" });
    }

    let accessToken: string;
    try {
      const tokenRes = await this.doFetch(this.endpoints.githubToken, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          client_id: cfg.policy.clientId,
          client_secret: cfg.clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: pkceVerifier,
        }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!tokenRes.ok) {
        return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
      }
      const text = await readBoundedText(tokenRes, MAX_UPSTREAM_BODY_BYTES);
      const tokenJson = JSON.parse(text) as Record<string, unknown>;
      if (typeof tokenJson.access_token !== "string" || tokenJson.access_token.length === 0) {
        return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
      }
      accessToken = tokenJson.access_token;
    } catch {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    let user: Record<string, unknown>;
    try {
      const userRes = await this.doFetch(`${this.endpoints.githubApi}/user`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: "application/vnd.github+json",
          "user-agent": "Invincible",
        },
        redirect: "error",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      // Token discarded immediately after single user lookup.
      accessToken = "";
      if (!userRes.ok) {
        return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
      }
      const text = await readBoundedText(userRes, MAX_UPSTREAM_BODY_BYTES);
      user = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return this.callbackOutcome(tx, { ok: false, error: "provider_error" });
    }

    // Authorize strictly by immutable numeric GitHub id + type === "User" (NEVER mutable login).
    if (user.type !== "User" || typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0) {
      this.refuse("github", "GitHub identity invalid or not a User");
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }

    const subHash = this.subjectHash("github", String(user.id));
    if (!cfg.policy.allowed.some((entry) => entry.id === user.id)) {
      this.refuse("github", "identity not in allowlist");
      return this.callbackOutcome(tx, { ok: false, error: "access_denied" });
    }

    return this.confirmPage(tx, subHash, source);
  }

  /** The edge's word on who signed in, checked; the caller decides what follows (a confirmation page, or the app's own). */
  private async verifyCloudflareRequest(req: Request): Promise<{ ok: true; subjectHash: string; once: { hash: string; until: number } } | { ok: false; error: SsoCallbackErrorCode; status: number; words?: string }> {
    const jwt = extractCloudflareJwt(req);
    if (!jwt) {
      return { ok: false, error: "access_denied", status: 401 };
    }

    const cfg = readVerifiedSsoConfig(this.opts.store, this.opts.vault, "cloudflare");
    if (cfg.status !== "ok" || !cfg.enabled || cfg.policy.provider !== "cloudflare") {
      return { ok: false, error: "not_configured", status: 403 };
    }
    const cfPolicy = cfg.policy;
    const audHere = this.cloudflareAudHere(cfPolicy);
    if (audHere === null) return { ok: false, error: "not_configured", status: 403 };

    const expectedIssuer = `https://${cfPolicy.teamDomain}.cloudflareaccess.com`;
    const certsBase = this.endpoints.cloudflareOrigin ? this.endpoints.cloudflareOrigin(cfPolicy.teamDomain) : expectedIssuer;
    const jwksUrl = `${certsBase}/cdn-cgi/access/certs`;

    let claims: Record<string, unknown>;
    try {
      // Fresh: issued by the edge within CLOUDFLARE_MAX_IAT_AGE_SEC. An Access session's token lives as long as the
      // session (24 hours, say), so one lifted from a log, a proxy or another host of a wildcard application would
      // otherwise stay good all day.
      const verified = await this.jwks.verifyRs256Jwt(jwt, {
        providerKey: "cloudflare",
        jwksUrl,
        requireIat: true,
        maxIatAgeSec: CLOUDFLARE_MAX_IAT_AGE_SEC,
      });
      claims = verified.claims;
    } catch (error) {
      const codeName = error instanceof JwtVerifyError ? error.code : "verify_failed";
      this.opts.log(`connect.sso: cloudflare JWT rejected (${codeName})`);
      // Older than five minutes: Access kept a token from an earlier sign-in (its application's session), so say what to
      // change, here and wherever this is shown (N6).
      if (codeName === "too_old") {
        this.refuse("cloudflare", CLOUDFLARE_REUSED_TOKEN);
        return { ok: false, error: "expired", status: 401, words: CLOUDFLARE_REUSED_TOKEN };
      }
      if (codeName === "bad_iat") this.refuse("cloudflare", "Access token with no usable issue time");
      return { ok: false, error: codeName === "bad_iat" ? "expired" : "access_denied", status: 401 };
    }

    if (claims.iss !== expectedIssuer) {
      return { ok: false, error: "access_denied", status: 401 };
    }

    // This node's own Access application, not any the fleet's policy names: a token for another node's is no good here.
    const audMatched = Array.isArray(claims.aud) ? claims.aud.includes(audHere) : claims.aud === audHere;
    if (!audMatched) {
      this.refuse("cloudflare", "Access token for another application");
      return { ok: false, error: "access_denied", status: 403 };
    }

    // A person who signed in, never a service token. Cloudflare marks both `type: "app"`; a service token's JWT carries
    // `common_name` (its client id), an empty `sub` and no email, a person's an identity `sub` and an email. So: an app
    // token, with no common_name at all, and a non-empty sub.
    const serviceToken = "common_name" in claims || typeof claims.sub !== "string" || claims.sub.length === 0;
    if (claims.type !== "app" || serviceToken) {
      this.refuse("cloudflare", "Cloudflare service tokens cannot enroll devices");
      return { ok: false, error: "access_denied", status: 403 };
    }

    if (typeof claims.email !== "string" || !claims.email.trim()) {
      return { ok: false, error: "access_denied", status: 403 };
    }

    const email = claims.email.trim().toLowerCase();
    const subHash = this.subjectHash("cloudflare", claims.sub as string);
    if (!cfPolicy.allowedEmails.includes(email)) {
      this.refuse("cloudflare", "identity not in allowlist");
      return { ok: false, error: "access_denied", status: 403 };
    }

    // Once: the token's SHA-256 is kept (local.db) for as long as the verifier would take it: until the end of the last
    // whole second in which neither exp nor the age limit, each with its skew, refuses it (jwks.ts compares whole
    // seconds). Spent by Connect, or by the web app's own verify call, never by a page shown (spend).
    const iat = claims.iat as number;
    const exp = typeof claims.exp === "number" ? claims.exp : iat;
    const until = (Math.min(exp + SSO_JWT_SKEW_SEC, iat + CLOUDFLARE_MAX_IAT_AGE_SEC + SSO_JWT_SKEW_SEC) + 1) * 1000;
    const once = { hash: sha256B64u(`cloudflare|${jwt}`), until };
    if (this.local.isClaimed(once.hash, this.now())) {
      this.refuse("cloudflare", "Access token already used");
      return { ok: false, error: "access_denied", status: 401 };
    }

    return { ok: true, subjectHash: subHash, once };
  }

  /** A Cloudflare token's one use, spent: false (and refused, as a reuse) when it was spent already. */
  private spend(once: { hash: string; until: number }): boolean {
    if (this.local.claimOnce(once.hash, once.until, this.now())) return true;
    this.refuse("cloudflare", "Access token already used");
    return false;
  }

  private async handleCloudflareComplete(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("callback", source);
    if (limited) return limited;

    const now = this.now();
    this.sweep(now);

    const url = new URL(req.url);
    const txParam = url.searchParams.get("tx");
    if (!txParam || !TxId.safeParse(txParam).success) {
      return connectHtml("Sign-in expired", "<p>This sign-in link has expired or is invalid. Return to Invincible and try again.</p>", 400);
    }

    const tx = this.txs.get(txParam);
    if (!tx || tx.provider !== "cloudflare" || tx.state !== "pending") {
      return connectHtml("Sign-in expired", "<p>This sign-in link has expired or was already used. Return to Invincible and try again.</p>", 400);
    }
    tx.state = "verifying";

    const verified = await this.verifyCloudflareRequest(req);
    if (!verified.ok) return this.callbackOutcome(tx, { ok: false, error: verified.error, ...(verified.words ? { words: verified.words } : {}) });
    tx.cfOnce = verified.once;
    return this.confirmPage(tx, verified.subjectHash, source);
  }

  private async handleCloudflareVerify(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("callback", source);
    if (limited) return limited;

    const now = this.now();
    this.sweep(now);

    // Same-origin CSRF guard: require JSON Content-Type AND Sec-Fetch-Site: same-origin or matching Origin. This is the
    // web app's own call, for a sign-in it started in this same browser (returnTo "web"): its same-origin post is the
    // confirmation, so no page is shown.
    const mediaType = (req.headers.get("content-type")?.toLowerCase() ?? "").split(";")[0]?.trim();
    if (mediaType !== "application/json") {
      return connectJson({ error: "application/json required" }, 415);
    }
    const why = await this.crossSite(req);
    if (why) return connectJson({ error: why }, 403);

    let raw: unknown;
    try {
      raw = await this.readJsonBody(req);
    } catch (error) {
      if (error instanceof SsoError) return connectJson({ error: error.message }, error.status, error.headers);
      throw error;
    }

    const parsed = CloudflareVerifyInput.safeParse(raw);
    if (!parsed.success) {
      return connectJson({ error: "invalid request" }, 400);
    }

    const tx = this.txs.get(parsed.data.tx);
    if (!tx || tx.provider !== "cloudflare" || tx.state !== "pending" || tx.returnTo !== "web") {
      return connectJson({ error: "SSO transaction expired or invalid" }, 400);
    }
    tx.state = "verifying";

    const verified = await this.verifyCloudflareRequest(req);
    if (!verified.ok || !this.spend(verified.once)) {
      this.txs.delete(tx.tx);
      return connectJson({ error: "Cloudflare Access verification failed", code: verified.ok ? "access_denied" : verified.error }, verified.ok ? 401 : verified.status);
    }
    return connectJson({ tx: tx.tx, ticket: this.issueTicket(tx, verified.subjectHash) });
  }

  private async handleFinish(req: Request, source: string): Promise<Response> {
    const limited = this.checkRate("finish", source);
    if (limited) return limited;

    const now = this.now();
    this.sweep(now);

    let raw: unknown;
    try {
      raw = await this.readJsonBody(req);
    } catch (error) {
      if (error instanceof SsoError) return connectJson({ error: error.message }, error.status, error.headers);
      throw error;
    }

    const parsed = SsoFinishInput.safeParse(raw);
    if (!parsed.success) {
      return connectJson({ error: "invalid SSO finish request", issues: parsed.error.issues }, 400);
    }
    const input = parsed.data;

    if (Math.abs(now - input.ts) > MAX_REQUEST_SKEW_MS) {
      return connectJson({ error: "clock skew exceeds 60 s" }, 401, { date: new Date(now).toUTCString() });
    }

    // Checked before anything is changed: a finish that can't show the ticket (anyone who saw the sign-in's id, which a
    // link carries) leaves the sign-in as it was. One that holds the ticket uses it up, whatever else it gets wrong.
    const tx = this.txs.get(input.tx);
    if (!tx || tx.state !== "verified" || !tx.ticketHash || !tx.ticketExpiresAt || now > tx.ticketExpiresAt || now > tx.expiresAt) {
      return connectJson({ error: "SSO transaction expired or invalid" }, 401);
    }
    const ticketOk = constantEqual(sha256B64u(input.ticket), tx.ticketHash);
    if (!ticketOk) return connectJson({ error: "SSO proof verification failed" }, 401);
    this.txs.delete(input.tx);

    const deviceOk = constantEqual(tx.device, input.device);
    const verifierOk = constantEqual(sha256B64u(input.clientVerifier), tx.clientCommitment);
    const sigOk = verifySsoFinishSignature(input, this.opts.identity.id);

    if (!deviceOk || !ticketOk || !verifierOk || !sigOk) {
      this.refuse(tx.provider, "SSO finish proof failed");
      return connectJson({ error: "SSO proof verification failed" }, 401);
    }
    // A web sign-in finishes only from a page at this node's own address, as it started: its ticket is used up here.
    if (tx.returnTo === "web") {
      const { origin } = await this.opts.getOrigin();
      if (!origin || !pageAt(req, origin)) {
        this.refuse(tx.provider, "web sign-in finished from a page not at the node's own address");
        return connectJson({ error: SSO_WEB_ELSEWHERE }, 403);
      }
    }

    // Re-check live policy & policyDigest (TOCTOU guard, including synced updates from other nodes).
    const live = readVerifiedSsoConfig(this.opts.store, this.opts.vault, tx.provider);
    if (live.status !== "ok" || !live.enabled || !constantEqual(live.policyDigest, tx.policyDigest)) {
      this.refuse(tx.provider, "SSO policy changed or disabled before finish");
      return connectJson({ error: "SSO provider was disabled or updated; try signing in again" }, 403);
    }

    if (this.opts.store.device(tx.device)) {
      return connectJson({ error: "device is already enrolled" }, 409);
    }

    // A sign-in grants the everyday scopes of its policy at once; those that run the fleet, hold its keys or change how
    // your agent works wait for your approval from a device that holds fleet:admin, as a pairing's do (core's
    // SSO_APPROVAL_SCOPES; the asks are pairing's own, approved where pairings are). gateway:mint never.
    const { now: scopes, awaiting: awaitingScopes } = ssoScopesSplit(live.scopes);
    const approvals = awaitingScopes.length > 0 ? this.opts.approvals : undefined;
    if (scopes.length === 0 && !approvals) {
      return connectJson({ error: "no valid client scopes configured" }, 403);
    }

    enrollDevice(this.opts.store, this.opts.identity, {
      device: tx.device,
      name: tx.name,
      kind: "client",
      scopes,
      prov: { trust: "owner", source: `sso:${tx.provider}:${tx.subjectHash ?? "unknown"}` },
    });
    let awaiting: SsoAwaitingApproval | null = null;
    if (approvals) {
      const asked = approvals.awaitScopes({ device: tx.device, name: tx.name, via: tx.provider, scopes: awaitingScopes });
      awaiting = { scopes: awaitingScopes, code: asked.code, expiresAt: asked.expiresAt };
    }

    this.recordLedger({
      target: tx.device,
      verdict: "allow",
      reason: `enrolled via ${tx.provider} SSO`,
      detail: `provider=${tx.provider} subject=h:${tx.subjectHash ?? "unknown"} name=${tx.name}`,
    });

    // High-priority owner alert across the fleet & push notifications.
    try {
      // Keyed by the device itself, which may never dismiss it (server.ts dismissNotice): it is about that device.
      this.opts.store.emit(this.opts.identity, "notice.raised", {
        key: ssoEnrolledNoticeKey(tx.device),
        severity: "alert",
        title: `New device '${tx.name}' connected via ${PROVIDER_TITLES[tx.provider]}`,
        body: awaiting
          ? `Connected via ${PROVIDER_TITLES[tx.provider]} SSO with ${scopes.length} everyday scopes. It asks for ${awaiting.scopes.join(", ")}: approve that in Needs you only if it shows ${awaiting.code}. Revoke it in Fleet if unexpected.`
          : `Connected via ${PROVIDER_TITLES[tx.provider]} SSO (${scopes.length} scopes). Revoke in Fleet if unexpected.`,
        source: "connect.sso",
        at: now,
      });
    } catch {
      /* enrollment already committed; alert failure must not break response */
    }
    this.opts.log(`connect.sso: enrolled client ${shortId(tx.device)} via ${tx.provider} (subject=h:${tx.subjectHash ?? "unknown"})`);
    this.opts.onEnrolled?.();

    const proof = b64u(this.opts.identity.sign(nodeProofInput(input.challenge)));
    const response: SsoFinishResponse = {
      enrolled: true,
      device: tx.device,
      name: tx.name,
      scopes,
      awaiting,
      fleet: this.opts.store.fleet!,
      fleetName: this.opts.store.genesis?.name ?? null,
      node: this.opts.identity.id,
      nodeName: this.opts.nodeName,
      primaryName: PRIMARY_NAME,
      proof,
    };
    return connectJson(response);
  }
}

export { SSO_PROVIDERS };
