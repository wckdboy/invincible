import { handedAsk, handedDispatch, handedFrom, handedLine, handedProposal, type HandedTask, handedState } from "@invincible/core/handoff-words";
import type { AppAsk } from "@invincible/core/app-ask";
import { askedByApp, taskAppAsk, taskCameThrough } from "./app-asks.ts";
import { interventionWords } from "@invincible/core/interventions";
import type { TeamTask } from "@invincible/core/team";
import { factsOfRecord, verdictOf } from "./steps.ts";

/*
 * What a task's card says, in words (pure: no DOM). Where it stands, how it ended and why, what the agent
 * said of it, what can be done with it, who gave it to the agents, and what it kept. The card shows these;
 * views/task-card.ts draws them.
 */

type Tone = "ok" | "warn" | "danger" | "accent" | "neutral";

/** Where a task stands, toned as status is everywhere: green only for verified work. */
export function taskBadge(task: Pick<TeamTask, "status" | "verified">): { text: string; tone: Tone } {
  switch (task.status) {
    case "proposed": return { text: "Waiting for you", tone: "accent" };
    case "queued": return { text: "Queued", tone: "neutral" };
    case "running": return { text: "Running", tone: "accent" };
    case "done": return task.verified ? { text: "Verified", tone: "ok" } : { text: "Not verified", tone: "warn" };
    case "failed": return { text: "Failed", tone: "danger" };
    case "stopped": return { text: "Stopped", tone: "neutral" };
    case "interrupted": return { text: "Interrupted", tone: "warn" };
  }
}

/** How an agent's run can end, as the runner records it on a task that wasn't verified. */
const RUN_ENDS: Readonly<Record<string, string>> = {
  "gave-up": "It gave up.",
  unverified: "Not verified: its gates or the independent review did not pass.",
  stopped: "It stopped before the work was done.",
};

/** When nothing was recorded of why. */
const UNSAID: Readonly<Record<string, string>> = { failed: "It failed without saying why.", stopped: "Stopped.", interrupted: "Interrupted. Review it before resuming.", done: "The work was not independently verified." };

/** As much of what the agent said as a card shows. */
const SAID = 1000;

/**
 * How a task ended: why it wasn't verified (null: it was), and what the agent said of it, its own summary before the
 * runner's lines (null: nothing). Null for work still in hand.
 */
export function taskEnd(task: Pick<TeamTask, "status" | "verified" | "error" | "output">): { why: string | null; said: string | null } | null {
  if (task.status === "proposed" || task.status === "queued" || task.status === "running") return null;
  const summary = task.output.split("\n\nReview:")[0]!.trim();
  const said = !summary || summary.startsWith("Review:") ? null : summary.length > SAID ? `${summary.slice(0, SAID - 1)}…` : summary;
  if (task.status === "done" && task.verified) return { why: null, said };
  const error = task.error?.trim();
  return { why: (error && (RUN_ENDS[error] ?? error)) || UNSAID[task.status]!, said };
}

export type TaskAction = "approve" | "decline" | "stop" | "resume" | "again" | "ship";

/** What can be done with a task: a proposal approved or declined, work in hand stopped, work that ended unverified
 * resumed or given again, and verified work it kept shipped as a pull request (not a fix: that goes onto its own). */
export function taskActions(task: Pick<TeamTask, "status" | "verified" | "changes" | "fix" | "shipped" | "app">): TaskAction[] {
  if (task.status === "proposed") return ["approve", "decline"];
  if (task.status === "queued" || task.status === "running") return ["stop"];
  if (task.status === "done") return !task.verified ? ["again"] : task.changes && !task.fix && !task.shipped ? ["ship"] : [];
  // (One its app canceled is taken up again by nobody.)
  return task.app?.canceled === undefined ? ["resume", "again"] : ["again"];
}

/**
 * The one answer a task offers in full on its card (as its thread's prominent button), and the rest, a tap further (the
 * iPhone's TaskCard.answers, I10): a proposal approved, work cut short resumed, verified work shipped, work that wasn't
 * verified given again; declining, stopping and the others in its menu. Work in hand, or verified with nothing to ship,
 * has no answer in full: a list of ten queued tasks isn't ten Stops.
 */
export function taskAnswers(task: Pick<TeamTask, "status" | "verified" | "changes" | "fix" | "shipped" | "app">): { prominent: TaskAction | null; rest: TaskAction[] } {
  switch (task.status) {
    case "proposed":
      return { prominent: "approve", rest: ["decline"] };
    case "queued":
    case "running":
      return { prominent: null, rest: ["stop"] };
    case "done":
      if (!task.verified) return { prominent: "again", rest: [] };
      return { prominent: task.changes && !task.fix && !task.shipped ? "ship" : null, rest: ["again"] };
    case "failed":
      return { prominent: "again", rest: ["resume"] };
    case "stopped":
    case "interrupted":
      return task.app?.canceled === undefined ? { prominent: "resume", rest: ["again"] } : { prominent: "again", rest: [] };
  }
}

