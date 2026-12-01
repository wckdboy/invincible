import { AsyncLocalStorage } from "node:async_hooks";
import { type ChatStreamEvent, plainLine } from "@invincible/core";

/*
 * A turn's tool calls while they run (a long MCP call, say): how each is going comes into the turn's stream as it's said
 * (tool_progress), and each may be stopped alone (cancelToolCall), the turn going on with its answer saying so. A call
 * runs in a scope of its own (AsyncLocalStorage), so what it reaches deep down (connectors.ts sending it to its server)
 * finds its call there without being handed it: none outside a turn's call, which is every other caller's.
 */

/**
 * What a call running in a turn is given: its id, its own stop, and where to say how it's going. Whoever takes the stop
 * heeds it (`stop()`): a call nobody took it for finishes once it has begun, and can't be stopped (an approved send, an
 * HTTP connector's request).
 */
export interface ToolCallScope {
  id: string;
  stop(): AbortSignal;
  progress(said: { done: number | null; total: number | null; message: string | null }): void;
}

const scope = new AsyncLocalStorage<ToolCallScope>();

/** The turn's call this runs in, if it runs in one. */
export const currentToolCall = (): ToolCallScope | undefined => scope.getStore();

/** One turn's calls as they run, and how they're going, to go into its stream. */
export class TurnToolCalls {
  private readonly running = new Map<string, { stop: AbortController; heeded: boolean }>();
  private said: ChatStreamEvent[] = [];
  private wake: (() => void) | null = null;

  /**
   * One call, run in its own scope. Only you stop it (`cancel`, or your stop of the whole turn, `stop`): a turn that ends
   * any other way (its time, the node going down) leaves it to finish, as every tool's call is left.
   */
  run<T>(id: string, work: () => Promise<T>): Promise<T> {
    const call = { stop: new AbortController(), heeded: false };
    this.running.set(id, call);
    const progress: ToolCallScope["progress"] = ({ done, total, message }) =>
      this.say({ type: "tool_progress", id, done, total, message: message === null ? null : plainLine(message).slice(0, 200) || null });
    return scope.run({ id, stop: () => ((call.heeded = true), call.stop.signal), progress }, work).finally(() => {
      if (this.running.get(id) === call) this.running.delete(id);
    });
  }

  /** Stops one call while it runs; false when it isn't running, or is one that finishes once it has begun. */
  cancel(id: string): boolean {
    const call = this.running.get(id);
    if (!call?.heeded) return false;
    call.stop.abort(new Error("stopped by you"));
    return true;
  }

  /** You stopped the turn: its calls that can be stopped are. */
  stop(): void {
    for (const id of [...this.running.keys()]) this.cancel(id);
  }

  /** Something to say in the turn that isn't a call's of its model (a step of the node's own), as soon as it can. */
  tell(event: ChatStreamEvent): void {
    this.said.push(event);
    this.wake?.();
  }

  /** How a call is going, said as soon as the turn can: the latest for a call stands for those not yet said. */
  private say(event: ChatStreamEvent & { type: "tool_progress" }): void {
    this.said = [...this.said.filter((e) => !(e.type === "tool_progress" && e.id === event.id)), event];
    this.wake?.();
  }

  /** What has been said and not yet given to the turn, taken. */
  private take(): ChatStreamEvent[] {
    const said = this.said;
    this.said = [];
    return said;
  }

  /** The turn's own events, with how its calls are going between them, as each is said (never after the call's result). */
  async *merge(events: AsyncIterable<ChatStreamEvent>): AsyncGenerator<ChatStreamEvent> {
    const it = events[Symbol.asyncIterator]();
    let next = it.next();
    try {
      for (;;) {
        yield* this.take();
        const woken = new Promise<null>((resolve) => (this.wake = () => resolve(null)));
        const got = await Promise.race([next, woken]);
        this.wake = null;
        if (got === null) continue;
        // (What a call said just before it ended goes before its result.)
        yield* this.take();
        if (got.done) return;
        yield got.value;
        next = it.next();
      }
    } finally {
      this.wake = null;
      // (Left early, it isn't waited for: the turn's stop ends what it was running.)
      void it.return?.(undefined)?.catch(() => {});
    }
  }
}
