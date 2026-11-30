import { newChangeKey } from "@invincible/core/change-key";

/*
 * A change of yours that happens once, however often it is sent (core's change-key.ts): one of these belongs to each
 * place that sends one (a composer, a form, a button), and holds the key of the change under way there. While nobody
 * knows what came of it (its answer was lost), sending the same thing again sends the same key; once the node has said,
 * or once it is something else that is sent, it is another change with a key of its own (api.ts' once).
 */
export class Once {
  private held: { what: string; key: string } | null = null;

  /** The key to send this with. */
  keyFor(path: string, body: unknown): string {
    const what = `${path} ${JSON.stringify(body)}`;
    if (this.held?.what !== what) this.held = { what, key: newChangeKey() };
    return this.held.key;
  }

  /** What came of it is known. */
  settled(): void {
    this.held = null;
  }
}

const places = new Map<string, Once>();

/** The one of a place that may be left and come back to with the same words in it (a room's composer, by its room). */
export function onceAt(place: string): Once {
  let one = places.get(place);
  if (!one) places.set(place, (one = new Once()));
  return one;
}
