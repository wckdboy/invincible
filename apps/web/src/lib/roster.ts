import { taskAppAsk, taskCameThrough } from "./app-asks.ts";
import { avatarExpression, type AvatarExpression } from "@invincible/core/avatar";
import type { TeamDelivery, TeamMessage, TeamRoom, TeamSnapshot, TeamTask, Agent } from "@invincible/core/team";
import type { AgentState } from "./agent-state.ts";
import { lineParts, type NowInput } from "./now.ts";
import { factsOfRecord, verdictOf } from "./steps.ts";
import { taskBadge } from "./task-card.ts";
import { handedFrom, handedRow } from "@invincible/core/handoff-words";
import { taskDependencies, agentMaker, teamSpeaker } from "./team.ts";

/*
 * The roster: the app's home. The primary first (its line is lib/now.ts), then each agent, then
 * each room, every row with one line of latest activity and a mark when it needs you. Pure
 * (no DOM), and worked out from what the app already asks the node: the team as one snapshot,
 * the approvals waiting in the Inbox, and the last thing said in a conversation where the app
 * has read it. Nothing is asked for per row.
 */

/** The last thing said in a conversation, as the app last read it there. */
export type Said = Pick<TeamMessage, "speaker" | "speakerName" | "text" | "createdAt">;
/** An approval waiting for your answer: who asked, and for what. */
export interface Ask { by: string; connector?: string; tool?: string }

export interface RosterInput {
  snapshot: Pick<TeamSnapshot, "agents" | "rooms" | "tasks" | "deliveries" | "removed" | "seen">;
  /** By conversation. The app reads a conversation's words only when it is opened, so most have none. */
  said?: ReadonlyMap<string, Said>;
  asks?: readonly Ask[];
  /** Your fleet's devices' names, by their ids: the node that handed a task over is named by them. */
  nodes?: ReadonlyMap<string, string>;
  now: number;
}

export interface RosterRow {
  key: string;
  kind: "agent" | "room";
  /** An agent's handle, or a room's id. */
  id: string;
  name: string;
  /** The conversation the row opens (an agent you have not written to yet has none). */
  room: string | null;
  line: string;
  /** The same in plain words, as a phone's list says it (I10's phone-gaps, the lead's word of 28 November 2026): what
   * was last said, or what it is doing, never a status label ("Failed:", "Proposes", a step's raw line); what waits on
   * you as it would ask it. The row's dot says it needs you, never a colour or a count. */
  plain: string;
  /** Only you can move this on: an approval to give, a proposal, work the node cut short to look at, work waiting on a
   * pause. A failure is news, never this (your agent retries its own work and its agents'): new to you, `unread`, until
   * you've seen it (the lead's word of 28 November 2026). */
  needs: boolean;
  /** Something ended there since you last looked, on any device (a reply, a task's end): new to you until you open it. */
  unread: boolean;
  /** What an agent's avatar acts out: its work as it stands (core's avatarExpression), or asking when it asks for your approval. */
  expression?: AvatarExpression;
  /** An agent's state in a word: the ring round its face and the chip beside its name (lib/agent-state.ts). It says
   * what its line says first. */
  state?: AgentState;
  avatar?: unknown;
}

/** The agent that filed an approval ("arm:team.<controller>.<handle>"), or null when someone else asked. */
export const agentOfCaller = (by: string): string | null => /^arm:team\.[a-f0-9]{10}\.([a-z][a-z0-9-]{0,31})$/.exec(by)?.[1] ?? null;

/** What waits for you that is no agent's: the Inbox's count, less the approvals that show on an agent's own row. */
export const primaryNeeds = (inbox: number, asks: readonly Pick<Ask, "by">[], agents: readonly string[]): number =>
  Math.max(0, inbox - asks.filter((ask) => agents.includes(agentOfCaller(ask.by) ?? "")).length);

/** The agents in a line over them: how many, how many at work and how many whose work failed. Never how many need you:
 * that is counted in one place (Needs you), of decisions, not agents. */
export function seatsLine(agents: number, states: readonly AgentState[]): string {
  const of = (state: AgentState) => states.filter((one) => one === state).length;
  return [String(agents), of("working") ? `${of("working")} working` : "", of("failed") ? `${of("failed")} failed` : ""].filter(Boolean).join(" · ");
}

