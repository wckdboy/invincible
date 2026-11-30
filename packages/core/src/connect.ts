import { z } from "zod";
import { b64u, fromB64u, fromUtf8, utf8 } from "./bytes.ts";
import { canonical, type Json } from "./canonical.ts";
import { sha256B64u, verifyP256 } from "./crypto.ts";
import { domain, isClientId } from "./identity.ts";
import { decodeInvite, DeviceName } from "./pairing.ts";
import { NODE_CHALLENGE } from "./request-auth.ts";
import { CLIENT_DEFAULT_SCOPES, Scope } from "./scopes.ts";

/*
 * Easy Connect: SSO enrollment & unified link/QR contracts.
 *
 * SSO is an enrollment gateway, never a session system: every client generates a hardware-backed /
 * non-extractable ECDSA P-256 device keypair before connecting, binds every SSO transaction end-to-end
 * with proof-of-possession signatures (`invincible-sso-start/v1` and `invincible-sso-finish/v1`) and
 * strict Ed25519 NodeProof pinning, and enrolls exclusively as `kind: "client"` (never `gateway:mint`).
 */

export const SSO_PROVIDERS = ["google", "cloudflare", "github"] as const;
export const SsoProvider = z.enum(SSO_PROVIDERS);
export type SsoProvider = z.infer<typeof SsoProvider>;

export const SSO_TX_TTL_MS = 5 * 60_000; // 5 min overall transaction TTL
export const SSO_TICKET_TTL_MS = 90_000; // 90 s completion window after IdP callback
export const SSO_JWT_SKEW_SEC = 60; // +/- 60 s JWT exp/nbf/iat tolerance
/** A Cloudflare Access token is taken only within five minutes of its `iat` (and once): set the Access application's session short. */
export const CLOUDFLARE_MAX_IAT_AGE_SEC = 300;
/**
 * What a Cloudflare sign-in refused for its token's age says, in words its owner can act on. An Access application keeps
 * one token for its whole session (24 hours by default), its `iat` at the first visit; an application whose Session
 * Duration is "No duration, expires immediately" has the edge mint a fresh one on every request (docs/SECURITY.md).
 */
export const CLOUDFLARE_REUSED_TOKEN =
  "Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'";
/**
 * Why the node refuses a web sign-in whose page isn't at its own public address (a relay passing the node's own web app
 * on, or another name for the node): its return lands at the node's address, where the page there would show a code a
 * page at the other address could take and finish through itself (docs/SECURITY.md, "a relay").
 */
export const SSO_WEB_ELSEWHERE = "this page isn't at your node's own address, so it can't sign in here: open Invincible at your node's own address";
export const SSO_MAX_PENDING = 64; // max simultaneous in-memory pending flows (past it the oldest makes room)
export const SSO_MAX_PENDING_PER_SOURCE = 4; // one source's pending flows (past it its own oldest makes room)
export const SSO_START_DOMAIN = "invincible-sso-start/v1";
export const SSO_FINISH_DOMAIN = "invincible-sso-finish/v1";

