/*
 * A held session for an agent's own commands in its VM (the node's `heldCommands`, off by default; SECURITY.md):
 * RUNNER under a `docker exec --interactive --workdir /work` kept open, as an exec runs (the VM's user, its
 * environment, /work), a JSON line each way. A command costs a line each way instead of an exec of its own: in a Kata
 * microVM an engineer's step took 67 ms where it took 95 by exec, a task of 20 commands 2.46 s from give to done where
 * it took 2.95 (Ultra, 28 November 2026, bench/speed/probe-task.ts --steps 20, ABBA).
 *
 * What it is: the same command an exec runs, run the way an exec runs it, in the VM, by a process of the agent's own
 * there. So it carries nothing the node judges by: never a gate, a check, evidence or a verification (the agent can
 * tamper with anything in its VM, this session included), and it gains nothing an exec doesn't have. One command at a
 * time: one asked while another runs goes by exec. One that isn't answered within its deadline and HELD_STALL_MS more
 * is answered as failed, never run again, and its session is ended and replaced. A session ends with its VM, when its
 * VM's lease is written again (a task's start), and after HELD_IDLE_MS with no command.
 */
import type { SessionProcess } from "./desktop-session.ts";

/** How long past its own deadline a command may take to be answered before its session is taken to have stalled. */
export const HELD_STALL_MS = 10_000;
/** How long a session stays open with no command. */
export const HELD_IDLE_MS = 60_000;
/** How long a session may take to say it is ready (a VM's exec and a Python start: tens of milliseconds). */
export const HELD_READY_MS = 5_000;
/** How long an ended session's runner is given to end in its VM before its exec's client is killed. */
const HELD_END_MS = 5_000;
/** The longest answer a session may give: a command's two streams at their caps, as JSON says them, and room. */
export const HELD_LINE_MAX = 16 * 1024 * 1024;

/**
 * What runs in the VM: it says it is ready, with its process id, then reads one request a line and answers each with
 * one line. Each command is run as an exec runs one (spec.ts execArgs): in a process group of its own, given nothing to
 * read, from the session's own directory and with its environment, its whole group killed at its deadline (its exit
 * then 137, as `timeout --signal=KILL` leaves it), each stream read to its cap and drained past it. A line that isn't a
 * request ends it. On SIGTERM it kills the command running, if any, and ends.
 *   python3 -I -c RUNNER <bytes a stream>
 */
export const RUNNER = String.raw`import json, os, select, signal, subprocess, sys, time
MAX = int(sys.argv[1])
out = sys.stdout
running = None
def stop(*_):
    if running is not None:
        try: os.killpg(running.pid, signal.SIGKILL)
        except OSError: pass
    os._exit(0)
signal.signal(signal.SIGTERM, stop)
def say(item):
    out.write(json.dumps(item) + "\n")
    out.flush()
say({"ready": os.getpid()})
for line in sys.stdin:
    try:
        ask = json.loads(line)
        rid, argv, limit = ask["id"], ask["argv"], float(ask["timeoutSec"])
        if type(rid) is not int or not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv) or not 0 < limit <= 86400: raise ValueError()
    except Exception:
        break
    began = time.monotonic()
    try:
        running = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    except OSError as error:
        say({"id": rid, "code": 127, "stdout": "", "stderr": str(error) + "\n", "truncated": False})
        continue
    so, se = running.stdout.fileno(), running.stderr.fileno()
    kept = {so: bytearray(), se: bytearray()}
    open_ = set(kept)
    cut = False
    killed = False
    ended = None
    while open_:
        now = time.monotonic()
        if not killed and now >= began + limit:
            try: os.killpg(running.pid, signal.SIGKILL)
            except OSError: pass
            killed = True
        if ended is None and running.poll() is not None: ended = now
        # (A command's own end, then a moment for what it printed: what it left running may hold its streams open.)
        if ended is not None and now - ended > 0.2: break
        ready, _, _ = select.select(list(open_), [], [], 0.05 if ended is not None or killed else min(1.0, max(0.0, began + limit - now)))
        for fd in ready:
            chunk = os.read(fd, 65536)
            if not chunk:
                open_.discard(fd)
                continue
            room = MAX - len(kept[fd])
            if room > 0: kept[fd] += chunk[:room]
            if len(chunk) > room: cut = True
    code = running.wait()
    running.stdout.close()
    running.stderr.close()
    running = None
    if code < 0: code = 128 - code
    say({"id": rid, "code": code, "stdout": kept[so].decode("utf-8", "replace"), "stderr": kept[se].decode("utf-8", "replace"), "truncated": cut})
`;

