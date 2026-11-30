import { createPublicKey, createVerify, type KeyObject } from "node:crypto";
import { SSO_JWT_SKEW_SEC } from "@invincible/core";
import { plainly } from "@invincible/models";

/*
 * Hardened RS256 JWKS cache & JWT verifier built solely on node:crypto.
 *
 * Security invariants:
 * - Accepts ONLY `alg: "RS256"` (rejects `alg: "none"`, `HS256`, key confusion, etc.).
 * - Rejects unknown critical headers (`crit`), malformed base64url, and RSA keys < 2048 bits.
 * - JWKS URL is always supplied by trusted server policy, NEVER derived from JWT `iss`, `jku`, or `x5u`.
 * - Fetch enforces `redirect: "error"`, 5 s timeout, and strict 64 KB response body cap.
 * - Cache TTL respects `Cache-Control: max-age` clamped to [5 min, 6 h] (default 1 h).
 * - Forced refresh on unknown `kid` is rate-limited to at most once per 60 s per provider.
 */

export const JWKS_MIN_TTL_MS = 5 * 60_000;
export const JWKS_DEFAULT_TTL_MS = 60 * 60_000;
export const JWKS_MAX_TTL_MS = 6 * 60 * 60_000;
export const JWKS_FORCE_REFRESH_COOLDOWN_MS = 60_000;
export const JWKS_TIMEOUT_MS = 5_000;
export const JWKS_MAX_BODY_BYTES = 64 * 1024;
export const JWT_MAX_BYTES = 16 * 1024;
export const MIN_RSA_MODULUS_BITS = 2048;

const B64URL_PART = /^[A-Za-z0-9_-]+$/;

export class JwtVerifyError extends Error {
  constructor(
    readonly code:
      | "malformed"
      | "unsupported_alg"
      | "unknown_kid"
      | "bad_signature"
      | "expired"
      | "not_yet_valid"
      | "bad_iat"
      | "too_old"
      | "jwks_unavailable",
    message: string,
  ) {
    super(message);
  }
}

interface CachedJwks {
  url: string;
  keys: Map<string, KeyObject>;
  expiresAt: number;
  lastForcedAt: number;
}

export interface JwksCacheOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

/** Whether a request's body says it is encoded (gzip, br, anything but identity). Bun.serve decodes none (measured, 1.4.2): refused, so it stays so. */
export function encoded(headers: Headers): boolean {
  const said = headers.get("content-encoding")?.trim().toLowerCase();
  return Boolean(said) && said !== "identity";
}

