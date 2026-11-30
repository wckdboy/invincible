import type { Database } from "bun:sqlite";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  AuthRequestId,
  type AuthorizeError,
  canonicalResource,
  ClientMetadata,
  clientWords,
  CodeChallenge,
  CodeVerifier,
  metadataUrlProblem,
  OAUTH_LIMITS,
  parseBoundedJson,
  placeOf,
  randomId,
  RegisteredClientId,
  appArm,
  redirectProblem,
  redirectRegistered,
  redirectsKept,
  returnProblem,
  returnsOf,
  type Returns,
  sha256B64u,
  type TokenError,
} from "@invincible/core";
import { plainly } from "@invincible/models";
import { encoded, readBoundedText } from "./jwks.ts";

/*
 * The node's OAuth 2.1 authorization server (docs/CONNECTED-APPS.md; its contract is core's oauth.ts). It knows nothing
 * of MCP: it grants the protected resources registered with it, each a path at the node's public origin, and answers
 * whether a bearer token is a grant's for one of them (`verify`). The MCP endpoint (mcp-remote.ts) is one such resource;
 * an A2A endpoint registers itself as another, and a token for one is refused at the other.
 *
 * What it holds to:
 * - Its issuer and every address it names are the node's public origin, never a request's Host; with no origin, or off,
 *   none of its routes answer.
 * - Every client is public: PKCE with S256 is its proof (no challenge, or `plain`, is refused). A client is known by its
 *   Client ID Metadata Document (fetched over https from a public address, no redirects, bounded in size and time; its
 *   client_id must be that URL exactly and its redirect_uris must hold the one asked), or else by registration (RFC 7591).
 * - A redirect is exact; until the client and its redirect are known good, a failure is a page of the node's, never a
 *   redirect. After, every answer carries `iss` (RFC 9207) and the client's `state`.
 * - Nothing is granted here: an authorization waits for your consent (`consent`), which the node's own page gives from a
 *   device of yours. The grant it makes is what every token stands for, and is read again at each use.
 * - Codes are single use for five minutes, bound to the client, redirect, challenge and resource; a code used twice ends
 *   every token of its grant. Access tokens last fifteen minutes and are bound to their resource; refresh tokens rotate,
 *   and one used twice ends every token of its grant. Tokens are kept as SHA-256 hashes; nothing here is replicated.
 */

/**
 * A protected resource this server grants (the MCP endpoint; an A2A endpoint registers itself the same way): its path at
 * the public origin, which is also how a grant names it; the scopes it may grant; which of them a consent never grants
 * but leaves waiting for your approval; and how a page names it (by default its path in capitals: "MCP", "A2A").
 */
export interface ProtectedResource {
  path: string;
  scopes: readonly string[];
  waiting: readonly string[];
  /** Its name in its protected resource metadata (RFC 9728 resource_name). Default: Invincible. */
  name?: string;
  label?: string;
  /** What an agent says at the end of a task asked for there goes back to the app (TeamTaskApp.answered): the consent page says so. */
  answered?: boolean;
  /** Whether it is served now (absent: while this server is): not, it isn't in the metadata, and none may be authorized or
   * allowed for it. (What was granted for it stands; what serves it answers no one meanwhile.) */
  on?: () => boolean;
}

/** How a page names a resource: its label, or its path in capitals. */
export const resourceLabel = (resource: Pick<ProtectedResource, "path" | "label">): string => resource.label ?? resource.path.replace(/^\//, "").toUpperCase();

export interface AuthClient {
  id: string;
  kind: "metadata" | "registered";
  name: string;
  redirectUris: string[];
}

/**
 * A grant as kept, and as `verify` hands it to the resource a token is for: the one resource it is bound to (its path),
 * the app as you consented to it (its client_id, its own name for itself, where it returns), its scopes and those
 * waiting for you, the agents it may ask for work, what it may commit a day, its principal, any terms its resource keeps
 * of its own, and its life.
 */
export interface Grant {
  id: string;
  /** The path of the one resource it is for ("/mcp", "/a2a"): its tokens work there alone. */
  resource: string;
  client: { id: string; kind: AuthClient["kind"]; name: string; redirect: string };
  scopes: string[];
  waiting: string[];
  /** The agents it may ask for work: none unless you named them. */
  agents: string[];
  /** What everything it causes that spends may commit in a day, in US dollars (0: nothing that spends runs). */
  dailyUsd: number;
  /** Who it is when it acts in the node: `app.<grant>`, a name no arm can be minted under. */
  principal: string;
  /** What its resource keeps of its own (the MCP endpoint: what it reads). */
  terms: Record<string, unknown>;
  by: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  /** Why it ended, when it did: "you", "the app", "reused", or what ended it. */
  ended: string | null;
  usedAt: number | null;
}

/** An authorization waiting for your consent. */
export interface PendingAuthorization {
  id: string;
  client: AuthClient;
  redirect: string;
  resource: string;
  /** The scopes it asked for that its resource may grant, and those it can't. */
  asked: string[];
  unknown: string[];
  createdAt: number;
  expiresAt: number;
}

/** What happened that the resource's owner may want to tell you of. */
export type AuthEvent =
  | { kind: "reused"; grant: Grant; what: "code" | "refresh token" }
  | { kind: "ended-by-app"; grant: Grant }
  /** A grant ended, whatever ended it (you, the app, a token used twice, its days, its device removed, never finished). */
  | { kind: "ended"; grant: Grant; why: string }
  /** A device that had approved scopes of it, or raised its day, is yours no more: what that took with it. */
  | { kind: "undone"; grant: Grant; scopes: string[] }
  /** Something it asked would have spent past its day (refused), or what it spent took it there. */
  | { kind: "limit"; grant: Grant; usd: number; left: number };

/** A charge against a grant's day: taken (with the key it was kept under), or refused with what was left. */
export type Charged = { ok: true; key: string | null } | { ok: false; left: number; dailyUsd: number };

export interface AuthServerOptions {
  db: Database;
  /** The node's public origin (the issuer), or null: then nothing here answers. */
  origin: () => Promise<string | null> | string | null;
  /** Whether it serves at all (apps may connect): off, nothing here answers. */
  on: () => boolean;
  resources: readonly ProtectedResource[];
  /**
   * Whether what a charge was kept under has been given back (a task asked for that you declined before it ran): then
   * it no longer counts against its grant's day. Absent: nothing is given back.
   */
  released?: (key: string) => boolean;
  /** Where your browser goes to consent, at the public origin: a path of the node's own web app. */
  consentPath: (request: string) => string;
  /** How a Client ID Metadata Document is fetched (tests: a stand-in). */
  fetch?: typeof fetch;
  /** How a metadata document's host is resolved, to refuse a private one (tests: a stand-in). */
  lookup?: (host: string) => Promise<string[]>;
  /** Whether a device that allowed a grant, or approved something of one, is still yours: revoked, what it gave ends with it. Absent: it is. */
  stands?: (device: string) => boolean;
  now?: () => number;
  onEvent?: (event: AuthEvent) => void;
  log?: (line: string) => void;
}

const HEADERS: Record<string, string> = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "x-content-type-options": "nosniff" };
/** What a browser-based client may read of these answers: none of them rides on a cookie. */
const CORS: Record<string, string> = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "600" };
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const json = (body: unknown, status = 200, extra: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...HEADERS, ...CORS, ...extra } });
const tokenError = (error: TokenError, description: string, status = 400): Response => json({ error, error_description: description }, status);
/** Told to come back: what fails too often, or a grant renewed past its day's share. */
const waitFor = (seconds: number, description: string): Response => json({ error: "temporarily_unavailable" satisfies TokenError, error_description: description }, 429, { "retry-after": String(Math.max(1, Math.ceil(seconds))) });
/** Until the next window of a fixed minute (Limits). */
const nextMinute = (now: number): number => (60_000 - (now % 60_000)) / 1000;

