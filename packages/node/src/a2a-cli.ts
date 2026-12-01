import { APP_ANSWERED_ONLINE, APP_ANSWERED_SEES, plainLine, plainText, shownExactly, type RouteName } from "@invincible/core";
import { type A2AServeStatus, type OutsideAgentView, outsideCalled, outsideGivenBy, outsideKeyProvider, outsideStateWords, type OutsideTaskView } from "@invincible/core/a2a";
import { outsideAskLines } from "./app-ask-lines.ts";

/*
 * `invincible agents add <url>` and `invincible a2a …`: outside agents, someone else's agents reached over A2A. Every
 * word an outside agent wrote (its name, its skills, what it said, its result) is printed plain (core's plain.ts), so
 * nothing it wrote can move a terminal's cursor or pass for a line of Invincible's own; its lines are indented under
 * the line that names whose they are.
 */

interface Api {
  call<T>(name: RouteName, input?: unknown): Promise<T>;
}
type Flags = Record<string, unknown>;

export const A2A_HELP = `Outside agents (someone else's agents, over A2A: each added by its address, its card read from its own origin and
checked; sending one a task is outward, and waits for your yes unless you allowed it)
  agents add <https://…> [--without-asking] [--private-network]
                                    add one by its address (or its card's): its skills, its host in full, whether its card
                                    is signed. --without-asking: send it tasks without asking you. --private-network: it
                                    is on a network of yours (only then may its address be a private one)
  a2a                               the outside agents, and the tasks given them
  a2a show <agent>                  one in full: its card, its skills, its key
  a2a give <agent> "<goal>"         give it a task: exactly these words are sent (after your yes, unless you allowed it)
  a2a task <task>                   one task: its state, what it said, its result and its receipt
  a2a approve|decline <task> [--always]   your yes or no to sending one (--always: and to that agent from now on)
  a2a answer <task> "<words>"       your answer to its question (input-required)
  a2a signed-in <task>              you signed in where it asked (auth-required): it is looked at again now
  a2a cancel <task>                 never sent, or the agent is asked to cancel it
  a2a forget <task>                 forget one that ended (its ledger lines stay)
  a2a allow <agent> on|off          send it tasks without asking you, or ask again
  a2a key <agent> [--header x-api-key]   a key for it, typed into a hidden prompt: sealed in the vault, pinned to its
                                    origin and entered for it alone; --clear takes it off
  a2a refresh <agent>               read its card again (its service still at its origin, its signing key the one pinned)
  a2a remove <agent> [--yes]        remove it: its tasks stay as they ended

Your agents over A2A (this node's A2A server: its signed card at its public origin; each caller authorized by
this node's authorization server and held to its grant: which agents, a spend limit a day)
  a2a serve [on|off]                serve them, or stop (off until you say); with none, where it stands and why
  a2a expose <agent> on|off [--online] ["<what its skill says>"]
                                    offer one of your agents to connected apps, or take it back (none until you say;
                                    one holding your keys, or in sensitive mode, never). Its card is public: the words
                                    are yours, never its job's. Its tasks reach their models and no other network;
                                    with --online (said each time you offer it) they may be on its own VM's: the
                                    internet, and from this node's sandboxes your network`;

const indent = (text: string) => plainText(text).trimEnd().split("\n").map((l) => `    ${l}`).join("\n");

function signatureWords(agent: OutsideAgentView): string {
  const s = agent.signature;
  if (s.state === "verified") return `signed (${s.alg}, key ${plainLine(s.kid).slice(0, 40)} at its origin, pinned ${s.thumbprint.slice(0, 12)}…)`;
  if (s.state === "unsigned") return "unsigned";
  return `signed, not checked: ${plainLine(s.why)}`;
}

export function agentLine(a: OutsideAgentView): string {
  return `${a.id} · ${outsideCalled(plainLine(a.name))} at ${a.host} · ${signatureWords(a)} · ${a.allowed ? "sent tasks without asking" : "asks you before each task"}${a.inHand ? ` · ${a.inHand} in hand` : ""}`;
}

