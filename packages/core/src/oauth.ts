import { z } from "zod";

/*
 * The node's OAuth 2.1 authorization server, as a contract (docs/CONNECTED-APPS.md; the server is
 * packages/node/src/auth-server.ts). It knows nothing of MCP: it grants protected resources registered with it (the MCP
 * endpoint now, an A2A endpoint later), each a path at the node's public origin. Every client is public and proves
 * itself by PKCE (S256 alone); a client is known by its Client ID Metadata Document (an https URL whose document names
 * that URL), or by Dynamic Client Registration (RFC 7591) as the fallback. "Client" is the specification's word, and is
 * said only in this layer; above it, a client you allowed is an app.
 */

export const OAUTH_LIMITS = {
  /** An authorization code: single use, bound to its client, redirect, challenge and resource. */
  codeTtlMs: 5 * 60_000,
  /** An access token: short, so a revoked grant ends soon even where a token was copied. */
  accessTtlMs: 15 * 60_000,
  /** An authorization waiting for your consent on the node's page. */
  pendingTtlMs: 10 * 60_000,
  pendingMax: 64,
  pendingPerSource: 8,
  /** A Client ID Metadata Document: its size, how long the node waits for it, how long it keeps it. */
  metadataMaxBytes: 16_384,
  metadataTimeoutMs: 5_000,
  metadataKeepMs: { least: 60_000, most: 60 * 60_000, unsaid: 5 * 60_000 },
  /** Clients registered dynamically: past this, the oldest never used makes room. */
  registeredMax: 500,
  redirectUrisMax: 10,
  /** A registration, an authorization, a token request, a revocation: each source's per minute. */
  perMinute: { register: 10, authorize: 30, token: 60, revoke: 60 },
  /** And over all sources: what strangers from many places may ask, and the metadata documents fetched for them (so many at once). */
  inAllPerMinute: { register: 40, authorize: 120, metadata: 40 },
  metadataAtOnce: 8,
} as const;

/** A PKCE verifier or challenge's characters (RFC 7636 §4.1): S256's challenge is 43 of them. */
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
export const CodeChallenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "must be an S256 challenge (43 base64url characters)");
export const CodeVerifier = z.string().regex(PKCE, "must be 43 to 128 unreserved characters (RFC 7636)");

