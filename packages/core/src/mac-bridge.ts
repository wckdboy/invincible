import { isNodeId } from "./identity.ts";
import { MAX_REQUEST_SKEW_MS, NODE_CHALLENGE } from "./request-auth.ts";

/*
 * What the Mac app's bridge has this Mac's key sign for its page (apps/apple/Invincible/Mac/WebShell.swift, ShellSigning;
 * the security review of 28 November 2026, mac-shell-review.md, F1 and F2), a request as requestSigningInput lays one out:
 * - whoami's proof, always (v1, `GET /api/whoami?challenge=…`, as a node takes it from anyone): how a node says which it is;
 * - otherwise only a request naming the node this Mac pinned (v2), once that node proved itself here, just before the page
 *   asking was let in, and isn't refused since (`pin.proven`): never one naming another node of the fleet, or none;
 * - made within MAX_REQUEST_SKEW_MS either way, so nothing signed can be kept for later.
 * The Swift is held to it by the parity vectors' macBridge (apps/apple/scripts/vectors.ts), the review's own cases.
 */

export interface MacBridgePin {
  /** The node this Mac pinned (null: none yet, or a node from before, which proves nothing). */
  node: string | null;
  /** It proved itself here just before the page asking was let in, and isn't refused since. */
  proven: boolean;
}

const WHOAMI_PROOF = "/api/whoami?challenge=";

export function macBridgeSigns(message: Uint8Array, now: number, pin: MacBridgePin): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(message);
  } catch {
    return false;
  }
  const lines = text.split("\n");
  const v2 = lines[0] === "invincible-req/v2" && lines.length === 7;
  const v1 = lines[0] === "invincible-req/v1" && lines.length === 6;
  if (!v1 && !v2) return false;
  const [, method, path, time] = lines as [string, string, string, string];
  if (!method || method !== method.toUpperCase() || !path.startsWith("/") || !/^\d+$/.test(time) || Math.abs(Number(time) - now) > MAX_REQUEST_SKEW_MS) return false;
  if (v1) return method === "GET" && path.startsWith(WHOAMI_PROOF) && NODE_CHALLENGE.test(path.slice(WHOAMI_PROOF.length));
  return pin.proven && pin.node !== null && isNodeId(pin.node) && lines[6] === pin.node;
}