/**
 * Loopback hostnames where plain http:// is allowed for local testing. Not an emulator's alias for its host (Android's
 * 10.0.2.2): off an emulator that is a routable address on any 10/8 network, so only an emulator build's own code may
 * allow it, never this shared parser or PublicOrigin.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const ClientDeviceId = z
  .string()
  .refine((id) => {
    if (!isClientId(id)) return false;
    try {
      const pub = fromB64u(id.slice(2));
      return pub.length === 65 && b64u(pub) === id.slice(2);
    } catch {
      return false;
    }
  }, "must be a P-256 client device id (c_…)");

export const B64u32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url (SHA-256 / 32B secret)
export const TxId = z.string().regex(/^[A-Za-z0-9_-]{32}$/); // 24 bytes base64url
export const P256Sig = z.string().regex(/^[A-Za-z0-9_-]{86}$/); // 64-byte raw r||s base64url
export const NodeChallenge = z.string().regex(NODE_CHALLENGE);
export const ReturnTarget = z.enum(["web", "native", "cli-loopback", "code"]);
export type ReturnTarget = z.infer<typeof ReturnTarget>;

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .regex(/^[^\s@]{1,64}@[^\s@]{1,189}$/, "must be an email address");

/** Strict origin check without path/query/hash/userinfo/backslash parser differentials. */
function parseStrictOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (/[\p{Cc}\s\\@?#]/u.test(trimmed)) return null;
  const match = trimmed.match(/^(https?):\/\/([^/?#\\]+)\/?$/i);
  if (!match) return null;
  try {
    const u = new URL(trimmed);
    if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
    if (!u.hostname) return null;
    const loopback = LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Strict HTTPS origin (plain http allowed only for loopback, for local testing). */
export const PublicOrigin = z
  .string()
  .trim()
  .max(256)
  .refine((raw) => parseStrictOrigin(raw) !== null, "must be an https:// origin (no path, query, fragment or credentials)")
  .transform((raw) => parseStrictOrigin(raw)!);

/** Client scopes permitted for SSO enrollment: never includes gateway:mint. */
export type SsoScope = Exclude<Scope, "gateway:mint">;
export const SsoScope = Scope.refine((s): s is SsoScope => s !== "gateway:mint", "SSO cannot grant gateway:mint");
/** What a device signed in by SSO may do once you approve it: every client scope but gateway:mint (its policy may name fewer). */
export const SSO_DEFAULT_SCOPES: readonly SsoScope[] = CLIENT_DEFAULT_SCOPES.filter((s): s is SsoScope => s !== "gateway:mint");

/**
 * The scopes a sign-in never grants by itself: running the fleet (devices, approvals, notices), the vault's keys, and how
 * your agent thinks and acts on its own. A device signed in by SSO gets the rest of its policy's scopes at once; these
 * wait for your approval from a device that already holds fleet:admin, as a paired device's whole set does (pairing's
 * Needs-you path: GET /api/pairings, POST /api/pairings/approve). gateway:mint is never granted by SSO at all.
 */
export const SSO_APPROVAL_SCOPES: readonly Scope[] = ["fleet:admin", "vault:write", "brain:write"];
/** How long a device signed in by SSO waits for that approval (then it keeps what it was granted at once). */
export const SSO_APPROVAL_TTL_MS = 24 * 60 * 60_000;

/** A policy's scopes split: what a sign-in grants at once, and what waits for your approval. */
export function ssoScopesSplit(configured: readonly Scope[]): { now: Scope[]; awaiting: Scope[] } {
  const usable = configured.filter((s) => s !== "gateway:mint");
  return { now: usable.filter((s) => !SSO_APPROVAL_SCOPES.includes(s)), awaiting: usable.filter((s) => SSO_APPROVAL_SCOPES.includes(s)) };
}

/** The alert raised when a device enrolls by SSO; the device it is about may never dismiss it. */
export const ssoEnrolledNoticeKey = (device: string): string => `sso-enrolled:${device}`;
export const SsoScopes = z
  .array(SsoScope)
  .min(1)
  .max(16)
  .refine((list) => new Set(list).size === list.length, "each scope once")
  .default(() => [...SSO_DEFAULT_SCOPES]);

// ---- Unauthenticated handshake schemas ------------------------------------

const SsoStartBase = z.strictObject({
  provider: SsoProvider,
  device: ClientDeviceId,
  name: DeviceName,
  returnTo: ReturnTarget,
  loopbackPort: z.number().int().min(1024).max(65535).optional(),
  clientCommitment: B64u32, // sha256B64u(clientVerifier)
  challenge: NodeChallenge,
  ts: z.number().int().nonnegative(),
});

const loopbackPortRule = (v: { returnTo: ReturnTarget; loopbackPort?: number }): boolean =>
  (v.returnTo === "cli-loopback") === (v.loopbackPort !== undefined);

export const SsoStartFields = SsoStartBase.refine(loopbackPortRule, {
  message: "loopbackPort is required iff returnTo is cli-loopback",
});
export type SsoStartFields = z.infer<typeof SsoStartFields>;

export const SsoStartInput = SsoStartBase.extend({ sig: P256Sig }).refine(loopbackPortRule, {
  message: "loopbackPort is required iff returnTo is cli-loopback",
});
export type SsoStartInput = z.infer<typeof SsoStartInput>;

export const SsoFinishInput = z.strictObject({
  tx: TxId,
  ticket: B64u32,
  device: ClientDeviceId,
  clientVerifier: B64u32,
  challenge: NodeChallenge,
  ts: z.number().int().nonnegative(),
  sig: P256Sig,
});
export type SsoFinishInput = z.infer<typeof SsoFinishInput>;

export const CloudflareVerifyInput = z.strictObject({ tx: TxId });
export type CloudflareVerifyInput = z.infer<typeof CloudflareVerifyInput>;

export const SsoCallbackErrorCode = z.enum([
  "access_denied",
  "expired",
  "provider_error",
  "not_configured",
  "invalid_state",
]);
export type SsoCallbackErrorCode = z.infer<typeof SsoCallbackErrorCode>;

// ---- Pure signing & verification helpers ----------------------------------

export const ssoStartSigningInput = (fields: SsoStartFields): Uint8Array<ArrayBuffer> => {
  const clean: Record<string, Json> = {
    provider: fields.provider,
    device: fields.device,
    name: fields.name,
    returnTo: fields.returnTo,
    ...(fields.loopbackPort !== undefined ? { loopbackPort: fields.loopbackPort } : {}),
    clientCommitment: fields.clientCommitment,
    challenge: fields.challenge,
    ts: fields.ts,
  };
  return domain(SSO_START_DOMAIN, canonical(clean));
};

export interface SsoFinishSigningArgs {
  tx: string;
  ticketHash: string; // sha256B64u(ticket)
  device: string;
  node: string; // pinned n_… from start
  challenge: string;
  ts: number;
}

export const ssoFinishSigningInput = (args: SsoFinishSigningArgs): Uint8Array<ArrayBuffer> =>
  domain(
    SSO_FINISH_DOMAIN,
    canonical({
      tx: args.tx,
      ticketHash: args.ticketHash,
      device: args.device,
      node: args.node,
      challenge: args.challenge,
      ts: args.ts,
    }),
  );

function verifyClientP256(device: string, sig: string, message: Uint8Array<ArrayBuffer>): boolean {
  if (!isClientId(device) || !P256Sig.safeParse(sig).success) return false;
  try {
    const pub = fromB64u(device.slice(2));
    const sigBytes = fromB64u(sig);
    if (pub.length !== 65 || b64u(pub) !== device.slice(2)) return false;
    if (sigBytes.length !== 64 || b64u(sigBytes) !== sig) return false;
    return verifyP256(sigBytes, message, pub);
  } catch {
    return false;
  }
}

export function verifySsoStartSignature(input: SsoStartInput): boolean {
  const { sig, ...fields } = input;
  return verifyClientP256(input.device, sig, ssoStartSigningInput(fields));
}

export function verifySsoFinishSignature(input: SsoFinishInput, node: string): boolean {
  const ticketHash = sha256B64u(input.ticket);
  return verifyClientP256(
    input.device,
    input.sig,
    ssoFinishSigningInput({
      tx: input.tx,
      ticketHash,
      device: input.device,
      node,
      challenge: input.challenge,
      ts: input.ts,
    }),
  );
}

// ---- Owner configuration schemas & Vault policy digest --------------------

export const GoogleAllowEntry = z.strictObject({
  email: Email,
  /** Optional immutable Google OIDC `sub` claim (digits); pins against Workspace email reassignment. */
  sub: z.string().regex(/^[0-9]{1,64}$/).optional(),
});
export type GoogleAllowEntry = z.infer<typeof GoogleAllowEntry>;

export const CloudflareTeamDomain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Cloudflare team slug only (without .cloudflareaccess.com)");

export const CloudflareAudTag = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{32,128}$/, "Cloudflare Access Application Audience (AUD) tag");

export const GithubUsername = z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/);

export const GithubAllowEntry = z.strictObject({
  /** Immutable numeric GitHub user ID; ONLY this is checked at login time. */
  id: z.number().int().positive().safe(),
  /** Cosmetic label captured at setup time (never trusted for authorization). */
  label: GithubUsername.optional(),
});
export type GithubAllowEntry = z.infer<typeof GithubAllowEntry>;

export const SsoSetInput = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("google"),
    enabled: z.boolean().default(true),
    clientId: z.string().trim().min(10).max(256).regex(/^\S+$/),
    /** Omit on update to keep existing sealed secret; required on initial setup. */
    clientSecret: z.string().min(8).max(256).regex(/^\S+$/).optional(),
    allowed: z
      .array(GoogleAllowEntry)
      .min(1)
      .max(16)
      .refine((list) => new Set(list.map((e) => e.email)).size === list.length, "each email once"),
    scopes: SsoScopes.optional(),
  }),
  z
    .strictObject({
      provider: z.literal("cloudflare"),
      enabled: z.boolean().default(true),
      teamDomain: CloudflareTeamDomain,
      /**
       * 1..8 AUD tags: one per node's own Access application (its hostname, the path /connect/sso/cloudflare/*). Never
       * a wildcard application's: its token is good on every host it covers, so one sign-in anywhere is one here.
       */
      aud: z
        .array(CloudflareAudTag)
        .min(1)
        .max(8)
        .refine((list) => new Set(list).size === list.length, "each AUD tag once"),
      allowedEmails: z
        .array(Email)
        .min(1)
        .max(16)
        .refine((list) => new Set(list).size === list.length, "each email once"),
      scopes: SsoScopes.optional(),
      /**
       * This node's own Access application (one of `aud`): Cloudflare sign-in is taken on this node, for it alone. Null
       * turns it off on this node; omitted leaves this node as it was. Node-local: never in the policy or its digest,
       * so a policy that reaches another node from the fleet turns nothing on there.
       */
      thisNode: CloudflareAudTag.nullable().optional(),
    })
    .refine((v) => v.thisNode == null || v.aud.includes(v.thisNode), { message: "thisNode must be one of aud", path: ["thisNode"] }),
  z.strictObject({
    provider: z.literal("github"),
    enabled: z.boolean().default(true),
    clientId: z.string().trim().min(10).max(256).regex(/^\S+$/),
    clientSecret: z.string().min(8).max(256).regex(/^\S+$/).optional(),
    allowed: z
      .array(GithubAllowEntry)
      .min(1)
      .max(16)
      .refine((list) => new Set(list.map((e) => e.id)).size === list.length, "each GitHub user ID once"),
    scopes: SsoScopes.optional(),
  }),
]);
export type SsoSetInput = z.infer<typeof SsoSetInput>;