/** What a page for people may say of a client's own words: one line, no controls, bidirectional or invisible marks. */
export function clientWords(text: string, max = 120): string {
  const plain = text
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

/** Schemes a redirect may never use, as an app's own scheme: each opens something other than an app's return. */
const NOT_AN_APP = new Set([
  "javascript", "data", "file", "blob", "about", "vbscript", "ftp", "ws", "wss", "mailto", "tel", "sms", "filesystem",
  "view-source", "intent", "chrome", "chrome-extension", "edge", "moz-extension", "ms-browser-extension", "jar",
  "content", "resource", "res", "http", "https",
]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A loopback redirect, apart from its port: its host, then everything after the port, as written. */
const LOOPBACK_REDIRECT = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(\/[^#]*)?$/;

/**
 * Whether an authorization may return to `asked`: one of the redirects its client registered, exactly; or, for a native
 * app's loopback redirect, that same one at another port, which the app takes from its system as it signs in (OAuth 2.1
 * requires any port there: §4.1.2.1 and RFC 8252 §7.3). Its host and everything after the port stay exact, and nothing
 * else of a redirect is loosened.
 */
export function redirectRegistered(registered: readonly string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const at = LOOPBACK_REDIRECT.exec(asked);
  return at !== null && registered.some((uri) => {
    const one = LOOPBACK_REDIRECT.exec(uri);
    return one !== null && one[1] === at[1] && one[2] === at[2];
  });
}

/** Where a redirect returns: a site (https), this computer (http at a loopback address), or an app's own scheme. */
export type Returns = "web" | "this-computer" | "app";

/**
 * Whether a redirect URI may be one (MCP 2026-07-28's security considerations: localhost or https; RFC 8252's private-use
 * schemes for apps on your device): why not, or null. No fragment, no credentials, no relative form.
 */
export function redirectProblem(raw: string): string | null {
  if (raw.length > 2048 || /[\s\p{Cc}\\]/u.test(raw)) return "it isn't a plain address";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "it isn't an absolute address";
  }
  if (url.hash || raw.includes("#")) return "it has a fragment";
  if (url.username || url.password) return "it carries credentials";
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return url.hostname ? null : "it names no host";
  if (scheme === "http") return LOOPBACK.has(url.hostname.toLowerCase()) ? null : "plain http is taken only at this computer's own address (localhost, 127.0.0.1, [::1])";
  if (!/^[a-z][a-z0-9+.-]{1,63}$/.test(scheme) || NOT_AN_APP.has(scheme)) return `its scheme (${scheme}:) isn't an app's own`;
  return null;
}

export function returnsOf(raw: string): Returns {
  const url = new URL(raw);
  return url.protocol === "https:" ? "web" : url.protocol === "http:" ? "this-computer" : "app";
}

/** A redirect's place, as a page says it in full: the host (and port) of a site, or an app's scheme. */
export function placeOf(raw: string): string {
  const url = new URL(raw);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : `${url.protocol}//${url.host}`;
}

/**
 * Whether a client_id is a Client ID Metadata Document's URL: https, a path that isn't the root, no query, fragment,
 * credentials or dot segments. Why not, or null (then it is a client registered here, or none).
 */
export function metadataUrlProblem(raw: string): string | null {
  if (raw.length > 2048 || /[\s\p{Cc}\\]/u.test(raw)) return "it isn't a plain address";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "it isn't an absolute address";
  }
  if (url.protocol !== "https:") return "it isn't https";
  if (url.username || url.password) return "it carries credentials";
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) return "it has a query or a fragment";
  if (url.pathname === "/" || url.pathname === "") return "it has no path";
  if (/(^|\/)\.{1,2}(\/|$)/.test(raw.slice(url.origin.length))) return "it has a dot segment";
  if (url.href !== raw) return "it isn't written as its own canonical form";
  return null;
}

/** A client's metadata: a Client ID Metadata Document, or a registration's body (RFC 7591). Other fields are kept unread. */
export const ClientMetadata = z.looseObject({
  client_id: z.string().max(2048).optional(),
  client_name: z.string().max(400).optional(),
  client_uri: z.string().max(2048).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(OAUTH_LIMITS.redirectUrisMax),
  grant_types: z.array(z.string().max(64)).max(8).optional(),
  response_types: z.array(z.string().max(64)).max(8).optional(),
  token_endpoint_auth_method: z.string().max(64).optional(),
  scope: z.string().max(2000).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(64).optional(),
});
export type ClientMetadata = z.infer<typeof ClientMetadata>;

/** A registered client's id, as this node makes it: never an https URL, so never taken for a metadata document's. */
export const RegisteredClientId = z.string().regex(/^dcr_[A-Za-z0-9_-]{22}$/);

/** An authorization's id while it waits for your consent: in the consent page's address, never a credential by itself. */
export const AuthRequestId = z.string().regex(/^ar_[A-Za-z0-9_-]{32}$/);

/** A resource's canonical form (RFC 8707 as MCP has it): its URL without a final slash, unless it is the root. */
export function canonicalResource(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.hash || url.search) return null;
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : "";
    return `${url.origin}${path}`;
  } catch {
    return null;
  }
}

/** An error the authorization endpoint sends back to the client (RFC 6749 §4.1.2.1), with `iss` (RFC 9207). */
export type AuthorizeError = "invalid_request" | "unauthorized_client" | "access_denied" | "unsupported_response_type" | "invalid_scope" | "server_error" | "temporarily_unavailable" | "invalid_target";

/** An error of the token endpoint (RFC 6749 §5.2; RFC 8707's invalid_target). */
export type TokenError = "invalid_request" | "invalid_client" | "invalid_grant" | "unauthorized_client" | "unsupported_grant_type" | "invalid_scope" | "invalid_target";
