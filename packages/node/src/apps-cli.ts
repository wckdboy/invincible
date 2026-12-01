import { APP_ASKS, appName, APP_LIMITS, APP_NOT_PACKAGES, APP_NOT_PRIVATE, APP_SCOPES, type AppGrantView, type AppsView, AppScope, plainLine } from "@invincible/core";
import type { Api } from "./loop-cli.ts";

/*
 * `invincible apps`: the AI apps you connected to this node as a remote MCP server (apps.ts; docs/CONNECTED-APPS.md).
 * Thin: the node keeps each grant and holds every rule; this lists them, turns apps on or off, approves or declines what
 * one waits for, sets what it may commit a day, and revokes one. What an app calls itself is its own words: printed as
 * plain text, quoted, never able to steer the terminal.
 */

const tty = process.stdout.isTTY;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);

export const APPS_USAGE = "usage: invincible apps [list] | apps on|off | apps approve|decline <id> [scope…] | apps limit <id> <dollars a day> | apps revoke <id>";

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 90 ? "just now" : s < 90 * 60 ? `${Math.round(s / 60)} min ago` : s < 36 * 3600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`;
}

function until(ms: number, now: number): string {
  const days = (ms - now) / 86_400_000;
  return days < 1 ? `in ${Math.max(1, Math.round((ms - now) / 3_600_000))} h` : `in ${Math.round(days)} days`;
}

/** One app, in a few lines: who it says it is, from where, what it holds and waits for, its money and its use. */
export function grantLines(g: AppGrantView, now: number): string[] {
  const from = g.client.idHost ?? `registered here (${g.client.id})`;
  const state = g.state === "active" ? `ends ${until(g.expiresAt, now)}` : g.state;
  return [
    `  ${bold(g.id)}  ${plainLine(appName(g.client.name))}  ${g.resource.label}  ${dim(`${from} · returns to ${g.client.returnsTo}`)}`,
    `      ${g.scopes.join(", ") || "nothing"}${g.waiting.length ? `  · waits for your approval: ${g.waiting.join(", ")}` : ""}${g.reads === "ledger" ? "  · reads the ledger alone" : ""}`,
    `      ${g.agents.length ? `may ask ${g.agents.join(", ")}` : "may ask no agent"} · $${g.committedUsd.toFixed(2)} of $${g.dailyUsd.toFixed(2)} a day · ${g.lastUsedAt ? `used ${ago(g.lastUsedAt, now)}` : "never used"}, ${g.callsToday} calls today · ${state}${g.state === "active" ? `, and ends if ${plainLine(g.byName ?? "the device that allowed it")} is removed` : ""}`,
  ];
}

const scopesOf = (words: string[]): AppScope[] => {
  const bad = words.filter((w) => !AppScope.safeParse(w).success);
  if (bad.length) throw new Error(`not a scope an app may hold: ${bad.join(", ")} (one of ${APP_SCOPES.join(", ")})`);
  return words as AppScope[];
};

export async function appsCommand(api: Api, sub: string | undefined, rest: string[], now: () => number = Date.now): Promise<void> {
  if (sub === "on" || sub === "off") {
    const view = await api.call<AppsView>("switchApps", { on: sub === "on", asks: APP_ASKS });
    if (!view.on) return console.log("Apps can't connect to this node now. Those you allowed are kept; their calls are refused until you turn apps on again.");
    if (!view.endpoint) return console.log("Apps may connect, but this node has no public origin yet: set one (invincible connect origin <https://…>) and add its /mcp in your app.");
    console.log(`Apps may connect. In claude.ai, ChatGPT, Grok, Cursor or VS Code, add this as a remote MCP server:\n  ${bold(view.endpoint)}`);
    console.log(`In Claude Code: ${bold(`claude mcp add --transport http invincible ${view.endpoint}`)}, then ${bold("claude mcp login invincible")}`);
    console.log("claude.ai, ChatGPT and Grok call it from their own servers: they need this address on the internet (docs/CONNECTED-APPS.md says what that opens). An app on a machine of yours needs it reachable from there alone.");
    console.log(dim("You allow each one on your node's own page, from a browser that is a device of yours at that address. invincible apps lists them."));
    return;
  }
  if (sub === "approve" || sub === "decline") {
    const [id, ...words] = rest;
    if (!id) throw new Error(APPS_USAGE);
    const g = await api.call<AppGrantView>("approveApp", { id, approve: sub === "approve", ...(words.length ? { scopes: scopesOf(words) } : {}) });
    console.log(`${plainLine(appName(g.client.name))} holds ${g.scopes.join(", ") || "nothing"}${g.waiting.length ? `, and still waits for ${g.waiting.join(", ")}` : ""}. It has the change at its next call.`);
    return;
  }
  if (sub === "limit") {
    const [id, dollars] = rest;
    const usd = Number(dollars);
    if (!id || dollars === undefined || !/^\d+(\.\d{1,2})?$/.test(dollars) || usd > APP_LIMITS.dailyMaxUsd) throw new Error(`usage: invincible apps limit <id> <dollars a day, 0 to ${APP_LIMITS.dailyMaxUsd}>`);
    const g = await api.call<AppGrantView>("limitApp", { id, dailyUsd: usd });
    console.log(usd === 0 ? `${plainLine(appName(g.client.name))} may commit nothing: nothing it asks for that spends runs.` : `${plainLine(appName(g.client.name))} may commit $${usd.toFixed(2)} a day ($${g.committedUsd.toFixed(2)} committed in the last day).`);
    return;
  }
  if (sub === "revoke") {
    if (!rest[0]) throw new Error("usage: invincible apps revoke <id>");
    const g = await api.call<AppGrantView>("revokeApp", { id: rest[0] });
    console.log(`Revoked ${plainLine(appName(g.client.name))}: its tokens are gone, and its next call is refused.`);
    return;
  }
  if (sub !== undefined && sub !== "list") throw new Error(APPS_USAGE);
  const view = await api.call<AppsView>("apps");
  const at = now();
  console.log(view.on ? (view.endpoint ? `Apps may connect at ${bold(view.endpoint)}` : "Apps may connect, but this node has no public origin yet") : "Apps can't connect to this node (invincible apps on)");
  const live = view.grants.filter((g) => g.state === "active");
  const ended = view.grants.length - live.length;
  if (!live.length) console.log(dim("No app is connected."));
  for (const g of live) for (const line of grantLines(g, at)) console.log(line);
  if (ended) console.log(dim(`${ended} more ended (revoked or expired).`));
  console.log(dim(`${APP_NOT_PRIVATE} ${APP_NOT_PACKAGES}`));
}
