import { readFileSync, writeFileSync } from "node:fs";
import { type ActionView, type ArgValue, beforeLine, connectedApp, type ConnectorRequestView, type ConnectorToolDefinition, type ConnectorView, describeWake, type FindingView, GITHUB_WAKE_EVENTS, type LoopDraftView, type LoopRunView, type LoopTask, type LoopView, type LoopWake, type NoticeView, onlyDrawn, type OrderView, type PackageReviewView, plainLine, plainText, type RegistrySearchView, type RouteName, type SelfActionView, whyShown, zonedParts, type ConnectorPromptsView, type ConnectorPromptTaken, type ConnectorResourceRead, type ConnectorResourcesView, compactValue, prettyJson } from "@invincible/core";
import { CATALOG } from "@invincible/models";
import { appCallLines } from "./app-ask-lines.ts";

/*
 * The terminal side of loops, the heartbeat, notices, connectors and approvals.
 * Thin: every rule lives in the node; this only shapes input and prints.
 */

export interface Api {
  call<T = any>(name: RouteName, input?: unknown): Promise<T>;
}

type Flags = Record<string, string | boolean | (string | boolean)[] | undefined>;

const tty = process.stdout.isTTY;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const str = (flags: Flags, key: string) => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);
const list = (flags: Flags, key: string): string[] => {
  const value = flags[key];
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter((v): v is string => typeof v === "string");
};
/** Every string of an answer plain, its keys too: what a service, a package's server or a registry says steers no terminal. */
function plain<T>(value: T): T {
  if (typeof value === "string") return onlyDrawn(plainText(value)) as T;
  if (Array.isArray(value)) return value.map(plain) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [plainLine(key), plain(item)])) as T;
  return value;
}
/** The same, as one line: nothing in it passes for a line of this program's own. */
const line = (text: string, max = 2_000): string => {
  const one = plainLine(text);
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};
const when = (ms: number | null) => (ms === null ? "never" : new Date(ms).toLocaleString());
const MARK: Record<string, string> = { ok: "✓", attention: "△", failed: "✗", interrupted: "■", info: "·", warn: "△", alert: "✗" };

export function describeTask(task: LoopTask | null): string {
  if (!task) return "(a task this version can't read)";
  if (task.kind === "heartbeat") return `${task.checklist ? "heartbeat + your checklist" : "heartbeat"}${task.selfAction === false ? " (self-action off)" : ""}`;
  if (task.kind === "run") return `run (${task.network}${task.gates?.length ? `, ${task.gates.length} gate${task.gates.length === 1 ? "" : "s"}` : ""}): ${task.goal.length > 70 ? `${task.goal.slice(0, 70)}…` : task.goal}`;
  if (task.kind === "tell") return `tell you${task.text ? `: ${task.text}` : " what woke it"}`;
  const args = Object.entries(task.args ?? {}).map(([k, v]) => `${k}=${v}`).join(" ");
  return `call ${task.connector}.${task.tool}${args ? ` ${args}` : ""}`;
}

/** What wakes a loop besides its schedule, in a line ("" when nothing does). */
export function describeWakes(wakes: readonly LoopWake[], cooldownMs: number | null): string {
  if (!wakes.length) return "";
  const minutes = cooldownMs ? Math.round(cooldownMs / 60_000) : null;
  return `wakes on ${wakes.map(describeWake).join(" · ")}${minutes ? ` (a burst within ${minutes} min wakes it once)` : ""}`;
}

/**
 * `--wake` as you'd say it: webhook · gmail [search words] · outlook [words] · github owner/repo [ci.failed,pushed,issue.opened,pr.opened] [branch].
 * A GitHub wake with no events named wakes on a failed CI run.
 */
export function parseWake(spec: string): LoopWake {
  const [kind, ...rest] = spec.trim().split(/\s+/);
  const usage = 'give --wake webhook, --wake "gmail <search words>", --wake "outlook <words>" or --wake "github <owner>/<repo> [ci.failed,pushed,issue.opened,pr.opened] [branch]"';
  if (kind === "webhook" && !rest.length) return { kind: "webhook" };
  if (kind === "gmail" || kind === "outlook") return { kind: "mail", connector: kind, ...(rest.length ? { query: rest.join(" ") } : {}) };
  if (kind === "github") {
    const [slug, events, branch, extra] = rest;
    const [owner, repo, more] = (slug ?? "").split("/");
    if (!owner || !repo || more !== undefined || extra !== undefined) throw new Error(usage);
    const on = (events ?? "ci.failed").split(",");
    const unknown = on.find((e) => !(GITHUB_WAKE_EVENTS as readonly string[]).includes(e));
    if (unknown) throw new Error(`a GitHub wake is ${GITHUB_WAKE_EVENTS.join(" or ")}, not "${unknown}"`);
    return { kind: "github", owner, repo, on: on as (typeof GITHUB_WAKE_EVENTS)[number][], ...(branch ? { branch } : {}) };
  }
  throw new Error(usage);
}

/** `--cooldown 10m` (m or h) in ms. */
function cooldownFrom(flags: Flags): number | undefined {
  const text = str(flags, "cooldown");
  if (text === undefined) return undefined;
  const m = /^(\d{1,4})\s*([mh])$/.exec(text.trim());
  if (!m) throw new Error('--cooldown takes minutes or hours, such as "10m" or "1h"');
  return Number(m[1]) * (m[2] === "h" ? 3600_000 : 60_000);
}

/** A webhook's secret, shown once, with how to sign a body for it. */
function printHook(path: string, secret: string, node: string): void {
  console.log(`Its webhook: POST ${bold(path)} on ${node}'s address (where this CLI reaches it, the same port).`);
  console.log(`Secret, shown this once (invincible loop hook <name> makes a new one): ${bold(secret)}`);
  console.log(dim("Sign each body as GitHub does: X-Hub-Signature-256: sha256=<the HMAC-SHA256 of the body with the secret, in hex>. GitHub's own webhooks work as they are."));
  console.log(dim(`  body='{"hello":"world"}'; sig=$(printf %s "$body" | openssl dgst -sha256 -hmac "<secret>" -r | cut -d' ' -f1)`));
  console.log(dim(`  curl -X POST -H "X-Hub-Signature-256: sha256=$sig" -H 'Content-Type: application/json' -d "$body" http://<node>:7400${path}`));
}

/** What a loop is now, after it was set: its schedule, where it runs, its task, what wakes it, its next run. */
function printSet(loop: LoopView, hookSecret: string | undefined): void {
  const when_ = loop.schedule === "never" ? "only when woken" : `${loop.schedule}${loop.tz !== "UTC" ? ` (${loop.tz})` : ""}`;
  console.log(`Loop ${bold(loop.name)}: ${when_} on ${loop.onName}, ${describeTask(loop.task)}.${loop.schedule === "never" ? "" : ` Next run ${when(loop.next)}.`}`);
  if (loop.wakes.length) console.log(`  ${describeWakes(loop.wakes, loop.cooldownMs)}.`);
  if (hookSecret && loop.hook) printHook(loop.hook, hookSecret, loop.onName ?? loop.on);
}

function printRun(run: LoopRunView, loop?: string): void {
  const how = run.run.startsWith("w") ? dim(" (woken)") : run.slot === null ? dim(" (by hand)") : "";
  const head = `${MARK[run.status] ?? "?"} ${dim(new Date(run.started).toLocaleString())}${loop ? ` ${bold(loop)}` : ""} ${run.status}${how}`;
  console.log(`  ${head}\n      ${run.summary.replace(/\n/g, "\n      ")}`);
}

/** `--arg key=value` pairs, typed by the tool's declared params. */
async function toolArgs(api: Api, connector: string, tool: string, flags: Flags): Promise<Record<string, ArgValue>> {
  const pairs = list(flags, "arg");
  if (!pairs.length) return {};
  const { connectors } = await api.call<{ connectors: ConnectorView[] }>("connectors");
  const params = connectors.find((c) => c.id === connector)?.tools.find((t) => t.name === tool)?.params ?? {};
  const args: Record<string, ArgValue> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`--arg takes key=value, not "${pair}"`);
    const key = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    const types = (params[key]?.type ?? "string").split("|");
    if (types.includes("array") || types.includes("object")) {
      // Lists and objects (MCP tools) are given as JSON: --arg labels='["bug","sandbox"]'
      try {
        args[key] = JSON.parse(raw) as ArgValue;
      } catch {
        throw new Error(`--arg ${key} takes JSON (it's ${types.join(" or ")})`);
      }
    } else if (types.includes("integer") || types.includes("number")) args[key] = Number(raw);
    else if (types.includes("boolean")) args[key] = raw === "true";
    else args[key] = raw;
  }
  return args;
}

const CLASSES = ["read", "create", "modify", "outward", "delete"];

/** `--class name=read …` → { name: "read" }. */
function classFlags(flags: Flags): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const pair of list(flags, "class")) {
    const at = pair.lastIndexOf("=");
    const cls = pair.slice(at + 1);
    if (at < 1 || !CLASSES.includes(cls)) throw new Error(`--class takes tool=${CLASSES.join("|")} (or *=class for the rest), not "${pair}"`);
    out[pair.slice(0, at)] = cls;
  }
  return Object.keys(out).length ? out : undefined;
}