const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** A page of the node's own: what the authorization endpoint says when it can't send you back to the app. */
function page(title: string, words: string, status: number): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)} — Invincible</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;margin:0;padding:40px 20px;color:#0a0a0b;background:#fafafa}@media(prefers-color-scheme:dark){body{color:#ededef;background:#08080a}}main{max-width:440px;margin:0 auto}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0 0 16px;color:#52525a}@media(prefers-color-scheme:dark){p{color:#a1a1a9}}</style><main><h1>${escape(title)}</h1><p>${escape(words)}</p></main>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": PAGE_CSP, ...HEADERS } });
}

/** RFC 6598's shared range (100.64/10), which Tailscale gives its machines: its first number, and where its second runs. */
export const SHARED_RANGE = { a: 100, from: 64, to: 127 } as const;

/**
 * Whether an address is one a metadata document's host may never be: anything but a public unicast one, however it is
 * written. IPv4: loopback, private, link-local, shared (100.64/10), the IETF's own, benchmarking, multicast and reserved
 * (the documentation ranges, which nothing routes, aside). IPv6: only global unicast (2000::/3), and of it none that
 * carries an IPv4 address or is special (2001::/23, 2001:db8::/32, 6to4's 2002::/16); so no mapped, translated or local
 * form. What isn't an address is refused too.
 */
export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number) as [number, number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === SHARED_RANGE.a && b >= SHARED_RANGE.from && b <= SHARED_RANGE.to) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 88 && c === 99))) || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(address) !== 6 || address.includes("%")) return true;
  const head = address.split("::")[0]!.split(":");
  const first = Number.parseInt(head[0] || "0", 16);
  const second = Number.parseInt(head[1] || "0", 16);
  return first < 0x2000 || first > 0x3fff || first === 0x2002 || first === 0x3fff || (first === 0x2001 && (second < 0x200 || second === 0xdb8));
}

/** How deep a client's metadata may nest (a registration's body, a metadata document): its fields are flat. */
const METADATA_DEPTH = 16;
/** What is said of a metadata document whose host packs it, asked not to (plain-answers.ts). */
const COMPRESSED = "its metadata document came compressed, which this node never unpacks";

const defaultLookup = async (host: string): Promise<string[]> => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Fixed-window counts per key: what each source may ask of a route in a minute. */
class Limits {
  private readonly counts = new Map<string, { at: number; n: number }>();
  allow(key: string, max: number, now: number): boolean {
    const window = Math.floor(now / 60_000);
    const seen = this.counts.get(key);
    if (!seen || seen.at !== window) {
      if (this.counts.size > 10_000) for (const [k, v] of this.counts) if (v.at !== window) this.counts.delete(k);
      this.counts.set(key, { at: window, n: 1 });
      return true;
    }
    seen.n++;
    return seen.n <= max;
  }
}

interface GrantRow {
  id: string;
  resource: string;
  client: string;
  kind: string;
  name: string;
  redirect: string;
  scopes: string;
  waiting: string;
  terms: string;
  agents: string;
  daily_usd: number;
  /** Who gave what, beyond the consent: each scope approved and by which device, and each limit set, in order (Given). */
  given: string;
  by: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  ended: string | null;
  used_at: number | null;
}

/** What was given beyond the consent: a device's approval of a scope, and the limits set since, in order. */
interface Given {
  scopes: Record<string, string>;
  daily: { by: string; usd: number }[];
}
const givenOf = (row: GrantRow): Given => ({ scopes: {}, daily: [], ...(JSON.parse(row.given) as Partial<Given>) });

/**
 * A grant as it stands: the consent's, with what devices still yours gave it since. A scope whose approver is yours no
 * more waits again; a limit such a device set counts only where it is the lower, so no removal raises what an app may commit.
 */
const grantOf = (row: GrantRow, stands: (device: string) => boolean): Grant => ({
  id: row.id,
  resource: row.resource,
  client: { id: row.client, kind: row.kind as AuthClient["kind"], name: row.name, redirect: row.redirect },
  scopes: [...(JSON.parse(row.scopes) as string[]), ...Object.entries(givenOf(row).scopes).filter(([, by]) => stands(by)).map(([scope]) => scope)],
  waiting: [...(JSON.parse(row.waiting) as string[]), ...Object.entries(givenOf(row).scopes).filter(([, by]) => !stands(by)).map(([scope]) => scope)],
  agents: JSON.parse(row.agents) as string[],
  dailyUsd: givenOf(row).daily.reduce((usd, set) => (stands(set.by) ? set.usd : Math.min(usd, set.usd)), row.daily_usd),
  principal: appArm(row.id),
  terms: JSON.parse(row.terms) as Record<string, unknown>,
  by: row.by,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  ended: row.ended,
  usedAt: row.used_at,
});

interface CodeRecord {
  grant: string;
  client: string;
  redirect: string;
  challenge: string;
  resource: string;
  expiresAt: number;
  used: boolean;
}

interface Pending extends PendingAuthorization {
  challenge: string;
  state: string | null;
  source: string;
  /** A device of yours has read it, on its consent page: no stranger's request pushes it out. */
  opened: boolean;
}

/** What a grant is to the resource that asked: a live grant, or why the token is no one's. */
export type Verified = { ok: true; grant: Grant } | { ok: false; why: string };

export class AuthServer {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly lookup: (host: string) => Promise<string[]>;
  private readonly pending = new Map<string, Pending>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly limits = new Limits();
  private readonly metadata = new Map<string, { client: AuthClient; until: number }>();
  private readonly resources: ProtectedResource[];
  /** Metadata documents being fetched now. */
  private fetching = 0;

