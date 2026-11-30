/*
 * How many requests this page has with its node at once, where its browser gives a host six connections (HTTP/1.1, which is
 * every plain http address: this machine's own node). One past them waits in the browser, unsent and unseen, and a deadline
 * counted from asking it would run out on a node that never had it: its change would be said to may have gone through.
 * So what would wait there waits here, where it is known not to have left (api.ts). A connection is left free of them, for
 * the page's own files and for asking whether the node is there at all. Over https the browser and the node speak HTTP/2,
 * where nothing waits.
 */

export const AT_ONCE = 5;

export class Slots {
  private taken = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly most: number) {}

  /** A place to send from, once there is one; what it answers gives it back. Called off by `signal`, or past `ms`, it fails
   * (`late`'s error), and nothing was sent. */
  take(signal: AbortSignal | undefined, ms: number | null, late: () => unknown): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("The request was aborted.", "AbortError"));
    if (this.taken < this.most) return Promise.resolve(this.mine());
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const at = this.waiting.indexOf(turn);
        if (at >= 0) this.waiting.splice(at, 1);
      };
      const turn = () => (done(), resolve(this.mine()));
      const abort = () => (done(), reject(signal!.reason ?? new DOMException("The request was aborted.", "AbortError")));
      if (ms !== null) timer = setTimeout(() => (done(), reject(late())), ms);
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.push(turn);
    });
  }

  private mine(): () => void {
    this.taken += 1;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.taken -= 1;
      if (this.taken < this.most) this.waiting[0]?.();
    };
  }
}