/**
 * How a task stands on its card, beside its title (the iPhone's TaskCardView): while it is in hand its word, Waits for
 * you, Working, Queued or Interrupted; once it has ended its verdict as its proof allows (lib/steps.ts verdictOf),
 * never "Verified". `tone`: "proven" in ink with its check, "failed" in red, "active" and "quiet" in the secondary ink.
 */
export function taskStanding(task: Pick<TeamTask, "status" | "verified" | "record" | "error">): { word: string; tone: "proven" | "failed" | "active" | "quiet"; strong: boolean } {
  const verdict = verdictOf(task, factsOfRecord(task.record));
  if (verdict) {
    const failed = verdict.verdict === "failed" || verdict.verdict === "rejected" || verdict.verdict === "gave-up";
    return { word: verdict.word, tone: failed ? "failed" : verdict.verdict === "proven" ? "proven" : "quiet", strong: true };
  }
  if (task.status === "proposed") return { word: "Waits for you", tone: "active", strong: true };
  if (task.status === "running") return { word: "Working", tone: "active", strong: false };
  if (task.status === "queued") return { word: "Queued", tone: "quiet", strong: false };
  return { word: "Interrupted", tone: "active", strong: true };
}

/** Where a task stands in one grey word, as a chat's compact row says it beside its title (I10's phone-gaps, the lead's
 * word of 28 November 2026): working, waiting (its turn, or your yes), done, failed, or stopped (by you, or cut short).
 * Its verdict and the rest are a tap away, in its thread. */
export type TaskWord = "working" | "waiting" | "done" | "failed" | "stopped";
export function taskWord(task: Pick<TeamTask, "status">): TaskWord {
  switch (task.status) {
    case "running":
      return "working";
    case "proposed":
    case "queued":
      return "waiting";
    case "done":
      return "done";
    case "failed":
      return "failed";
    default:
      return "stopped";
  }
}

/** What proves a proposal, in a line under its goal (null: no command was given to prove it). */
export const gatesLine = (gates: readonly string[]): string | null => (gates.length ? `Done when ${gates.join(" · ")} pass${gates.length === 1 ? "es" : ""}` : null);

/** A running task's latest line on its card: the first of its progress, as the node last said it ("" before any). */
export const latestLine = (task: Pick<TeamTask, "progress">): string => (task.progress ?? "").trim().split("\n")[0]?.trim() ?? "";

/** Who gave a task to the agents rather than to an agent by name (null: it was given by name, another node handed it over, or a connected app asked: proposedLine says whose). */
export const givenLine = (task: Pick<TeamTask, "givenBy"> & Partial<Pick<TeamTask, "app" | "through" | "throughName">>): string | null =>
  task.app ? null : task.through !== undefined && task.givenBy === "primary" ? `Given through ${task.throughName ?? "a device others speak through"}` : task.givenBy === "owner" ? "Given to the agents by you" : task.givenBy === "primary" ? "Given to the agents by your agent" : null;

/** Who wrote a task, when an agent did (null: you or the primary gave it): `proposer` is that agent's name. */
export const proposedLine = (task: Pick<TeamTask, "proposedBy" | "status"> & Partial<Pick<TeamTask, "app" | "assignee" | "through" | "throughName">>, proposer: string | null, nameOf: (id: string) => string = (id) => id): string | null => {
  // (Whose words it is made of first: what an agent wrote on them isn't its own idea.)
  const whose = throughFirst(task as AskedTask);
  // A connected app's, its own or one an agent passed on: the app first, never the agent's own proposal.
  if (task.app) {
    const ask = taskAppAsk({ app: task.app, assignee: task.assignee ?? "", proposedBy: task.proposedBy }, nameOf)!;
    return `${whose}${task.status === "proposed" ? `${ask.line}: it starts when you approve it` : askedByApp(task)!}`;
  }
  if (!task.proposedBy) return null;
  return `${whose}${task.status === "proposed" ? `${proposer ?? task.proposedBy} proposes this: it starts when you approve it` : `Proposed by ${proposer ?? task.proposedBy}`}`;
};

/** Who a task came by: the node that handed it over, by its name (null: your fleet names none), and the agent that wrote it, by its. */
interface Came {
  node: string | null;
  proposer: string | null;
  /** An agent's name, by its id: whom a connected app's ask would reach. */
  nameOf?: (id: string) => string;
}
/** What is read of a task, a connected app's among them. */
type AskedTask = HandedTask & Partial<Pick<TeamTask, "app" | "assignee" | "through" | "throughName">>;
/** A connected app's ask (core's app-ask.ts): said first wherever it shows, never as an agent's or a node's. Null: no app's. */
const appsAsk = (task: AskedTask, nameOf: (id: string) => string = (id) => id) => taskAppAsk({ app: task.app, assignee: task.assignee ?? "", proposedBy: task.proposedBy }, nameOf);

/** Whose words it is made of, said before anything else of it, where they came through a device others speak through (with a space after it, or nothing). */
const throughFirst = (task: AskedTask): string => {
  const through = taskCameThrough(task);
  return through ? `${through} ` : "";
};

