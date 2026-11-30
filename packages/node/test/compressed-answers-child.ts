import { Database } from "bun:sqlite";
import { b64u, clientIdentity, newClientSecret, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { whoAmI } from "../src/forge-accounts.ts";
import { renewGitHub } from "../src/forge-sign-ins.ts";
import { fetchAgentSkill } from "../src/skill-import.ts";
import { SLACK_BOT_SECRET, SLACK_DEVICE_SECRET, SlackGateway } from "../src/slack.ts";
import { SsoService } from "../src/sso.ts";
import { TELEGRAM_DEVICE_SECRET, TELEGRAM_TOKEN_SECRET, TelegramGateway } from "../src/telegram.ts";

/*
 * Run by compressed-answers.test.ts, in a process of its own so that what it measures is its own: each way the node itself
 * reads from a server outside (a forge, GitHub's sign-in, a skill on GitHub, a file sent in Slack or Telegram, Easy
 * Connect's lookups), against `<plain>` first (so everything is loaded), then against each server whose answers are small
 * and unpack to 100 MB. Every address goes to the stand-in on this machine; nothing reaches the services themselves.
 */

const { plain, bombs } = JSON.parse(process.argv[2]!) as { plain: number; bombs: Record<string, number> };

/** A fake key, for a server on this machine. */
const KEY = ["FAKE", "compressed", "key", "0123456789"].join("-");
const identity = newNodeIdentity();
const store = new LedgerStore(":memory:");
foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
const vault = new Vault(store, identity);
for (const name of [SLACK_BOT_SECRET, TELEGRAM_TOKEN_SECRET]) vault.set(name, KEY);
for (const name of [SLACK_DEVICE_SECRET, TELEGRAM_DEVICE_SECRET]) vault.set(name, b64u(newClientSecret()));

let port = plain;
const there = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
}) as typeof fetch;
const local = () => new Database(":memory:", { strict: true });
const gateway = { vault, node: identity.id, apiBase: "http://node.invalid", fetch: there, log: () => {} };
const slack = new SlackGateway({ ...gateway, local: local() });
const telegram = new TelegramGateway({ ...gateway, local: local() });
const sso = new SsoService({ identity, nodeName: "alpha", store, vault, getOrigin: () => ({ origin: null, source: null }), setOrigin: () => ({ origin: null, source: null }), fetch: there, log: () => {}, onEnrolled: () => {} } as never);
const refused = (said: { refused?: string }) => {
  if (said.refused === undefined) return said;
  throw new Error(said.refused);
};

const paths: Record<string, () => Promise<unknown>> = {
  "a forge's account": () => whoAmI(there, "github", "https://github.com", KEY),
  "GitHub's sign-in": () => renewGitHub(there, "Iv1.0123456789abcdef", KEY, 0),
  "a skill on GitHub": () => fetchAgentSkill("https://github.com/example/skills/tree/main/brief", { fetch: there }),
  "a file from Slack": async () => refused(await (slack as any).file({ name: "a.png", size: 10, url_private_download: "https://files.slack.com/files-pri/T0-F0/a.png" })),
  "a file from Telegram": async () => refused(await (telegram as any).file({ id: "f1", name: "a.png", size: 10 })),
  "Easy Connect's GitHub account": () => sso.resolveGithubUser("ada"),
};

const said = async (work: () => Promise<unknown>) => {
  try {
    return { answered: JSON.stringify(await work())?.slice(0, 200) ?? "undefined" };
  } catch (error) {
    return { refused: `${(error as Error).constructor.name}: ${(error as Error).message}`.slice(0, 400) };
  }
};

for (const work of Object.values(paths)) await said(work);
const out: { path: string; encoding: string; grewMb: number; answered?: string; refused?: string }[] = [];
Bun.gc(true);
await Bun.sleep(100);
const rss = () => process.memoryUsage().rss;
const before = rss();
let most = before;
for (const [encoding, at] of Object.entries(bombs)) {
  port = at;
  for (const [path, work] of Object.entries(paths)) {
    let peak = rss();
    const start = peak;
    const watch = setInterval(() => (peak = Math.max(peak, rss())), 2);
    const end = await said(work);
    await Bun.sleep(30);
    clearInterval(watch);
    peak = Math.max(peak, rss());
    most = Math.max(most, peak);
    out.push({ path, encoding, grewMb: Math.round((peak - start) / 1048576), ...end });
  }
}
console.log(JSON.stringify({ out, grewMb: Math.round((most - before) / 1048576) }));
process.exit(0);