/** Reserved vault secret name for an SSO provider. */
export const SSO_SECRET_NAME = /^connect:sso:(google|cloudflare|github)$/;
export const ssoSecretName = (provider: SsoProvider): `connect:sso:${SsoProvider}` => `connect:sso:${provider}`;

/** Origin pin for the vault entry (`SecretMeta.origin`). */
export function ssoSecretOrigin(policy: SsoVaultPolicy): string {
  switch (policy.provider) {
    case "google":
      return "https://oauth2.googleapis.com";
    case "github":
      return "https://github.com";
    case "cloudflare":
      return `https://${policy.teamDomain}.cloudflareaccess.com`;
  }
}

export const SsoVaultPolicy = z.discriminatedUnion("provider", [
  z.strictObject({
    v: z.literal(1),
    provider: z.literal("google"),
    clientId: z.string().min(10).max(256).regex(/^\S+$/),
    allowed: z.array(GoogleAllowEntry).min(1).max(16),
  }),
  z.strictObject({
    v: z.literal(1),
    provider: z.literal("cloudflare"),
    teamDomain: CloudflareTeamDomain,
    aud: z.array(CloudflareAudTag).min(1).max(8),
    allowedEmails: z.array(Email).min(1).max(16),
  }),
  z.strictObject({
    v: z.literal(1),
    provider: z.literal("github"),
    clientId: z.string().min(10).max(256).regex(/^\S+$/),
    allowed: z.array(GithubAllowEntry).min(1).max(16),
  }),
]);
export type SsoVaultPolicy = z.infer<typeof SsoVaultPolicy>;