type Job = (TeamTask & { task: true }) | (TeamDelivery & { task?: undefined });
const firstLine = (text: string | null | undefined): string => (text ?? "").trim().split("\n")[0]?.trim() ?? "";
const titled = (task: Pick<TeamTask, "title">): string => `“${task.title}”`;
/** How a run said it ended, as a task keeps it, in words (RunStatus); any other reason, its first line. */
const ENDED: Record<string, string> = { "gave-up": "gave up", unverified: "not verified" };
const withWhy = (line: string, why: string | null): string => (firstLine(why) ? `${line} · ${ENDED[firstLine(why)] ?? firstLine(why)}` : line);
const latestOf = (jobs: Job[]): Job | undefined => jobs.reduce<Job | undefined>((latest, job) => (!latest || job.updatedAt > latest.updatedAt ? job : latest), undefined);
/** The latest of `jobs` that ended (done or failed), if it ended after `seen` (`snapshot.seen`'s; absent: a node that keeps none). */
const endedSince = (jobs: Job[], seen: number | undefined, keeps: boolean): Job | undefined => {
  const ended = latestOf(jobs.filter((job) => job.status === "done" || job.status === "failed"));
  return keeps && ended && ended.updatedAt > (seen ?? 0) ? ended : undefined;
};
const waitingIn = (jobs: Job[]): number => jobs.filter((job) => job.status === "queued").length;
/** An agent's work: the tasks given to it, and its replies, wherever they are. */
const agentJobs = (snapshot: TeamSnapshot, id: string): Job[] => [
  ...snapshot.tasks.filter((task) => task.assignee === id).map((task) => ({ ...task, task: true as const })),
  ...snapshot.deliveries.filter((delivery) => delivery.agent === id),
];
/** A room's work: the tasks given in it, and the replies written there. */
const roomJobs = (snapshot: TeamSnapshot, id: string): Job[] => [
  ...snapshot.tasks.filter((task) => task.room === id).map((task) => ({ ...task, task: true as const })),
  ...snapshot.deliveries.filter((delivery) => delivery.room === id),
];

/** Work that went wrong and waits to be read, in a line (null: it didn't, or it was a stop of your own). */
function trouble(job: Job | undefined, who: string | null): string | null {
  if (!job || (job.status !== "failed" && job.status !== "interrupted")) return null;
  if (job.status === "interrupted") return `Interrupted: ${job.task ? titled(job) : `${who ? `${who}'s` : "a"} reply`} · review it before resuming`;
  return job.task ? withWhy(`Failed: ${titled(job)}`, job.error) : withWhy(who ? `${who} couldn't reply` : "Couldn't reply", job.error);
}

/** The same in plain words (RosterRow.plain): how it ended, as it is said, never as a label. */
function troublePlain(job: Job | undefined, who: string | null): string | null {
  if (!job || (job.status !== "failed" && job.status !== "interrupted")) return null;
  if (job.status === "interrupted") return `Stopped partway through ${job.task ? titled(job) : `${who ? `${who}'s` : "a"} reply`}`;
  return job.task ? `Couldn't finish ${titled(job)}` : who ? `${who} couldn't reply` : "Couldn't reply";
}

/** Who someone is, by their id: an agent by its name; the primary, who proposes work from your backlog (backlog.ts), by its. */
const named = (snapshot: TeamSnapshot, id: string): string => (id === "primary" ? "Your agent" : snapshot.agents.find((person) => person.id === id)?.name ?? id);

/** Tasks an agent proposed that wait for your approval, the latest first. */
const proposals = (jobs: Job[]): (TeamTask & { task: true })[] =>
  (jobs.filter((job) => job.task && job.status === "proposed") as (TeamTask & { task: true })[]).sort((a, b) => b.updatedAt - a.updatedAt);

/** A task another node handed over, as its row says it while it waits for you (core's handedRow); null: none did. */
const handing = (task: TeamTask, nodes: RosterInput["nodes"]): string | null => {
  const from = handedFrom(task.proposedBy);
  return from === null ? null : handedRow(titled(task), nodes?.get(from) ?? null);
};

