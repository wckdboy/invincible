/*
 * A run's time per action (C1, 29 November 2026: the lead's ask, so a cap's model runs say it without a scratch copy of
 * the bench). Taken as the run goes: each model call the loop asks (asked), as it goes out past the pacer (sent) and as
 * its answer ends (end); each command the loop runs, from its start to its end, with the model's actions in it (its
 * `desktop` verbs, as the bench counts them), none for the loop's own picture or tree. Read from them, each action's:
 *
 * - share of its turn, end to end: the model's call, the pacer's wait before it and the turn's commands, from asked to
 *   the turn's last command's end, over the turn's actions;
 * - the same with the pacer's wait taken out (from sent);
 * - a command's own run, over its actions (a look of its own aside: it is a model's call of its own, and said apart);
 *
 * and each model call (sent to end), the pacer's wait (asked to sent) and each look. Times are ms from the run's start.
 */

/** What a run's timeline holds. */
export interface Timeline {
  calls: { asked: number; sent: number | null; end: number | null }[];
  commands: { start: number; end: number; actions: number; look: boolean }[];
}

/** A run's times as they are taken: by the loop (bench/desktop/loop.ts viaLoop) and the model's fetch (sending). */
export class RunTimes {
  readonly calls: Timeline["calls"] = [];
  readonly commands: Timeline["commands"] = [];
  private readonly t0: number;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.t0 = now();
  }

  private at(): number {
    return this.now() - this.t0;
  }

  /** The loop asks its model: a call's entry, its end when the function given back is called. */
  asked(): () => void {
    const call: Timeline["calls"][number] = { asked: this.at(), sent: null, end: null };
    this.calls.push(call);
    return () => {
      call.end = this.at();
    };
  }

  /** A fetch that marks the call it carries sent as it goes out: inside the pacer, past its wait. A retry's is none. */
  sending(via: typeof fetch): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
      const call = this.calls.findLast((c) => c.sent === null);
      if (call) call.sent = this.at();
      return via(url, init);
    }) as typeof fetch;
  }

  /** A command the loop runs: the model's actions in it (none: the loop's own), and whether it is a look of its own. Its end when the function given back is called. */
  command(actions: number, look: boolean): () => void {
    const start = this.at();
    const command: Timeline["commands"][number] = { start, end: start, actions, look };
    this.commands.push(command);
    return () => {
      command.end = this.at();
    };
  }

  timeline(): Timeline {
    return { calls: this.calls, commands: this.commands };
  }
}

/** The samples, each action's (or call's, or look's), in ms. */
export interface PerAction {
  action: number[];
  unpaced: number[];
  own: number[];
  call: number[];
  pacer: number[];
  look: number[];
}

/** Each action's times from a run's timeline (see the header). A call nothing was sent for (the reviewer's turn) is no model call. */
export function perAction(t: Timeline): PerAction {
  const out: PerAction = { action: [], unpaced: [], own: [], call: [], pacer: [], look: [] };
  const calls = t.calls.filter((c) => c.sent !== null).sort((a, b) => a.asked - b.asked);
  calls.forEach((call, i) => {
    out.pacer.push(call.sent! - call.asked);
    if (call.end !== null) out.call.push(call.end - call.sent!);
    const until = calls[i + 1]?.asked ?? Infinity;
    const turn = t.commands.filter((c) => c.start >= call.asked && c.start < until);
    const actions = turn.reduce((sum, c) => sum + c.actions, 0);
    if (!actions) return;
    const last = Math.max(...turn.map((c) => c.end));
    for (let k = 0; k < actions; k++) {
      out.action.push((last - call.asked) / actions);
      out.unpaced.push((last - call.sent!) / actions);
    }
    for (const c of turn) {
      if (c.look) out.look.push(c.end - c.start);
      else for (let k = 0; k < c.actions; k++) out.own.push((c.end - c.start) / c.actions);
    }
  });
  return out;
}

/** A spread of samples: the median and the 90th percentile (between the samples where it falls), in whole ms. */
export interface Spread {
  median: number;
  p90: number;
  n: number;
}

export function spreadOf(xs: readonly number[]): Spread | null {
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const at = (p: number) => {
    const k = (sorted.length - 1) * p;
    const lo = Math.floor(k);
    const hi = Math.ceil(k);
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (k - lo);
  };
  return { median: Math.round(at(0.5)), p90: Math.round(at(0.9)), n: sorted.length };
}

/** What a run (or the runs, their samples together) took an action, a call and a look. */
export type Timing = { [K in keyof PerAction]: Spread | null };

export const timingOf = (samples: PerAction): Timing => ({
  action: spreadOf(samples.action),
  unpaced: spreadOf(samples.unpaced),
  own: spreadOf(samples.own),
  call: spreadOf(samples.call),
  pacer: spreadOf(samples.pacer),
  look: spreadOf(samples.look),
});
