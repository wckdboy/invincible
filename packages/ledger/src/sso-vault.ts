import {
  equalBytes,
  parseSsoVaultRecord,
  type Scope,
  serializeSsoVaultRecord,
  ssoPolicyDigest,
  type SsoProvider,
  ssoSecretName,
  ssoSecretOrigin,
  type SsoVaultPolicy,
  type SsoVaultRecord,
  utf8,
} from "@invincible/core";
import type { LedgerStore } from "./store.ts";
import { type SecretInfo, type Vault, VaultLockedError } from "./vault.ts";

/*
 * Easy Connect SSO vault integration:
 *   - Replicated `sso.set` carries non-sensitive metadata + `policyDigest`.
 *   - Vault `connect:sso:<provider>` holds encrypted JSON `{ policy, clientSecret?, v: 1 }`,
 *     pinned by `SecretMeta.origin` (and ending in `"v":1}` so the vault's 4-char plaintext hint
 *     never leaks any secret, email, or domain character).
 *   - Every read recomputes `ssoPolicyDigest(policy)` and compares in constant time against
 *     `sso.set.policyDigest`, failing closed on any mismatch, missing secret, origin drift, or locked vault.
 */

export type VerifiedSsoConfig =
  | { status: "unconfigured" }
  | { status: "locked"; enabled: boolean; scopes: Scope[]; reason: string }
  | { status: "invalid"; enabled: boolean; scopes: Scope[]; reason: string }
  | {
      status: "ok";
      enabled: boolean;
      scopes: Scope[];
      policyDigest: string;
      policy: SsoVaultPolicy;
      clientSecret?: string;
    };

/** Seal an SSO provider's policy (+ optional clientSecret) in the fleet vault with strict origin pinning. */
export function writeSsoVaultRecord(vault: Vault, record: SsoVaultRecord): SecretInfo {
  const name = ssoSecretName(record.policy.provider);
  const label =
    record.policy.provider === "google"
      ? "Easy Connect · Google"
      : record.policy.provider === "cloudflare"
        ? "Easy Connect · Cloudflare Access"
        : "Easy Connect · GitHub";
  return vault.set(name, serializeSsoVaultRecord(record), {
    label,
    origin: ssoSecretOrigin(record.policy),
  });
}

/** Delete an SSO provider's sealed policy & secret from the fleet vault. */
export function deleteSsoVaultRecord(vault: Vault, provider: SsoProvider): void {
  vault.delete(ssoSecretName(provider));
}

/**
 * Read and cryptographically verify an SSO provider's configuration against the fleet ledger's `policyDigest`.
 * Fails closed on vault lock, missing entry, malformed record, origin pin mismatch, or tampered policyDigest.
 */
export function readVerifiedSsoConfig(store: LedgerStore, vault: Vault, provider: SsoProvider): VerifiedSsoConfig {
  const meta = store.ssoProvider(provider);
  if (!meta) return { status: "unconfigured" };
  if (meta.scopes.includes("gateway:mint")) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "SSO cannot grant gateway:mint" };
  }
  const expectedSecret = ssoSecretName(provider);
  if (meta.secret !== expectedSecret) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "SSO secret name mismatch" };
  }
  const info = vault.info(expectedSecret);
  if (!info) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "vault policy missing (not synced yet)" };
  }
  let plaintext: string;
  try {
    plaintext = vault.reveal(expectedSecret);
  } catch (error) {
    if (error instanceof VaultLockedError) {
      return { status: "locked", enabled: meta.enabled, scopes: meta.scopes, reason: error.message };
    }
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "vault policy unreadable" };
  }
  const record = parseSsoVaultRecord(plaintext);
  if (!record || record.policy.provider !== provider) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "vault policy malformed" };
  }
  const expectedOrigin = ssoSecretOrigin(record.policy);
  if (info.origin !== expectedOrigin) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "vault origin pin mismatch" };
  }
  const actualDigest = ssoPolicyDigest(record.policy);
  if (!equalBytes(utf8(actualDigest), utf8(meta.policyDigest))) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "SSO policy digest mismatch" };
  }
  if ((provider === "google" || provider === "github") && !record.clientSecret) {
    return { status: "invalid", enabled: meta.enabled, scopes: meta.scopes, reason: "SSO client secret missing" };
  }
  return {
    status: "ok",
    enabled: meta.enabled,
    scopes: meta.scopes,
    policyDigest: meta.policyDigest,
    policy: record.policy,
    ...(record.clientSecret !== undefined ? { clientSecret: record.clientSecret } : {}),
  };
}