/** What waits for your approval, in a line: who proposes it (`by` names them, null: the row's own agent), and what. */
function proposing(proposed: TeamTask[], by: (id: string) => string | null, nodes: RosterInput["nodes"], nameOf: (id: string) => string): string {
  const latest = proposed[0]!;
  // (A connected app's, named as the app's: never the agent's own, nor whoever's passed it on.)
  const app = taskAppAsk(latest, nameOf);
  if (app) return `${app.line}: ${titled(latest)}${proposed.length > 1 ? `, and ${proposed.length - 1} more` : ""}`;
  const who = latest.proposedBy ? by(latest.proposedBy) : null;
  const whose = taskCameThrough(latest);
  return `${whose ? `${whose} ` : ""}${handing(latest, nodes) ?? `${who ? `${who} proposes` : "Proposes"} ${titled(latest)}`}${proposed.length > 1 ? `, and ${proposed.length - 1} more` : ""}`;
}

/** The same as it would ask it (RosterRow.plain): its own, a question; another's, who suggests it. */
function proposingPlain(proposed: TeamTask[], by: (id: string) => string | null, nodes: RosterInput["nodes"], nameOf: (id: string) => string): string {
  const latest = proposed[0]!;
  const app = taskAppAsk(latest, nameOf);
  if (app) return `${app.line}: ${titled(latest)}`;
  const who = latest.proposedBy ? by(latest.proposedBy) : null;
  const whose = taskCameThrough(latest);
  return `${whose ? `${whose} ` : ""}${handing(latest, nodes) ?? (who ? `${who} suggests ${titled(latest)}` : `Shall I start ${titled(latest)}?`)}`;
}

/** How a task ended, when that is the latest thing to say: its verdict as its proof allows (verdictOf, from its record),
 * as its card and its thread say it, never "Verified" where its gates proved nothing. */
function ended(task: TeamTask): string {
  if (task.status === "stopped") return `Stopped: ${titled(task)}`;
  const kept = task.changes ? ` · ${task.changes.files} file${task.changes.files === 1 ? "" : "s"} kept` : "";
  return `${verdictOf(task, factsOfRecord(task.record))?.word ?? taskBadge(task).text}: ${titled(task)}${kept}`;
}

/** The same in plain words (RosterRow.plain): finished, couldn't, stopped, never a verdict's label. */
function endedPlain(task: TeamTask): string {
  if (task.status === "done") return `Finished ${titled(task)}`;
  if (task.status === "failed") return `Couldn't finish ${titled(task)}`;
  if (task.status === "interrupted") return `Stopped partway through ${titled(task)}`;
  if (task.status === "stopped") return `Stopped ${titled(task)}`;
  return ended(task);
}

/** The last thing said in a conversation, if the app's reading of it is still the latest (the room hasn't moved since). */
function lastSaid(room: TeamRoom | undefined, input: RosterInput): Said | null {
  const said = room ? input.said?.get(room.id) : undefined;
  return said && room!.updatedAt <= said.createdAt ? said : null;
}
const saidLine = (said: Said, agents: Agent[]): string => `${teamSpeaker(said, agents)}: ${firstLine(said.text)}`;
/** The same on an agent's own row (RosterRow.plain): its own words as they are, anyone else's after their name. */
const saidPlain = (said: Said, own: string, agents: Agent[]): string => (said.speaker === own ? firstLine(said.text) : saidLine(said, agents));