/** Read a fetch Response body up to `maxBytes` strictly, rejecting larger bodies without buffering them. */
export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const parsed = Number(lenHeader);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} byte limit`);
    }
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function parseMaxAgeMs(cacheControl: string | null): number {
  if (!cacheControl) return JWKS_DEFAULT_TTL_MS;
  const match = cacheControl.match(/(?:^|,|\s)max-age=(\d+)/i);
  if (!match) return JWKS_DEFAULT_TTL_MS;
  const ms = Number(match[1]) * 1000;
  if (!Number.isFinite(ms)) return JWKS_DEFAULT_TTL_MS;
  return Math.max(JWKS_MIN_TTL_MS, Math.min(JWKS_MAX_TTL_MS, ms));
}

function rsaModulusBits(nB64u: string): number {
  if (!B64URL_PART.test(nB64u)) return 0;
  const bytes = Buffer.from(nB64u, "base64url");
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start++;
  if (start >= bytes.length) return 0;
  const first = bytes[start]!;
  return (bytes.length - start - 1) * 8 + (32 - Math.clz32(first));
}

function validRsaExponent(eB64u: string): boolean {
  if (!B64URL_PART.test(eB64u)) return false;
  const bytes = Buffer.from(eB64u, "base64url");
  if (bytes.length === 0 || bytes.length > 8) return false;
  // Must be odd and >= 3
  if ((bytes[bytes.length - 1]! & 1) === 0) return false;
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  return value >= 3n;
}

function importRsaVerificationKey(raw: unknown): { kid: string; key: KeyObject } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const jwk = raw as Record<string, unknown>;
  if (jwk.kty !== "RSA") return null;
  if (typeof jwk.kid !== "string" || jwk.kid.length === 0 || jwk.kid.length > 128) return null;
  if (jwk.use !== undefined && jwk.use !== "sig") return null;
  if (jwk.alg !== undefined && jwk.alg !== "RS256") return null;
  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes("verify")) return null;
  }
  if (typeof jwk.n !== "string" || typeof jwk.e !== "string") return null;
  if (rsaModulusBits(jwk.n) < MIN_RSA_MODULUS_BITS) return null;
  if (!validRsaExponent(jwk.e)) return null;
  try {
    const key = createPublicKey({
      key: { kty: "RSA", n: jwk.n, e: jwk.e },
      format: "jwk",
    });
    if (key.asymmetricKeyType !== "rsa") return null;
    if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_MODULUS_BITS) return null;
    return { kid: jwk.kid, key };
  } catch {
    return null;
  }
}

export interface VerifyRs256Options {
  providerKey: string;
  jwksUrl: string;
  /** Optional max age of `iat` claim in seconds (e.g. 600 for Google OIDC ID tokens). */
  maxIatAgeSec?: number;
  /** Require `iat` claim to be present. */
  requireIat?: boolean;
}

export interface VerifiedJwt {
  header: { alg: "RS256"; kid: string };
  claims: Record<string, unknown>;
}

export class JwksCache {
  private readonly cache = new Map<string, CachedJwks>();
  private readonly inflight = new Map<string, Promise<CachedJwks>>();
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;

  constructor(opts: JwksCacheOptions = {}) {
    this.doFetch = plainly(opts.fetch ?? fetch);
    this.now = opts.now ?? Date.now;
  }

  /** Clear cached keys for one provider (e.g. when Cloudflare teamDomain changes) or all providers. */
  clear(providerKey?: string): void {
    if (providerKey) {
      this.cache.delete(providerKey);
      this.inflight.delete(providerKey);
    } else {
      this.cache.clear();
      this.inflight.clear();
    }
  }

  private async fetchKeys(providerKey: string, jwksUrl: string, forced: boolean): Promise<CachedJwks> {
    const existingInflight = this.inflight.get(providerKey);
    if (existingInflight) return existingInflight;

    const prev = this.cache.get(providerKey);
    const startedAt = this.now();
    const run = (async (): Promise<CachedJwks> => {
      let response: Response;
      try {
        response = await this.doFetch(jwksUrl, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
        });
      } catch {
        throw new JwtVerifyError("jwks_unavailable", "failed to fetch JWKS");
      }
      if (!response.ok) {
        throw new JwtVerifyError("jwks_unavailable", `JWKS endpoint returned ${response.status}`);
      }
      let text: string;
      try {
        text = await readBoundedText(response, JWKS_MAX_BODY_BYTES);
      } catch {
        throw new JwtVerifyError("jwks_unavailable", "JWKS response too large or unreadable");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new JwtVerifyError("jwks_unavailable", "JWKS response was not valid JSON");
      }
      const rawKeys = (parsed as { keys?: unknown } | null)?.keys;
      if (!Array.isArray(rawKeys)) {
        throw new JwtVerifyError("jwks_unavailable", "JWKS response missing keys array");
      }
      const keys = new Map<string, KeyObject>();
      for (const item of rawKeys) {
        const imported = importRsaVerificationKey(item);
        if (imported) keys.set(imported.kid, imported.key);
      }
      const ttlMs = parseMaxAgeMs(response.headers.get("cache-control"));
      const entry: CachedJwks = {
        url: jwksUrl,
        keys,
        expiresAt: this.now() + ttlMs,
        lastForcedAt: forced ? startedAt : (prev?.lastForcedAt ?? 0),
      };
      this.cache.set(providerKey, entry);
      return entry;
    })();

    this.inflight.set(providerKey, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(providerKey);
    }
  }

  private async resolveKey(providerKey: string, jwksUrl: string, kid: string): Promise<KeyObject | null> {
    const now = this.now();
    let entry = this.cache.get(providerKey);
    if (!entry || entry.url !== jwksUrl || now >= entry.expiresAt) {
      entry = await this.fetchKeys(providerKey, jwksUrl, false);
    }
    const hit = entry.keys.get(kid);
    if (hit) return hit;

    // Unknown kid: allow forced refresh at most once per 60 s per provider to prevent kid-fuzzing DoS.
    if (now - entry.lastForcedAt < JWKS_FORCE_REFRESH_COOLDOWN_MS) {
      return null;
    }
    const refreshed = await this.fetchKeys(providerKey, jwksUrl, true);
    return refreshed.keys.get(kid) ?? null;
  }

  async verifyRs256Jwt(token: string, opts: VerifyRs256Options): Promise<VerifiedJwt> {
    if (typeof token !== "string" || token.length === 0 || token.length > JWT_MAX_BYTES) {
      throw new JwtVerifyError("malformed", "JWT missing or too large");
    }
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new JwtVerifyError("malformed", "JWT must have 3 dot-separated segments");
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    if (!B64URL_PART.test(headerB64) || !B64URL_PART.test(payloadB64) || !B64URL_PART.test(sigB64)) {
      throw new JwtVerifyError("malformed", "JWT contains non-base64url characters");
    }

    let headerRaw: unknown;
    let payloadRaw: unknown;
    try {
      headerRaw = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
      payloadRaw = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      throw new JwtVerifyError("malformed", "JWT header or payload is not valid JSON");
    }
    if (!headerRaw || typeof headerRaw !== "object" || Array.isArray(headerRaw)) {
      throw new JwtVerifyError("malformed", "JWT header must be a JSON object");
    }
    if (!payloadRaw || typeof payloadRaw !== "object" || Array.isArray(payloadRaw)) {
      throw new JwtVerifyError("malformed", "JWT payload must be a JSON object");
    }

    const header = headerRaw as Record<string, unknown>;
    if (header.alg !== "RS256") {
      throw new JwtVerifyError("unsupported_alg", "only RS256 JWTs are accepted");
    }
    if (header.crit !== undefined) {
      throw new JwtVerifyError("malformed", "critical JWT header extensions are not supported");
    }
    if (typeof header.kid !== "string" || header.kid.length === 0 || header.kid.length > 128) {
      throw new JwtVerifyError("malformed", "JWT header must carry a valid kid");
    }

    const sigBytes = Buffer.from(sigB64, "base64url");
    if (sigBytes.length === 0 || sigBytes.toString("base64url") !== sigB64) {
      throw new JwtVerifyError("malformed", "non-canonical JWT signature encoding");
    }

    const publicKey = await this.resolveKey(opts.providerKey, opts.jwksUrl, header.kid);
    if (!publicKey) {
      throw new JwtVerifyError("unknown_kid", "signing key not found in JWKS");
    }

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    if (!verifier.verify(publicKey, sigBytes)) {
      throw new JwtVerifyError("bad_signature", "JWT RS256 signature verification failed");
    }

    const claims = payloadRaw as Record<string, unknown>;
    const nowSec = Math.floor(this.now() / 1000);
    const skew = SSO_JWT_SKEW_SEC;

    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      throw new JwtVerifyError("expired", "JWT missing numeric exp claim");
    }
    if (nowSec > claims.exp + skew) {
      throw new JwtVerifyError("expired", "JWT has expired");
    }

    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
        throw new JwtVerifyError("not_yet_valid", "JWT has invalid nbf claim");
      }
      if (nowSec + skew < claims.nbf) {
        throw new JwtVerifyError("not_yet_valid", "JWT is not valid yet");
      }
    }

    if (claims.iat !== undefined) {
      if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
        throw new JwtVerifyError("bad_iat", "JWT has invalid iat claim");
      }
      if (claims.iat > nowSec + skew) {
        throw new JwtVerifyError("bad_iat", "JWT issued in the future");
      }
      if (opts.maxIatAgeSec !== undefined && nowSec - claims.iat > opts.maxIatAgeSec + skew) {
        throw new JwtVerifyError("too_old", "JWT is too old");
      }
    } else if (opts.requireIat || opts.maxIatAgeSec !== undefined) {
      throw new JwtVerifyError("bad_iat", "JWT missing iat claim");
    }

    return {
      header: { alg: "RS256", kid: header.kid },
      claims,
    };
  }
}
