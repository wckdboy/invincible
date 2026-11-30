import { z } from "zod";
import { onlyDrawn } from "./plain.ts";

export * from "./oauth-redirects.ts";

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
  /** How often a grant's tokens are renewed in a day: far more than its fifteen minutes need, and a bound on what is kept of them. */
  refreshesPerDay: 500,
  /** A registration, an authorization, a token request or a revocation that fails: each source's per minute. */
  perMinute: { register: 10, authorize: 30, token: 60, revoke: 60 },
  /** And over all sources: what strangers from many places may ask, and the metadata documents fetched for them (so many at once). */
  inAllPerMinute: { register: 40, authorize: 120, metadata: 40 },
  metadataAtOnce: 8,
} as const;

/** A PKCE verifier or challenge's characters (RFC 7636 §4.1): S256's challenge is 43 of them. */
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/;
export const CodeChallenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "must be an S256 challenge (43 base64url characters)");
export const CodeVerifier = z.string().regex(PKCE, "must be 43 to 128 unreserved characters (RFC 7636)");

/**
 * What a page for people may say of a client's own words: one line of what can be seen (plain.ts onlyDrawn). No controls,
 * bidirectional or invisible marks; the letters and signs that are drawn as nothing (Hangul's fillers, braille's blank) are spaces; marks
 * stand on a letter, three at most on one; and with nothing left to see, nothing.
 */
export function clientWords(text: string, max = 120): string {
  const plain = onlyDrawn(text.normalize("NFC").replace(/[\u115f\u1160\u2800\u3164\uffa0]/g, " ").replace(/\p{Cc}/gu, (c) => (/\s/.test(c) ? " " : "")))
    .replace(/\s+/g, " ")
    .replace(/(^| )\p{M}+/gu, "$1")
    .replace(/(\p{M}{3})\p{M}+/gu, "$1")
    .trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(plain)) return "";
  const letters = plain.length > max ? [...plain] : null;
  return letters && letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : plain;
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
export type TokenError = "invalid_request" | "invalid_client" | "invalid_grant" | "unauthorized_client" | "unsupported_grant_type" | "invalid_scope" | "invalid_target" | "temporarily_unavailable";