export interface SsoVaultRecord {
  policy: SsoVaultPolicy;
  clientSecret?: string;
}

/** Build the normalized policy object committed to by `sso.set.policyDigest`. */
export function ssoPolicyFromInput(input: SsoSetInput): SsoVaultPolicy {
  switch (input.provider) {
    case "google":
      return {
        v: 1,
        provider: "google",
        clientId: input.clientId,
        allowed: input.allowed.map((e) => (e.sub !== undefined ? { email: e.email, sub: e.sub } : { email: e.email })),
      };
    case "cloudflare":
      return {
        v: 1,
        provider: "cloudflare",
        teamDomain: input.teamDomain,
        aud: [...input.aud],
        allowedEmails: [...input.allowedEmails],
      };
    case "github":
      return {
        v: 1,
        provider: "github",
        clientId: input.clientId,
        allowed: input.allowed.map((e) => (e.label !== undefined ? { id: e.id, label: e.label } : { id: e.id })),
      };
  }
}

/** SHA-256 base64url of canonical(policy), excluding any clientSecret. */
export const ssoPolicyDigest = (policy: SsoVaultPolicy): string => sha256B64u(canonical(policy as Json));

/**
 * Serialize for the vault: trailing `v: 1` ensures the vault's 4-char plaintext `hint`
 * (`…value.slice(-4)`) never leaks any character of `clientSecret`, emails, or domains.
 */
export function serializeSsoVaultRecord(record: SsoVaultRecord): string {
  return JSON.stringify({
    policy: record.policy,
    ...(record.clientSecret !== undefined ? { clientSecret: record.clientSecret } : {}),
    v: 1,
  });
}

