import { prettyJson } from "@invincible/core/structured";

/*
 * Connectors as people read them: how a tool's parameter is typed in, what an
 * MCP server claims about its tools, and the checks said before the node says
 * them (packages/node/src/connectors.ts has the last word). Pure, so unit-tested.
 */

export const TOOL_CLASSES = ["read", "create", "modify", "outward", "delete"] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];

/** Outward and delete ask you first; the rest run freely (and are logged). */
export const asksYou = (cls: string): boolean => cls === "outward" || cls === "delete";

/** A connector id: lowercase letters, digits and -, starting with a letter (max 40). */
export const CONNECTOR_ID = /^[a-z][a-z0-9-]{0,39}$/;

export type ArgKind = "text" | "integer" | "number" | "boolean" | "json";

/**
 * How a parameter is typed in, from its declared type. An MCP tool's may be a
 * list, an object or several types ("integer|string"): lists and objects are
 * given as JSON, a single number or boolean type gets its own control, and
 * everything else is text.
 */
export function argKind(type: string): ArgKind {
  const types = type.split("|").filter(Boolean);
  if (types.some((t) => t === "array" || t === "object")) return "json";
  if (types.length === 1 && (types[0] === "integer" || types[0] === "number" || types[0] === "boolean")) return types[0];
  return "text";
}

/** What the server says about a tool, in the CLI's words. Only a claim: it proposes a class, you choose. */
export function claimWords(hints: { readOnly?: boolean; destructive?: boolean } | null | undefined): string {
  return hints?.readOnly ? "says read-only" : hints?.destructive ? "says destructive" : "no hints";
}

/** The same claim as a sentence: "The server says it's read-only." */
export function claimSentence(hints: { readOnly?: boolean; destructive?: boolean } | null | undefined): string {
  return hints?.readOnly ? "The server says it's read-only." : hints?.destructive ? "The server says it's destructive." : "The server gives no hints.";
}

/**
 * A connector id to suggest from an MCP server's address, as the CLI derives it:
 * "https://mcp.linear.app/mcp" → "linear". Null when the host gives nothing usable
 * (an IP address, say).
 */
export function suggestId(address: string): string | null {
  let host: string;
  try {
    host = new URL(address.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return null;
  const part = host.split(".").filter((p) => !["mcp", "api", "www"].includes(p))[0] ?? "";
  const id = part.replace(/[^a-z0-9-]/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 40);
  return CONNECTOR_ID.test(id) ? id : null;
}

/** Why this can't be an MCP server's address, before the node says so (it checks again, and more). */
export function mcpUrlProblem(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    return "Give the server's full address, such as https://mcp.example.com/mcp.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "An MCP server's address starts with https:// (plain http only on this machine or your own network).";
  if (url.username || url.password || url.search || url.hash) return "Give the server's address without a query or credentials: keys go in the vault, never in a URL.";
  return null;
}

/** The tools that would stop asking you if these classes were saved. */
export function stopsAsking(tools: { name: string; class: string }[], chosen: Record<string, string>): string[] {
  return tools.filter((t) => Object.hasOwn(chosen, t.name) && asksYou(t.class) && !asksYou(chosen[t.name]!)).map((t) => t.name);
}

export interface Discovered {
  server: string | null;
  /** The version of MCP it speaks (2026-07-28, 2025-11-25…); absent from a node older than this. */
  protocol?: string | null;
  tools: number;
  needsKey: boolean;
  /** One you sign in to, not signed in yet: its tools are listed once you have. */
  needsSignIn?: boolean;
  added: string[];
  changed: string[];
  removed: string[];
  skipped: number;
}

/** "Tracker (tracker 1.2.3, MCP 2026-07-28): 5 tools, 2 left out." */
export function discoveredSummary(label: string, d: Pick<Discovered, "server" | "protocol" | "tools" | "skipped">): string {
  const about = [d.server, d.protocol ? `MCP ${d.protocol}` : null].filter(Boolean).join(", ");
  return `${label}${about ? ` (${about})` : ""}: ${d.tools} tool${d.tools === 1 ? "" : "s"}${d.skipped ? `, ${d.skipped} left out` : ""}.`;
}

/**
 * What an MCP server you signed in to asks for beyond your sign-in (a step-up), in a sentence for its card; null when it
 * asks for nothing more. Its scopes are the server's words, shown as they are, never acted on by themselves.
 */
export function wantsMore(c: { label: string; key: string; oauth: { provider: string; wants?: string[] | null } | null }): string | null {
  const wants = c.oauth?.provider === "mcp" && c.key === "ready" ? (c.oauth.wants ?? []) : [];
  return wants.length ? `${c.label} asks for more than you allowed it: ${wants.join(" ")}. Sign in again to allow it; until you do, your agent's calls that need it are refused.` : null;
}

/** Where a sign-in was made, as its card says it: the authorization server's host ("Signed in at auth.example.test."). */
export function signedInAt(issuer: string | null | undefined): string | null {
  try {
    return issuer ? `Signed in at ${new URL(issuer).host}.` : null;
  } catch {
    return null;
  }
}

/**
 * A call's body as its Run shows it: JSON pretty-printed where that is bounded (core's prettyJson: no deeper than 100,
 * no more than 200,000 characters made of it), else as it came. A service's JSON can nest as deep as it likes, and
 * twenty thousand brackets pretty-printed are 800 million characters: it is sized before it is expanded.
 */
export const bodyShown = (body: string): string => prettyJson(body);

/** A structured answer whole, as its fold shows it: the same bound (its value was cut to 32 KB before it came here). */
export const structuredShown = (value: unknown): string => prettyJson(JSON.stringify(value) ?? "null");
