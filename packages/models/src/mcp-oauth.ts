import {
  type AuthorizationServerMetadata,
  computeScopeUnion,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  type OAuthClientInformationFull,
  registerClient,
  startAuthorization,
  validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import { isLoopbackHost, sameHost, sha256B64u } from "@invincible/core";
import { boundedFetch } from "./bounded.ts";
import { allowedScopes } from "./mcp-scopes.ts";
import { OAuthError, type OAuthKeep } from "./oauth.ts";
import { plainly } from "./plain-answers.ts";

/*
 * Signing in to a remote MCP server as you, by MCP's authorization spec (2025-11-25 and 2026-07-28): its authorization
 * server is found from the server itself (its protected resource metadata, else its own origin; RFC 8414's metadata, else
 * OpenID Connect's), and your browser is sent to allow it, with PKCE, back to the node's /oauth/callback. The primary is
 * known there, in this order, by its own client metadata document (CIMD: the node serves it at its public origin, where
 * it has one and the sign-in returns there), by a registration it made there before (with no secret, for the same
 * return, while you're signed in with it, at that issuer alone), or by registering anew (dynamic client registration); a server that takes none of these is
 * given a key instead. The answer is taken only from the authorization server it was sent to (RFC 9207's iss). What
 * comes back is kept as any sign-in is (oauth.ts): the lasting sign-in, where it is renewed (pinned now, and never
 * anywhere else), the server its tokens are for (each asked for that server alone, RFC 8707) and its issuer.
 */

/** What a sign-in's answers (metadata, a registration, tokens) may be at most: far past any real one. */
const MAX_SIGN_IN_BYTES = 256 * 1024;

/** How the primary was known to the authorization server: its own document, a registration kept from before, or a new one. */
export type McpClientHow = "document" | "kept" | "registered";

/** A sign-in under way: what finishing it needs, held by the node until you come back (never in the mind). */
export interface McpPending {
  server: string;
  authServer: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationFull;
  /** The authorization server's issuer, as its metadata says it: the answer must name it, and what is kept is bound to it. */
  issuer: string;
  how: McpClientHow;
  /** What was asked for, to keep beside the sign-in when the server doesn't say what it allowed. */
  scope?: string;
}

/**
 * An address a sign-in may use: https, or plain http on this machine alone (a server on your network signs in over https);
 * and one on this machine only for a server (`server`) that is on it too: one elsewhere never has the node ask, or send a
 * code to, what listens here.
 */
function secure(address: string | undefined, what: string, server: string): string {
  let url: URL;
  try {
    url = new URL(address ?? "");
  } catch {
    throw new OAuthError(`it gave no ${what} to sign in at`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (isLoopbackHost(url.hostname) && !isLoopbackHost(new URL(server).hostname)) throw new OAuthError(`its ${what} is on this machine (${url.origin}), and it isn't: nothing of yours is asked or sent there`);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new OAuthError(`its ${what} isn't on https (${url.origin}): Invincible signs in over https alone`);
  if (url.username || url.password) throw new OAuthError(`its ${what} carries credentials in its address`);
  return url.toString();
}

/**
 * How the primary says it will prove itself at the token address when it registers: with no secret (PKCE alone) where the
 * server allows that, as most do; else with the secret the server hands back (sealed with the sign-in), sent in the
 * request's body as a renewal sends it (oauth.ts), or in its header where that is all the server takes. A server that
 * lists no methods is asked for none, as the primary always has: the servers it signs in to take that.
 */
export function clientAuthMethod(supported: readonly string[] | undefined): "none" | "client_secret_post" | "client_secret_basic" {
  if (!supported?.length || supported.includes("none")) return "none";
  return supported.includes("client_secret_post") || !supported.includes("client_secret_basic") ? "client_secret_post" : "client_secret_basic";
}

/**
 * What a sign-in is asked with: every answer taken plain (plain-answers.ts), and bounded as it comes, in size and in how
 * deep it nests, as the server's own are.
 */
const signingIn = (base?: typeof fetch) => boundedFetch(plainly(base, (why) => new OAuthError(why)), MAX_SIGN_IN_BYTES);

/** A browser on another machine comes back to a web app; one on this machine, to a native one (DCR's application_type). */
const applicationType = (redirect: string): "web" | "native" => (["localhost", "127.0.0.1", "[::1]"].includes(new URL(redirect).hostname) ? "native" : "web");

/** The primary's client metadata (CIMD's document, and a registration's): returning to `redirect` alone. */
export function clientMetadata(redirect: string, method: "none" | "client_secret_post" | "client_secret_basic" = "none") {
  return {
    client_name: "Invincible",
    client_uri: "https://invincible.sh",
    redirect_uris: [redirect],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
    application_type: applicationType(redirect),
  };
}

/**
 * Where a sign-in known by a registration at `issuer` comes back to: an address of that issuer's own under your app's
 * (RFC 9700, 4.4.2). An answer given to the node at one issuer, sent on to it as another's, comes back to the wrong one.
 */
export const issuerCallback = (redirect: string, issuer: string): string => `${redirect}/i/${sha256B64u(issuer).slice(0, 22)}`;
/** A path an issuer's own answers come back to. */
export const ISSUER_CALLBACK = /^\/oauth\/callback\/i\/[A-Za-z0-9_-]{22}$/;

/** Starts a sign-in to the MCP server at `server`: where your browser goes, and what finishing it needs. */
export async function startMcpSignIn(opts: {
  server: string;
  redirect: string;
  state: string;
  scopes: readonly string[];
  fetch?: typeof fetch;
  /**
   * The node's own client metadata document (an https address at its public origin), when it has one `redirect` is on, and
   * where a sign-in known by it returns: an address of that document's own, which no other sign-in returns to.
   */
  document?: { id: string; redirect: string };
  /** The registration kept from the sign-in you have: the issuer it was made at, and the address it may return to. */
  kept?: { issuer: string; client: string; redirect: string };
}): Promise<{ url: string; verifier: string; redirect: string; pending: McpPending }> {
  const fetchFn = signingIn(opts.fetch);
  // Its authorization server, as its protected resource metadata names it; a server from before that, its own origin.
  let authServer = new URL(opts.server).origin;
  let scopes = [...opts.scopes];
  try {
    const resource = await discoverOAuthProtectedResourceMetadata(opts.server, {}, fetchFn);
    if (resource.authorization_servers?.[0]) authServer = resource.authorization_servers[0];
    if (!scopes.length && resource.scopes_supported?.length) scopes = [...resource.scopes_supported];
  } catch {
    /* it says none: its own origin answers for it */
  }
  secure(authServer, "authorization server", opts.server);
  // RFC 8414's metadata, else OpenID Connect's; either must name the issuer it was asked of (the SDK checks it).
  const metadata = await discoverAuthorizationServerMetadata(authServer, { fetchFn });
  if (!metadata) throw new OAuthError("it names no authorization server Invincible can sign in with: give it a key instead");
  secure(metadata.authorization_endpoint, "sign-in page", opts.server);
  secure(metadata.token_endpoint, "token address", opts.server);
  const issuer = metadata.issuer;
  // Whose code comes back is known by who says it gave it (RFC 9207's iss, checked as it comes). A server whose metadata
  // names someone else's sign-in page, or that sends your browser on to one, would be handed that one's code otherwise
  // (a mix-up): so a page on another origin than the issuer's is used only where that is said, and so is the node's own
  // document, which is the same client to every server, and may have been allowed at another already.
  const saysWho = metadata.authorization_response_iss_parameter_supported === true;
  const at = new URL(metadata.authorization_endpoint).origin;
  if (at !== new URL(issuer).origin && !saysWho) throw new OAuthError(`its sign-in page is at another address (${at}) than the authorization server it names (${new URL(issuer).origin}), which doesn't say who answers (iss): a code could go to the wrong one. Give it a key instead`);
  let client: OAuthClientInformationFull;
  let how: McpClientHow;
  let redirect = issuerCallback(opts.redirect, issuer);
  if (opts.document && saysWho && metadata.client_id_metadata_document_supported === true) {
    // Known by its own document: the authorization server reads it at the node's public origin, and nothing is registered.
    redirect = opts.document.redirect;
    client = { client_id: opts.document.id, ...clientMetadata(redirect) };
    how = "document";
  } else if (opts.kept && opts.kept.issuer === issuer && opts.kept.redirect === redirect && clientAuthMethod(metadata.token_endpoint_auth_methods_supported) === "none") {
    // Registered there before, to return here: the same client again (a client id is that authorization server's alone,
    // RFC 6749 2.2, and returns only where it was registered to). One with a secret registers anew: a secret can lapse.
    client = { client_id: opts.kept.client, ...clientMetadata(redirect) };
    how = "kept";
  } else {
    if (!metadata.registration_endpoint) throw new OAuthError("its authorization server neither reads a client's own document nor lets a client register itself: give it a key instead");
    secure(metadata.registration_endpoint, "registration address", opts.server);
    client = await registerClient(authServer, { metadata, clientMetadata: clientMetadata(redirect, clientAuthMethod(metadata.token_endpoint_auth_methods_supported)), fetchFn });
    // (Never by an address of yours: that is the node's own document, which another server may know it by.)
    if (URL.canParse(client.client_id) && /^https?:$/.test(new URL(client.client_id).protocol) && sameHost(new URL(client.client_id), new URL(opts.redirect))) throw new OAuthError("it registered Invincible by an address of your own, which is another sign-in's: nothing was asked of you");
    how = "registered";
  }
  // What it asks for: each scope once, in the order first asked (what you allowed before, then what it wants now).
  const scope = allowedScopes(computeScopeUnion(...scopes.map(String)));
  const { authorizationUrl, codeVerifier } = await startAuthorization(authServer, {
    metadata,
    clientInformation: client,
    redirectUrl: redirect,
    ...(scope ? { scope } : {}),
    state: opts.state,
    resource: new URL(opts.server),
  });
  return { url: authorizationUrl.toString(), verifier: codeVerifier, redirect, pending: { server: opts.server, authServer, metadata, client, issuer, how, ...(scope ? { scope } : {}) } };
}

/**
 * The return's own say on where it came from (RFC 9207), before anything in it is believed, its error included: an iss
 * other than the issuer it was sent to, or none where that server says it always sends one, is another server's answer.
 */
export function checkIssuer(pending: McpPending, iss: string | undefined): void {
  try {
    validateAuthorizationResponseIssuer({ iss, expectedIssuer: pending.metadata.issuer, issParameterSupported: pending.metadata.authorization_response_iss_parameter_supported === true });
  } catch {
    throw new OAuthError("the answer didn't come from the authorization server you were sent to (its iss); nothing in it was used");
  }
}

/** Finishes a sign-in with the code your browser brought back: what the vault keeps of it. */
export async function finishMcpSignIn(pending: McpPending, opts: { code: string; verifier: string; redirect: string; iss?: string; fetch?: typeof fetch; now?: number }): Promise<OAuthKeep> {
  checkIssuer(pending, opts.iss);
  const tokens = await exchangeAuthorization(pending.authServer, {
    metadata: pending.metadata,
    clientInformation: pending.client,
    authorizationCode: opts.code,
    ...(opts.iss !== undefined ? { iss: opts.iss } : {}),
    codeVerifier: opts.verifier,
    redirectUri: opts.redirect,
    resource: new URL(pending.server),
    fetchFn: signingIn(opts.fetch),
  });
  const now = opts.now ?? Date.now();
  // (What it says it allowed, as scopes are spelled: its words, kept within bounds.)
  const scope = tokens.scope === undefined ? pending.scope : allowedScopes(tokens.scope);
  return {
    client: pending.client.client_id,
    ...(pending.client.client_secret ? { secret: pending.client.client_secret } : {}),
    ...(pending.client.client_secret && pending.client.token_endpoint_auth_method === "client_secret_basic" ? { basic: true } : {}),
    token: pending.metadata.token_endpoint,
    resource: pending.server,
    issuer: pending.issuer,
    // (Where a registration of its own may return: it is used again only for a sign-in that returns there.)
    ...(pending.how !== "document" && !pending.client.client_secret ? { redirect: opts.redirect } : {}),
    ...(scope ? { scope } : {}),
    // A lasting sign-in when it gives one; else the access token it gave, kept sealed until it lapses.
    ...(tokens.refresh_token ? { refresh: tokens.refresh_token } : { access: tokens.access_token, ...(tokens.expires_in ? { expires: now + tokens.expires_in * 1000 } : {}) }),
  };
}