/** A command's answer, as an exec's run is (host.ts Run). */
export interface HeldRun {
  code: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** The session was running another command: this one goes by exec. */
export class SessionBusy extends Error {
  constructor() {
    super("the held session is running another command");
  }
}

/**
 * One VM's held session, started on first use and again after it ends. `start`: the process (an interactive exec of
 * RUNNER, its input held open as it runs); `stopRunner`: how the runner is ended inside the VM, by the id it said
 * (killing the exec's client alone would leave it running there).
 */
export class CommandSession {
  private proc: SessionProcess | null = null;
  private runner: number | null = null;
  private next = 0;
  private waiting: { id: number; settle: (run: HeldRun) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private ready: Promise<boolean> | null = null;
  /** Taken as a command is asked, before anything is awaited: one at a time, always. */
  private claimed = false;
  /** Why it was last ended, when it was. */
  ended: string | null = null;

  constructor(
    private readonly start: () => SessionProcess,
    private readonly stopRunner: (pid: number) => void,
    private readonly o: { stallMs?: number; idleMs?: number; readyMs?: number } = {},
  ) {}

  /** Whether a command is running in it now. */
  get busy(): boolean {
    return this.claimed;
  }

  /**
   * `argv` run in the session, under `timeoutSec`. Throws SessionBusy when another runs; one that can't be started (no
   * python in the VM, an image too old) throws whatever it ended with, and runs nothing. Once sent, it is answered:
   * by the session, or as failed when the session stalls or ends first, never sent again.
   */
  async run(argv: string[], timeoutSec: number): Promise<HeldRun> {
    if (this.claimed) throw new SessionBusy();
    this.claimed = true;
    try {
      if (this.idle) clearTimeout(this.idle);
      this.idle = null;
      if (!(await this.open()) || !this.proc) throw new Error(`the held session couldn't be started${this.ended ? `: ${this.ended}` : ""}`);
      const proc = this.proc;
      const id = ++this.next;
      const run = await new Promise<HeldRun>((resolve) => {
        const timer = setTimeout(() => this.end("it didn't answer a command by its deadline and the margin past it", true), timeoutSec * 1000 + (this.o.stallMs ?? HELD_STALL_MS));
        this.waiting = { id, settle: resolve, timer };
        proc.write(`${JSON.stringify({ id, argv, timeoutSec })}\n`);
      });
      if (this.proc) {
        this.idle = setTimeout(() => this.end("no command came for a while"), this.o.idleMs ?? HELD_IDLE_MS);
        this.idle.unref?.();
      }
      return run;
    } finally {
      this.claimed = false;
    }
  }

  /** Ends it, and with it the command it runs (answered as failed). */
  close(why = "it was closed"): void {
    this.end(why);
  }

  private open(): Promise<boolean> {
    if (this.proc && this.ready) return this.ready;
    const proc = this.start();
    this.proc = proc;
    this.runner = null;
    this.ended = null;
    let said: (ok: boolean) => void = () => {};
    this.ready = new Promise<boolean>((resolve) => (said = resolve));
    const late = setTimeout(() => {
      if (this.proc === proc && this.runner === null) this.end("it didn't say it was ready in time");
      said(false);
    }, this.o.readyMs ?? HELD_READY_MS);
    proc.onLine((line) => {
      if (this.proc !== proc) return;
      let answer: Record<string, unknown>;
      try {
        answer = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return this.end("it said a line that isn't an answer");
      }
      if (this.runner === null) {
        if (typeof answer.ready !== "number" || !Number.isInteger(answer.ready) || answer.ready <= 1) return this.end("it didn't say it was ready");
        this.runner = answer.ready;
        clearTimeout(late);
        return said(true);
      }
      const waiting = this.waiting;
      // (Only the answer to the command it was sent; any other line is no answer of its.)
      if (!waiting || answer.id !== waiting.id) return;
      if (typeof answer.code !== "number" || typeof answer.stdout !== "string" || typeof answer.stderr !== "string") return this.end("it said an answer that isn't one");
      clearTimeout(waiting.timer);
      this.waiting = null;
      waiting.settle({ code: answer.code, stdout: answer.stdout, stderr: answer.stderr, truncated: answer.truncated === true });
    });
    void proc.exited.then((code) => {
      clearTimeout(late);
      said(false);
      if (this.proc === proc) this.end(proc.why ?? `it ended (exit ${code})`);
    });
    return this.ready;
  }

  private end(why: string, stalled = false): void {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.ready = null;
    this.ended = why;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    // (Its runner ended where it runs, and the command with it; its exec's client after it, or a moment later. Never its
    // input ended first: a Kata VM starts no other exec while an interactive one whose input has ended still runs.)
    if (this.runner !== null) {
      this.stopRunner(this.runner);
      const outright = setTimeout(() => proc.kill(), HELD_END_MS);
      outright.unref?.();
      void proc.exited.finally(() => clearTimeout(outright));
    } else proc.kill();
    this.runner = null;
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.settle({ code: 137, stdout: "", stderr: stalled ? `the held session stalled: ${why}. It was ended and is made again for the next command; this one's end isn't known, and it isn't run again.\n` : `the held session ended before it answered: ${why}. This command's end isn't known, and it isn't run again.\n`, truncated: false });
    }
  }
}
