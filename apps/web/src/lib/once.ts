import { newChangeKey, type Repeated } from "@invincible/core/change-key";
import { clockTime } from "./time.ts";

/*
 * A change of yours that happens once, however often it is sent (core's change-key.ts): one of these belongs to each
 * place that sends one (a composer, a form, a button). Each thing sent has a key of its own; one whose answer was lost is
 * held, and sending the same thing again sends it as it was, its key and all (api.ts' once). It is held for HELD_MS and no
 * longer, and let go of as soon as its words are edited: after that the same words are another change (the next
 * "continue" in a room, a loop run again), as they are once the node has said what came of it, whatever it said.
 */

/** How long a change whose answer was lost is held: long enough to press again, too short for a later, separate one. */
export const HELD_MS = 5 * 60_000;

/** A change as it was sent. */
export interface SentOnce {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly key: string;
}

export class Once {
  private lost: { sent: SentOnce; what: string; at: number }[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  private held(): { sent: SentOnce; what: string; at: number }[] {
    const now = this.now();
    return (this.lost = this.lost.filter((one) => now - one.at < HELD_MS));
  }

  /** Sends this: with the key it was sent with before, where its answer was lost; else with its own. Its end is told (`end`). */
  begin(path: string, body: Record<string, unknown>): SentOnce {
    const what = `${path} ${JSON.stringify(body)}`;
    const again = this.held().find((one) => one.what === what);
    if (!again) return { path, body, key: newChangeKey() };
    this.lost = this.lost.filter((one) => one !== again);
    return again.sent;
  }

  /** What came of it: known, or lost (it may have gone through), which is when it is held. */
  end(sent: SentOnce, lost: boolean): void {
    if (lost) this.lost.push({ sent, what: `${sent.path} ${JSON.stringify(sent.body)}`, at: this.now() });
  }

  /** What was lost here and is still held, that `is` this: it is sent again where it went first, whatever would be chosen
   * now (a steer of a turn that has ended since, say, which as a new message would be a second one). */
  lostWhere(is: (body: Record<string, unknown>) => boolean): SentOnce | null {
    return this.held().find((one) => is(one.sent.body))?.sent ?? null;
  }

  /** Its words were edited, or cleared: what is sent next is another change. */
  edited(): void {
    this.lost = [];
  }
}

const places = new Map<string, Once>();

/** The one of a place that may be left and come back to with the same words in it (a room's composer, by its room). */
export function onceAt(place: string): Once {
  let one = places.get(place);
  if (!one) places.set(place, (one = new Once()));
  return one;
}

/** What a repeat's answer says of itself: when what it answers with was done, and that nothing was done again. Null: it
 * was done just now. */
export function alreadyDone(answer: unknown): string | null {
  const at = answer && typeof answer === "object" ? (answer as Repeated).repeated?.at : undefined;
  return typeof at === "number" ? `Already done at ${clockTime(at)}` : null;
}