/** The name of the node that handed a task over, as your fleet names it; null: it isn't in it, or no node handed it over. */
export function handedNode(task: Pick<TeamTask, "givenBy">, devices: readonly { id: string; name: string }[] | undefined): string | null {
  const from = handedFrom(task.givenBy);
  return from === null ? null : (devices?.find((device) => device.id === from)?.name ?? null);
}

/** Who gave it or wrote it, in a line on its card: an app's as the app's, another node's in core's words (handoff-words.ts), once. */
export const whoLine = (task: AskedTask, by: Came): string | null =>
  (task.app ? null : handedLine(task, by.node)) ?? ([proposedLine(task, by.proposer, by.nameOf), givenLine(task)].filter(Boolean).join(" · ") || null);

/** Who gave it, and how, in a line at its thread's head (the dispatch): a connected app, another node, the primary or you to the agents, an
 * agent's proposal, or by name. No full stop: its time follows it after a dot ("Given to Ada by name · just now"). */
export function dispatchWords(task: AskedTask, agent: string, by: Came): string {
  const app = appsAsk(task, by.nameOf);
  const whose = throughFirst(task);
  if (app) return `${whose}${task.status === "proposed" ? `${app.line}: it starts when you approve it` : `${askedByApp(task)}${task.app?.approved ? ", and you approved it" : ""}`}`;
  const handed = handedDispatch(task, agent, by.node);
  if (handed) return handed;
  if (task.proposedBy) return `${whose}${task.status === "proposed" ? `${by.proposer ?? task.proposedBy} proposes it: it starts when you approve it` : `${by.proposer ?? task.proposedBy} proposed it, and it was approved`}`;
  if (whose) return `Given through ${task.throughName ?? "a device others speak through"}, and ${agent} took it`;
  if (task.givenBy === "primary") return `Your agent gave it to the agents, and ${agent} took it as best suited`;
  if (task.givenBy === "owner") return `You gave it to the agents, and ${agent} took it as best suited`;
  return `Given to ${agent} by name`;
}

/** Over a proposal's Approve and Decline in its thread. */
export const askWords = (task: AskedTask, agent: string, by: Came): string =>
  `${throughFirst(task)}${appsAsk(task, by.nameOf)?.note ?? (handedState(task) ? handedAsk(by.node) : `${by.proposer ?? agent} proposes this. Nothing runs until you approve it.`)}`;

/** Who asks for a proposal's approval, over its title, where what waits for you is listed. */
export const askerWords = (task: AskedTask, agent: string, node: string | null, nameOf?: (id: string) => string): string =>
  `${throughFirst(task)}${appsAsk(task, nameOf)?.line ?? (handedState(task) ? handedProposal(agent, node) : `${agent} proposes`)}`;

/**
 * A proposal as a phone's chat asks it: whose face is beside it (`asker`, an agent's id or your agent's; null where another
 * node hands it over, which is a machine, or a connected app asks), who asks, where no face says it (core's words), and what
 * is asked. An app's says who it is with what it asks, and `app`, its whole ask.
 */
export function proposalAsk(task: AskedTask & Pick<TeamTask, "assignee" | "title">, agent: string, node: string | null, nameOf?: (id: string) => string): { asker: string | null; by: string | null; words: string; app?: AppAsk } {
  const app = appsAsk(task, nameOf);
  const through = taskCameThrough(task);
  if (app) return { asker: null, by: through, words: `${app.line}: “${task.title}”`, app };
  if (handedFrom(task.proposedBy) !== null) return { asker: null, by: handedProposal(agent, node), words: task.title };
  const by = task.proposedBy && task.proposedBy !== task.assignee && task.proposedBy !== "owner" ? task.proposedBy : null;
  return { asker: by ?? task.assignee, by: through, words: by ? `Shall ${agent} start “${task.title}”?` : `Shall I start “${task.title}”?` };
}

/** How you stepped in on a task, the north star's count (#28; null: you never did). */
export const steppedLine = (task: Pick<TeamTask, "interventions">): string | null => {
  const words = interventionWords(task.interventions);
  return words ? `You stepped in: ${words}` : null;
};

/** What a task kept of its changes: how many files, and the artifact that holds them (null: nothing kept). */
/** Sensitive mode for this task alone, in a line: the models every call of its work is held to (null: not in it). */
export const sensitiveLine = (task: Pick<TeamTask, "models">): string | null => (task.models?.length ? `Sensitive mode: on ${task.models.join(", ")} alone` : null);

export const keptChanges = (task: Pick<TeamTask, "changes">): { text: string; artifact: string } | null =>
  task.changes ? { text: `${task.changes.files} file${task.changes.files === 1 ? "" : "s"} changed`, artifact: task.changes.artifact } : null;

/**
 * Where its work went, once a ship of it went (null: none did), from its mark (core's TeamTaskShipped): its pull request,
 * or where none was named its branch, sent (`pull` false). A mark from before 29 November 2026 is a pull request's.
 */
export const shippedLine = (task: Pick<TeamTask, "shipped">): { text: string; url: string } | null =>
  task.shipped
    ? { text: task.shipped.pull === false ? "Sent: its branch" : task.shipped.pr ? `Pull request #${task.shipped.pr}` : "Its pull request", url: task.shipped.url }
    : null;