function agentRow(person: Agent, input: RosterInput): RosterRow {
  const { snapshot } = input;
  const room = snapshot.rooms.find((candidate) => candidate.direct && candidate.members.length === 1 && candidate.members[0] === person.id);
  const jobs = agentJobs(snapshot, person.id);
  const asked = (input.asks ?? []).filter((ask) => agentOfCaller(ask.by) === person.id);
  const proposed = proposals(jobs);
  // Its face says what its line says: asking for your approval, over whatever else it has in hand.
  const expression = asked[0] || proposed[0] ? "asking" : avatarExpression(person, snapshot, input.now);
  // New to you: what ended on its page (its tasks, its replies to you) since you last looked at it there.
  const fresh = endedSince(jobs.filter((job) => job.task || job.room === room?.id), snapshot.seen?.[`agent:${person.id}`], snapshot.seen !== undefined);
  // At rest, its ring is green while something that ended there is new to you (verified work says so) and until you look;
  // from a node that keeps no such thing, while its work passed review a moment ago (its face is pleased).
  const rest: AgentState = snapshot.seen ? (fresh ? (fresh.task && fresh.verified ? "verified" : "unread") : "resting") : expression === "pleased" ? "verified" : "resting";
  const say = (line: string, needs = false, state: AgentState = rest, plain = line): RosterRow => ({ key: `person:${person.id}`, kind: "agent", id: person.id, name: person.name, room: room?.id ?? null, line, plain, needs, unread: fresh !== undefined, expression, state, avatar: person.avatar });

  // What only you can answer comes first: it is what the row is marked for.
  if (asked[0]) return say(`Asks for approval: ${asked[0].connector}.${asked[0].tool}${asked.length > 1 ? `, and ${asked.length - 1} more` : ""}`, true, "needs", `Asks to use ${asked[0].connector}.${asked[0].tool}`);
  const proposer = (id: string): string | null => (id === person.id ? null : named(snapshot, id));
  const nameOf = (id: string): string => named(snapshot, id);
  if (proposed[0]) return say(proposing(proposed, proposer, input.nodes, nameOf), true, "needs", proposingPlain(proposed, proposer, input.nodes, nameOf));
  const running = jobs.find((job) => job.status === "running" && job.task);
  if (running?.task) return say(firstLine(running.progress) ? `${running.title} · ${firstLine(running.progress)}` : `Working on ${titled(running)}`, false, "working", `Working on ${titled(running)}`);
  if (jobs.some((job) => job.status === "running")) return say("Writing a reply", false, "working");
  const latest = latestOf(jobs);
  const wrong = trouble(latest, null);
  // (Work the node cut short waits on you to look at it before it resumes. Work that failed is a failure, and news, never
  // what waits on you: it is new to you until you've seen it, as what ended is.)
  const cut = latest?.status === "interrupted";
  if (wrong) return say(wrong, cut, cut ? "needs" : "failed", troublePlain(latest, null)!);
  const waiting = waitingIn(jobs);
  const held = !person.enabled ? "Paused" : person.turnsToday >= person.dailyTurns ? "Daily allowance spent" : null;
  // Paused is yours to lift; a spent allowance renews by itself, and needs you only while work waits on it.
  if (held) return say(waiting ? `${held} · ${waiting} waiting` : held, waiting > 0, !person.enabled ? "paused" : waiting ? "needs" : "resting", !person.enabled ? "Paused" : "Done for today");
  const queued = jobs.find((job) => job.status === "queued" && job.task);
  if (queued?.task) {
    const blocking = taskDependencies(queued, snapshot.tasks).find((dependency) => !dependency.satisfied);
    return say(blocking ? `Waiting for “${blocking.title}”` : `Queued: ${titled(queued)}`, false, "queued", blocking ? `Waiting for “${blocking.title}”` : `Starts ${titled(queued)} next`);
  }
  if (waiting) return say("Reply queued", false, "queued", "Replies when free");
  const task = latestOf(jobs.filter((job) => job.task));
  const said = lastSaid(room, input);
  if (said && (!task || said.createdAt >= task.updatedAt)) return say(saidLine(said, snapshot.agents), false, rest, saidPlain(said, person.id, snapshot.agents));
  if (task?.task) return say(ended(task), false, rest, endedPlain(task));
  const job = firstLine(person.instructions) || person.role;
  const maker = agentMaker(person, snapshot.agents, snapshot.removed);
  return say(maker ? `Made by ${maker} · ${job}` : job);
}

function roomRow(room: TeamRoom, input: RosterInput): RosterRow {
  const { snapshot } = input;
  const nameOf = (id: string): string => named(snapshot, id);
  const jobs = roomJobs(snapshot, room.id);
  const fresh = endedSince(jobs, snapshot.seen?.[`room:${room.id}`], snapshot.seen !== undefined);
  const say = (line: string, needs = false, plain = line): RosterRow => ({ key: `room:${room.id}`, kind: "room", id: room.id, name: room.name, room: room.id, line, plain, needs, unread: fresh !== undefined });

  const proposed = proposals(jobs);
  if (proposed[0]) return say(proposing(proposed, nameOf, input.nodes, nameOf), true, proposingPlain(proposed, nameOf, input.nodes, nameOf));

  const working = jobs.filter((job) => job.status === "running" && job.task) as (TeamTask & { task: true })[];
  if (working[0]) return say(`${working.length > 1 ? `${working.length} at work` : nameOf(working[0].assignee)} · ${working[0].title}`, false, `${working.length > 1 ? `${working.length} are` : `${nameOf(working[0].assignee)} is`} working on ${titled(working[0])}`);
  const writing = jobs.filter((job) => job.status === "running" && !job.task) as TeamDelivery[];
  if (writing.length) return say(`${writing.map((delivery) => nameOf(delivery.agent)).join(", ")} ${writing.length > 1 ? "are" : "is"} writing`);
  const latest = latestOf(jobs);
  const wrong = trouble(latest, latest && !latest.task ? nameOf(latest.agent) : null);
  if (wrong) return say(wrong, latest!.status === "interrupted", troublePlain(latest, latest && !latest.task ? nameOf(latest.agent) : null)!);
  const waiting = waitingIn(jobs);
  if (room.paused) return say(waiting ? `Paused · ${waiting} waiting` : "Paused", waiting > 0, "Paused");
  const said = lastSaid(room, input);
  return say(said ? saidLine(said, snapshot.agents) : room.members.map(nameOf).join(", "));
}