export function taskLine(t: OutsideTaskView): string {
  return `${t.id} · ${outsideStateWords(t.state)} · ${t.agent} at ${t.host} · ${plainLine(t.title)}${t.givenBy === "primary" ? ` · ${plainLine(outsideGivenBy(t))}` : ""}`;
}

function showTask(t: OutsideTaskView, print: (s: string) => void): void {
  print(taskLine(t));
  print(`  sent, exactly:\n${shownExactly(t.goal).split("\n").map((l) => `    ${l}`).join("\n")}`);
  if (t.skill) print(`  and the skill it asks for, by its card's id for it: ${shownExactly(t.skill)}`);
  if (t.said) print(`  it said (its words, not Invincible's):\n${indent(t.said)}`);
  if (t.question) print(`  it asks you (answer with invincible a2a answer ${t.id} "…"):\n${indent(t.question)}`);
  if (t.signIn) print(`  it needs you to sign in${t.signIn.url ? ` at ${t.signIn.url}` : ""} (then invincible a2a signed-in ${t.id}):\n${indent(t.signIn.what)}`);
  for (const r of t.artifacts) {
    print(`  ${r.name ? plainLine(r.name) : "Its result"}${r.cut ? " (cut)" : ""}:\n${indent(r.text || "(no words)")}`);
    for (const f of r.files) print(`    file: ${f.name ? plainLine(f.name) : "unnamed"}${f.mediaType ? ` · ${plainLine(f.mediaType)}` : ""}${f.url ? ` · at ${plainLine(f.url)} (not fetched)` : f.bytes !== null ? ` · ${f.bytes} bytes, not kept` : ""}`);
  }
  if (t.error) print(`  ${plainLine(t.error)}`);
  const r = t.receipt;
  print(`  receipt: ${r.sent ? `sent ${r.sent.slice(0, 16)}…` : "nothing sent"} · ${r.got ? `got ${r.got.slice(0, 16)}…` : r.note ? plainLine(r.note) : "nothing back yet"} · its card ${r.card.slice(0, 16)}… · ${r.costUsd !== null ? `$${r.costUsd.toFixed(2)}, as it says` : "its cost not said"}${r.proof ? ` · ${r.proof.verified ? "proven" : "not proven"}, as it says: ${plainLine(r.proof.line)}` : ""}`);
  if (t.state === "asks") print(`  waits for your yes: invincible a2a approve ${t.id} (or decline)`);
}

function printServing(s: A2AServeStatus, print: (line: string) => void): void {
  print(s.served ? `Serving your exposed agents over A2A: its card is at ${s.card}` : `Not serving over A2A${s.why ? `: ${s.why}` : ""}.${s.on ? "" : " Turn it on with invincible a2a serve on."}`);
  if (!s.exposed.length) print("No agent is exposed: invincible a2a expose <agent> on");
  for (const e of s.exposed) print(`  ${e.agent} · ${plainLine(e.description)}${e.online ? ` · ${APP_ANSWERED_ONLINE}` : ""}`);
  if (s.exposed.length) print(`What an agent says at the end goes back to the app that asked. ${APP_ANSWERED_SEES}`);
}

