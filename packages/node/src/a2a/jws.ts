import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";
import { cardSigningPayload, type OutsideSignature } from "@invincible/core/a2a";
import { b64u, canonical, fromB64u, plainLine, utf8 } from "@invincible/core";

/*
 * An Agent Card's signatures (A2A §8.4): JWS, each over the card as it was read without `signatures`, canonical
 * (RFC 8785), its key found by the protected header's `kid` in the JWKS its `jku` names. Invincible checks only a key
 * published at the card's own origin (over https, or plain http on this machine): a `jku` elsewhere could vouch for any
 * card, so a signature that names one is shown as not checked. A signature that is checked and doesn't match refuses
 * the card: it was changed on the way, or isn't the agent's. A card with none is shown as unsigned, never as signed.
 *
 * Its own card is signed with the node's identity key (Ed25519, `EdDSA`). Every other message that key signs is
 * domain-separated (`label\n…`, core's identity.ts `domain`), and a JWS signing input is base64url with one dot and no
 * newline, so no signature of one kind is ever valid as the other.
 */

export const JWS_ALGS = ["EdDSA", "ES256", "RS256"] as const;
type Alg = (typeof JWS_ALGS)[number];

export class CardSignatureError extends Error {}

interface Header {
  alg: Alg;
  kid: string;
  jku: string | null;
}

function header(encoded: string): Header | { why: string } {
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return { why: "its protected header isn't base64url" };
    parsed = JSON.parse(new TextDecoder().decode(fromB64u(encoded)));
  } catch {
    return { why: "its protected header isn't JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { why: "its protected header isn't an object" };
  const h = parsed as Record<string, unknown>;
  if (!JWS_ALGS.includes(h.alg as Alg)) return { why: `it is signed with ${typeof h.alg === "string" ? h.alg.slice(0, 20) : "no algorithm"}, which isn't checked here (EdDSA, ES256 or RS256)` };
  if (typeof h.kid !== "string" || !h.kid || h.kid.length > 256) return { why: "its signature names no key (kid)" };
  if (h.crit !== undefined) return { why: "its signature has critical headers this node doesn't know" };
  if (h.typ !== undefined && h.typ !== "JOSE" && h.typ !== "JWT") return { why: "its signature's type isn't JOSE" };
  if (h.jku !== undefined && typeof h.jku !== "string") return { why: "its signature's key address isn't an address" };
  return { alg: h.alg as Alg, kid: h.kid, jku: (h.jku as string | undefined) ?? null };
}

/** The RFC 7638 thumbprint of a public key, base64url of its SHA-256: what a key is pinned by. */
export function thumbprint(jwk: JsonWebKey): string {
  const members = jwk.kty === "EC" ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } : jwk.kty === "OKP" ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x } : { e: jwk.e, kty: jwk.kty, n: jwk.n };
  return b64u(createHash("sha256").update(canonical(members)).digest());
}

function keyFor(jwk: JsonWebKey, alg: Alg): KeyObject | null {
  if (jwk.alg !== undefined && jwk.alg !== alg) return null;
  if (jwk.use !== undefined && jwk.use !== "sig") return null;
  const fits = (alg === "EdDSA" && jwk.kty === "OKP" && jwk.crv === "Ed25519") || (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") || (alg === "RS256" && jwk.kty === "RSA");
  if (!fits) return null;
  try {
    const key = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, n: jwk.n, e: jwk.e } as JsonWebKey, format: "jwk" });
    if (alg === "RS256" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) return null;
    return key;
  } catch {
    return null;
  }
}

function checks(alg: Alg, key: KeyObject, input: string, signature: Uint8Array): boolean {
  try {
    const data = Buffer.from(input, "ascii");
    if (alg === "EdDSA") return verify(null, data, key, signature);
    if (alg === "ES256") return signature.length === 64 && verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
    return verify("sha256", data, key, signature);
  } catch {
    return false;
  }
}

/**
 * The card's signature as it stands: verified (by which key, pinned by its thumbprint), unsigned, or not checkable (and
 * why). Throws CardSignatureError when a signature it could check doesn't match. `keys` fetches a JWKS (already held to
 * the card's origin by the caller's network rules); `raw` is the card as read.
 */
