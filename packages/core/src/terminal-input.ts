import { newChangeKey } from "./change-key.ts";

/*
 * What is typed into a terminal, sent in order (the CLI's and the app's alike): one request at a time, and what is typed
 * (or a new size) while one is on its way goes next, together. A terminal is a stream of keys, so nothing may overtake.
 * Zod-free, so the app has it as the node does.
 *
 * One whose answer was lost may have been typed. A sender that can tell (`again`) numbers what it sends, and sends it again
 * as it was: the node types each number once, in its order (terminals.ts), and remembers of what was typed the number alone.
 * A change's key isn't it: what came of one is kept in local.db with a digest of it, and a key's digest is the key pressed.
 */

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface TerminalInput {
  data?: string;
  size?: TerminalSize;
  /** Whose it is (made for one terminal's typing in one place: 22 characters of base64url, as a change's key) and which of theirs, from 1. */
  sent?: { by: string; nth: number };
}

/** How a request whose answer was lost is sent again: while it is `lost`, half a second on, then twice as long each time, for a minute. */
export interface Again {
  lost: (error: unknown) => boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const AGAIN_MS = 60_000;
const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 8_000;

/** The most one request carries (the route's limit). */
const MAX_DATA = 65_536;

export interface InputQueue {
  type(data: string): void;
  resize(size: TerminalSize): void;
  /** Resolves when everything given so far has been sent (or sending it failed). */
  idle(): Promise<void>;
}

/** `send` makes one request; `failed` hears one that failed (that was sent `again` in vain), after which nothing more is sent. */
export function inputQueue(send: (input: TerminalInput) => Promise<unknown>, failed: (error: unknown) => void, again?: Again): InputQueue {
  const by = again ? newChangeKey() : "";
  let nth = 0;
  /** Sent until what came of it is known. */
  const sendOne = async (input: TerminalInput): Promise<void> => {
    if (!again) return void (await send(input));
    const { lost, now = Date.now, wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = again;
    const until = now() + AGAIN_MS;
    for (let ms = FIRST_WAIT_MS; ; ms = Math.min(ms * 2, LONGEST_WAIT_MS)) {
      try {
        return void (await send(input));
      } catch (error) {
        if (!lost(error) || now() >= until) throw error;
      }
      await wait(ms);
    }
  };
  let typed = "";
  let size: TerminalSize | null = null;
  let sending: Promise<void> | null = null;
  let broken = false;
  const flush = (): void => {
    if (broken || sending || (!typed && !size)) return;
    const data = typed.slice(0, MAX_DATA);
    typed = typed.slice(data.length);
    const input: TerminalInput = { ...(data ? { data } : {}), ...(size ? { size } : {}), ...(again ? { sent: { by, nth: ++nth } } : {}) };
    size = null;
    sending = sendOne(input).then(
      () => {
        sending = null;
        flush();
      },
      (error: unknown) => {
        sending = null;
        broken = true;
        failed(error);
      },
    );
  };
  return {
    type(data) {
      typed += data;
      flush();
    },
    resize(next) {
      size = next;
      flush();
    },
    async idle() {
      while (sending) await sending;
    },
  };
}