const SsoVaultRecordSchema = z.strictObject({
  policy: SsoVaultPolicy,
  clientSecret: z.string().min(8).max(256).regex(/^\S+$/).optional(),
  v: z.literal(1),
});

export function parseSsoVaultRecord(text: string): SsoVaultRecord | null {
  try {
    const parsed = SsoVaultRecordSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    const { policy, clientSecret } = parsed.data;
    return clientSecret !== undefined ? { policy, clientSecret } : { policy };
  } catch {
    return null;
  }
}

// ---- Unified Link / QR parser (shared via core-vectors.json) --------------

export type ParsedConnectLink =
  | { kind: "invite"; invite: string; origin: string | null }
  | { kind: "connect"; origin: string; provider?: SsoProvider }
  /**
   * The node's answer to an app's or inv's sign-in. `origin` is the node's own public address, which its page wrote and
   * your browser had from the node itself: an app or inv takes the answer only where it is the address they asked
   * (`sameOrigin`), and refuses one without it (docs/SECURITY.md, "a relay").
   */
  | { kind: "sso-callback"; tx: string; ticket?: string; error?: SsoCallbackErrorCode; origin?: string };

const BARE_INVITE = /^gi1\.[A-Za-z0-9_-]+$/;

function parseBareInvite(token: string, origin: string | null): ParsedConnectLink | null {
  if (!BARE_INVITE.test(token)) return null;
  try {
    decodeInvite(token);
  } catch {
    return null;
  }
  return { kind: "invite", invite: token, origin };
}

function singleParam(params: URLSearchParams | null, key: string): string | null | undefined {
  if (!params) return null;
  const all = params.getAll(key);
  if (all.length === 0) return null;
  if (all.length > 1) return undefined; // duplicate parameter rejected
  return all[0]!;
}