export async function verifyCard(raw: Record<string, unknown>, origin: string, keys: (jku: string) => Promise<unknown>): Promise<OutsideSignature> {
  const signatures = Array.isArray(raw.signatures) ? raw.signatures : [];
  if (!signatures.length) return { state: "unsigned" };
  const payloads = [cardSigningPayload(raw), cardSigningPayload(raw, true)].map((p) => b64u(utf8(p)));
  const whys: string[] = [];
  let mismatched = false;
  for (const one of signatures.slice(0, 8)) {
    if (!one || typeof one !== "object" || typeof one.protected !== "string" || typeof one.signature !== "string") {
      whys.push("a signature that isn't one");
      continue;
    }
    const h = header(one.protected);
    if ("why" in h) {
      whys.push(h.why);
      continue;
    }
    if (!h.jku) {
      whys.push("its signature names no address for its key (jku)");
      continue;
    }
    let jku: URL;
    try {
      jku = new URL(h.jku, origin);
    } catch {
      whys.push("its key's address isn't one");
      continue;
    }
    if (jku.origin !== origin) {
      whys.push(`its key is published at ${jku.origin}, not at its own origin`);
      continue;
    }
    let set: unknown;
    try {
      set = await keys(jku.href);
    } catch (error) {
      whys.push(`its key couldn't be read: ${(error as Error).message.slice(0, 160)}`);
      continue;
    }
    const list = set && typeof set === "object" && Array.isArray((set as { keys?: unknown }).keys) ? ((set as { keys: unknown[] }).keys.slice(0, 32) as JsonWebKey[]) : [];
    const jwk = list.find((k) => k && typeof k === "object" && (k as { kid?: unknown }).kid === h.kid);
    if (!jwk) {
      whys.push(`its key ${h.kid.slice(0, 40)} isn't in the keys it publishes`);
      continue;
    }
    const key = keyFor(jwk, h.alg);
    if (!key) {
      whys.push(`its key ${h.kid.slice(0, 40)} isn't one for ${h.alg}`);
      continue;
    }
    let signature: Uint8Array;
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(one.signature)) throw new Error("not base64url");
      signature = fromB64u(one.signature);
    } catch {
      mismatched = true;
      continue;
    }
    if (payloads.some((payload) => checks(h.alg, key, `${one.protected}.${payload}`, signature))) return { state: "verified", alg: h.alg, kid: h.kid, thumbprint: thumbprint(jwk), keyAt: jku.href };
    mismatched = true;
  }
  if (mismatched) throw new CardSignatureError("its card's signature doesn't match the card: it was changed on the way, or isn't the agent's");
  return { state: "unverifiable", why: plainLine(whys[0] ?? "its signature couldn't be checked") };
}

/** The node's own key, as a JWKS publishes it. */
export function nodeJwk(publicKey: Uint8Array, kid: string): JsonWebKey & { kid: string } {
  return { kty: "OKP", crv: "Ed25519", x: b64u(publicKey), kid, alg: "EdDSA", use: "sig" };
}

/**
 * A card signed by the node (its signature over the card as it will be served, without `signatures`). The card holds no
 * empty list or map, no false and no zero, so both readings of §8.4's canonical form are the same bytes.
 */
export function signCard<T extends Record<string, unknown>>(card: T, sign: (message: Uint8Array) => Uint8Array, kid: string, jku: string): T & { signatures: { protected: string; signature: string }[] } {
  const protectedHeader = b64u(utf8(JSON.stringify({ alg: "EdDSA", typ: "JOSE", kid, jku })));
  const payload = b64u(utf8(cardSigningPayload(card)));
  if (payload !== b64u(utf8(cardSigningPayload(card, true)))) throw new Error("the card holds a default (an empty list, false, zero): both canonical readings must agree");
  const signature = b64u(sign(utf8(`${protectedHeader}.${payload}`)));
  return { ...card, signatures: [{ protected: protectedHeader, signature }] };
}
