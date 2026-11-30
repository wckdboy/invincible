import type { TeamTask } from "./team.ts";

/*
 * How a task another node handed over (fabric.ts) is said to you, wherever it shows: which node, whether it came under
 * your grant for that pair or beyond it, and what became of it. One node's word and every app's the same: the web reads
 * these, the iPhone and Android are held to them by the vectors (`handoffs`). A node is named as your fleet names it; one
 * it doesn't name is "another node of yours", never its id.
 *
 * Pure, no zod: the pages read this.
 */

const HANDED = "node:";
/** A task handed over by a node your fleet doesn't name. */
const ANOTHER = "another node of yours";

/** Who handed a task over, as the task records it (its givenBy; beyond your grant, its proposedBy too). */
export const handedBy = (node: string): string => `${HANDED}${node}`;

/** The node a task was handed over from, by its id; null: it wasn't. */
export const handedFrom = (by: string | null | undefined): string | null => (by?.startsWith(HANDED) ? by.slice(HANDED.length) : null);

/** What is read of a task here. */
export type HandedTask = Pick<TeamTask, "givenBy" | "proposedBy" | "status" | "error" | "record">;

/**
 * Where a task handed over stands with you. `under` your grant: taken at once. Beyond it, it `waits` for your approval; it
 * was `approved`, or `declined`; or it ended while it waited or before it began, and nothing says which (`beyond`: its
 * node revoked, say).
 */
export type HandedState = "under" | "waits" | "approved" | "declined" | "beyond";

/** Where it stands; null: no other node handed it over. */
export function handedState(task: HandedTask): HandedState | null {
  if (handedFrom(task.proposedBy) === null) return handedFrom(task.givenBy) === null ? null : "under";
  if (task.status === "proposed") return "waits";
  // (A run has a record once it ended in its agent's hands; a stopped task with none may never have been approved.)
  if (task.status !== "stopped" || task.record) return "approved";
  return task.error?.startsWith("Declined by you") ? "declined" : "beyond";
}

/** A node as a sentence begins with it. */
const beginning = (node: string | null): string => node ?? `${ANOTHER[0]!.toUpperCase()}${ANOTHER.slice(1)}`;

/** In a line on its card; null: it wasn't handed over. `node`: the node's name, null where your fleet doesn't say. */
export function handedLine(task: HandedTask, node: string | null): string | null {
  const state = handedState(task);
  if (!state) return null;
  if (state === "waits") return `${beginning(node)} handed this over beyond your grant: it starts when you approve it`;
  return `Handed over by ${node ?? ANOTHER}${state === "under" ? "" : ", beyond your grant"}`;
}

/** At its thread's head, who gave it and how (no full stop: its time follows it); null: it wasn't handed over. */
export function handedDispatch(task: HandedTask, agent: string, node: string | null): string | null {
  const state = handedState(task);
  if (!state) return null;
  if (state === "under") return `${beginning(node)} handed it over under your grant, and ${agent} took it`;
  const then = { waits: ": it starts when you approve it", approved: ", and you approved it", declined: ", and you declined it", beyond: "" }[state];
  return `${beginning(node)} handed it over beyond your grant${then}`;
}

/** Over its Approve and Decline in its thread. */
export const handedAsk = (node: string | null): string => `${beginning(node)} handed this over beyond your grant. Nothing runs until you approve it.`;

/** Who asks, over its title, where what waits for you is listed: an agent's own reads "Ada proposes". */
export const handedProposal = (agent: string, node: string | null): string => `${beginning(node)} hands over to ${agent}`;

/** Its agent's or its room's row in the list while it waits for you, its title as `titled` quotes it. */
export const handedRow = (titled: string, node: string | null): string => `${beginning(node)} hands over ${titled}`;
