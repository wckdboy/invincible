/**
 * What came of Ship it (POST /api/team/ship: the node's shipTeamTask), said as the node says it and as inv says it
 * (packages/node/src/inv/show.ts, ce0b86a8): a pull request opened only where the node's receipt names one's address;
 * otherwise sent with a receipt that names none (the node marks the task sent onto its branch: core's TeamTaskShipped,
 * pull false), or waiting on your word in Needs you. And whether a task's Ship it is offered on this device: never while
 * one is under way, nor again once it was answered, as a second would send the work twice; refused, nothing was sent, so
 * it may be asked again. (The speed agent's find, 29 November 2026: every answer was said "Pull request opened".)
 */

/** The node's answer: its receipt (with the pull request's address and number where it names them), or the action that
 * waits on your word. */
export type ShipAnswer = { receipt: string; url: string | null; pr: number | null } | { asked: string };

export interface ShipOutcome {
  /** The pull request it opened: its address, and its number where the receipt gives it. */
  shipped: { url: string; pr: number | null } | null;
  /** What came of it, said. */
  said: string;
}

export function shipOutcome(answer: ShipAnswer): ShipOutcome {
  if ("asked" in answer) return { shipped: null, said: "It waits for your word in Needs you." };
  if (answer.url) return { shipped: { url: answer.url, pr: answer.pr }, said: answer.pr ? `Pull request #${answer.pr} opened` : "Pull request opened" };
  const receipt = answer.receipt.trim();
  return { shipped: null, said: receipt ? `Sent. Its receipt: ${receipt}` : "Sent. Its receipt names no pull request." };
}

/** Refused, in the node's own words: nothing was sent; or where they say that it may have been, as they say it. */
export function shipRefused(message: string): string {
  return message.startsWith("it may have been shipped") ? `I${message.slice(1)}` : `Not opened: ${message}`;
}

/** The tasks whose Ship it is under way on this device, or was answered there this session. */
const held = new Set<string>();

/** Whether a task's Ship it is offered on this device. */
export function shipOffered(task: string): boolean {
  return !held.has(task);
}

/** Its Ship it sent: not offered again while it is under way. */
export function shipUnderWay(task: string): void {
  held.add(task);
}

/** Its Ship it answered: [sent], it went (offered no more this session); refused, nothing went (offered again). */
export function shipAnswered(task: string, sent: boolean): void {
  if (!sent) held.delete(task);
}