function parseHttpConnectLink(raw: string): ParsedConnectLink | null {
  const match = raw.match(/^(https?):\/\/([^/?#\\]+)(\/?)(?:(\?[^#]*))?(?:(#.*))?$/i);
  if (!match) return null;
  const [, scheme, authority, , queryPart, hashPart] = match;
  const origin = parseStrictOrigin(`${scheme}://${authority}`);
  if (!origin) return null;

  const query = queryPart ? new URLSearchParams(queryPart.slice(1)) : null;
  const hashRaw = hashPart ? hashPart.slice(1) : null;

  // Fragment or query carrying `pair=gi1.<...>`
  if (hashRaw !== null) {
    if (hashRaw === "connect") {
      if (query && [...query.keys()].length > 0) return null;
      return { kind: "connect", origin };
    }
    const hashParams = new URLSearchParams(hashRaw);
    const pairFromHash = singleParam(hashParams, "pair");
    if (pairFromHash === undefined) return null;
    if (pairFromHash !== null) {
      if (query && [...query.keys()].length > 0) return null;
      return parseBareInvite(pairFromHash, origin);
    }
    if (hashRaw.startsWith("connect&")) {
      if (query && [...query.keys()].length > 0) return null;
      const providerRaw = singleParam(hashParams, "provider");
      if (providerRaw === undefined) return null;
      if (providerRaw !== null) {
        const prov = SsoProvider.safeParse(providerRaw);
        if (!prov.success) return null;
        return { kind: "connect", origin, provider: prov.data };
      }
    }
    return null;
  }

  if (query !== null) {
    const keys = [...query.keys()];
    if (keys.length === 1 && keys[0] === "pair") {
      const pairFromQuery = singleParam(query, "pair");
      return pairFromQuery ? parseBareInvite(pairFromQuery, origin) : null;
    }
    return null;
  }

  return { kind: "connect", origin };
}

/**
 * Pure, deterministic parser for Invincible invite links, Quick Connect links, and native SSO callbacks.
 * Rejects non-loopback HTTP, userinfo (`user:pass@`), non-root paths, open redirects, and unknown schemes.
 */
export function parseConnectLink(raw: string): ParsedConnectLink | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\p{Cc}]/u.test(trimmed)) return null;

  // 1. Bare invite token (`gi1.…`)
  if (trimmed.startsWith("gi1.")) return parseBareInvite(trimmed, null);

  // 2. Custom `invincible:` scheme
  if (/^invincible:/i.test(trimmed)) {
    const rest = trimmed.slice("invincible:".length);

    // 2a. Legacy carried invite URL: `invincible:https://<origin>/#pair=gi1.…`
    if (/^https?:\/\//i.test(rest)) {
      const parsed = parseHttpConnectLink(rest);
      return parsed?.kind === "invite" ? parsed : null;
    }

    // 2b. Legacy bare invite: `invincible:gi1.…`
    if (rest.startsWith("gi1.")) return parseBareInvite(rest, null);

    // 2c. Standard `invincible://<host>[/][?query][#fragment]`
    if (!rest.startsWith("//")) return null;
    const match = rest.slice(2).match(/^([^/?#\\]+)(\/?)(?:(\?[^#]*))?(?:(#.*))?$/);
    if (!match) return null;
    const [, authority, , queryPart, hashPart] = match;
    if (!authority || authority.includes("@") || authority.includes(":")) return null;
    const host = authority.toLowerCase();
    const query = queryPart ? new URLSearchParams(queryPart.slice(1)) : null;
    const frag = hashPart ? new URLSearchParams(hashPart.slice(1)) : null;

    if (host === "sso-callback") {
      const params = query && [...query.keys()].length > 0 ? query : frag;
      if (!params) return null;
      const tx = singleParam(params, "tx");
      const ticket = singleParam(params, "ticket");
      const error = singleParam(params, "error");
      const originRaw = singleParam(params, "origin");
      if (!tx || ticket === undefined || error === undefined || originRaw === undefined || !TxId.safeParse(tx).success) return null;
      if ((ticket !== null) === (error !== null)) return null;
      // The node's own address, written as an origin is; one that isn't an origin refuses the whole answer.
      let at: { origin?: string } = {};
      if (originRaw !== null) {
        const origin = PublicOrigin.safeParse(originRaw);
        if (!origin.success) return null;
        at = { origin: origin.data };
      }
      if (ticket !== null) {
        if (!B64u32.safeParse(ticket).success) return null;
        return { kind: "sso-callback", tx, ticket, ...at };
      }
      const errParsed = SsoCallbackErrorCode.safeParse(error);
      if (!errParsed.success) return null;
      return { kind: "sso-callback", tx, error: errParsed.data, ...at };
    }

    if (host === "connect") {
      const params = query && [...query.keys()].length > 0 ? query : frag;
      if (!params) return null;
      const originRaw = singleParam(params, "origin");
      if (!originRaw) return null;
      const origin = parseStrictOrigin(originRaw);
      if (!origin) return null;
      const providerRaw = singleParam(params, "provider");
      if (providerRaw === undefined) return null;
      if (providerRaw !== null) {
        const prov = SsoProvider.safeParse(providerRaw);
        if (!prov.success) return null;
        return { kind: "connect", origin, provider: prov.data };
      }
      return { kind: "connect", origin };
    }

    if (host === "pair") {
      const qInvite = singleParam(query, "invite");
      const qPair = singleParam(query, "pair");
      const fPair = singleParam(frag, "pair");
      const fInvite = singleParam(frag, "invite");
      if (qInvite === undefined || qPair === undefined || fPair === undefined || fInvite === undefined) return null;
      const inviteToken = qInvite ?? qPair ?? fPair ?? fInvite;
      if (!inviteToken) return null;
      const qOrigin = singleParam(query, "origin");
      const fOrigin = singleParam(frag, "origin");
      if (qOrigin === undefined || fOrigin === undefined) return null;
      const originRaw = qOrigin ?? fOrigin;
      let origin: string | null = null;
      if (originRaw !== null) {
        origin = parseStrictOrigin(originRaw);
        if (!origin) return null;
      }
      return parseBareInvite(inviteToken, origin);
    }

    return null;
  }

  // 3. Web origin or invite URL (`https://…` or loopback `http://…`)
  if (/^https?:\/\//i.test(trimmed)) return parseHttpConnectLink(trimmed);

  return null;
}

/**
 * Whether two addresses are one node's: each read as an origin (PublicOrigin: the scheme and host in lower case, a default
 * port left out), its host's final dot aside, which names the same host to DNS. Anything that isn't an origin is no one's.
 * An app or inv takes a sign-in's answer only where the node's own address in it is, so, the address it asked: a relay at
 * another address, forwarding to your node, can't connect a device to your fleet through itself (docs/SECURITY.md).
 */
export function sameOrigin(a: string, b: string): boolean {
  const one = rootless(a);
  return one !== null && one === rootless(b);
}

/** An origin with its host's final dot dropped (`https://keep.example.test.` is `https://keep.example.test`), or null. */
function rootless(raw: string): string | null {
  const origin = parseStrictOrigin(raw);
  if (!origin) return null;
  const u = new URL(origin);
  const host = u.hostname.endsWith(".") ? u.hostname.slice(0, -1) : u.hostname;
  return `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}`;
}

// ---- A sign-in's page, checked before anyone signs in ---------------------------------------------------------------

/** Where Google's and GitHub's own sign-in pages are. */
export const SSO_SIGN_IN_ORIGINS: Readonly<Record<"google" | "github", string>> = {
  google: "https://accounts.google.com",
  github: "https://github.com",
};

/** Why a start's sign-in page isn't where the address asked would put it. */
export type SignInPageProblem = "not-the-providers" | "returns-elsewhere" | "page-elsewhere";

/**
 * Whether the sign-in page a node's start names is where the address asked (`asked`) would put it, checked by an app or
 * inv right after the start, before you sign in anywhere: Google's and GitHub's on the provider's own host (`at`: a
 * test's stand-ins), its redirect_uri on the address asked; Cloudflare's at the address asked. A relay passing a node's
 * answers on, or another name for the node, is caught here, before a provider's sign-in, and can't pick the page you
 * sign in on. It adds to the check of the answer's own address (`sameOrigin`), never replaces it (docs/SECURITY.md).
 */
export function signInPageProblem(
  provider: SsoProvider,
  authorizeUrl: string,
  asked: string,
  at: Readonly<Record<"google" | "github", string>> = SSO_SIGN_IN_ORIGINS,
): SignInPageProblem | null {
  const page = urlOf(authorizeUrl);
  if (provider === "cloudflare") return page && sameOrigin(page.origin, asked) ? null : "page-elsewhere";
  if (!page || !sameOrigin(page.origin, at[provider])) return "not-the-providers";
  const back = page.searchParams.getAll("redirect_uri");
  const returns = back.length === 1 ? urlOf(back[0]!) : null;
  return returns && sameOrigin(returns.origin, asked) ? null : "returns-elsewhere";
}

/** A URL as written, with no userinfo (which can make one host read as another), or null. */
function urlOf(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

// ---- A completion code: a sign-in's ticket, carried where its browser can't return to ------------------------------

/**
 * A completion code is pasted by you (`inv connect --manual`, the web app's other window), so whoever takes it can't tell
 * which address showed it unless it says: a code the node showed for a sign-in a relay started would finish through the
 * relay (docs/SECURITY.md, "a relay"). So it names the address it was shown at, `ic2.<tx>.<ticket>.<address>` (the
 * address as an origin is written, its UTF-8 in base64url), and is taken only where that is the address asked
 * (`sameOrigin`). An older node's `<tx>.<ticket>` names none: it reads as `v: 1`, for its taker to refuse in words.
 */
export const COMPLETION_CODE_PREFIX = "ic2";

export interface CompletionCodeFields {
  tx: string;
  ticket: string;
  /** Where the code was shown: the node's own public address, or the web app's page. */
  origin: string;
}

export type ParsedCompletionCode = ({ v: 2 } & CompletionCodeFields) | { v: 1; tx: string; ticket: string };

const CODE_V2 = /^ic2\.([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{1,344})$/;
const CODE_V1 = /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/;

/** The address a code names: exactly an origin as it is written (one way only), else null. */
function codeOrigin(encoded: string): string | null {
  try {
    const bytes = fromB64u(encoded);
    if (b64u(bytes) !== encoded) return null;
    const text = fromUtf8(bytes);
    return parseStrictOrigin(text) === text ? text : null;
  } catch {
    return null;
  }
}

/** A pasted completion code, read: `v: 2` names where it was shown; `v: 1`, an older node's, names nowhere. */
export const CompletionCode = z
  .string()
  .trim()
  .max(512)
  .transform((raw, ctx): ParsedCompletionCode => {
    const v2 = CODE_V2.exec(raw);
    const origin = v2 ? codeOrigin(v2[3]!) : null;
    if (v2 && origin) return { v: 2, tx: v2[1]!, ticket: v2[2]!, origin };
    const v1 = v2 ? null : CODE_V1.exec(raw);
    if (v1) return { v: 1, tx: v1[1]!, ticket: v1[2]! };
    ctx.addIssue({ code: "custom", message: "not a completion code" });
    return z.NEVER;
  });

export function parseCompletionCode(raw: string): ParsedCompletionCode | null {
  const parsed = CompletionCode.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The code for a sign-in's ticket, shown at `origin` (written as an origin is). Throws on anything that isn't one. */
export function formatCompletionCode(fields: CompletionCodeFields): string {
  const origin = PublicOrigin.parse(fields.origin);
  return `${COMPLETION_CODE_PREFIX}.${TxId.parse(fields.tx)}.${B64u32.parse(fields.ticket)}.${b64u(utf8(origin))}`;
}

/** Build an origin-only Quick Connect deep link (zero secret). */
export function buildConnectUrl(origin: string, provider?: SsoProvider): string {
  const normalized = PublicOrigin.parse(origin);
  return `invincible://connect?origin=${encodeURIComponent(normalized)}${provider ? `&provider=${provider}` : ""}`;
}

/** Canonical Cloudflare Access bypass paths for Topology 1 (Path-Split). */
export const CLOUDFLARE_ACCESS_PATH = "/connect/sso/cloudflare/*";
export const CLOUDFLARE_BYPASS_PATHS = [
  "/api/*",
  "/link/pair/*",
  "/connect/methods",
  "/connect/sso/start",
  "/connect/sso/confirm",
  "/connect/sso/finish",
  "/connect/sso/callback/*",
] as const;

// ---- HTTP response shapes -------------------------------------------------

export interface ConnectMethodsResponse {
  v: 1;
  pair: true;
  google: boolean;
  cloudflare: boolean;
  github: boolean;
  cloudflareHint: boolean;
}

export interface SsoStartResponse {
  tx: string;
  authorizeUrl: string;
  expiresAt: number;
  node: string;
  proof: string;
}

/** What a device signed in by SSO waits for: the scopes, and the code your approving device shows beside them. */
export interface SsoAwaitingApproval {
  scopes: Scope[];
  /** Six digits, "123 456": approve only where the request shows the same. */
  code: string;
  expiresAt: number;
}

export interface SsoFinishResponse {
  enrolled: true;
  device: string;
  name: string;
  /** What it may do now. */
  scopes: Scope[];
  /** What waits for your approval on a device that holds fleet:admin (null: nothing waits). */
  awaiting: SsoAwaitingApproval | null;
  fleet: string;
  fleetName: string | null;
  node: string;
  nodeName: string;
  primaryName: string;
  proof: string;
}

/** Sign-ins this node refused for a provider (counted in its local.db by the hour, never replicated). */
export interface SsoRefusalsView {
  /** How many in the last 24 hours. */
  lastDay: number;
  /** When the last one was (null: none in the 30 days kept). */
  lastAt: number | null;
}

export interface GoogleAllowView {
  email: string;
  sub: string | null;
  /**
   * The Google OIDC `sub` this node keeps for the email (local.db only, never replicated): yours where `sub` is set, else
   * the first one seen here, which then holds: another account signing in with that email is refused.
   */
  observedSub: string | null;
}

export interface GithubAllowView {
  id: number;
  label: string | null;
}

export interface SsoGoogleConfigView {
  provider: "google";
  configured: boolean;
  enabled: boolean;
  healthy: boolean;
  issue: string | null;
  clientId: string | null;
  hasSecret: boolean;
  allowed: GoogleAllowView[];
  scopes: Scope[];
  callbackUrl: string | null;
  refusals: SsoRefusalsView;
}

export interface SsoCloudflareConfigView {
  provider: "cloudflare";
  configured: boolean;
  enabled: boolean;
  healthy: boolean;
  issue: string | null;
  teamDomain: string | null;
  aud: string[];
  allowedEmails: string[];
  scopes: Scope[];
  callbackUrl: string | null;
  refusals: SsoRefusalsView;
  /** The AUD of this node's own Access application, where Cloudflare sign-in is on for this node (null: off here). */
  thisNode: string | null;
  accessPath: string;
  bypassPaths: readonly string[];
}

export interface SsoGithubConfigView {
  provider: "github";
  configured: boolean;
  enabled: boolean;
  healthy: boolean;
  issue: string | null;
  clientId: string | null;
  hasSecret: boolean;
  allowed: GithubAllowView[];
  scopes: Scope[];
  callbackUrl: string | null;
  refusals: SsoRefusalsView;
}

export interface SsoConfigResponse {
  publicOrigin: string | null;
  originSource: "config" | "env" | "tailscale" | null;
  providers: {
    google: SsoGoogleConfigView;
    cloudflare: SsoCloudflareConfigView;
    github: SsoGithubConfigView;
  };
}

export interface ConnectInfoResponse {
  publicOrigin: string | null;
  originSource: "config" | "env" | "tailscale" | null;
  connectUrl: string | null;
  sso: {
    google: boolean;
    cloudflare: boolean;
    github: boolean;
  };
}
