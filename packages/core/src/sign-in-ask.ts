import type { SsoProvider } from "./connect.ts";
import type { Scope } from "./scopes.ts";

/*
 * A device enrolled by signing in (Easy Connect, connect.ts), asking for what a sign-in never grants by itself
 * (SSO_APPROVAL_SCOPES), as every surface says it in Needs you: never "asks to join" (it is in the fleet already), and
 * offered for approval only where this device holds every scope asked (the node refuses one that doesn't, 403). The
 * words for each scope live here too, as every surface says them. No runtime imports: the web's bundle takes it as it is.
 * Held by the vectors' signInAsks.
 */

/**
 * What each scope lets a device do, in the words every surface says it in (the web's invites, devices and Needs-you
 * card; the apps' Needs you), in the order they are offered: talking first, the fleet's own powers after.
 */
export const SCOPE_WORDS: readonly { scope: Scope; label: string }[] = [
  { scope: "chat", label: "Talk to your agent" },
  { scope: "mind:read", label: "Read memory, fleet, models and activity" },
  { scope: "mind:write", label: "Remember and forget" },
  { scope: "vault:read", label: "See secret names (never values)" },
  { scope: "vault:write", label: "Add, replace and delete keys" },
  { scope: "brain:write", label: "Change providers, the roster, loops and connectors" },
  { scope: "gateway:mint", label: "Mint scoped model-gateway tokens" },
  { scope: "fleet:admin", label: "Invite, approve and revoke devices; decide approvals; dismiss alerts" },
  { scope: "sandbox", label: "Create and use sandboxes" },
  { scope: "connect", label: "Run connector tools (never see their keys)" },
];

/** A scope in words (SCOPE_WORDS), or as it is where it has none (one from a newer node). */
export function scopeWords(scope: string): string {
  return SCOPE_WORDS.find((s) => s.scope === scope)?.label ?? scope;
}

/** The sign-in providers by the names people know them by. */
export const SSO_PROVIDER_NAMES: Record<SsoProvider, string> = { google: "Google", cloudflare: "Cloudflare Access", github: "GitHub" };

export interface SignInAsk {
  /** Its row's line: "Ada's laptop signed in with Google". */
  line: string;
  /** Its title (a card's, a sheet's): "Ada's laptop asks for full access". */
  title: string;
  /** Each scope it asks for, in words (scopeWords), in the order asked. */
  asksFor: string[];
  /** Its row's second line: "Asks for: " and asksFor joined by " · ". */
  asks: string;
  /** Under its title: "Signed in with Google; it has the everyday permissions. Approving also lets it: " and asksFor joined
   * by " · ", and a full stop. */
  approving: string;
  /** Beside its code: "Approve only if Ada's laptop shows exactly this code." */
  codeLine: string;
  /** Whether this device may approve it: it holds every scope asked. Where what it holds isn't known (holds null), true: the
   * node decides, and its refusal is said in its words. */
  mayApprove: boolean;
}

/** A pending row of GET /api/pairings (PairingView) as a signed-in device's ask, in words, for a device holding [holds];
 * null for a device asking to join (no via). */
export function signInAsk(row: { name: string; via?: SsoProvider; scopes?: readonly string[] }, holds: readonly string[] | null): SignInAsk | null {
  if (row.via === undefined) return null;
  const provider = SSO_PROVIDER_NAMES[row.via] ?? row.via;
  const scopes = row.scopes ?? [];
  const asksFor = scopes.map(scopeWords);
  const plain = asksFor.join(" · ");
  return {
    line: `${row.name} signed in with ${provider}`,
    title: `${row.name} asks for full access`,
    asksFor,
    asks: `Asks for: ${plain}`,
    approving: `Signed in with ${provider}; it has the everyday permissions. Approving also lets it: ${plain}.`,
    codeLine: `Approve only if ${row.name} shows exactly this code.`,
    mayApprove: holds === null || scopes.every((s) => holds.includes(s)),
  };
}
