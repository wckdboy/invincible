import { z } from "zod";
export * from "./apps-words.ts";
import { AuthRequestId } from "./oauth.ts";
import { APP_LIMITS, APP_READS, APP_SCOPES } from "./apps-words.ts";
import { AgentId, TeamTaskId } from "./team.ts";

/*
 * Connected apps (docs/CONNECTED-APPS.md): an AI app you allowed (claude.ai, ChatGPT, Grok, Cursor, VS Code) reaching
 * your node as a remote MCP server. A grant is one app's permission on one node: the scopes you chose, what it reads,
 * which agents it may ask for work, what it may commit a day, and when it ends. In the code, and to you, it is an app;
 * "client" is said only in the OAuth layer (oauth.ts).
 */

export const AppScope = z.enum(APP_SCOPES);
export type AppScope = z.infer<typeof AppScope>;
export const AppReads = z.enum(APP_READS);
export type AppReads = z.infer<typeof AppReads>;
export const AppDays = z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]);

export const AppGrantId = z.string().regex(/^ag_[A-Za-z0-9_-]{22}$/);
export type AppGrantId = z.infer<typeof AppGrantId>;

/** An app's agent name, `app.<grant>`: no arm can be minted under it (arms.ts), and no token minted before it is one. */
export const APP_ARM_PREFIX = "app.";
export const appArm = (grant: string): string => `${APP_ARM_PREFIX}${grant}`;
/** The grant an app's principal is, or null for any other. */
export const grantOfArm = (label: string | undefined): string | null => (label?.startsWith(APP_ARM_PREFIX) && AppGrantId.safeParse(label.slice(APP_ARM_PREFIX.length)).success ? label.slice(APP_ARM_PREFIX.length) : null);
/** A task an app asked for is given by `app:<grant>`: only you approve it. */
export const appGiver = (grant: string): string => `app:${grant}`;

export const AppRequestInput = z.strictObject({ id: AuthRequestId });
export const AppConsentInput = z.strictObject({
  request: AuthRequestId,
  allow: z.boolean(),
  /** What it may hold: the everyday ones are granted now, the others wait for your approval. */
  scopes: z.array(AppScope).max(APP_SCOPES.length).optional(),
  reads: AppReads.optional(),
  agents: z.array(AgentId).max(32).optional(),
  /** Dollars a day: above 0 only from a device that holds fleet:admin. */
  spendUsd: z.number().min(0).max(APP_LIMITS.spendMaxUsd).optional(),
  days: AppDays.optional(),
});
export type AppConsentInput = z.infer<typeof AppConsentInput>;
export const AppIdInput = z.strictObject({ id: AppGrantId });
/** Approve (or decline) what a grant waits for: those named, or all of it. */
export const AppApproveInput = z.strictObject({ id: AppGrantId, approve: z.boolean(), scopes: z.array(AppScope).min(1).max(APP_SCOPES.length).optional() });
export type AppApproveInput = z.infer<typeof AppApproveInput>;
export const AppLimitInput = z.strictObject({ id: AppGrantId, spendUsd: z.number().min(0).max(APP_LIMITS.spendMaxUsd) });
export type AppLimitInput = z.infer<typeof AppLimitInput>;
export const AppSwitchInput = z.strictObject({ on: z.boolean() });

/** A task an app asks one of its agents for: a proposal that waits for you, within its day's spend limit. */
export const TeamAskInput = z.strictObject({
  agent: AgentId,
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(8000),
  budgetUsd: z.number().positive().max(APP_LIMITS.spendMaxUsd),
});
export type TeamAskInput = z.infer<typeof TeamAskInput>;

export interface AppClientView {
  /** Its client_id: a metadata document's https URL, or the id this node registered it under. */
  id: string;
  kind: "metadata" | "registered";
  /** Its own name for itself: its claim, shown quoted. */
  name: string;
  /** The host its client_id names (a metadata document's), in full; null for a registered one. */
  idHost: string | null;
  redirect: string;
  /** Where it returns, in full: a site's host and port, or an app's scheme. */
  returnsTo: string;
  returns: "web" | "this-computer" | "app";
}

/** An authorization waiting for your consent, as the consent page reads it. */
export interface AppRequestView {
  id: string;
  client: AppClientView;
  /** The scopes it asked for that an app may have; `unknown`, those it can't (never granted, said). */
  asked: AppScope[];
  unknown: string[];
  startedAt: number;
  expiresAt: number;
  /** What your device may give here: the scopes it holds, and whether it holds fleet:admin (a spend limit, approvals). */
  holds: AppScope[];
  admin: boolean;
  /** Your agents, to choose which it may ask for work. */
  agents: { id: string; name: string }[];
}

/** What your consent came to: where your browser goes back to the app, and the grant it made. */
export interface AppConsentView {
  redirect: string;
  grant: AppGrantView | null;
}

export interface AppGrantView {
  id: string;
  client: AppClientView;
  scopes: AppScope[];
  /** Scopes it waits for your approval of. */
  waiting: AppScope[];
  reads: AppReads;
  agents: string[];
  spendUsd: number;
  /** What it committed in the last 24 hours: the budgets of the tasks it asked for (declined ones aside). */
  committedUsd: number;
  createdAt: number;
  /** The device that consented. */
  by: string;
  expiresAt: number;
  lastUsedAt: number | null;
  callsToday: number;
  state: "active" | "expired" | "revoked";
}

export interface AppsView {
  on: boolean;
  /** The node's public origin, where apps reach it, or null (then they can't, on or off). */
  origin: string | null;
  /** The address to add in an app: the MCP endpoint, or null. */
  endpoint: string | null;
  grants: AppGrantView[];
}

/** One task an app asked for, as the app reads it back. */
export interface AppAskedView {
  id: string;
  agent: string;
  title: string;
  status: string;
  budgetUsd: number;
  askedAt: number;
}
export const TeamAskedInput = z.strictObject({ task: TeamTaskId.optional() });

export const appConnectedNotice = (grant: string): string => `app-connected:${grant}`;
export const appWaitingNotice = (grant: string): string => `app-waiting:${grant}`;
export const appReusedNotice = (grant: string): string => `app-reused:${grant}`;
export const appLimitNotice = (grant: string): string => `app-limit:${grant}`;
