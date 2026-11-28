/*
 * One held session with an agent's desktop (deskd, in its VM), from the VM's host: `desktop --session` under a
 * `docker exec -i` kept open, JSON lines both ways, so an action costs a line each way instead of an exec, a login
 * shell and a Python start (C0, 26 November 2026: 111 ms of path before a click; BRIEF-C1 step 3 measured both). It is
 * started on first use, and again after it ends (the VM stopped, deskd restarted); a VM whose image has no deskd ends
 * it at once, and says so. Nothing listens in the VM: the session is the host's own process, as an exec is.
 */

/** A long-lived process: what it is sent, what it prints a line at a time, and its end. */
export interface SessionProcess {
  write(text: string): void;
  onLine(take: (line: string) => void): void;
  kill(): void;
  /** No more of what it prints is read, nor its pipe closed: it waits, as a stalled reader's writer does, until it is killed. */
  pause?(): void;
  /** What it said so far was answered: its bytes are counted afresh (its budget is each answer's, never a session's). */
  settled?(): void;
  exited: Promise<number>;
  /** Why the host ended it, when the host did (a line longer than any answer). */
  readonly why?: string | null;
}

/**
 * The longest line a desktop's session may answer with: a picture of its screen (a PNG where it can't make a JPEG) fits
 * well within it. deskd runs as the agent, so the line is the agent's to make: past this, the session is ended, never
 * held.
 */
export const SESSION_LINE_MAX = 16 * 1024 * 1024;

/**
 * How a session's process is read: `lineMax`, its longest line (SESSION_LINE_MAX); `bytesMax`, the most it may print
 * between two answers its owner settled (`settled`), past which it is ended (none: no limit but its lines'); `what`,
 * what it is, for why it was ended.
 */
export interface SessionLimits {
  lineMax?: number;
  bytesMax?: number;
  what?: string;
}

/**
 * The most one answer of a desktop's may be, in bytes: its longest line (SESSION_LINE_MAX characters) as deskd writes
 * it, in UTF-8 (three bytes a character at most), and what was read with it.
 */
export const SESSION_BYTES_MAX = 4 * SESSION_LINE_MAX;

/** How the host reads each of a desktop's sessions, the agent's and yours: what deskd says is the agent's to make. */
export const DESKTOP_LIMITS: SessionLimits = { lineMax: SESSION_LINE_MAX, bytesMax: SESSION_BYTES_MAX, what: "its desktop" };

export type SpawnSession = (args: string[], limits?: SessionLimits) => SessionProcess;

/** A macrotask's turn: timers and I/O run before the next chunk is read (a microtask's would run before them). */
const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * The engine's binary run with `args`, its stdout read a line at a time (Bun's own process). What it prints is the VM's
 * to say, so it is read as a stranger's: a turn of the event loop yielded after each chunk, so no flood of lines holds
 * the node's timers; its lines and its bytes held to their limits; and a taker that throws ends it, as a line past its
 * limit does. Once it is ended nothing more of it is taken.
 */