function printDiscovered(connector: ConnectorView, d: { server: string | null; protocol?: string | null; tools: number; needsKey: boolean; needsSignIn?: boolean; added: string[]; changed: string[]; removed: string[]; skipped: number }): void {
  if (d.needsSignIn) {
    // Its own sign-in: no app of yours, no key; its tools are listed once you've signed in.
    console.log(`Installed ${connector.label} (${connector.url}) without tools yet: sign in to it as you, and they are listed then.`);
    console.log(`  invincible connector signin ${connector.id} --redirect <your app's address>/oauth/callback   (or Sign in on its card in Connectors, in the app)`);
    return;
  }
  if (d.needsKey) {
    console.log(`Installed ${connector.label} (${connector.url}) without tools yet: it needs its key first.`);
    console.log(`  invincible secret set ${connector.secret} --connector ${connector.id}   then   invincible connector refresh ${connector.id}`);
    return;
  }
  const about = plainLine([d.server, d.protocol ? `MCP ${d.protocol}` : null].filter(Boolean).join(", "));
  console.log(`${connector.label}${about ? ` (${about})` : ""}: ${d.tools} tools${d.skipped ? `, ${d.skipped} left out` : ""}.`);
  if (d.added.length) console.log(`  new: ${plainLine(d.added.join(", "))}`);
  if (d.changed.length) console.log(bold(`  changed on the server since you installed it: ${plainLine(d.changed.join(", "))} (your classes stay; orders on them stop applying)`));
  if (d.removed.length) console.log(`  gone: ${plainLine(d.removed.join(", "))}`);
  for (const t of connector.tools) {
    const claimed = t.hints?.readOnly ? "says read-only" : t.hints?.destructive ? "says destructive" : "no hints";
    console.log(`  ${t.name.padEnd(28)} ${(t.asks ? bold(`${t.class}: asks you`) : t.class).padEnd(tty ? 26 : 18)} ${dim(claimed)}`);
  }
  console.log(dim(`\n  The server's hints only propose a class. Change one: invincible connector refresh ${connector.id} --class <tool>=read|create|modify|outward|delete`));
}

async function taskFrom(api: Api, flags: Flags): Promise<LoopTask | undefined> {
  const kinds = ["heartbeat", "run", "call", "tell"].filter((k) => flags[k] !== undefined || (k === "tell" && flags.say !== undefined));
  if (kinds.length > 1) throw new Error("give one of --heartbeat, --run, --call or --tell");
  // Tell you: a notice each run, with what woke it (and your words, --say "…").
  if (flags.tell || str(flags, "say")) return { kind: "tell", ...(str(flags, "say") ? { text: str(flags, "say")! } : {}) };
  if (flags.heartbeat) return { kind: "heartbeat", ...(str(flags, "checklist") ? { checklist: str(flags, "checklist")! } : {}) };
  if (str(flags, "run")) {
    const steps = str(flags, "steps");
    return {
      kind: "run",
      goal: str(flags, "run")!,
      network: (str(flags, "net") ?? "isolated") as "isolated" | "gateway" | "online",
      ...(steps ? { maxSteps: Number(steps) } : {}),
      ...(list(flags, "gate").length ? { gates: list(flags, "gate") } : {}),
    };
  }
  if (str(flags, "call")) {
    const [connector, ...rest] = str(flags, "call")!.split(".");
    const tool = rest.join(".");
    if (!connector || !tool) throw new Error("--call takes <connector>.<tool>, e.g. github.notifications");
    return { kind: "call", connector, tool, args: await toolArgs(api, connector, tool, flags) };
  }
  if (str(flags, "checklist") !== undefined) return { kind: "heartbeat", checklist: str(flags, "checklist")! };
  return undefined;
}

