import { z } from "zod";
import { b64u, fromB64u } from "./bytes.ts";
import { canonical } from "./canonical.ts";
import { sha256B64u, verifyEd25519Strict } from "./crypto.ts";
import { domain, isStrictNodeId } from "./identity.ts";
import { parseStrictJson } from "./json-strict.ts";

/*
 * The node's web app, as the node signs it (the Mac shell's fourth check of 28 November 2026, M1, and the lead's word that
 * day: trust content, not connections). The Mac app serves the page's code itself, never through WebKit's network: it
 * fetches each file with its own client once its node has proved itself, and holds it to this bundle, which the node
 * signs with its identity key as it bundles the web app at start (assets.ts). The app checks the signature against the
 * node it pinned at pairing, and each file against its SHA-256: whatever answers at the node's address can't sign as the
 * node, so a byte it changes is no page. GET /api/web/bundle answers with it (routes.webBundle; scope: none, as whoami's).
 *
 * It says when the node built it (`built`, signed with the rest: the fifth check's P2), so a device keeps the newest it
 * took from each node it pinned and takes nothing built before it: a bundle the node signed once, kept by whatever held its
 * port and said again later, is old code the device has moved past. A node from before says none (as 0).
 */

/** What the node signs: this label, a line, and the bundle as canonical JSON (canonical.ts). */
export const WEB_BUNDLE_DOMAIN = "invincible-web/v1";

/** A path the web app serves, from its root: only characters a URL carries as they are, never an empty part, and never
 * one that is `.` or `..`. */
export const WEB_BUNDLE_PATH = /^(?!.*\/\/)(?!.*\/\.\.?(?:\/|$))\/[A-Za-z0-9._\-/]{0,200}$/;

/** A file of the web app: what it is served as (its content type, signed with it, so nothing on the way can serve one
 * kind of file as another), the SHA-256 of its bytes (base64url) and their length. */
export const WebBundleFile = z.object({
  type: z.string().min(1).max(200),
  sha256: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  size: z.number().int().nonnegative(),
});
export type WebBundleFile = z.infer<typeof WebBundleFile>;

/** The web app a node serves: each file by its path, the node that bundled it, whose key signs it, and when it did (ms
 * since 1970; none from a node before it). */
export const WebBundle = z.object({
  v: z.literal(1),
  node: z.string(),
  built: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  files: z.record(z.string().regex(WEB_BUNDLE_PATH), WebBundleFile),
});
export type WebBundle = z.infer<typeof WebBundle>;

/** The bundle and the node's signature of it (base64url). */
export interface SignedWebBundle {
  bundle: WebBundle;
  sig: string;
}

/** What the node signs for `bundle`. */
export const webBundleSigningInput = (bundle: unknown): Uint8Array<ArrayBuffer> => domain(WEB_BUNDLE_DOMAIN, canonical(bundle));

/** The bundle of `files`, each served at its path as its type, by `node`, which built it at `built` (ms since 1970). */
export function webBundleOf(node: string, files: readonly { path: string; type: string; bytes: Uint8Array }[], built: number): WebBundle {
  const listed: Record<string, WebBundleFile> = {};
  for (const file of files) listed[file.path] = { type: file.type, sha256: sha256B64u(file.bytes), size: file.bytes.length };
  return { v: 1, node, built, files: listed };
}

/** `bundle`, signed by `sign`: the node's identity key. */
export function signWebBundle(bundle: WebBundle, sign: (message: Uint8Array<ArrayBuffer>) => Uint8Array): SignedWebBundle {
  return { bundle, sig: b64u(sign(webBundleSigningInput(bundle))) };
}

/**
 * The bundle, when `signed` is one `node` signed: its signature over the bundle as it came (what a later node adds to it
 * is signed too, and kept), Ed25519's strict one, written only as its bytes encode it, by the node's key, which must hold
 * the strict rule; the bundle naming that node, of this version, its files by plain paths. Null otherwise: no page.
 */
export function verifyWebBundle(signed: unknown, node: string): WebBundle | null {
  if (!signed || typeof signed !== "object") return null;
  const { bundle, sig } = signed as { bundle?: unknown; sig?: unknown };
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) || typeof sig !== "string" || !isStrictNodeId(node)) return null;
  let signature: Uint8Array;
  try {
    signature = fromB64u(sig);
  } catch {
    return null;
  }
  if (signature.length !== 64 || b64u(signature) !== sig) return null;
  let input: Uint8Array<ArrayBuffer>;
  try {
    input = webBundleSigningInput(bundle);
  } catch {
    return null;
  }
  if (!verifyEd25519Strict(signature, input, fromB64u(node.slice(2)))) return null;
  const parsed = WebBundle.safeParse(bundle);
  return parsed.success && parsed.data.node === node ? parsed.data : null;
}

/** `text`, the node's answer as it came, read strictly (json-strict.ts: an object with a key twice is no answer, as the
 * app's JSONValue.strict has it), then held to verifyWebBundle. */
export function verifyWebBundleText(text: string, node: string): WebBundle | null {
  let signed: unknown;
  try {
    signed = parseStrictJson(text);
  } catch {
    return null;
  }
  return verifyWebBundle(signed, node);
}