export const spawnSession = (bin: string): SpawnSession => (args, limits = {}) => {
  const lineMax = limits.lineMax ?? SESSION_LINE_MAX;
  const what = limits.what ?? "its desktop";
  const proc = Bun.spawn([bin, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  proc.unref();
  const takers: ((line: string) => void)[] = [];
  let why: string | null = null;
  let ended = false;
  let paused = false;
  /** Its bytes since the answer its owner last settled. */
  let read = 0;
  const reader = proc.stdout.getReader();
  // (Ended by its reader, it says why; by its owner, nothing: the owner knows.)
  const end = (because?: string) => {
    if (ended) return;
    ended = true;
    if (because) why ??= because;
    proc.kill();
    reader.cancel().catch(() => {});
  };
  void (async () => {
    const decoder = new TextDecoder();
    // (A line held as its pieces until its end, each searched once: a long one costs its length, never its square.)
    let held: string[] = [];
    let heldLength = 0;
    for (;;) {
      if (ended || paused) return;
      const { value: chunk, done } = await reader.read();
      if (done || ended || paused) return;
      read += chunk.byteLength;
      if (limits.bytesMax !== undefined && read > limits.bytesMax) return end(`${what} said more than ${Math.round(limits.bytesMax / 2 ** 20)} MB for one answer, more than it may`);
      let text = decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = text.indexOf("\n")) >= 0) {
        const line = held.length ? held.join("") + text.slice(0, at) : text.slice(0, at);
        held = [];
        heldLength = 0;
        text = text.slice(at + 1);
        if (line.length > lineMax) return end(`${what} answered with a line of more than ${Math.round(lineMax / 2 ** 20)} MB, longer than any answer`);
        for (const take of takers) {
          try {
            take(line);
          } catch (error) {
            return end(`${what} said a line its reader couldn't take: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
          }
          if (ended || paused) return;
        }
      }
      if (text) {
        held.push(text);
        heldLength += text.length;
      }
      if (heldLength > lineMax) return end(`${what} answered with a line of more than ${Math.round(lineMax / 2 ** 20)} MB, longer than any answer`);
      await yieldTurn();
    }
  })().catch((error: Error) => end(`its reading failed: ${String(error?.message ?? error).slice(0, 200)}`));
  return {
    write: (text) => {
      if (ended) return;
      proc.stdin.write(text);
      void proc.stdin.flush();
    },
    onLine: (take) => void takers.push(take),
    kill: () => end(),
    pause: () => void (paused = true),
    settled: () => void (read = 0),
    exited: proc.exited,
    get why() {
      return why;
    },
  };
};

/** The session ended before it answered: `code` is the exec's (127, or 2 from the older `desktop` that took no --session: no deskd in this VM's image). */
export class SessionEnded extends Error {
  constructor(
    readonly code: number,
    why?: string | null,
  ) {
    super(why ? `the desktop session was ended: ${why}` : code === 127 ? "this VM's desktop has no session (its image is older than deskd)" : `the desktop session ended (exit ${code})`);
  }
}

/**
 * A desktop's held session, for its host. deskd answers each request it is sent with one line, in turn (deskd.py,
 * handle), and what it says is the agent's to make (it runs as the agent, as may anything else that speaks on its
 * socket): so a line that answers nothing it was asked ends the session, and each answer's bytes are counted afresh (the
 * security re-check's M1, 28 November 2026: a flood of lines that answered nothing held the node at 104 % of a core).
 */
export class DesktopSession {
  private proc: SessionProcess | null = null;
  private next = 0;
  private readonly waiting = new Map<number, { resolve: (answer: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  /**
   * The requests on the open session whose callers stopped waiting (their time ran out): each one's answer is still
   * owed, deskd answering them all in turn, and is taken for nothing when it comes.
   */
  private readonly late = new Set<number>();
  /** How the last one ended, when it ended. */
  ended: number | null = null;
  /** Whether it has ever answered: one that ended before it did was no session (an image older than deskd). */
  answered = false;

  constructor(private readonly start: () => SessionProcess) {}

  get open(): boolean {
    return this.proc !== null;
  }

  call(request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.proc) {
      const proc = this.start();
      this.proc = proc;
      this.ended = null;
      /** Why the node ended it, when it said what it didn't owe. */
      let broke: string | null = null;
      proc.onLine((line) => {
        if (broke !== null || this.proc !== proc) return;
        broke = this.answer(proc, line);
        // (Nothing more of it is read: its reader stops at once.)
        if (broke !== null) proc.kill();
      });
      void proc.exited.then((code) => {
        if (this.proc !== proc) return;
        this.proc = null;
        this.ended = code;
        this.late.clear();
        for (const w of this.waiting.values()) {
          clearTimeout(w.timer);
          w.reject(new SessionEnded(code, broke ?? proc.why));
        }
        this.waiting.clear();
      });
    }
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.late.add(id);
        reject(new Error(`the desktop didn't answer within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      this.proc!.write(`${JSON.stringify({ ...request, id })}\n`);
    });
  }

  /** A line it said: an answer it owed is taken (null), and anything else is why the session is ended. */
  private answer(proc: SessionProcess, line: string): string | null {
    let answer: unknown;
    try {
      answer = JSON.parse(line);
    } catch {
      return "its desktop said a line that isn't an answer";
    }
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return "its desktop said a line that isn't an answer";
    const id = (answer as { id?: unknown }).id;
    const w = typeof id === "number" ? this.waiting.get(id) : undefined;
    if (!w && !(typeof id === "number" && this.late.delete(id))) return "its desktop answered something it wasn't asked";
    this.answered = true;
    // (What one answer may be is counted afresh from here.)
    proc.settled?.();
    if (w) {
      clearTimeout(w.timer);
      this.waiting.delete(id as number);
      w.resolve(answer as Record<string, unknown>);
    }
    return null;
  }

  close(): void {
    const proc = this.proc;
    this.proc = null;
    proc?.kill();
    this.late.clear();
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new SessionEnded(-1));
    }
    this.waiting.clear();
  }
}