/** Every row after the primary's: the agents as the node lists them, then the rooms, the latest spoken in first. */
export function rosterRows(input: RosterInput): RosterRow[] {
  const rooms = input.snapshot.rooms.filter((room) => !room.direct).sort((a, b) => b.updatedAt - a.updatedAt);
  return [...input.snapshot.agents.map((person) => agentRow(person, input)), ...rooms.map((room) => roomRow(room, input))];
}

/**
 * A row of the list that is home on a phone (the owner's word of 28 November 2026, after Grok Bot: "like a chat app, with
 * the primary at the top, the other agents"): an agent's or a room's, with when it last did something and how much of it
 * waits on you. Your agent's own row, pinned above them all, is the view's (primaryNow, primaryNeeds).
 */
export interface HomeRow extends RosterRow {
  /** When it last did something, in ms: its work's last move or the last word in its conversation (a room's: its own
   * last word or its work's), and an agent that has done nothing yet, when it was made. */
  at: number;
  /** What of it waits on you, for its capsule: each approval it asks for and each task proposed to it (a room: proposed
   * in it), else one for anything else only you can move on there (0: nothing). */
  count: number;
}

/** Every agent and room for the list, the latest first (two at the same moment by their keys, so every app agrees). */
export function homeRows(input: RosterInput): HomeRow[] {
  const { snapshot } = input;
  const latest = (from: number, jobs: Job[]): number => jobs.reduce((at, job) => Math.max(at, job.updatedAt), from);
  const rows = rosterRows(input).map((row): HomeRow => {
    if (row.kind === "agent") {
      const person = snapshot.agents.find((candidate) => candidate.id === row.id)!;
      const jobs = agentJobs(snapshot, row.id);
      const own = row.room ? snapshot.rooms.find((candidate) => candidate.id === row.room) : undefined;
      const asked = (input.asks ?? []).filter((ask) => agentOfCaller(ask.by) === row.id).length;
      const waits = asked + proposals(jobs).length;
      return { ...row, at: latest(Math.max(person.createdAt, own?.updatedAt ?? 0), jobs), count: waits || (row.needs ? 1 : 0) };
    }
    const room = snapshot.rooms.find((candidate) => candidate.id === row.id)!;
    const jobs = roomJobs(snapshot, row.id);
    return { ...row, at: latest(room.updatedAt, jobs), count: proposals(jobs).length || (row.needs ? 1 : 0) };
  });
  return rows.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The first line of what was said, its Markdown marks at either end aside, as a list shows a message ("## Done": "Done"). */
const firstSaid = (text: string | null): string =>
  (text ?? "").split(/[\n\r\v\f\u0085\u2028\u2029]/).find((line) => line.trim())?.trim().replace(/^[#*_`>\- ]+|[#*_`>\- ]+$/g, "") ?? "";

/**
 * Your agent's line in the list that is home (I10's for the iPhone, settled with the lead on 28 November 2026): what it
 * is doing (the step it is at as it answers, "Writing…" before it says one; the turns and runs in hand), an answer of its
 * you haven't read, else the first line of the latest words of your chat with it, else that chat's title, else "Start a
 * chat". What waits on you is never said here: the row's count says it (primaryNeeds), and every other place says it
 * first (needsFirst).
 */
export function homePrimaryLine(work: Omit<NowInput, "needs">, latest: string | null, title: string | null): string {
  if (work.step !== undefined) return work.step || "Writing…";
  const { doing, fresh } = lineParts({ ...work, needs: null });
  return doing ?? fresh ?? (firstSaid(latest) || title?.trim() || "Start a chat");
}
