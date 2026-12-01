import { AsyncLocalStorage } from "node:async_hooks";

/*
 * Which thread of an app an agent's request says it is from (core's THREAD_HEADER), for as long as the request is answered:
 * every ledger line written then says so, whichever part of the node writes it. (The thread is the agent's word. Who the
 * agent is, and what it may do, never depends on it.)
 */
const thread = new AsyncLocalStorage<string>();

export const inThread = <T>(named: string | null, work: () => T): T => (named === null ? work() : thread.run(named, work));
export const callerThread = (): string | null => thread.getStore() ?? null;
