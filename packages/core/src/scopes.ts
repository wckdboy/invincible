import { z } from "zod";

/**
 * Per-method authorization. Authenticating a request does not authorize every
 * method; each route names the one scope it needs and the server checks it at
 * execution time. No scope ever exposes a secret's plaintext to a client.
 */
export const SCOPES = [
  "mind:read",
  "mind:write",
  "chat",
  "vault:read", // secret names + metadata only
  "vault:write", // add / replace / delete / rotate
  "brain:write", // providers, roster, loops and connectors: how the primary thinks and acts on its own
  "gateway:mint", // mint scoped model-gateway tokens for arms
  "fleet:admin", // invite, approve, revoke devices; decide approvals; dismiss notices (never an agent's)
  "sandbox", // create, use and destroy sandboxes on sandbox hosts
  "connect", // call connector tools (never their keys); outward and delete still ask
] as const;

export const Scope = z.enum(SCOPES);
export type Scope = z.infer<typeof Scope>;

export const OWNER_SCOPES: Scope[] = [...SCOPES];

/**
 * To talk to your agents and give them work, and nothing else of yours among them: it approves, pairs, configures and
 * reveals nothing, sets no budget, and what work it gives is held to what your agent may commit on its own. fleet:admin
 * holds it. For a device that stands where others are too (an app's server), and an agent you connect: one node's word
 * about them, kept there (allowTeam) and never in the log, whose devices carry the scopes above alone (a node from
 * before it would refuse the whole event).
 */
export const TEAM_SCOPE = "team";
/**
 * What an answer uses that your agents give there, on your word about that device (allowTeam's `answers`): their memory,
 * connections and computers, as the agents they are. The device's own key opens none of it.
 */
export const ANSWER_SCOPES: Scope[] = ["mind:read", "mind:write", "connect", "sandbox"];
/** What a route asks for: a scope, or that. */
export const RouteScope = z.enum([...SCOPES, TEAM_SCOPE]);
export type RouteScope = z.infer<typeof RouteScope>;

/** Whether what is held covers what a route asks for. */
export const holdsScope = (held: readonly string[], asked: RouteScope): boolean => held.includes(asked) || (asked === TEAM_SCOPE && held.includes("fleet:admin"));

/**
 * What a newly paired phone or browser gets unless the invite says otherwise.
 * It can do almost everything you can, except mint gateway tokens. Approving
 * new *machines* additionally requires a terminal on an existing node (see the server).
 */
export const CLIENT_DEFAULT_SCOPES: Scope[] = OWNER_SCOPES.filter((s) => s !== "gateway:mint");