  constructor(private readonly opts: AuthServerOptions) {
    this.db = opts.db;
    this.now = opts.now ?? Date.now;
    this.fetch = opts.fetch ?? fetch;
    this.lookup = opts.lookup ?? defaultLookup;
    this.resources = [];
    for (const resource of opts.resources) this.register(resource);
    this.db.exec(`CREATE TABLE IF NOT EXISTS oauth_clients (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS oauth_grants (
      id TEXT PRIMARY KEY, resource TEXT NOT NULL, client TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, redirect TEXT NOT NULL,
      scopes TEXT NOT NULL, waiting TEXT NOT NULL, terms TEXT NOT NULL, agents TEXT NOT NULL DEFAULT '[]', daily_usd REAL NOT NULL DEFAULT 0,
      by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, ended TEXT, used_at INTEGER)`);
    // (A table made before a grant kept its agents and its day: given them, empty and $0.)
    const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(oauth_grants)").all().map((c) => c.name));
    if (!columns.has("agents")) this.db.exec("ALTER TABLE oauth_grants ADD COLUMN agents TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("daily_usd")) this.db.exec("ALTER TABLE oauth_grants ADD COLUMN daily_usd REAL NOT NULL DEFAULT 0");
    if (!columns.has("given")) this.db.exec("ALTER TABLE oauth_grants ADD COLUMN given TEXT NOT NULL DEFAULT '{}'");
    // What each grant committed, whichever resource it acts at: one day's money, counted once (`charge`, `spent`).
    this.db.exec(`CREATE TABLE IF NOT EXISTS oauth_spend (id INTEGER PRIMARY KEY, grant_id TEXT NOT NULL, usd REAL NOT NULL, what TEXT NOT NULL, key TEXT, at INTEGER NOT NULL)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS oauth_spend_grant ON oauth_spend (grant_id, at)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS oauth_tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens (grant_id)`);
  }

  // ---- Where it is ----------------------------------------------------------

  /** The issuer: the public origin, while it serves; else null (every route of its answers 404). */
  async issuer(): Promise<string | null> {
    if (!this.opts.on()) return null;
    return (await this.opts.origin()) ?? null;
  }

  /**
   * A resource it grants from now on (an A2A endpoint registers itself so, beside the MCP endpoint): its own protected
   * resource metadata, its own tokens. The authorization server's metadata and endpoints are the same for every one.
   */
  register(resource: ProtectedResource): void {
    if (!/^\/[a-z0-9][a-z0-9/_-]{0,63}$/.test(resource.path) || resource.path.endsWith("/")) throw new Error(`a resource's path is /lowercase (${resource.path})`);
    if (this.resources.some((r) => r.path === resource.path)) throw new Error(`${resource.path} is registered already`);
    if (resource.waiting.some((s) => !resource.scopes.includes(s))) throw new Error(`what waits at ${resource.path} must be among its scopes`);
    this.resources.push({ ...resource, scopes: [...resource.scopes], waiting: [...resource.waiting] });
  }

  /** Whether a registered resource is served now. */
  serves(path: string): boolean {
    return this.served().some((r) => r.path === path);
  }

  private served(): ProtectedResource[] {
    return this.resources.filter((r) => r.on?.() ?? true);
  }

  /** A registered resource, by its path; or null. */
  resourceOf(path: string): ProtectedResource | null {
    return this.resources.find((r) => r.path === path) ?? null;
  }

  private resource(path: string): ProtectedResource {
    const found = this.resourceOf(path);
    if (!found) throw new Error(`no protected resource ${path}`);
    return found;
  }

  /** A resource's canonical URL at the public origin (RFC 8707), what its tokens are bound to. */
  resourceUrl(origin: string, path: string): string {
    return `${origin}${this.resource(path).path}`;
  }

  /** Where a resource's protected resource metadata is (RFC 9728, the path inserted after the well-known prefix). */
  resourceMetadataUrl(origin: string, path: string): string {
    return `${origin}/.well-known/oauth-protected-resource${this.resource(path).path}`;
  }

  private metadataOf(origin: string): Record<string, unknown> {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...new Set(this.served().flatMap((r) => r.scopes))],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /**
   * Its routes, unauthenticated (`source`: who asked, for its limits): the metadata, the authorization, token,
   * registration and revocation endpoints. Null where the path isn't one of them; 404 for each while it doesn't serve.
   */
  async handle(req: Request, path: string, source: string): Promise<Response | null> {
    try {
      return await this.route(req, path, source);
    } catch (error) {
      // What a request makes a reader recurse past its stack is the request's fault: a 400, never a 500.
      if (error instanceof RangeError) return json({ error: "invalid_request", error_description: "what it holds is too deep or too large to read" }, 400);
      throw error;
    }
  }

  private async route(req: Request, path: string, source: string): Promise<Response | null> {
    const ours = path === "/.well-known/oauth-authorization-server" || path.startsWith("/.well-known/oauth-protected-resource") || path.startsWith("/oauth/");
    if (!ours || path === "/oauth/callback") return null;
    const origin = await this.issuer();
    if (!origin) return json({ error: "not_found", error_description: "apps can't connect to this node" }, 404);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, ...HEADERS } });
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") return json(this.metadataOf(origin), 200, { "cache-control": "public, max-age=300" });
    if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
      const rest = path.slice("/.well-known/oauth-protected-resource".length);
      // The path inserted (RFC 9728 §3.1), or the root: the first resource, where nothing else names one.
      const resource = rest === "" ? this.served()[0] : this.served().find((r) => r.path === rest);
      if (!resource) return json({ error: "not_found" }, 404);
      return json(
        { resource: this.resourceUrl(origin, resource.path), authorization_servers: [origin], scopes_supported: resource.scopes, bearer_methods_supported: ["header"], resource_name: resource.name ?? "Invincible" },
        200,
        { "cache-control": "public, max-age=300" },
      );
    }
    if (req.method === "GET" && path === "/oauth/authorize") return this.authorize(req, origin, source);
    if (req.method === "POST" && encoded(req.headers)) return json({ error: "invalid_request", error_description: "send the body as it is, not compressed" }, 415);
    if (req.method === "POST" && path === "/oauth/token") return this.token(req, origin, source);
    if (req.method === "POST" && path === "/oauth/register") return this.registerClient(req, source);
    if (req.method === "POST" && path === "/oauth/revoke") return this.revoke(req, source);
    return json({ error: "not_found" }, 404);
  }

  // ---- Clients --------------------------------------------------------------

  /** A client by its id: its metadata document's (fetched, checked, kept a while) or its registration's. Why not, thrown. */
  async client(id: string): Promise<AuthClient> {
    if (metadataUrlProblem(id) === null) return this.metadataClient(id);
    if (RegisteredClientId.safeParse(id).success) {
      const row = this.db.query<{ metadata: string }, [string]>("SELECT metadata FROM oauth_clients WHERE id = ?").get(id);
      if (!row) throw new Error("this node registered no such app");
      const meta = ClientMetadata.parse(JSON.parse(row.metadata));
      return { id, kind: "registered", name: nameOf(meta), redirectUris: meta.redirect_uris };
    }
    throw new Error(`its client_id is neither a metadata document's address (${metadataUrlProblem(id)}) nor one this node registered`);
  }

  private async metadataClient(url: string): Promise<AuthClient> {
    const now = this.now();
    const kept = this.metadata.get(url);
    if (kept && kept.until > now) return kept.client;
    if (this.fetching >= OAUTH_LIMITS.metadataAtOnce || !this.limits.allow("metadata", OAUTH_LIMITS.inAllPerMinute.metadata, now)) throw new Error("too many apps are asking to connect now: try again in a minute");
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    let response: Response;
    this.fetching++;
    try {
      const addresses = isIP(host) ? [host] : await Promise.race([this.lookup(host), Bun.sleep(OAUTH_LIMITS.metadataTimeoutMs).then(() => [] as string[])]).catch(() => [] as string[]);
      if (!addresses.length) throw new Error(`its metadata document's host (${host}) doesn't resolve`);
      if (addresses.some(privateAddress)) throw new Error(`its metadata document's host (${host}) is a private or local address, which this node never fetches`);
      response = await this.fetchAtOne(url, host, addresses);
    } finally {
      this.fetching--;
    }
    if (response.status >= 300 && response.status < 400) throw new Error("its metadata document's address redirects, which this node never follows");
    if (!response.ok) throw new Error(`its metadata document's address answered ${response.status}`);
    let meta: ClientMetadata;
    try {
      meta = ClientMetadata.parse(parseBoundedJson(await readBoundedText(response, OAUTH_LIMITS.metadataMaxBytes), METADATA_DEPTH));
    } catch {
      throw new Error("its metadata document isn't one (JSON with redirect_uris, within 16 KB and 16 levels deep)");
    }
    if (meta.client_id !== url) throw new Error("its metadata document's client_id isn't the address it was fetched from");
    // What a document must hold, and must not (MCP 2026-07-28, client registration; the document's own draft, §4.1).
    if (!meta.client_name || !clientWords(meta.client_name)) throw new Error("its metadata document gives no client_name");
    if ("client_secret" in meta || "client_secret_expires_at" in meta || /^client_secret/.test(meta.token_endpoint_auth_method ?? "")) throw new Error("its metadata document names a shared secret, which one can't hold");
    // An app's own scheme in it, and an https address written another way, is ignored, where something usable is beside it (core's redirectsKept).
    const { kept: redirects, problem } = redirectsKept(meta.redirect_uris);
    if (problem) throw new Error(`a redirect it names can't be one: ${problem}`);
    const client: AuthClient = { id: url, kind: "metadata", name: nameOf(meta), redirectUris: redirects };
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1] ?? Number.NaN) * 1000;
    const { least, most, unsaid } = OAUTH_LIMITS.metadataKeepMs;
    const keep = /no-store|no-cache/.test(response.headers.get("cache-control") ?? "") ? 0 : Number.isFinite(maxAge) ? Math.min(most, Math.max(least, maxAge)) : unsaid;
    if (keep > 0) {
      if (this.metadata.size > 256) this.metadata.clear();
      this.metadata.set(url, { client, until: now + keep });
    }
    return client;
  }

  /**
   * A metadata document, asked at two of its host's addresses at the most, all of them checked: the first, and where that
   * doesn't answer, the first of the other kind (a node whose IPv6 goes nowhere resolves it all the same), or the second.
   * Each has its half of the time one has.
   */
  private async fetchAtOne(url: string, host: string, addresses: readonly string[]): Promise<Response> {
    const first = addresses[0]!;
    const other = addresses.find((address) => isIP(address) !== isIP(first)) ?? addresses[1];
    const tried = other === undefined ? [first] : [first, other];
    for (const address of tried) {
      try {
        return await this.fetchAt(url, host, address, OAUTH_LIMITS.metadataTimeoutMs / tried.length);
      } catch (error) {
        if ((error as Error).message === COMPRESSED) throw error;
      }
    }
    throw new Error(`this node couldn't reach ${host}, which says who the app is (its metadata document)`);
  }

  /**
   * A metadata document, fetched at the very address that was checked: the connection is to that address, while TLS
   * still verifies the host's own name, so a name whose answer changes between the check and the fetch changes nothing.
   */
  private fetchAt(url: string, host: string, address: string, within: number): Promise<Response> {
    const at = new URL(url);
    const named = at.host;
    at.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const init: RequestInit & { tls?: { serverName: string } } = {
      redirect: "manual",
      signal: AbortSignal.timeout(within),
      headers: { accept: "application/json", host: named },
      ...(isIP(host) ? {} : { tls: { serverName: host } }),
    };
    return plainly(this.fetch, () => new Error(COMPRESSED))(at.toString(), init);
  }

  /** Within a source's share of a minute, and then within what all sources may ask in it. */
  private within(kind: "register" | "authorize", source: string): boolean {
    const now = this.now();
    return this.limits.allow(`${kind}:${source}`, OAUTH_LIMITS.perMinute[kind], now) && this.limits.allow(`all:${kind}`, OAUTH_LIMITS.inAllPerMinute[kind], now);
  }

  /** Dynamic Client Registration (RFC 7591), the fallback: a public client with exact redirects, rate limited. */
  private async registerClient(req: Request, source: string): Promise<Response> {
    if (!this.within("register", source)) return json({ error: "slow_down", error_description: "too many registrations from here: try again in a minute" }, 429);
    let meta: ClientMetadata;
    try {
      meta = ClientMetadata.parse(parseBoundedJson(await readBoundedText(req as unknown as Response, OAUTH_LIMITS.metadataMaxBytes), METADATA_DEPTH));
    } catch {
      return json({ error: "invalid_client_metadata", error_description: "a registration is JSON with redirect_uris, within 16 KB and 16 levels deep" }, 400);
    }
    // What is registered is what its answer says (RFC 7591 §3.2.1): an app's own scheme, and an https address written another
    // way than a browser does, is left out of it, and named.
    const { kept: redirects, left, problem } = redirectsKept(meta.redirect_uris);
    if (problem) return json({ error: "invalid_redirect_uri", error_description: `that redirect can't be one: ${problem}` }, 400);
    if (meta.grant_types?.some((g) => g !== "authorization_code" && g !== "refresh_token")) return json({ error: "invalid_client_metadata", error_description: "only authorization_code and refresh_token" }, 400);
    if (meta.response_types?.some((r) => r !== "code")) return json({ error: "invalid_client_metadata", error_description: "only the code response type" }, 400);
    const id = `dcr_${randomId(16)}`;
    const now = this.now();
    const kept = { client_name: nameOf(meta), redirect_uris: redirects, ...(meta.client_uri ? { client_uri: meta.client_uri } : {}) };
    this.db.query("INSERT INTO oauth_clients (id, metadata, created_at, used_at) VALUES (?, ?, ?, NULL)").run(id, JSON.stringify(kept), now);
    const count = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oauth_clients").get()!.n;
    if (count > OAUTH_LIMITS.registeredMax) this.db.query("DELETE FROM oauth_clients WHERE id IN (SELECT id FROM oauth_clients WHERE used_at IS NULL ORDER BY created_at LIMIT ?)").run(count - OAUTH_LIMITS.registeredMax);
    return json(
      { client_id: id, client_id_issued_at: Math.floor(now / 1000), ...kept, ...(left.length ? { redirect_uris_left_out: left } : {}), grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
      201,
    );
  }

  // ---- Authorization --------------------------------------------------------

  private async authorize(req: Request, origin: string, source: string): Promise<Response> {
    const now = this.now();
    if (!this.within("authorize", source)) return page("Too many requests", "This address asked to connect too often. Wait a minute and try again.", 429);
    const query = new URL(req.url).searchParams;
    // Each parameter once: a repeated one is read one way here and another way elsewhere.
    const one = (key: string): string | null | undefined => {
      const all = query.getAll(key);
      return all.length === 0 ? null : all.length === 1 ? all[0] : undefined;
    };
    const clientId = one("client_id");
    const redirect = one("redirect_uri");
    if (!clientId) return page("This app can't connect", "It didn't say which app it is (client_id).", 400);
    if (!redirect) return page("This app can't connect", "It didn't say where to return (redirect_uri).", 400);
    let client: AuthClient;
    try {
      client = await this.client(clientId);
    } catch (error) {
      return page("This app can't connect", `${(error as Error).message}.`, 400);
    }
    // The redirect exactly as the app's own metadata names it (a native app's loopback one at whatever port it has): never
    // one that only starts like it. The code is bound to this very one.
    const cannot = returnProblem(redirect);
    if (cannot) return page("This app can't connect", `Where it asked to return can't be opened: ${cannot}.`, 400);
    if (!redirectRegistered(client.redirectUris, redirect)) return page("This app can't connect", "Where it asked to return isn't one of the addresses its own metadata names.", 400);
    const state = one("state");
    // Back to the app only where you allowed it already, at that very redirect: for anyone else's it would be an open
    // redirector (RFC 9700 §4.11.2), so a failure before you are asked is a page of the node's.
    const known = this.grants().some((g) => g.client.id === client.id && g.client.redirect === redirect && this.alive(g));
    const back = (error: AuthorizeError, description: string): Response => {
      if (!known) return page("This app can't connect", `It asked wrongly (${error}): ${description}.`, 400);
      const to = new URL(redirect);
      to.searchParams.set("error", error);
      to.searchParams.set("error_description", description);
      if (typeof state === "string") to.searchParams.set("state", state);
      to.searchParams.set("iss", origin);
      return new Response(null, { status: 303, headers: { location: to.toString(), ...HEADERS } });
    };
    if (state === undefined || (typeof state === "string" && state.length > 1024)) return back("invalid_request", "state, once, of at most 1024 characters");
    if (one("response_type") !== "code") return back("unsupported_response_type", "only the authorization code flow (response_type=code)");
    // PKCE, S256 alone: an absent method means plain (RFC 7636 §4.3), which is refused like plain itself.
    if (one("code_challenge_method") !== "S256") return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
    const challenge = CodeChallenge.safeParse(one("code_challenge"));
    if (!challenge.success) return back("invalid_request", "PKCE with an S256 code_challenge is required");
    const asked = one("resource");
    if (!asked) return back("invalid_target", "name this node's resource (RFC 8707)");
    const canonical = canonicalResource(asked);
    const resource = this.served().find((r) => canonical !== null && this.resourceUrl(origin, r.path) === canonical);
    if (!resource) return back("invalid_target", "that resource isn't this node's");
    const scope = one("scope");
    if (scope === undefined) return back("invalid_scope", "scope, once");
    const words = (scope ?? "").split(" ").filter(Boolean).slice(0, 32);
    const pending: Pending = {
      id: `ar_${randomId(24)}`,
      client,
      redirect,
      resource: resource.path,
      asked: [...new Set(words.filter((w) => resource.scopes.includes(w)))],
      unknown: [...new Set(words.filter((w) => !resource.scopes.includes(w)))].map((w) => clientWords(w, 64)),
      createdAt: now,
      expiresAt: now + OAUTH_LIMITS.pendingTtlMs,
      challenge: challenge.data,
      state: state ?? null,
      source,
      opened: false,
    };
    this.makeRoom(source, now);
    this.pending.set(pending.id, pending);
    return new Response(null, { status: 303, headers: { location: `${origin}${this.opts.consentPath(pending.id)}`, ...HEADERS } });
  }

  /**
   * Room for one more waiting authorization, never by refusing it: past a source's share its own oldest goes; with every
   * place taken, the oldest of the source holding the most. One a device of yours has opened is neither counted nor
   * pushed out (as Easy Connect keeps a sign-in past its provider): no stranger's request ends one you are reading.
   */
  private makeRoom(source: string, now: number): void {
    for (const [id, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(id);
    const bySource = new Map<string, Pending[]>();
    let waiting = 0;
    for (const p of this.pending.values()) {
      if (p.opened) continue;
      waiting++;
      bySource.set(p.source, [...(bySource.get(p.source) ?? []), p]);
    }
    const oldest = (list: Pending[]): Pending => list.reduce((a, b) => (b.createdAt < a.createdAt ? b : a));
    const own = bySource.get(source) ?? [];
    if (own.length >= OAUTH_LIMITS.pendingPerSource) this.pending.delete(oldest(own).id);
    else if (waiting >= OAUTH_LIMITS.pendingMax) this.pending.delete(oldest([...bySource.values()].reduce((a, b) => (b.length > a.length ? b : a))).id);
  }

  /** An authorization waiting for your consent, or null (gone, or never); read by a device of yours, it is open. */
  request(id: string): PendingAuthorization | null {
    if (!AuthRequestId.safeParse(id).success) return null;
    const p = this.pending.get(id);
    if (!p || p.expiresAt <= this.now()) return null;
    p.opened = true;
    const { challenge: _c, state: _s, source: _src, opened: _o, ...view } = p;
    return view;
  }

  /**
   * Your answer, from your own device on the node's own page (the caller checked who and where). Allowed: a grant of
   * these scopes now and those waiting, these terms, for these days, and a code for the app. Denied: access_denied.
   * Either way the authorization is used up. Where your browser goes next, and the grant made.
   */
  consent(id: string, answer: { allow: false } | { allow: true; scopes: string[]; waiting: string[]; agents: string[]; dailyUsd: number; terms: Record<string, unknown>; expiresAt: number; by: string }, origin: string): { redirect: string; grant: Grant | null } {
    const p = this.pending.get(id);
    if (!p || p.expiresAt <= this.now()) throw new Error("that request to connect has ended: start again from the app");
    if (answer.allow && !this.serves(p.resource)) throw new Error("what it asks to reach isn't served by this node now");
    this.pending.delete(id);
    // Where your browser goes next: the one redirect this authorization asked for, held to the rule once more.
    if (returnProblem(p.redirect)) throw new Error("where it asked to return can't be opened");
    const to = new URL(p.redirect);
    if (p.state !== null) to.searchParams.set("state", p.state);
    to.searchParams.set("iss", origin);
    if (!answer.allow) {
      to.searchParams.set("error", "access_denied");
      to.searchParams.set("error_description", "the owner didn't allow it");
      return { redirect: to.toString(), grant: null };
    }
    const allowed = this.resource(p.resource).scopes;
    const now = this.now();
    const grantId = `ag_${randomId(16)}`;
    const grant: Grant = {
      id: grantId,
      resource: p.resource,
      client: { id: p.client.id, kind: p.client.kind, name: p.client.name, redirect: p.redirect },
      scopes: [...new Set(answer.scopes.filter((s) => allowed.includes(s)))],
      waiting: [...new Set(answer.waiting.filter((s) => allowed.includes(s) && !answer.scopes.includes(s)))],
      agents: [...new Set(answer.agents)],
      dailyUsd: Number.isFinite(answer.dailyUsd) && answer.dailyUsd > 0 ? answer.dailyUsd : 0,
      principal: appArm(grantId),
      terms: answer.terms,
      by: answer.by,
      createdAt: now,
      expiresAt: answer.expiresAt,
      revokedAt: null,
      ended: null,
      usedAt: null,
    };
    this.db
      .query("INSERT INTO oauth_grants (id, resource, client, kind, name, redirect, scopes, waiting, terms, agents, daily_usd, by, created_at, expires_at, revoked_at, ended, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)")
      .run(grant.id, grant.resource, grant.client.id, grant.client.kind, grant.client.name, grant.client.redirect, JSON.stringify(grant.scopes), JSON.stringify(grant.waiting), JSON.stringify(grant.terms), JSON.stringify(grant.agents), grant.dailyUsd, grant.by, grant.createdAt, grant.expiresAt);
    if (p.client.kind === "registered") this.db.query("UPDATE oauth_clients SET used_at = ? WHERE id = ?").run(now, p.client.id);
    const code = `apc_${randomId(32)}`;
    for (const [hash, c] of this.codes) if (c.expiresAt <= now) this.codes.delete(hash);
    this.codes.set(sha256B64u(code), { grant: grant.id, client: p.client.id, redirect: p.redirect, challenge: p.challenge, resource: p.resource, expiresAt: now + OAUTH_LIMITS.codeTtlMs, used: false });
    to.searchParams.set("code", code);
    return { redirect: to.toString(), grant };
  }

  // ---- Tokens ---------------------------------------------------------------

  /**
   * The token endpoint. What succeeds is never counted, so nothing that fails from the same place locks out a good code or
   * token; what fails is, by its source, and past its share says only to come back (a token used twice ends its grant all
   * the same).
   */
  private async token(req: Request, origin: string, source: string): Promise<Response> {
    const answer = await this.exchange(req, origin);
    const now = this.now();
    if (answer.status === 200 || answer.status === 429 || this.limits.allow(`token:${source}`, OAUTH_LIMITS.perMinute.token, now)) return answer;
    return waitFor(nextMinute(now), "too many token requests that failed from here: try again in a minute");
  }

  private async exchange(req: Request, origin: string): Promise<Response> {
    const now = this.now();
    const form = await this.form(req);
    if (!form) return tokenError("invalid_request", "a token request is a form (application/x-www-form-urlencoded), each parameter once");
    const type = form.get("grant_type");
    const clientId = form.get("client_id");
    if (!clientId) return tokenError("invalid_client", "say which app it is (client_id)", 401);
    const named = form.get("resource");
    const canonical = named ? canonicalResource(named) : null;
    if (named && !canonical) return tokenError("invalid_target", "that resource isn't an address");

    if (type === "authorization_code") {
      const code = form.get("code");
      const verifier = CodeVerifier.safeParse(form.get("code_verifier"));
      if (!code) return tokenError("invalid_request", "the code is missing");
      if (!verifier.success) return tokenError("invalid_request", "the PKCE code_verifier is missing or isn't one");
      const hash = sha256B64u(code);
      const record = this.codes.get(hash);
      if (!record || record.expiresAt <= now) return tokenError("invalid_grant", "that code is unknown or has ended");
      if (record.used) {
        // A code used twice: whoever holds it, its grant ends with every token it was given (OAuth 2.1 §4.1.3).
        this.codes.delete(hash);
        const grant = this.grant(record.grant);
        this.end(record.grant, "reused");
        if (grant) this.opts.onEvent?.({ kind: "reused", grant, what: "code" });
        return tokenError("invalid_grant", "that code was used already: every token it gave has ended");
      }
      if (record.client !== clientId) return tokenError("invalid_grant", "that code was given to another app");
      if (form.get("redirect_uri") !== record.redirect) return tokenError("invalid_grant", "redirect_uri isn't the one the code was given for");
      if (sha256B64u(verifier.data) !== record.challenge) return tokenError("invalid_grant", "the code_verifier isn't the one whose challenge the code was given for");
      if (canonical && canonical !== this.resourceUrl(origin, record.resource)) return tokenError("invalid_target", "the code was given for another resource");
      record.used = true;
      const grant = this.grant(record.grant);
      if (!grant || !this.alive(grant)) return tokenError("invalid_grant", "its grant has ended");
      return this.issue(grant, now);
    }

    if (type === "refresh_token") {
      const refresh = form.get("refresh_token");
      if (!refresh) return tokenError("invalid_request", "the refresh_token is missing");
      const row = this.db.query<{ grant_id: string; kind: string; expires_at: number; used_at: number | null }, [string]>("SELECT grant_id, kind, expires_at, used_at FROM oauth_tokens WHERE hash = ?").get(sha256B64u(refresh));
      if (!row || row.kind !== "refresh") return tokenError("invalid_grant", "that refresh token is unknown");
      const grant = this.grant(row.grant_id);
      if (row.used_at !== null) {
        // Rotated already: someone else holds one of the two. The grant ends with every token (OAuth 2.1 §4.3.1).
        this.end(row.grant_id, "reused");
        if (grant) this.opts.onEvent?.({ kind: "reused", grant, what: "refresh token" });
        return tokenError("invalid_grant", "that refresh token was used already: every token of its grant has ended");
      }
      if (row.expires_at <= now || !grant || !this.alive(grant)) return tokenError("invalid_grant", "its grant has ended");
      if (grant.client.id !== clientId) return tokenError("invalid_grant", "that refresh token was given to another app");
      if (canonical && canonical !== this.resourceUrl(origin, grant.resource)) return tokenError("invalid_target", "that refresh token is for another resource");
      const narrowed = form.get("scope");
      if (narrowed && narrowed.split(" ").some((s) => s && !grant.scopes.includes(s))) return tokenError("invalid_scope", "a refresh asks only for scopes the grant holds");
      const { n } = this.db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh' AND used_at > ?").get(grant.id, now - 86_400_000)!;
      if (n >= OAUTH_LIMITS.refreshesPerDay) return waitFor(3600, "this app renewed its tokens too often today: try again later");
      this.db.query("UPDATE oauth_tokens SET used_at = ? WHERE hash = ?").run(now, sha256B64u(refresh));
      return this.issue(grant, now);
    }

    return tokenError("unsupported_grant_type", "authorization_code or refresh_token");
  }

  /** A form body, each parameter once, or null. */
  private async form(req: Request): Promise<URLSearchParams | null> {
    if ((req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
    let form: URLSearchParams;
    try {
      form = new URLSearchParams(await readBoundedText(req as unknown as Response, 16_384));
    } catch {
      return null;
    }
    for (const key of new Set(form.keys())) if (form.getAll(key).length > 1) return null;
    return form;
  }

  private issue(grant: Grant, now: number): Response {
    const access = `apa_${randomId(32)}`;
    const refresh = `apr_${randomId(32)}`;
    const accessEnds = Math.min(now + OAUTH_LIMITS.accessTtlMs, grant.expiresAt);
    const insert = this.db.query("INSERT INTO oauth_tokens (hash, kind, grant_id, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)");
    insert.run(sha256B64u(access), "access", grant.id, accessEnds, now);
    insert.run(sha256B64u(refresh), "refresh", grant.id, grant.expiresAt, now);
    // Its spent access tokens go as new ones come. Its used refresh tokens stay as long as its grant does: one used again,
    // however late, is known for what it is (refreshesPerDay bounds how many there are).
    this.db.query("DELETE FROM oauth_tokens WHERE grant_id = ? AND kind = 'access' AND expires_at <= ?").run(grant.id, now);
    return json({ access_token: access, token_type: "Bearer", expires_in: Math.max(1, Math.floor((accessEnds - now) / 1000)), refresh_token: refresh, scope: grant.scopes.join(" ") });
  }

  /** Token revocation (RFC 7009): always 200. A refresh token ends its grant, as the app's own sign-out. */
  private async revoke(req: Request, source: string): Promise<Response> {
    if (!this.limits.allow(`revoke:${source}`, OAUTH_LIMITS.perMinute.revoke, this.now())) return tokenError("invalid_request", "too many requests from here: try again in a minute", 429);
    const form = await this.form(req);
    const token = form?.get("token");
    if (!form || !token) return tokenError("invalid_request", "a revocation is a form with the token");
    const hash = sha256B64u(token);
    const row = this.db.query<{ grant_id: string; kind: string }, [string]>("SELECT grant_id, kind FROM oauth_tokens WHERE hash = ?").get(hash);
    if (row?.kind === "access") this.db.query("DELETE FROM oauth_tokens WHERE hash = ?").run(hash);
    if (row?.kind === "refresh") {
      const grant = this.grant(row.grant_id);
      if (grant?.client.id === form.get("client_id") || !form.get("client_id")) {
        this.end(row.grant_id, "the app");
        if (grant) this.opts.onEvent?.({ kind: "ended-by-app", grant });
      }
    }
    return new Response(null, { status: 200, headers: { ...HEADERS, ...CORS } });
  }

  /**
   * Whether a bearer token is a live grant's, for this resource: its access token, unexpired, of a grant neither revoked
   * nor past its end, bound to this resource. Anything else is no one's.
   */
  verify(bearer: string, resource: string): Verified {
    if (!/^apa_[A-Za-z0-9_-]{43}$/.test(bearer)) return { ok: false, why: "not an access token of this node's" };
    const now = this.now();
    const row = this.db.query<{ grant_id: string; kind: string; expires_at: number }, [string]>("SELECT grant_id, kind, expires_at FROM oauth_tokens WHERE hash = ?").get(sha256B64u(bearer));
    if (!row || row.kind !== "access") return { ok: false, why: "the token is unknown, or was revoked" };
    if (row.expires_at <= now) return { ok: false, why: "the token has expired" };
    const grant = this.grant(row.grant_id);
    if (!grant || !this.alive(grant)) return { ok: false, why: "its grant has ended" };
    if (grant.resource !== resource) return { ok: false, why: "the token is for another resource" };
    return { ok: true, grant };
  }

  // ---- Grants ---------------------------------------------------------------

  grant(id: string): Grant | null {
    const row = this.db.query<GrantRow, [string]>("SELECT * FROM oauth_grants WHERE id = ?").get(id);
    return row ? grantOf(row, this.stands) : null;
  }

  /** Whether a grant is in force: not ended, not past its end, and given by a device that is still yours. */
  alive(grant: Grant): boolean {
    return grant.revokedAt === null && grant.expiresAt > this.now() && this.stands(grant.by);
  }

  private readonly stands = (device: string): boolean => this.opts.stands?.(device) ?? true;

  /**
   * What time and a removed device did, said and kept: a grant past its days or whose device is gone ends, and what a
   * device that is gone approved or raised is undone, each told once. (Neither waits for this: `alive` and every reading of
   * a grant hold to it already.)
   */
  sweep(): void {
    for (const row of this.db.query<GrantRow, []>("SELECT * FROM oauth_grants WHERE revoked_at IS NULL").all()) {
      const grant = grantOf(row, this.stands);
      if (grant.expiresAt <= this.now()) this.end(row.id, "its days were over");
      else if (!this.stands(row.by)) this.end(row.id, "its device was removed");
      else {
        const given = givenOf(row);
        const gone = Object.entries(given.scopes).filter(([, by]) => !this.stands(by)).map(([scope]) => scope);
        if (!gone.length && given.daily.every((set) => this.stands(set.by))) continue;
        for (const scope of gone) delete given.scopes[scope];
        // A limit of a device that is gone only lowers what stood before it: folded into that, whose device is kept with it.
        let base = row.daily_usd;
        const daily: Given["daily"] = [];
        for (const set of given.daily) {
          const before = daily.at(-1);
          if (this.stands(set.by)) daily.push({ ...set });
          else if (before) before.usd = Math.min(before.usd, set.usd);
          else base = Math.min(base, set.usd);
        }
        this.db.query("UPDATE oauth_grants SET waiting = ?, given = ?, daily_usd = ? WHERE id = ?").run(JSON.stringify(grant.waiting), JSON.stringify({ ...given, daily } satisfies Given), base, row.id);
        this.opts.onEvent?.({ kind: "undone", grant: this.grant(row.id)!, scopes: gone });
      }
    }
  }

  /** Every grant, the latest first; one whose app never came back for its tokens ends here, with its code. */
  grants(resource?: string): Grant[] {
    const unfinished = this.db
      .query<{ id: string }, [number]>("SELECT id FROM oauth_grants WHERE revoked_at IS NULL AND created_at <= ? AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE grant_id = oauth_grants.id AND kind = 'refresh')")
      .all(this.now() - OAUTH_LIMITS.codeTtlMs);
    for (const { id } of unfinished) this.end(id, "never finished");
    const rows = resource
      ? this.db.query<GrantRow, [string]>("SELECT * FROM oauth_grants WHERE resource = ? ORDER BY created_at DESC").all(resource)
      : this.db.query<GrantRow, []>("SELECT * FROM oauth_grants ORDER BY created_at DESC").all();
    return rows.map((row) => grantOf(row, this.stands));
  }

  /**
   * The node's own database is a restored backup's (backups.ts marks its copies): it brings back grants you may have ended
   * since, and tokens someone may have kept, so each is ended and told, unless you said to keep them. Once.
   */
  fromBackup(keep: boolean): void {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_of'").get()) return;
    const day = this.db.query<{ day: string }, []>("SELECT day FROM backup_of").get()?.day ?? "an unknown day";
    if (!keep) for (const { id } of this.db.query<{ id: string }, []>("SELECT id FROM oauth_grants WHERE revoked_at IS NULL").all()) this.end(id, `restored from a backup of ${day}`);
    this.db.exec("DROP TABLE backup_of");
  }

  /** A grant ends: its tokens are gone at once, and it is kept as ended (by whom or why), and told. False if it had ended. */
  end(id: string, why: string): boolean {
    this.endTokens(id);
    const ended = this.db.query("UPDATE oauth_grants SET revoked_at = ?, ended = ? WHERE id = ? AND revoked_at IS NULL").run(this.now(), why, id).changes > 0;
    if (ended) this.opts.onEvent?.({ kind: "ended", grant: this.grant(id)!, why });
    return ended;
  }

  private endTokens(grant: string): void {
    this.db.query("DELETE FROM oauth_tokens WHERE grant_id = ?").run(grant);
    for (const [hash, c] of this.codes) if (c.grant === grant) this.codes.delete(hash);
  }

  /** What it waits for, decided: approved scopes are its, by whom (while that device is yours); declined ones are dropped. */
  decide(id: string, scopes: readonly string[], approve: boolean, by: string): Grant {
    const row = this.row(id);
    const deciding = grantOf(row, this.stands).waiting.filter((s) => scopes.includes(s));
    const given = givenOf(row);
    for (const scope of deciding) {
      delete given.scopes[scope];
      if (approve) given.scopes[scope] = by;
    }
    const waiting = (JSON.parse(row.waiting) as string[]).filter((s) => !deciding.includes(s));
    this.db.query("UPDATE oauth_grants SET waiting = ?, given = ? WHERE id = ?").run(JSON.stringify(waiting), JSON.stringify(given), id);
    return this.grant(id)!;
  }

  private row(id: string): GrantRow {
    const row = this.db.query<GrantRow, [string]>("SELECT * FROM oauth_grants WHERE id = ?").get(id);
    if (!row) throw new Error("no such grant");
    return row;
  }

  setTerms(id: string, terms: Record<string, unknown>): Grant {
    this.db.query("UPDATE oauth_grants SET terms = ? WHERE id = ?").run(JSON.stringify(terms), id);
    return this.grant(id)!;
  }

  /** What a grant may commit a day, in US dollars, from now on (0: nothing that spends), as a device of yours set it. */
  setDaily(id: string, usd: number, by: string): Grant {
    const row = this.row(id);
    const given = givenOf(row);
    // (The oldest of many goes, folded into what the consent gave, which it may only lower: whoever set it is forgotten.)
    const daily = [...given.daily, { by, usd: Number.isFinite(usd) && usd > 0 ? usd : 0 }];
    const first = daily.length > 32 ? daily.shift()! : null;
    this.db.query("UPDATE oauth_grants SET given = ?, daily_usd = ? WHERE id = ?").run(JSON.stringify({ ...given, daily }), first ? Math.min(row.daily_usd, first.usd) : row.daily_usd, id);
    return this.grant(id)!;
  }

  // ---- A grant's day: one count, whichever resource it acts at ---------------

  /** What a grant committed in the last 24 hours: every charge and every spend, those given back aside. */
  committed(grant: string): number {
    const since = this.now() - 86_400_000;
    const rows = this.db.query<{ usd: number; key: string | null }, [string, number]>("SELECT usd, key FROM oauth_spend WHERE grant_id = ? AND at > ?").all(grant, since);
    const released = this.opts.released;
    const usd = rows.reduce((sum, row) => sum + (row.key !== null && released?.(row.key) ? 0 : row.usd), 0);
    return Math.round(usd * 100) / 100;
  }

  /** What is left of a grant's day, in US dollars. */
  left(grant: Grant): number {
    return Math.max(0, Math.round((grant.dailyUsd - this.committed(grant.id)) * 100) / 100);
  }

  /**
   * Commit `usd` of a grant's day before it is spent (a task's budget as it is asked): taken only if it fits what is
   * left, and kept under the key `make` returns (it runs only then, in the same turn, so nothing else takes the same
   * room meanwhile); refused, it is a limit reached. Every resource a grant may act at charges here, so its day is one.
   */
  charge(grant: Grant, usd: number, what: string, make: () => string | null = () => null): Charged {
    const left = this.left(grant);
    if (!(usd > 0) || usd > left) {
      this.opts.onEvent?.({ kind: "limit", grant, usd, left });
      return { ok: false, left, dailyUsd: grant.dailyUsd };
    }
    const key = make();
    this.db.query("INSERT INTO oauth_spend (grant_id, usd, what, key, at) VALUES (?, ?, ?, ?, ?)").run(grant.id, usd, what.slice(0, 64), key, this.now());
    return { ok: true, key };
  }

  /** What a grant spent after the fact (a turn's model calls, as its provider counted them): kept, and said if it passed its day. */
  spent(grant: Grant, usd: number, what: string): void {
    if (!(usd > 0)) return;
    this.db.query("INSERT INTO oauth_spend (grant_id, usd, what, key, at) VALUES (?, ?, ?, NULL, ?)").run(grant.id, usd, what.slice(0, 64), this.now());
    const left = this.left(grant);
    if (left <= 0) this.opts.onEvent?.({ kind: "limit", grant, usd, left });
  }

  /** It was used now. */
  touch(id: string): void {
    this.db.query("UPDATE oauth_grants SET used_at = ? WHERE id = ?").run(this.now(), id);
  }
}

/** A client's own name for itself, cleaned to one plain line; where it gives none, where it returns. */
function nameOf(meta: ClientMetadata): string {
  const named = meta.client_name ? clientWords(meta.client_name) : "";
  if (named) return named;
  const first = meta.redirect_uris[0];
  return first && redirectProblem(first) === null ? `an app returning to ${placeOf(first)}` : "an app with no name";
}

/** Where a client returns, as a page says it: whole, as a browser writes it. */
export function returnOf(redirect: string): { returnsTo: string; returns: Returns } {
  return { returnsTo: new URL(redirect).href, returns: returnsOf(redirect) };
}