export async function a2aCommand(api: Api, sub: string | undefined, args: string[], flags: Flags, write: (s: string) => void = console.log, readSecret?: (prompt: string) => Promise<string>, confirm: (question: string) => boolean = () => false): Promise<void> {
  const print = write;
  const need = (value: string | undefined, usage: string): string => {
    if (!value) throw new Error(`usage: invincible ${usage}`);
    return value;
  };
  if (!sub || sub === "ls") {
    const [{ agents }, { tasks }] = await Promise.all([api.call<{ agents: OutsideAgentView[] }>("outsideAgents"), api.call<{ tasks: OutsideTaskView[] }>("outsideTasks")]);
    if (!agents.length) print("No outside agents yet: invincible agents add https://agent.example.com");
    for (const a of agents) print(agentLine(a));
    for (const t of tasks.slice(0, 30)) print(taskLine(t));
    return;
  }
  if (sub === "serve") {
    const said = args[0];
    if (said !== undefined && said !== "on" && said !== "off") throw new Error("usage: invincible a2a serve [on|off]");
    const status = said === undefined ? await api.call<A2AServeStatus>("a2aServing") : await api.call<A2AServeStatus>("setA2aServing", { on: said === "on" });
    printServing(status, print);
    return;
  }
  if (sub === "expose") {
    const usage = 'a2a expose <agent> on|off [--online] ["<what its skill says>"]';
    const agent = need(args[0], usage);
    // (--online offers it, as `on` does: there is nothing to allow of one that isn't.)
    const online = flags.online === true;
    const on = args[1] === undefined && online ? "on" : args[1];
    if ((on !== "on" && on !== "off") || (on === "off" && online)) throw new Error(`usage: invincible ${usage}`);
    const description = args.slice(2).join(" ").trim();
    printServing(await api.call<A2AServeStatus>("exposeToA2a", { agent, on: on === "on", ...(online ? { online } : {}), ...(description ? { description } : {}) }), print);
    return;
  }
  if (sub === "help") {
    print(A2A_HELP);
    return;
  }
  if (sub === "add") {
    const url = need(args[0], "agents add <https://…> [--without-asking] [--private-network]");
    const added = (await api.call<{ agent: OutsideAgentView }>("addOutsideAgent", { url, ...(flags["private-network"] === true ? { network: true } : {}) })).agent;
    // (Allowing it is its own word, which needs fleet:admin: never part of adding it.)
    const agent = flags["without-asking"] === true ? (await api.call<{ agent: OutsideAgentView }>("setOutsideAgent", { id: added.id, allow: true })).agent : added;
    print(`Added ${agentLine(agent)}`);
    for (const s of agent.skills) print(`  skill: ${plainLine(s.name)}: ${plainLine(s.description)}`);
    print(agent.allowed ? `It is sent tasks without asking you: invincible a2a allow ${agent.id} off to be asked again.` : `Give it a task with invincible a2a give ${agent.id} "…": it asks you before it is sent.`);
    return;
  }
  if (sub === "show") {
    const id = need(args[0], "a2a show <agent>");
    const { agents } = await api.call<{ agents: OutsideAgentView[] }>("outsideAgents");
    const a = agents.find((one) => one.id === id);
    if (!a) throw new Error(`no outside agent ${id}: invincible a2a`);
    print(agentLine(a));
    print(`  its card: ${a.cardUrl} · its service: ${a.endpoint} (${a.binding}${a.streaming ? ", streams" : ""}) · version ${plainLine(a.version)}`);
    if (a.provider) print(`  by (as it says): ${plainLine(a.provider.organization)} · ${plainLine(a.provider.url)}`);
    print(`  it says of itself:\n${indent(a.description)}`);
    for (const s of a.skills) print(`  skill: ${plainLine(s.name)}: ${plainLine(s.description)}${s.examples.length ? ` (e.g. ${s.examples.map((e) => `“${plainLine(e)}”`).join(", ")})` : ""}`);
    for (const s of a.security) print(`  it asks to be called with: ${plainLine(s.kind)} · ${plainLine(s.detail)}`);
    print(a.key ? `  its key: ${a.key.secret} in ${a.key.header} · ${a.key.ready ? "ready" : `not sent: ${plainLine(a.key.why ?? "")}`}` : "  its key: none (invincible a2a key " + a.id + ")");
    print(`  ${a.network ? "on a network of yours · " : ""}added ${new Date(a.addedAt).toISOString().slice(0, 16)}Z · ${a.sentToday} sent in the last 24 hours`);
    return;
  }
  if (sub === "give") {
    const agent = need(args[0], 'a2a give <agent> "<goal>"');
    const goal = need(args.slice(1).join(" ").trim() || undefined, 'a2a give <agent> "<goal>"');
    const { task } = await api.call<{ task: OutsideTaskView }>("giveOutside", { agent, goal, ...(typeof flags.title === "string" ? { title: flags.title } : {}) });
    print(taskLine(task));
    if (task.state === "asks") print(`It waits for your yes: invincible a2a approve ${task.id}`);
    return;
  }
  if (sub === "task") {
    const { task } = await api.call<{ task: OutsideTaskView }>("outsideTask", { task: need(args[0], "a2a task <task>") });
    showTask(task, print);
    return;
  }
  if (sub === "approve" || sub === "decline") {
    const id = need(args[0], `a2a ${sub} <task>`);
    // (A yes to a connected app's words names the app, shown first with all of what would go.)
    const asked = sub === "approve" ? (await api.call<{ task: OutsideTaskView }>("outsideTask", { task: id })).task : null;
    for (const line of (asked && outsideAskLines(asked)) ?? []) print(line);
    const { task } = await api.call<{ task: OutsideTaskView }>("decideOutside", { task: id, approve: sub === "approve", ...(asked?.app ? { app: asked.app.id } : {}), ...(flags.always === true ? { always: true } : {}) });
    print(taskLine(task));
    return;
  }
  if (sub === "answer") {
    const task = need(args[0], 'a2a answer <task> "<words>"');
    const text = need(args.slice(1).join(" ").trim() || undefined, 'a2a answer <task> "<words>"');
    print(taskLine((await api.call<{ task: OutsideTaskView }>("answerOutside", { task, text })).task));
    return;
  }
  if (sub === "signed-in") {
    print(taskLine((await api.call<{ task: OutsideTaskView }>("signedInOutside", { task: need(args[0], "a2a signed-in <task>") })).task));
    return;
  }
  if (sub === "cancel") {
    print(taskLine((await api.call<{ task: OutsideTaskView }>("cancelOutside", { task: need(args[0], "a2a cancel <task>") })).task));
    return;
  }
  if (sub === "forget") {
    const task = need(args[0], "a2a forget <task>");
    await api.call("forgetOutside", { task });
    print(`Forgot ${task}.`);
    return;
  }
  if (sub === "allow") {
    const id = need(args[0], "a2a allow <agent> on|off");
    if (args[1] !== "on" && args[1] !== "off") throw new Error("usage: invincible a2a allow <agent> on|off");
    print(agentLine((await api.call<{ agent: OutsideAgentView }>("setOutsideAgent", { id, allow: args[1] === "on" })).agent));
    return;
  }
  if (sub === "key") {
    const id = need(args[0], "a2a key <agent> [--header x-api-key] [--clear]");
    if (flags.clear === true) {
      print(agentLine((await api.call<{ agent: OutsideAgentView }>("setOutsideAgent", { id, key: null })).agent));
      return;
    }
    const { agents } = await api.call<{ agents: OutsideAgentView[] }>("outsideAgents");
    const a = agents.find((one) => one.id === id);
    if (!a) throw new Error(`no outside agent ${id}: invincible a2a`);
    if (!readSecret) throw new Error("a key is typed into a hidden prompt, at a terminal");
    const value = await readSecret(`Its key, for ${a.host} alone (hidden): `);
    const secret = outsideKeyProvider(id);
    // (Sealed in the vault, pinned to its origin and entered for it: the only place it is ever sent.)
    await api.call("setSecret", { name: secret, value, provider: secret, label: `A2A: ${a.name.slice(0, 100)}`, baseUrl: a.origin });
    const { agent } = await api.call<{ agent: OutsideAgentView }>("setOutsideAgent", { id, key: { secret, ...(typeof flags.header === "string" ? { header: flags.header.toLowerCase() } : {}) } });
    print(`Sealed into the vault, pinned to ${agent.origin}: ${agent.key?.ready ? `its calls carry it in ${agent.key.header}` : `not sent: ${agent.key?.why ?? ""}`}.`);
    return;
  }
  if (sub === "refresh") {
    print(agentLine((await api.call<{ agent: OutsideAgentView }>("refreshOutsideAgent", { id: need(args[0], "a2a refresh <agent>") })).agent));
    return;
  }
  if (sub === "remove") {
    const id = need(args[0], "a2a remove <agent> [--yes]");
    if (flags.yes !== true && !confirm(`Remove the outside agent ${id}? Its tasks stay as they ended.`)) return;
    await api.call("removeOutsideAgent", { id });
    print(`Removed ${id}.`);
    return;
  }
  throw new Error(`no such command: invincible a2a ${sub}\n${A2A_HELP}`);
}
