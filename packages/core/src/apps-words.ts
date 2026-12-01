import type { Scope } from "./scopes.ts";

/*
 * Connected apps' words and limits (docs/CONNECTED-APPS.md), with no schema code, so the web app carries them without
 * zod: what an app may hold, each scope in plain words, what it reads, how long a grant lasts, its limits, and what the
 * consent page and a refusal say. apps.ts holds the schemas built from them.
 */

/** What an app may hold: never the vault, the fleet's running, how your agent thinks, or the gateway. */
export const APP_SCOPES = ["mind:read", "chat", "mind:write", "connect", "sandbox"] as const satisfies readonly Scope[];
export type AppScopeName = (typeof APP_SCOPES)[number];
/** Granted by your consent at once. */
export const APP_EVERYDAY_SCOPES: readonly AppScopeName[] = ["mind:read", "chat"];
/** Never granted by a consent: each waits for your approval from a device that holds fleet:admin and that scope. */
export const APP_APPROVAL_SCOPES: readonly AppScopeName[] = ["mind:write", "connect", "sandbox"];

/** Each scope in plain words, as the consent page and Connected apps say it (`{app}`: the app's name). */
export const APP_SCOPE_WORDS: Record<AppScopeName, string> = {
  "mind:read":
    "Read your agent's memory and its ledger, anything private already noted there included (a mail's first lines can reach the ledger). What it reads goes to the company behind {app}.",
  chat: "Ask the agents you name for tasks, each of which waits for your approval.",
  "mind:write": "Write into your agent's shared memory and archive, which every agent of yours reads, marked as not to be trusted.",
  connect: "Use your connected services (not mail, Drive, Home Assistant or books): what only reads runs at once; everything else it would do there, creating and changing included, waits for your approval each time, whatever you allow your own agents or a standing order allows any.",
  sandbox: "Run code on your machines, in sandboxes with no network and no models.",
};

/** What it reads: your memory and the ledger, or the ledger alone (the ledger and what needs you). */
export const APP_READS = ["memory", "ledger"] as const;

/** How long a grant lasts, in days: you choose one. */
export const APP_DAYS = [1, 7, 30, 90] as const;

export const APP_LIMITS = {
  /** What a day's spend limit may be at most, in US dollars. */
  dailyMaxUsd: 100,
  /** Calls a grant may make: a minute's, and a day's. */
  callsPerMinute: 120,
  callsPerDay: 5_000,
  /** Tasks it may ask for in a day, and have waiting for you at once. */
  asksPerDay: 20,
  asksWaiting: 5,
  defaultDays: 30,
} as const;

/** The private connectors (packages/models' PRIVATE_CONNECTORS), as the page says them: refused to apps. */
export const APP_NOT_PRIVATE = "Apps can't use your mail, Drive, Home Assistant or books.";
/** Nor, in this version, an MCP server shipped as a package (mcp-packages.ts), which runs here with what it keeps: refused to apps. */
export const APP_NOT_PACKAGES = "Apps can't use the MCP servers you run from packages.";

/** What a task whose answer goes back to the app sees of yours, as the consent page, the Agents page and the CLI say it
 * (team-runtime's answeredTold: what isn't here isn't told), and what it reaches (a2a/serve.ts online). */
export const APP_ANSWERED_SEES =
  "Its task sees what the app asked, its agent's name and own instructions, the models it runs on, the VM it is given, and the repository you gave that agent, if any. Your memory, your agents' notes and skills, your archive, your rules' words, what it costs and other work's files never go into it. It reaches its models and no other network, unless you allow that agent's.";
/** What a task of an agent whose network you allowed reaches: said of that agent wherever it is offered or may be asked. */
export const APP_ANSWERED_ONLINE = "it can reach the internet, and from this node's sandboxes your network";

/** What an app reads where a service asked a question in the middle of its call (an MCP server's elicitation): it was declined. */
export const APP_NOT_ASKED = "[The service asked your user a question in the middle of this call. A connected app's calls don't ask one, so it was declined: your user can do this with their own agent.]";

/** What the consent page and a refusal say of a spend limit of $0, and how to raise it. */
export const APP_SPEND_NONE =
  "Its spend limit is $0 a day, so nothing it asks for that spends money runs: raise it in Settings → Permissions → Connected apps, or with `invincible apps limit <id> <dollars>`, from a device that holds fleet:admin.";

/** The grant of the connected app a call's caller is (`arm:app.<grant>`, as an action records who asked), or null: no app's. */
export const appOfCaller = (by: string): string | null => /^arm:app\.(ag_[A-Za-z0-9_-]{22})$/.exec(by)?.[1] ?? null;

/** How an app's asks are shown, as of this version: named as the app's and marked (app-ask.ts). Said by whatever turns apps on. */
export const APP_ASKS = 1;

/** What a task's giver begins with where a connected app asked for it: `app:<grant>` (core's appGiver). */
export const APP_GIVER = "app:";
