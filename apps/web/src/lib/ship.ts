/**
 * What came of Ship it (POST /api/team/ship: the node's shipTeamTask), in words for the toast that says it, and whether
 * a task's Ship it is offered on this device.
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
  const url = "url" in answer ? answer.url : null;
  const pr = "pr" in answer ? answer.pr : null;
  return { shipped: url ? { url, pr } : null, said: pr ? `Pull request #${pr} opened` : "Pull request opened" };
}

/** Whether a task's Ship it is offered on this device. */
export function shipOffered(_task: string): boolean {
  return true;
}

/** Refused: the node's words, as the form shows them. */
export function shipRefused(message: string): string {
  return message;
}

/** (Nothing is kept of a Ship it under way or answered.) */
export function shipUnderWay(_task: string): void {}
export function shipAnswered(_task: string, _sent: boolean): void {}
