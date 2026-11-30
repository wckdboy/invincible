import { randomId } from "./bytes.ts";

/*
 * A change that happens once, however often it is sent (PLAN: the request deadline's rework, 30 November 2026).
 *
 * A client that never heard what came of a change (its link died under it, its own deadline passed) can't tell whether
 * it went through. So it may send, with a change that isn't safe to repeat, a key it made for that one change; a repeat
 * carries the same key, and the node answers it with what came of the first, without doing the work again (the node's
 * change-keys.ts). The keys are each caller's own, and kept a day. One client's part, every client's the same:
 *
 * - a key is made for a change as you make it (newChangeKey), and is that change's alone: changed words, another key;
 * - while nobody knows what came of it (outcomeKnown says no), sending it again sends the same key;
 * - once the node has said, whatever it said, the key is done with: the next press is a new change, with a new key.
 *
 * Absent, as from a client from before, a change is done each time it is sent, as it always was. No zod here: the pages
 * and the apps read this, and only the node checks what arrives (api.ts).
 */

/** A change's key: 128 random bits, base64url. Fixed-width, so that nothing else (an id, a name) is ever taken for one. */
export const CHANGE_KEY = /^[A-Za-z0-9_-]{22}$/;

/**
 * What a node says of itself in whoami (`changeKeys`): it takes keys. One from before says nothing and refuses an input
 * with a key (its inputs are strict), so an app that may meet one sends a key only to a node that says it. 1: with a
 * message, a task, a steer, a loop's run, a connector's call and a kept artifact. 2: also with a memory, an idea, an
 * outcome, and with what is asked of a sandbox (making one, a command, a terminal), and what is typed into a terminal
 * may be numbered (terminal-input.ts).
 */
export const CHANGE_KEYS_READ = 2;

/** How long the node remembers what came of a change by its key. */
export const CHANGE_KEPT_MS = 24 * 60 * 60_000;

/** Beside a repeat's answer, when what it answers with was done: nothing was done for it (the node's word; absent from a
 * first answer, and from one that waited for the first). */
export interface Repeated {
  repeated?: { at: number };
}

/** A key for one change, as it is made. */
export const newChangeKey = (): string => randomId(16);

/**
 * Whether an answer says what came of a change: its status as the client has it, and whether the node itself gave it.
 * The node's own answer does, whatever it is (done, refused, failed). None does (status 0: no connection, a deadline
 * passed, an answer cut off), nor what something on the way says for a node that isn't answering (a proxy's 502, 503 or
 * 504, not JSON): the change may have gone through.
 */
export const outcomeKnown = (status: number, byNode = true): boolean => status !== 0 && byNode;