/** A while from now (`--in 2h`), as the wall-clock time it will be in a zone, to the minute after: `2026-11-24 23:08`. */
function wallIn(text: string, tz: string, now: number): string {
  const m = /^(\d{1,4})\s*([mhd])$/.exec(text.trim());
  if (!m) throw new Error('--in takes minutes, hours or days, such as "45m", "2h" or "1d"');
  const at = Math.ceil((now + Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"]) / 60_000) * 60_000;
  const p = zonedParts(at, tz);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}

export async function loopCommand(api: Api, sub: string | undefined, rest: string[], flags: Flags, opts: { now?: () => number } = {}): Promise<void> {
  const name = rest[0];
  switch (sub) {
    case undefined:
    case "ls": {
      const { loops } = await api.call<{ loops: LoopView[] }>("loops");
      if (!loops.length) console.log('No loops yet. Try: invincible loop add morning --cron "0 7 * * 1-5" --tz Europe/Copenhagen --run "…"');
      for (const loop of loops) {
        const state = loop.enabled ? (loop.running ? bold("running") : "on") : dim("paused");
        const when_ = loop.schedule === "never" ? "only when woken" : `${loop.schedule}${loop.tz !== "UTC" ? ` (${loop.tz})` : ""}`;
        console.log(`  ${bold(loop.name.padEnd(16))} ${state.padEnd(tty ? 7 : 7)}  ${when_} on ${loop.onName ?? loop.on.slice(0, 12)}`);
        console.log(`  ${" ".repeat(16)} ${dim(describeTask(loop.task))}${loop.problem ? `  ${bold(loop.problem)}` : ""}`);
        if (loop.wakes.length) console.log(`  ${" ".repeat(16)} ${dim(describeWakes(loop.wakes, loop.cooldownMs))}`);
        console.log(`  ${" ".repeat(16)} ${dim(`next ${loop.enabled ? when(loop.next) : "—"}`)}${loop.last ? dim(` · last ${MARK[loop.last.status]} ${loop.last.summary.split("\n")[0]!.slice(0, 80)}`) : ""}`);
      }
      return;
    }
    case "drafts": {
      const { drafts } = await api.call<{ drafts: LoopDraftView[] }>("loopDrafts");
      if (!drafts.length) console.log("No drafts. Ask your agent in chat for something on a schedule, and its draft waits here for you.");
      for (const draft of drafts) {
        console.log(`  ${bold(draft.id)}  ${bold(draft.name)}: ${draft.schedule}${draft.tz !== "UTC" ? ` (${draft.tz})` : ""}${draft.on ? ` on ${draft.on}` : ""}${draft.replaces ? dim(" (replaces your loop of that name)") : ""}`);
        console.log(`  ${" ".repeat(draft.id.length)}  ${dim(describeTask(draft.task))}`);
        if (draft.wakes.length) console.log(`  ${" ".repeat(draft.id.length)}  ${dim(describeWakes(draft.wakes, draft.cooldownMs))}`);
        if (draft.why) console.log(`  ${" ".repeat(draft.id.length)}  ${dim(`why: ${draft.why}`)}`);
      }
      if (drafts.length) console.log(dim("Add one: invincible loop add --draft <id> · dismiss one: invincible loop dismiss <id>"));
      return;
    }
    case "dismiss": {
      if (!name) throw new Error("usage: invincible loop dismiss <draft id>");
      await api.call("dismissLoopDraft", { id: name });
      console.log("Dismissed. Nothing was added.");
      return;
    }
    case "add":
    case "set": {
      // A draft the primary made when you asked in chat: added as it drafted it (where it runs may still be given).
      if (sub === "add" && str(flags, "draft")) {
        const { drafts } = await api.call<{ drafts: LoopDraftView[] }>("loopDrafts");
        const draft = drafts.find((d) => d.id === str(flags, "draft"));
        if (!draft) throw new Error(`no draft ${str(flags, "draft")} (it was added, dismissed, or a week went by): invincible loop drafts`);
        const on = str(flags, "on") ?? draft.on;
        const { loop, hookSecret } = await api.call<{ loop: LoopView; hookSecret?: string }>("setLoop", {
          name: draft.name,
          schedule: draft.schedule,
          tz: draft.tz,
          task: draft.task,
          ...(draft.wakes.length ? { wakes: draft.wakes } : {}),
          ...(draft.cooldownMs ? { cooldownMs: draft.cooldownMs } : {}),
          ...(on ? { on } : {}),
          ...(draft.label ? { label: draft.label } : {}),
          draft: draft.id,
        });
        printSet(loop, hookSecret);
        return;
      }
      if (!name) throw new Error(`usage: invincible loop ${sub} <name> (--every 30m | --cron "0 7 * * *" | --at "2026-11-25 09:00" | --in 2h | --wake …) [--tz Zone] [--on node] (--heartbeat | --run "goal" | --call connector.tool [--arg k=v] | --tell)`);
      const every = str(flags, "every");
      const cron = str(flags, "cron");
      const at = str(flags, "at");
      const later = str(flags, "in");
      if ([every, cron, at, later].filter((given) => given !== undefined).length > 1) throw new Error("give one of --every, --cron, --at or --in");
      const wakes = flags["no-wakes"] ? [] : list(flags, "wake").length ? list(flags, "wake").map(parseWake) : undefined;
      // Once (a reminder, a look later): at a time in your zone, this terminal's unless --tz says another.
      const tz = str(flags, "tz") ?? (at !== undefined || later !== undefined ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" : undefined);
      const once = at !== undefined ? `at ${at}` : later !== undefined ? `at ${wallIn(later, tz!, (opts.now ?? Date.now)())}` : undefined;
      // Something to wake it and no schedule: it runs only when woken.
      const schedule = every ? `every ${every}` : (cron ?? once ?? (sub === "add" && wakes?.length ? "never" : undefined));
      const task = await taskFrom(api, flags);
      if (sub === "add" && (!schedule || !task)) throw new Error("a new loop needs --every, --cron, --at, --in or something to wake it (--wake), and --heartbeat, --run, --call or --tell");
      const cooldownMs = cooldownFrom(flags);
      const { loop, hookSecret } = await api.call<{ loop: LoopView; hookSecret?: string }>("setLoop", {
        name,
        ...(schedule ? { schedule } : {}),
        ...(tz ? { tz } : {}),
        ...(str(flags, "on") ? { on: str(flags, "on") } : {}),
        ...(task ? { task } : {}),
        ...(wakes ? { wakes } : {}),
        ...(cooldownMs ? { cooldownMs } : {}),
        ...(str(flags, "label") ? { label: str(flags, "label") } : {}),
      });
      printSet(loop, hookSecret);
      return;
    }
    case "hook": {
      if (!name) throw new Error("usage: invincible loop hook <name>   (a new secret for its webhook; the old one stops working)");
      const hook = await api.call<{ path: string; node: string; secret: string }>("loopHook", { name });
      printHook(hook.path, hook.secret, hook.node);
      return;
    }
    case "pause":
    case "resume": {
      if (!name) throw new Error(`usage: invincible loop ${sub} <name>`);
      await api.call("setLoop", { name, enabled: sub === "resume" });
      console.log(sub === "pause" ? `Paused ${name}.` : `Resumed ${name}.`);
      return;
    }
    case "rm": {
      if (!name) throw new Error("usage: invincible loop rm <name>");
      await api.call("removeLoop", { name });
      console.log(`Removed ${name}. Its runs stay in the mind's history.`);
      return;
    }
    case "run": {
      if (!name) throw new Error("usage: invincible loop run <name>");
      const result = await api.call<{ run: string; node: string }>("runLoop", { name });
      console.log(`Started ${name} on ${result.node} (run ${result.run}). See it with: invincible loop runs ${name}`);
      return;
    }
    case "runs": {
      const { runs } = await api.call<{ runs: LoopRunView[] }>("loopRuns", { ...(name ? { name } : {}), limit: Number(str(flags, "limit") ?? 10) });
      if (!runs.length) console.log(name ? `${name} hasn't run yet.` : "No loop has run yet.");
      for (const run of runs.reverse()) printRun(run, name ? undefined : run.loop);
      return;
    }
    default:
      throw new Error("usage: invincible loop ls | add | set | pause | resume | rm | run | runs | hook | drafts | dismiss");
  }
}

/** `invincible self-action [on|off]`: whether it fixes what's safe itself after each heartbeat, and what it fixed. */
export async function selfActionCommand(api: Api, sub: string | undefined): Promise<void> {
  if (sub !== undefined && sub !== "on" && sub !== "off") throw new Error("usage: invincible self-action [on|off]");
  const view = sub ? await api.call<SelfActionView>("setSelfAction", { on: sub === "on" }) : await api.call<SelfActionView>("selfAction");
  console.log(`Self-action is ${bold(view.on ? "on" : "off")}${view.heartbeats.length ? dim(` (after each run of ${view.heartbeats.join(", ")})`) : dim(" (there's no heartbeat loop for it to follow)")}.`);
  console.log(view.on ? "After each heartbeat your agent fixes these itself, and asks you about everything else:" : "Your agent only reports; these would wait for you too:");
  for (const a of view.allowlist) console.log(`  ${bold(a.kind.padEnd(16))} ${dim(`${a.class}: ${a.why}`)}`);
  if (view.recent.length) {
    console.log("\nWhat it fixed lately:");
    for (const e of view.recent.slice(0, 10)) console.log(`  ${dim(new Date(Number(e.hlc.slice(0, 15))).toLocaleString())} ${e.reason?.startsWith("Your agent's own fix didn't") ? "✗" : "✓"} ${e.detail ?? e.target}`);
  }
}

export async function heartbeatCommand(api: Api): Promise<void> {
  const { node, findings } = await api.call<{ node: string; findings: FindingView[] }>("heartbeat", {});
  if (!findings.length) console.log(`✓ All quiet, as seen from ${node}.`);
  for (const f of findings) console.log(`  ${MARK[f.severity]} ${bold(f.title)}\n      ${f.body}`);
}

export async function noticeCommand(api: Api, sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  if (sub === "dismiss") {
    if (!rest[0]) throw new Error("usage: invincible notice dismiss <key>");
    await api.call("dismissNotice", { key: rest[0] });
    console.log("Dismissed. It stays quiet until it changes.");
    return;
  }
  const { notices } = await api.call<{ notices: NoticeView[] }>("notices");
  const shown = flags.all ? notices : notices.filter((n) => !n.dismissed);
  if (!shown.length) console.log("Nothing needs you.");
  for (const n of shown) console.log(`  ${MARK[n.severity]} ${bold(n.title)}${n.dismissed ? dim(" (dismissed)") : ""}  ${dim(n.key)}\n      ${n.body}`);
}

/** How long `connector signin` waits for you to finish signing in at the provider's page. */
const SIGN_IN_WAIT_MS = 10 * 60_000;

/** A review as you read it before your yes: the package, who publishes it, its pin, what it may reach, its tools and their classes. */
export function printReview(r: PackageReviewView): void {
  const p = r.package;
  const sep = p.registry === "pypi" ? "==" : p.registry === "oci" ? ":" : "@";
  const ns = r.publisher.namespace;
  // (Each whole, on a line of its own: what it is started with is all of it, and one with a space isn't two.)
  const args = (said: readonly string[], before: string) => {
    for (const arg of said) console.log(`${before}${JSON.stringify(arg)}`);
  };
  console.log(`${bold(`Review of ${r.id}`)} (${r.kind === "update" ? "an update" : "new"}): ${line(r.label, 64)}${r.description ? dim(` — ${line(r.description, 500)}`) : ""}`);
  console.log(`  package    ${p.registry}:${p.name}${sep}${p.version}`);
  console.log(`  publisher  ${[r.publisher.registry, r.publisher.maintainers.length ? `maintainers ${line(r.publisher.maintainers.join(", "), 400)}` : null, ns ? `registry name ${line(ns.namespace, 200)} (${ns.verified === "github" ? `checked by GitHub: ${line(ns.who, 200)}` : `checked by its domain: ${line(ns.who, 200)}`})` : null].filter(Boolean).join(" · ")}`);
  console.log(`  digest     ${p.digest}${p.file ? ` (${p.file})` : ""}`);
  if (p.lock) console.log(`  lock       ${p.lock.digest} · ${p.lock.packages} package${p.lock.packages === 1 ? "" : "s"} with their digests`);
  console.log(`  command    ${p.command ?? "(its image's own)"}${p.args.length ? `, with ${p.args.length} argument${p.args.length === 1 ? "" : "s"}:` : ""}`);
  args(p.args, "             ");
  if (r.runs) {
    // (What its image says of itself: its Cmd is run where you give it no arguments.)
    const { entrypoint, cmd } = r.runs;
    const own = !p.args.length && cmd.length > 0;
    console.log(`  runs       ${entrypoint.length ? "its Entrypoint:" : own ? "its Cmd:" : "nothing its image says"}${cmd.length && !own ? dim(" (its Cmd isn't run: your arguments are)") : ""}`);
    args(entrypoint, "             ");
    if (own && entrypoint.length) console.log("             then its Cmd:");
    if (own) args(cmd, "             ");
    for (const [i, { name, value }] of r.runs.env.entries()) console.log(`  ${i ? "    " : "sets"}       ${plainLine(name)}=${plainLine(value)}`);
  }
  const env = Object.entries(p.env);
  console.log(`  env        ${env.length ? env.map(([name, ref]) => `${name} ← vault ${ref.secret}${ref.optional ? " (optional)" : ""}`).join(", ") : "none"}`);
  console.log(`  reach      ${p.reach.length ? `${p.reach.join(", ")}, through the node's proxy alone` : "none: no network at all"}`);
  const limits = { cpus: 1, memoryMb: 512, idleMinutes: 10, ...p.limits };
  console.log(`  caps       ${limits.cpus} CPU · ${limits.memoryMb} MB · stopped after ${limits.idleMinutes} idle minutes`);
  if (r.changes) {
    const c = r.changes;
    const names = (said: readonly string[]) => line(said.join(", "), 4_000);
    const said = [
      c.version ? `version ${c.version[0]} → ${c.version[1]}` : null,
      c.digest ? "a new digest: other code" : null,
      c.lock ? "new dependencies (lock)" : null,
      c.command ? `command ${c.command[0] ?? "its own"} → ${c.command[1] ?? "its own"}` : null,
      c.limits ? "its caps" : null,
      c.reach.added.length ? `reaches ${names(c.reach.added)} too` : null,
      c.reach.removed.length ? `no longer ${names(c.reach.removed)}` : null,
      c.env.added.length ? `env ${names(c.env.added)} added` : null,
      c.env.removed.length ? `env ${names(c.env.removed)} gone` : null,
      c.env.changed.length ? `env ${names(c.env.changed)} from another secret, or no longer optional as it was` : null,
      c.added.length ? `new tools: ${names(c.added)}` : null,
      c.changed.length ? `tools that aren't what you reviewed: ${names(c.changed)}` : null,
      c.removed.length ? `tools gone: ${names(c.removed)}` : null,
    ].filter((what) => what !== null);
    console.log(`  ${bold("changed")}    ${said.length ? said[0] : c.args ? "its arguments" : "nothing: it is what you reviewed"}`);
    for (const what of said.slice(1)) console.log(`             ${what}`);
    if (c.args) {
      console.log(`             arguments, from ${c.args[0].length || "none"}:`);
      args(c.args[0], "               ");
      console.log(`             to ${c.args[1].length || "none"}:`);
      args(c.args[1], "               ");
    }
  }
  for (const offer of r.offers) console.log(`  ${bold("suggested")}  ${line(offer, 20_000)} (by its registry's entry; yours stays as it is)`);
  for (const out of r.leftOut) console.log(`  not kept: ${line(out.name, 64)} (${line(out.why, 200)})`);
  if (r.problem) console.log(`  ${bold("problem")}    ${line(r.problem)}`);
  console.log(`\n  ${r.tools.length} tool${r.tools.length === 1 ? "" : "s"}, as it listed them in its sandbox (${r.server ? line(r.server, 128) : "it didn't say what it is"}); their words are its own:`);
  for (const t of r.tools) {
    const asks = t.class === "outward" || t.class === "delete";
    console.log(`    ${bold(line(t.name, 48).padEnd(22))} ${t.class.padEnd(8)} ${asks ? "asks you  " : "runs freely"}${t.change ? bold(` (${t.change})`) : ""}${t.claims === t.class ? "" : dim(` (it claims ${t.claims})`)}  ${dim(line(t.description))}`);
  }
  console.log(`\n  A tool's whole definition, as it is pinned: invincible connector review ${r.id} --tool <name>`);
  console.log(`  Approve exactly this: invincible connector review ${r.id} --approve ${r.review} [--claims] [--class <tool>=read|create|modify|outward|delete …]`);
  console.log(dim(`  (--claims takes its claim for each new tool; each asks you otherwise.) Or leave it: invincible connector review ${r.id} --dismiss`));
}

/** `--env NAME=secret` (a ? after the name: optional), `--reach`, `--arg`, the caps: a package's review as you name it. */
function packageFlags(flags: Flags): Record<string, unknown> {
  const env: Record<string, { secret: string; optional?: true }> = {};
  for (const pair of list(flags, "env")) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`--env takes NAME=<vault secret> (NAME?= when it's optional), not "${pair}": values come from the vault, never typed here`);
    const name = pair.slice(0, at);
    env[name.replace(/\?$/, "")] = { secret: pair.slice(at + 1), ...(name.endsWith("?") ? { optional: true as const } : {}) };
  }
  const number = (key: string) => (str(flags, key) !== undefined ? Number(str(flags, key)) : undefined);
  const limits = { ...(number("cpus") !== undefined ? { cpus: number("cpus") } : {}), ...(number("memory-mb") !== undefined ? { memoryMb: number("memory-mb") } : {}), ...(number("idle-minutes") !== undefined ? { idleMinutes: number("idle-minutes") } : {}) };
  return {
    ...(str(flags, "digest") ? { digest: str(flags, "digest") } : {}),
    ...(str(flags, "command") ? { command: str(flags, "command") } : {}),
    ...(list(flags, "arg").length ? { args: list(flags, "arg") } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(list(flags, "reach").length ? { reach: list(flags, "reach") } : {}),
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(str(flags, "label") ? { label: str(flags, "label") } : {}),
  };
}

/** A registry's server in a few lines: what it is, who publishes it, and how it is added. */
function printServer(s: RegistrySearchView["servers"][number]): void {
  const who = s.publisher.verified === "github" ? `GitHub ${line(s.publisher.who, 200)}` : line(s.publisher.who, 200);
  const name = line(s.name, 200);
  const ways = [...(s.remotes.length ? ["hosted"] : []), ...s.packages.map((p) => p.registry)];
  // (Its badge first, at the line's beginning: nothing it says of itself is printed there.)
  console.log(`  ${s.featured ? bold("★ featured  ") : ""}${bold(name)} ${dim(line(s.version, 64))}${s.status === "deprecated" ? bold("  deprecated") : ""}`);
  console.log(`      ${line(s.title, 128)}: ${line(s.description, 500)}`);
  console.log(dim(`      by ${who} (checked by the registry) · ${ways.join(", ") || "nothing that runs here"}${s.others.length ? ` · also ${line(s.others.join(", "), 200)}` : ""}`));
  const id = (name.split("/")[1] ?? name).toLowerCase().replace(/^server-|-mcp$|^mcp-|-server$/g, "").replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40) || "server";
  if (s.packages.some((p) => p.pinned)) console.log(dim(`      in a sandbox of its own: invincible connector add ${id} --registry ${name}`));
  if (s.remotes[0]) console.log(dim(`      hosted: invincible connector add ${id} --mcp ${line(s.remotes[0].url, 300)}`));
}

export async function connectorCommand(node: Api, sub: string | undefined, rest: string[], flags: Flags, readHidden?: (prompt: string) => Promise<string>, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<void> {
  // (A call's answer going to a file or a pipe is its service's own bytes, and so is a resource's, which may be saved from a
  // terminal too; at a terminal it is plain, as all the rest is.)
  const api: Api = { call: async <T = any>(name: RouteName, input?: unknown) => ((answer) => (name === "readConnectorResource" || (name === "callConnector" && !process.stdout.isTTY) ? answer : plain(answer)))(await node.call<T>(name, input)) };
  switch (sub) {
    case undefined:
    case "ls": {
      const { connectors } = await api.call<{ connectors: ConnectorView[] }>("connectors");
      for (const c of connectors) {
        const key = c.oauth
          ? c.key === "ready"
            ? `signed in${c.oauth.account ? ` as ${c.oauth.account}` : ""} ✓`
            : c.oauth.provider === "mcp"
              ? // A hosted MCP server's own sign-in: no app of yours.
                `not signed in: invincible connector signin ${c.id} --redirect <your app's address>/oauth/callback`
              : c.key === "signed-out"
                ? `not signed in: invincible connector signin ${c.id}`
                : `needs your app: invincible connector app ${c.id}`
          : ({ "none-needed": "no key needed", ready: "key ✓", missing: "needs a key", "optional-missing": "no key (public only)", "wrong-origin": "key pinned elsewhere" }[c.key] ?? c.key);
        // A package's server: what it runs from, and where its sandbox stands, instead of an address it hasn't.
        const where = c.package ? `${c.package.registry}:${c.package.name} ${c.package.version} (sandbox ${c.package.sandbox.state}${c.package.review ? `; an update waits: invincible connector review ${c.id}` : ""})` : (c.origin ?? dim("(your address)"));
        const said = c.package ? ({ "none-needed": "no env needed", ready: "env ✓", missing: "needs its env (invincible connector tools)", "wrong-origin": "a secret entered for something else" }[c.key] ?? c.key) : key;
        console.log(`  ${bold(c.id.padEnd(16))} ${(c.installed ? "installed" : dim("available")).padEnd(tty ? 18 : 9)} ${where}  ${c.installed ? said : ""}`);
        if (c.problem) console.log(`      ${bold(plainLine(c.problem))}`);
        // An MCP server that asks for more than you allowed it (a step-up): allowed only by signing in again.
        if (c.key === "ready" && c.oauth?.wants?.length) console.log(`      ${bold(`asks for more: ${plainLine(c.oauth.wants.join(" "))}`)} · invincible connector signin ${c.id} --redirect <your app's address>/oauth/callback`);
      }
      console.log(dim("\n  invincible connector add <id> · invincible connector tools <id> · invincible connector call <id>.<tool> --arg k=v"));
      const { requests } = await api.call<{ requests: ConnectorRequestView[] }>("connectorRequests").catch(() => ({ requests: [] as ConnectorRequestView[] }));
      if (requests.length) console.log(bold(`  ${requests.length} asked for by an agent: invincible connector requests`));
      return;
    }
    case "requests": {
      const { requests } = await api.call<{ requests: ConnectorRequestView[] }>("connectorRequests");
      if (!requests.length) console.log("No agent is asking for a connector. When one needs a service it doesn't have, its request waits here.");
      for (const request of requests) {
        const pad = " ".repeat(request.id.length);
        console.log(`  ${bold(request.id)}  ${bold(request.label ?? request.connector)}, ${request.access ? `${request.by} asks to use it` : `asked by ${request.by === "Your agent" ? "your agent" : request.by}`}`);
        console.log(`  ${pad}  ${dim(`why: ${request.why}`)}`);
        const how = request.access
          ? `let them: invincible connector allow ${request.connector} ${request.agent}`
          : request.label
            ? `add it: invincible connector add ${request.connector}`
            : `not one your agent ships: add it as an MCP server (invincible connector add ${request.connector} --mcp <url>) or from a manifest`;
        console.log(`  ${pad}  ${dim(how)}`);
      }
      if (requests.length) console.log(dim("Dismiss one: invincible connector dismiss <id>"));
      return;
    }
    case "allow":
    case "disallow": {
      if (!rest[0] || !rest[1]) throw new Error(`usage: invincible connector ${sub} <id> <agent> (an agent's label, as invincible connector requests shows it)`);
      const { connector } = await api.call<{ connector: ConnectorView }>("setConnectorAccess", { id: rest[0], agent: rest[1], allow: sub === "allow" });
      if (rest[1] === "*") {
        console.log(sub === "allow" ? `Every agent may use ${connector.label} now.` : `${connector.label} is the primary's alone now: any other agent asks first, and you let one with invincible connector allow ${connector.id} <agent>.`);
        return;
      }
      console.log(sub === "allow" ? `${rest[1]} may use ${connector.label} now.` : `${rest[1]} may not use ${connector.label} any more: it asks first.`);
      return;
    }
    case "reads": {
      const [id, on] = rest;
      if (!id || (on !== "on" && on !== "off")) throw new Error("usage: invincible connector reads <id> on|off (whether agents may read what an MCP server offers besides its tools)");
      const { connector } = await api.call<{ connector: ConnectorView }>("setConnectorReads", { id, agents: on === "on" });
      console.log(on === "on" ? `Your agents may read ${connector.label}'s resources and take its prompts now, unasked: what they ask for, and a prompt's arguments, go to the server.` : `What ${connector.label} offers besides its tools is yours alone to read.`);
      return;
    }
    case "app": {
      // The app you registered with Google or Microsoft: its client id, and Google's secret, typed hidden.
      const [id] = rest;
      const client = str(flags, "client-id");
      if (!id || !client) throw new Error("usage: invincible connector app <id> --client-id <id> (Google's secret is asked for, hidden)");
      const c = (await api.call<{ connectors: ConnectorView[] }>("connectors")).connectors.find((x) => x.id === id && x.installed);
      if (!c?.oauth) throw new Error(`${id} isn't an installed connector that signs in`);
      const secret = c.oauth.provider === "google" ? await (readHidden ?? (() => Promise.reject(new Error("no way to ask for the secret here"))))("Its client secret (hidden): ") : undefined;
      const { connector } = await api.call<{ connector: ConnectorView }>("setOAuthApp", { connector: id, client, ...(secret ? { secret } : {}) });
      console.log(`Sealed ${connector.label}'s app. Sign in: invincible connector signin ${id}${c.oauth.provider === "google" ? " --redirect <your app's address>/oauth/callback" : ""}`);
      return;
    }
    case "signin": {
      const [id] = rest;
      if (!id) throw new Error("usage: invincible connector signin <id> [--redirect <your app's address>/oauth/callback] (Google returns there)");
      const redirect = str(flags, "redirect");
      const started = await api.call<{ flow: "code"; url: string; said?: string } | { flow: "device"; code: string; url: string; expires: number }>("oauthStart", { connector: id, ...(redirect ? { redirect } : {}) });
      // (Whose sign-in it is, where a server names it: read before its page is opened.)
      if (started.flow === "code" && started.said) console.log(bold(plainLine(started.said)));
      if (started.flow === "code") console.log(`Open this page, choose your account and allow it:\n  ${plainLine(started.url)}\nIt comes back to ${redirect}, which says when you're signed in.`);
      else console.log(`Open ${started.url} and type the code ${bold(started.code)}. This waits while you do.`);
      // Watched until it's done (or the wait ends): its card says when it's signed in, and as whom.
      for (const until = Date.now() + SIGN_IN_WAIT_MS; Date.now() < until; await sleep(3000)) {
        const c = (await api.call<{ connectors: ConnectorView[] }>("connectors")).connectors.find((x) => x.id === id);
        if (c?.key === "ready") {
          console.log(`Signed in${c.oauth?.account ? ` as ${c.oauth.account}` : ""}.`);
          return;
        }
      }
      throw new Error("Not signed in yet, and this stopped waiting: invincible connector ls says when it is");
    }
    case "signout": {
      if (!rest[0]) throw new Error("usage: invincible connector signout <id>");
      const { connector } = await api.call<{ connector: ConnectorView }>("oauthSignOut", { connector: rest[0] });
      console.log(
        connector.oauth?.provider === "mcp"
          ? `Signed out of ${connector.label}. Sign in again with invincible connector signin ${connector.id} --redirect <your app's address>/oauth/callback.`
          : `Signed out of ${connector.label}. The app you registered stays; sign in again with invincible connector signin ${connector.id}.`,
      );
      return;
    }
    case "dismiss": {
      if (!rest[0]) throw new Error("usage: invincible connector dismiss <request id> (invincible connector requests lists them)");
      await api.call("dismissConnectorRequest", { id: rest[0] });
      console.log("Dismissed. Nothing was added.");
      return;
    }
    case "search": {
      // The official MCP Registry, from the node's cache: hosted servers and packages, who publishes each, how to add it.
      const query = rest.join(" ").trim();
      let found = await api.call<RegistrySearchView>("connectorRegistry", { query, ...(str(flags, "cursor") ? { cursor: str(flags, "cursor") } : {}) });
      for (let tries = 0; found.pending && tries < 6; tries++) {
        if (tries === 0) console.error(dim("Asking the MCP Registry…"));
        await sleep(1500);
        found = await api.call<RegistrySearchView>("connectorRegistry", { query, ...(str(flags, "cursor") ? { cursor: str(flags, "cursor") } : {}) });
      }
      if (found.problem) console.log(bold(line(found.problem, 400)));
      if (found.pending) console.log("The registry hasn't answered yet: ask again in a moment.");
      else if (!found.servers.length && !found.problem) console.log(`Nothing in the MCP Registry is named like "${query}".`);
      const featured = [...found.servers].sort((a, b) => Number(!!b.featured) - Number(!!a.featured));
      for (const server of featured) printServer(server);
      if (found.stale) console.log(dim("  (from the node's cache; a fresh answer is on its way)"));
      if (found.next) console.log(dim(`  More: invincible connector search ${query} --cursor ${line(found.next, 300)}`));
      return;
    }
    case "review": {
      const [id] = rest;
      if (!id) {
        const { reviews } = await api.call<{ reviews: PackageReviewView[] }>("packageReviews");
        if (!reviews.length) console.log("No review waits. Add a package's server with invincible connector add <id> --package <ref> or --registry <name>.");
        for (const r of reviews) console.log(`  ${bold(r.id.padEnd(16))} ${r.kind === "update" ? "an update" : "new"}  ${r.package.registry}:${r.package.name} ${r.package.version}  ${dim(`prepared on ${r.node}`)}`);
        return;
      }
      if (flags.dismiss) {
        await api.call("dismissPackageReview", { id });
        console.log(`Left ${id}'s review. Nothing was installed${(await api.call<{ connectors: ConnectorView[] }>("connectors")).connectors.some((c) => c.id === id && c.installed) ? "; the version you reviewed before runs as it did" : ""}.`);
        return;
      }
      const approving = str(flags, "approve");
      if (flags.approve === true) throw new Error(`--approve takes the review's digest, as the review shows it: invincible connector review ${id} says it`);
      if (approving) {
        // (--claims: for each tool you haven't classed, the class its server claims for it. Yours for a tool is yours.)
        const waiting = flags.claims ? (await api.call<{ reviews: PackageReviewView[] }>("packageReviews")).reviews.find((r) => r.id === id) : undefined;
        const classes = { ...Object.fromEntries((waiting?.tools ?? []).filter((t) => waiting!.kind === "new" || t.change === "added").map((t) => [t.name, t.claims])), ...classFlags(flags) };
        const { connector } = await api.call<{ connector: ConnectorView }>("approvePackage", { id, review: approving, ...(Object.keys(classes).length ? { classes } : {}) });
        const asks = connector.tools.filter((t) => t.asks).length;
        console.log(`Installed ${connector.label}: ${connector.package?.registry}:${connector.package?.name} ${connector.package?.version}, ${connector.tools.length} tools (${asks} ask you, ${connector.tools.length - asks} run freely).`);
        const missing = connector.package?.env.filter((e) => e.state !== "set" && !e.optional) ?? [];
        for (const e of missing) console.log(`  Its ${e.name}: invincible secret set ${e.secret} --connector ${connector.id}`);
        console.log(dim(`  Its sandbox starts at its first call and stops when idle. invincible connector tools ${connector.id}`));
        return;
      }
      const review = (await api.call<{ reviews: PackageReviewView[] }>("packageReviews")).reviews.find((r) => r.id === id);
      if (!review) throw new Error(`no review of ${id} waits: invincible connector add ${id} --package <ref>, or invincible connector update ${id}`);
      const named = str(flags, "tool");
      if (named === undefined) return printReview(review);
      const tool = review.tools.find((t) => plainLine(t.name) === plainLine(named));
      if (!tool) throw new Error(`the review of ${id} has no tool ${line(named, 64)}`);
      console.log(`${bold(line(tool.name, 64))}, as it is pinned (its words are its own):\n${tool.definition}`);
      return;
    }
    case "update": {
      if (!rest[0]) throw new Error("usage: invincible connector update <id> [--version <exact version>] [--arg …] [--env …] [--reach …]");
      console.error(dim("Installing it in a sandbox and listing its tools (its registry its only way out; no way out at all as it lists)…"));
      const { review } = await api.call<{ review: PackageReviewView }>("updatePackage", { id: rest[0], ...(str(flags, "version") ? { version: str(flags, "version") } : {}), ...packageFlags(flags) });
      printReview(review);
      return;
    }
    case "stop": {
      if (!rest[0]) throw new Error("usage: invincible connector stop <id> (a package's server: its sandbox stops now, and starts at its next call)");
      const { stopped } = await api.call<{ stopped: boolean }>("stopPackage", { id: rest[0] });
      console.log(stopped ? `Stopped ${rest[0]}'s sandbox. It starts again at its next call.` : `${rest[0]}'s sandbox wasn't running.`);
      return;
    }
    case "add": {
      // A package's MCP server: prepared for your review, installed as a connector only by your yes to it.
      const ref = str(flags, "package");
      const server = str(flags, "registry");
      if (ref || server) {
        const id = rest[0];
        if (!id) throw new Error("give it an id: invincible connector add <id> --package npm:<name>@<version> | --registry <server name>");
        const at = server?.lastIndexOf("@") ?? -1;
        const from = str(flags, "from");
        console.error(dim("Installing it in a sandbox and listing its tools (its registry its only way out; no way out at all as it lists)…"));
        const { review } = await api.call<{ review: PackageReviewView }>("reviewPackage", {
          id,
          ...(ref ? { ref } : { server: { name: at > 0 ? server!.slice(0, at) : server, ...(at > 0 ? { version: server!.slice(at + 1) } : {}), ...(from ? { registry: from } : {}) } }),
          ...packageFlags(flags),
        });
        printReview(review);
        return;
      }
      const file = str(flags, "manifest");
      if (file) {
        const manifest = JSON.parse(readFileSync(file, "utf8")) as { id?: string };
        const { connector } = await api.call<{ connector: ConnectorView }>("setConnector", { id: manifest.id ?? rest[0], manifest });
        console.log(`Installed ${connector.label} (${connector.tools.length} tools) for ${connector.origin}.`);
        if (connector.secret && connector.key !== "ready") console.log(`Its key: invincible secret set ${connector.secret} --connector ${connector.id}`);
        return;
      }
      const mcp = str(flags, "mcp");
      if (mcp) {
        const id = str(flags, "id") ?? rest[0] ?? new URL(mcp).hostname.split(".").filter((p) => !["mcp", "api", "www"].includes(p))[0]?.replace(/[^a-z0-9-]/g, "-");
        if (!id) throw new Error("give it an id: invincible connector add <id> --mcp <url>");
        const auth = str(flags, "auth");
        const { connector, discovered } = await api
          .call<{ connector: ConnectorView; discovered: Parameters<typeof printDiscovered>[1] }>("setConnector", {
            id,
            mcp: {
              url: mcp,
              ...(str(flags, "label") ? { label: str(flags, "label") } : {}),
              ...(auth ? { auth: auth.startsWith("header") ? "header" : auth, ...(auth.startsWith("header:") ? { header: auth.slice(7) } : {}) } : {}),
              ...(str(flags, "only") ? { only: str(flags, "only")!.split(",").filter(Boolean) } : {}),
              ...(classFlags(flags) ? { classes: classFlags(flags) } : {}),
            },
          })
          .catch((error: Error) => {
            if (/wants a key or a sign-in/.test(error.message)) error.message += ` (here: --auth bearer, --auth header:<name>, or --auth oauth)`;
            throw error;
          });
        printDiscovered(connector, discovered);
        return;
      }
      if (!rest[0]) throw new Error("usage: invincible connector add <id> [--origin url] [--owner org] | --manifest file.json | --mcp <url>");
      const owner = str(flags, "owner");
      if (owner && rest[0] !== "github") throw new Error("--owner goes with github: one more GitHub owner, with its own token");
      if (owner && !/^[A-Za-z0-9-]{1,39}$/.test(owner)) throw new Error("--owner is a GitHub user or organization name");
      // One more GitHub owner (a token per organization): the catalog's manifest under github-<owner>, with its own key.
      const own = owner ? `github-${owner.toLowerCase()}` : null;
      const { connector, discovered } = await api.call<{ connector: ConnectorView; discovered?: Parameters<typeof printDiscovered>[1] }>(
        "setConnector",
        own
          ? {
              id: own,
              manifest: {
                ...structuredClone(CATALOG.github!.manifest),
                id: own,
                label: `GitHub (${owner})`,
                description: `GitHub, with the token for ${owner}. ${CATALOG.github!.manifest.description ?? ""}`.trim(),
                auth: { secret: own, scheme: "bearer" },
              },
            }
          : { id: rest[0], ...(str(flags, "origin") ? { origin: str(flags, "origin") } : {}) },
      );
      if (discovered) {
        // A hosted MCP server from the library (core mcp-library.ts): its tools as listed, or its sign-in next.
        printDiscovered(connector, discovered);
        return;
      }
      console.log(`Installed ${connector.label} (${connector.tools.length} tools) for ${connector.origin}.`);
      if (connector.oauth) {
        // It signs in as you: the app you registered, then your sign-in (docs/MAIL.md for mail).
        console.log(`It signs in as you: invincible connector app ${connector.id} --client-id <id>, then invincible connector signin ${connector.id}${connector.keyHelp ? dim(`\n  (${connector.keyHelp})`) : ""}`);
      } else if (connector.secret && connector.key !== "ready") {
        console.log(`Its key${connector.key === "optional-missing" ? " (optional; public reads work without it)" : ""}: invincible secret set ${connector.secret} --connector ${connector.id}${connector.keyHelp ? dim(`\n  (${connector.keyHelp})`) : ""}`);
      }
      return;
    }
    case "refresh": {
      const { connectors } = await api.call<{ connectors: ConnectorView[] }>("connectors");
      const c = connectors.find((x) => x.id === rest[0] && x.installed);
      if (!c?.url) throw new Error(`usage: invincible connector refresh <id> (an installed MCP server)`);
      const { connector, discovered } = await api.call<{ connector: ConnectorView; discovered: Parameters<typeof printDiscovered>[1] }>("setConnector", {
        id: c.id,
        mcp: {
          url: c.url,
          ...(str(flags, "only") ? { only: str(flags, "only")!.split(",").filter(Boolean) } : {}),
          ...(classFlags(flags) ? { classes: classFlags(flags) } : {}),
        },
      });
      printDiscovered(connector, discovered);
      return;
    }
    case "rm": {
      if (!rest[0]) throw new Error("usage: invincible connector rm <id>");
      await api.call("removeConnector", { id: rest[0] });
      console.log(`Removed ${rest[0]}. Its key stays in the vault until you remove it.`);
      return;
    }
    case "tools": {
      // A tool the catalog has added, added on your word: only it, so its other tools and your orders over them stand.
      const adding = str(flags, "add");
      if (adding !== undefined) {
        const tools = adding.split(",").map((t) => t.trim()).filter(Boolean);
        if (!rest[0] || !tools.length) throw new Error("usage: invincible connector tools <id> --add <tool>[,<tool>…]");
        const { connector, added } = await api.call<{ connector: ConnectorView; added: string[] }>("addConnectorTools", { id: rest[0], tools });
        console.log(`Added to ${connector.label}: ${added.join(", ")}. Its other tools are as they were, and your standing orders over them stand.`);
        return;
      }
      // One tool named: that one whole, as its server defines it now.
      const [id, named] = rest[1] ? [rest[0], rest[1]] : (rest[0] ?? "").split(/\.(.+)/);
      if (id && named) {
        const t = await api.call<ConnectorToolDefinition>("connectorTool", { connector: id, tool: named });
        console.log(`  ${bold(`${t.connector}.${t.tool}`)}  ${t.asks ? bold(`(${t.class}: asks you)`) : dim(`(${t.class})`)}${t.changed ? `\n  ${bold("It differs on its server now from what you installed:")} invincible connector refresh ${t.connector} shows how.` : ""}`);
        // (Pretty-printed only where that is bounded: a server's schema nests as deep as it likes.)
        console.log(`\n${plainText(t.description)}\n\n${plainText(prettyJson(JSON.stringify(t.input) ?? "{}"))}`);
        return;
      }
      const { connectors } = await api.call<{ connectors: ConnectorView[] }>("connectors");
      const c = connectors.find((x) => x.id === rest[0]);
      if (!c) throw new Error(`no connector "${rest[0]}"`);
      if (c.url) console.log(dim(`  MCP server ${c.url}: tool descriptions come from the server (untrusted text)`));
      if (c.package) {
        const p = c.package;
        console.log(dim(`  ${p.registry}:${p.name} ${p.version} in a sandbox of its own on ${p.sandbox.node ?? "the node that calls it"} (${p.sandbox.state}${p.sandbox.why ? `: ${line(p.sandbox.why, 400)}` : ""}) · reach: ${p.reach.join(", ") || "none"} · tool descriptions are the server's (untrusted text)`));
        for (const e of p.env) if (e.state !== "set") console.log(`  ${e.optional ? "Optional" : bold("Needs")} ${e.name}: invincible secret set ${e.secret} --connector ${c.id}${e.state === "wrong-origin" ? " (the one in the vault was entered for something else)" : ""}`);
        if (p.sandbox.changed.length) console.log(bold(`  Not called until you review it again (they changed): ${p.sandbox.changed.join(", ")}`));
      }
      for (const t of c.tools) {
        const params = Object.entries(t.params).map(([k, p]) => `${p.required ? k : `[${k}]`}${p.type !== "string" ? `:${p.type}` : ""}`).join(" ");
        console.log(`  ${bold(`${c.id}.${t.name}`)} ${plainLine(params)}  ${t.asks ? bold(`(${t.class}: asks you)`) : dim(`(${t.class})`)}\n      ${line(t.description)}`);
      }
      if (c.newTools?.length) console.log(`\nNew in the catalog, yours to add (nothing adds one by itself): ${c.newTools.join(", ")}. Add one: invincible connector tools ${c.id} --add ${c.newTools[0]}`);
      return;
    }
    case "call": {
      const [connector, ...toolParts] = (rest[0] ?? "").split(".");
      const tool = toolParts.join(".");
      if (!connector || !tool) throw new Error("usage: invincible connector call <id>.<tool> [--arg key=value …]");
      const args = await toolArgs(api, connector, tool, flags);
      const outcome = await api.call<{
        status: string;
        action?: string;
        target: string;
        order?: { label: string };
        result?: { ok: boolean; status: number; body: string; truncated: boolean; mcp?: boolean; structured?: { shape: string; value: unknown; problem?: string } };
      }>("callConnector", {
        connector,
        tool,
        args,
        ...(str(flags, "why") ? { why: str(flags, "why") } : {}),
      });
      if (outcome.status === "asked") {
        console.log(`Filed for approval: action ${outcome.action}.`);
        return;
      }
      const result = outcome.result!;
      if (outcome.order) console.error(dim(`Sent under your standing order "${outcome.order.label}".`));
      console.error(dim(`${outcome.target} → ${result.mcp ? (result.ok ? "ok" : "tool error") : result.status}${result.truncated ? " (truncated)" : ""}`));
      // An MCP tool's structured answer: whether it has the shape its tool declares, and it in short.
      const shaped = result.structured;
      if (shaped) console.error(shaped.shape === "invalid" ? bold(`its structured answer doesn't have the shape its tool declares: ${shaped.problem ?? ""}`) : dim(`structured (${shaped.shape === "valid" ? "its declared shape" : "unchecked"}): ${compactValue(shaped.value)}`));
      // JSON pretty-printed where that is bounded (core's prettyJson); anything else, or past the bound, as it came.
      console.log(prettyJson(result.body));
      return;
    }
    case "resources": {
      // What MCP servers offer besides tools: one server's, or every one you have.
      const { servers } = await api.call<ConnectorResourcesView>("connectorResources", rest[0] ? { connector: rest[0] } : {});
      for (const server of servers) {
        console.log(`  ${bold(server.label)} ${dim(`(${server.connector})`)}${server.problem ? `  ${plainLine(server.problem)}` : !server.resources.length && !server.templates.length ? dim("  none") : ""}`);
        for (const r of server.resources) console.log(`      ${plainLine(r.uri)}  ${dim(plainLine(`${r.title ?? r.name}${r.description ? ` · ${r.description}` : ""}`))}`);
        for (const t of server.templates) console.log(`      ${plainLine(t.uriTemplate)}  ${dim(plainLine(`${t.title ?? t.name} (fill it in)${t.description ? ` · ${t.description}` : ""}`))}`);
      }
      console.log(dim("\n  Their words are the servers' own. Read one: invincible connector read <id> <uri>"));
      return;
    }
    case "read": {
      const [id, uri] = rest;
      if (!id || !uri) throw new Error("usage: invincible connector read <id> <uri> [--out file]");
      const { file } = await api.call<ConnectorResourceRead>("readConnectorResource", { connector: id, uri });
      const out = str(flags, "out");
      if (file.type !== "text/plain") {
        if (!out) throw new Error(`${uri} is a picture (${file.type}): save it with --out <file>`);
        writeFileSync(out, Buffer.from(file.data, "base64"));
        console.error(dim(`Saved ${file.type} to ${out}.`));
        return;
      }
      if (out) writeFileSync(out, file.text);
      else console.log(process.stdout.isTTY ? plain(file.text) : plainText(file.text));
      if (file.truncated) console.error(dim("(clipped: a resource comes in at 256 KB at most)"));
      return;
    }
    case "prompts": {
      const { servers } = await api.call<ConnectorPromptsView>("connectorPrompts", rest[0] ? { connector: rest[0] } : {});
      for (const server of servers) {
        console.log(`  ${bold(server.label)} ${dim(`(${server.connector})`)}${server.problem ? `  ${plainLine(server.problem)}` : !server.prompts.length ? dim("  none") : ""}`);
        for (const p of server.prompts) {
          const args = p.arguments.map((a) => (a.required ? a.name : `[${a.name}]`)).join(" ");
          console.log(`      ${bold(plainLine(p.name))}${args ? ` ${plainLine(args)}` : ""}  ${dim(plainLine(p.description ?? p.title ?? ""))}`);
        }
      }
      console.log(dim("\n  Take one: invincible connector prompt <id> <name> [--arg key=value …]"));
      return;
    }
    case "prompt": {
      const [id, name] = rest;
      if (!id || !name) throw new Error("usage: invincible connector prompt <id> <name> [--arg key=value …]");
      const args: Record<string, string> = {};
      for (const pair of list(flags, "arg")) {
        const at = pair.indexOf("=");
        if (at < 1) throw new Error(`--arg takes key=value, not "${pair}"`);
        args[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const taken = await api.call<ConnectorPromptTaken>("getConnectorPrompt", { connector: id, name, ...(Object.keys(args).length ? { args } : {}) });
      if (taken.description) console.error(dim(plainLine(taken.description)));
      console.log(plainText(taken.text));
      for (const file of taken.files) console.error(dim(`+ ${plainLine(file.name)} (${file.type}${file.type === "text/plain" ? `, ${file.text.length} characters` : ""}): it goes with the message when you take this prompt in the app`));
      return;
    }
    default:
      throw new Error("usage: invincible connector ls | search | add | review | update | stop | refresh | rm | tools | call | resources | read | prompts | prompt | reads | requests | dismiss | allow | disallow");
  }
}

export async function actionCommand(api: Api, sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  if (sub === "approve" || sub === "deny") {
    if (!rest[0]) throw new Error(`usage: invincible action ${sub} <id> [--note text]${sub === "approve" ? " [--edit key=text …]" : ""}`);
    // Your own words in its text, before your yes: --edit text="Hello, world" (each a text it already has).
    const edits: Record<string, string> = {};
    for (const pair of list(flags, "edit")) {
      const at = pair.indexOf("=");
      if (at < 1) throw new Error(`--edit takes key=text, not "${pair}"`);
      edits[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const edited = Object.keys(edits).length > 0;
    if (edited && sub !== "approve") throw new Error("an edit goes with a yes: invincible action approve <id> --edit key=text");
    // (A connected app's is said as the app's before your yes names it.)
    const asked = sub === "approve" ? (await api.call<{ actions: ActionView[] }>("actions")).actions.find((a) => a.id === rest[0]) : undefined;
    if (asked?.app) for (const line of appCallLines(asked)!) console.log(line);
    const { action } = await api.call<{ action: ActionView }>("decideAction", { id: rest[0], approve: sub === "approve", ...(asked?.app ? { app: asked.app.id } : {}), ...(str(flags, "note") ? { note: str(flags, "note") } : {}), ...(edited ? { edits } : {}) });
    console.log(sub === "approve" ? `Approved${edited ? ` as you edited it (sent as ${action.id})` : ""}: ${action.target}. The node that asked sends it once.` : "Declined. Nothing was sent.");
    return;
  }
  const { actions } = await api.call<{ actions: ActionView[] }>("actions");
  // An approval that expired unsent shows for a week: you approved it, and it didn't happen.
  const recent = (a: ActionView) => a.state === "lapsed" && a.sendBy !== null && a.sendBy > Date.now() - 7 * 24 * 60 * 60_000;
  // So does one whose outcome is unknown: it may have gone through.
  const unknown = (a: ActionView) => a.outcome === "unknown" && a.expires > Date.now() - 7 * 24 * 60 * 60_000;
  const shown = flags.all ? actions : actions.filter((a) => a.state === "waiting" || a.state === "approved" || recent(a) || unknown(a));
  if (!shown.length) console.log(flags.all ? "No actions yet." : "Nothing is waiting for you. (--all shows history)");
  for (const a of shown) {
    const state = a.state === "lapsed" ? "expired" : a.outcome === "unknown" ? "unknown" : a.state;
    console.log(`  ${bold(a.id)}  ${state.padEnd(8)} ${a.class.padEnd(7)} ${a.connector}.${a.tool}  ${dim(`asked by ${a.app ? plainLine(connectedApp(a.app.name)) : a.by}`)}`);
    if (a.state === "lapsed") console.log(dim(`      your approval expired ${new Date(a.sendBy!).toISOString()} before the node that asked could send it: never sent`));
    if (a.outcome === "unknown") console.log(dim(`      it may have gone through: look in ${a.connector} before you send it again`));
    if (a.state === "approved" && a.sendBy !== null) console.log(dim(`      sent by ${new Date(a.sendBy).toISOString()} or never`));
    const answered = a.order ? dim(`  · answered by your standing order "${a.order.label}"`) : a.self ? dim(`  · ${a.note ?? "Your agent approved it itself"}`) : "";
    if (a.before) console.log(`      ${beforeLine(a.before)}`);
    const why = whyShown(a);
    console.log(`      ${a.target}${why ? dim(`  · ${why}`) : ""}${answered}${a.receipt ? `\n      ${dim(a.receipt.slice(0, 200))}` : ""}`);
  }
  if (shown.some((a) => a.state === "waiting")) {
    console.log(dim("\n  invincible action approve <id> · invincible action deny <id> · invincible order add --from <id>  (approve, and answer the same way next time)"));
  }
}

const ORDER_STATE: Record<OrderView["state"], string> = { active: "active", expired: "expired", revoked: "revoked", stale: "stale: the tool changed since you signed" };

export function describeOrder(o: Pick<OrderView, "connector" | "tool" | "args" | "callers">): string {
  const args = Object.entries(o.args).map(([k, v]) => `${k}=${v}`).join(" ");
  return `${o.connector}.${o.tool}${args ? ` ${args}` : ""}${o.callers ? ` · only ${o.callers.join(", ")}` : " · any of your agents"}`;
}

/** Standing orders: your answers given in advance, narrow and expiring. */
export async function orderCommand(api: Api, sub: string | undefined, rest: string[], flags: Flags): Promise<void> {
  switch (sub) {
    case undefined:
    case "ls": {
      const { orders } = await api.call<{ orders: OrderView[] }>("orders");
      const shown = flags.all ? orders : orders.filter((o) => o.state === "active" || o.state === "stale");
      if (!shown.length) console.log(flags.all ? "No standing orders yet." : "No standing orders: everything outward or deleting asks you. (--all shows old ones)");
      for (const o of shown) {
        console.log(`  ${bold(o.id)}  ${o.class.padEnd(7)} ${bold(o.label)}  ${dim(ORDER_STATE[o.state])}`);
        console.log(`      ${describeOrder(o)}`);
        console.log(dim(`      until ${new Date(o.until).toLocaleDateString()} · used ${o.uses}× ${o.lastUsed ? `(last ${when(o.lastUsed)})` : ""}`));
      }
      if (shown.length) console.log(dim("\n  invincible order revoke <id>"));
      return;
    }
    case "add": {
      const from = str(flags, "from");
      let connector: string;
      let tool: string;
      let args: Record<string, string> = {};
      if (from) {
        // Start from a request that waits for you: the same call, pinned exactly; loosen with --arg key=pattern.
        const { actions } = await api.call<{ actions: ActionView[] }>("actions");
        const action = actions.find((a) => a.id === from);
        if (!action) throw new Error(`no action ${from}`);
        connector = action.connector;
        tool = action.tool;
        args = Object.fromEntries(Object.entries(action.args).map(([k, v]) => [k, String(v)]));
      } else {
        const ref = rest[0] ?? "";
        const dot = ref.indexOf(".");
        if (dot < 1) throw new Error('usage: invincible order add <connector>.<tool> --arg key=pattern … [--for loop.name] [--days 30] --label "…"');
        connector = ref.slice(0, dot);
        tool = ref.slice(dot + 1);
      }
      for (const pair of list(flags, "arg")) {
        const at = pair.indexOf("=");
        if (at < 1) throw new Error(`--arg takes key=pattern, not "${pair}"`);
        args[pair.slice(0, at)] = pair.slice(at + 1);
      }
      for (const key of list(flags, "free")) delete args[key];
      const days = str(flags, "days");
      const callers = list(flags, "for");
      const label = str(flags, "label") ?? `${connector}.${tool}`;
      const { order, action } = await api.call<{ order: OrderView; action?: ActionView }>("setOrder", {
        connector,
        tool,
        args,
        label,
        ...(callers.length ? { callers } : {}),
        ...(days ? { days: Number(days) } : {}),
        ...(from ? { approve: from } : {}),
      });
      console.log(`Signed ${bold(order.id)}: ${describeOrder(order)}, until ${new Date(order.until).toLocaleDateString()}.`);
      if (action) console.log(`Approved ${action.target}: the node that asked sends it once.`);
      console.log(dim("Calls it covers go out without asking (each is still in your inbox and the ledger). invincible order revoke <id> ends it."));
      return;
    }
    case "revoke":
    case "rm": {
      if (!rest[0]) throw new Error("usage: invincible order revoke <id>");
      const { order } = await api.call<{ order: OrderView }>("revokeOrder", { id: rest[0] });
      console.log(`Revoked "${order.label}". Those calls ask you again.`);
      return;
    }
    default:
      throw new Error("usage: invincible order ls [--all] | order add … | order revoke <id>");
  }
}

/** One line for `invincible status`: loops, and what needs you, every kind the apps' Inbox holds, each with where to answer it. */
export async function statusLine(api: Api): Promise<void> {
  // How many of a route's list wait for you (none from a node too old to have the route).
  const waiting = <T>(route: RouteName, list: (body: any) => T[], open: (item: T) => boolean = () => true): Promise<number> =>
    api.call(route).then((body) => list(body).filter(open).length).catch(() => 0);
  const [loops, ...counts] = await Promise.all([
    api.call<{ loops: LoopView[] }>("loops").then((r) => r.loops).catch(() => [] as LoopView[]),
    waiting<NoticeView>("notices", (b) => b.notices, (n) => !n.dismissed),
    waiting<ActionView>("actions", (b) => b.actions, (a) => a.state === "waiting"),
    waiting("secretRequests", (b) => b.requests),
    waiting("pairings", (b) => b.pairings),
    waiting("aboutYou", (b) => b.proposed),
    waiting("loopDrafts", (b) => b.drafts),
    waiting("connectorRequests", (b) => b.requests),
    waiting<{ state: string }>("screenSessions", (b) => b.sessions, (s) => s.state === "waiting"),
    waiting("turns", (b) => b.unread ?? []),
  ]);
  const said = (n: number, one: string, many: string, where = "") => `${n} ${n === 1 ? one : many}${where ? ` (${where})` : ""}`;
  const [notices, actions, keys, pairings, facts, drafts, connectors, screens, unread] = counts as number[];
  const needs = [
    notices ? said(notices, "notice", "notices") : "",
    actions ? said(actions, "waiting for your answer", "waiting for your answer", "invincible action ls") : "",
    keys ? said(keys, "key asked for", "keys asked for", "invincible secret list") : "",
    pairings ? said(pairings, "device asking to join", "devices asking to join", "invincible pairings") : "",
    facts ? said(facts, "fact to keep", "facts to keep", "invincible about") : "",
    drafts ? said(drafts, "loop drafted", "loops drafted", "invincible loop drafts") : "",
    connectors ? said(connectors, "connector asked for", "connectors asked for", "invincible connectors requests") : "",
    screens ? said(screens, "ask to use a Mac", "asks to use a Mac", "invincible screen sessions") : "",
  ].filter(Boolean);
  const beat = loops.find((l) => l.name === "heartbeat")?.last;
  const parts = [
    `${loops.length} loop${loops.length === 1 ? "" : "s"}`,
    beat ? `heartbeat ${MARK[beat.status]} ${new Date(beat.finished).toLocaleTimeString()}` : "no heartbeat yet",
    ...(needs.length ? needs.map(bold) : ["nothing needs you"]),
    // Its answers you haven't read: news, not something that needs you.
    ...(unread ? [said(unread, "new answer", "new answers", "invincible chats")] : []),
  ];
  console.log(`\n  ${parts.join(" · ")}`);
}
