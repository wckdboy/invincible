/*
 * A held session for an agent's own commands in its VM (the node's `heldCommands`, on unless it says false; SECURITY.md):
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
 *
 * What its runner says is the VM's, so it is read as a stranger's (the security review's H1, M1 and M2, 28 November
 * 2026): a line is taken only while a command waits for its answer, and anything else it says (a line no command waits
 * for, an answer to another, a line that is no answer, a code no exit has) ends it at once, the command answered as
 * failed. Each answer's streams are held to the exec's cap here again, its lines to HELD_LINE_MAX and what it says for
 * each answer to HELD_BYTES_MAX, and its reader yields to the node's timers after every chunk (desktop-session.ts spawnSession). In
 * the VM its runner makes itself non-dumpable before it says it is ready, so none of its commands opens its files in
 * /proc, its channel among them: one that couldn't is never used. A VM whose sessions broke the protocol
 * HELD_BREACHES_MAX times runs its commands by exec until it is made again (host.ts).
 */
import type { SessionProcess } from "./desktop-session.ts";

/** How long past its own deadline a command may take to be answered before its session is taken to have stalled. */
export const HELD_STALL_MS = 10_000;
/** How long a session stays open with no command. */
export const HELD_IDLE_MS = 60_000;
/** How many sessions of one VM may break the protocol before its commands go by exec until it is made again. */
export const HELD_BREACHES_MAX = 3;
/** How long a session may take to say it is ready (a VM's exec and a Python start: tens of milliseconds). */
export const HELD_READY_MS = 5_000;
/** How long an ended session's runner is given to end in its VM before its exec's client is killed. */
const HELD_END_MS = 5_000;
/** How long a runner that broke its protocol is given, once told to end (TERM ends the command it runs, its whole group), before it is killed. */
const HELD_BROKE_TERM_MS = 200;
/** The longest answer a session may give: a command's two streams at their caps, as JSON says them, and room. */
export const HELD_LINE_MAX = 16 * 1024 * 1024;
/** The most a session may say for one answer, past which it is ended (and the next command has a new one): counted afresh at each. */
export const HELD_BYTES_MAX = 256 * 1024 * 1024;

/**
 * What runs in the VM: it says it is ready, with its process id, then reads one request a line and answers each with
 * one line. Each command is run as an exec runs one (spec.ts execArgs): in a process group of its own, given nothing to
 * read, from the session's own directory and with its environment, its whole group killed at its deadline (its exit
 * then 137, as `timeout --signal=KILL` leaves it), each stream read to its cap and drained past it. A line that isn't a
 * request ends it. On SIGTERM it kills the command running, if any, and ends. Its ready line says whether it sealed
 * itself: non-dumpable (PR_SET_DUMPABLE 0, read back), so its /proc files are root's and no process of its user opens
 * its fds; with no /proc, there is no path to them.
 *   python3 -I -c RUNNER <bytes a stream>
 */
export const RUNNER = String.raw`import ctypes, json, os, select, signal, subprocess, sys, time
MAX = int(sys.argv[1])
def seal():
    if not os.path.isdir("/proc/self"): return True
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        return libc.prctl(4, 0, 0, 0, 0) == 0 and libc.prctl(3, 0, 0, 0, 0) == 0
    except Exception:
        return False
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
say({"ready": os.getpid(), "sealed": seal()})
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

/** `text` held to `max` bytes as UTF-8, and whether it was cut. */
function capped(text: string, max: number): [string, boolean] {
  // (A UTF-16 unit is at most 3 bytes of UTF-8: a text that short is within its cap as it is.)
  if (text.length * 3 <= max) return [text, false];
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= max ? [text, false] : [bytes.subarray(0, max).toString("utf8"), true];
}

/** The session was running another command: this one goes by exec. */
export class SessionBusy extends Error {
  constructor() {
    super("the held session is running another command");
  }
}

/**
 * One VM's held session, started on first use and again after it ends. `start`: the process (an interactive exec of
 * RUNNER, its input held open as it runs); `stopRunner`: how the runner is ended inside the VM, by the id it said and a
 * signal (killing the exec's client alone would leave it running there): TERM, then KILL with its client after
 * HELD_END_MS if it hasn't ended.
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
    private readonly stopRunner: (pid: number, signal: "TERM" | "KILL") => void | Promise<unknown>,
    /**
     * `outputMax`: each stream's cap in bytes, the exec's (host.ts MAX_OUTPUT), held to here again whatever the runner
     * says; `broke`: told each time a session of its breaks the protocol.
     */
    private readonly o: { stallMs?: number; idleMs?: number; readyMs?: number; outputMax?: number; broke?: () => void } = {},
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
        const timer = setTimeout(() => this.end("it didn't answer a command by its deadline and the margin past it", "stalled"), timeoutSec * 1000 + (this.o.stallMs ?? HELD_STALL_MS));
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

  /**
   * Ends it, and with it the command it runs (answered as failed). `vmEnds`: its VM is being removed or stopped, so its
   * client is killed at once, its runner told to end as ever: nothing more is asked of that VM by exec, and one removed
   * under its exec may never say it ended (a Kata VM's client waits on, as found on Ultra, 28 November 2026).
   */
  close(why = "it was closed", o: { vmEnds?: boolean } = {}): void {
    this.end(why, undefined, o.vmEnds === true);
  }

  private open(): Promise<boolean> {
    if (this.proc && this.ready) return this.ready;
    const proc = this.start();
    this.proc = proc;
    this.runner = null;
    this.ended = null;
    let readied: (ok: boolean) => void = () => {};
    this.ready = new Promise<boolean>((resolve) => (readied = resolve));
    const late = setTimeout(() => {
      if (this.proc === proc && this.runner === null) this.end("it didn't say it was ready in time");
      readied(false);
    }, this.o.readyMs ?? HELD_READY_MS);
    proc.onLine((line) => {
      if (this.proc !== proc) return;
      // (Only a plain object is any line of its: anything else ends it, as a line no one waits for does.)
      let said: unknown;
      try {
        said = JSON.parse(line);
      } catch {
        return this.end("it said a line that isn't an answer", "broke");
      }
      if (typeof said !== "object" || said === null || Array.isArray(said)) return this.end("it said a line that isn't an answer", "broke");
      const answer = said as Record<string, unknown>;
      if (this.runner === null) {
        if (typeof answer.ready !== "number" || !Number.isInteger(answer.ready) || answer.ready <= 1) return this.end("it didn't say it was ready", "broke");
        if (answer.sealed !== true) return this.end("its runner couldn't keep its channel from the commands it runs", "broke");
        this.runner = answer.ready;
        clearTimeout(late);
        return readied(true);
      }
      const waiting = this.waiting;
      if (!waiting) return this.end("it said something while no command waited for an answer", "broke");
      if (answer.id !== waiting.id) return this.end("it answered a command it wasn't asked", "broke");
      const code = answer.code;
      if (typeof code !== "number" || !Number.isInteger(code) || code < -1 || code > 255) return this.end("it said an exit no command has", "broke");
      if (typeof answer.stdout !== "string" || typeof answer.stderr !== "string" || (answer.truncated !== undefined && typeof answer.truncated !== "boolean")) return this.end("it said an answer that isn't one", "broke");
      clearTimeout(waiting.timer);
      this.waiting = null;
      const max = this.o.outputMax ?? Number.POSITIVE_INFINITY;
      const [stdout, outCut] = capped(answer.stdout, max);
      const [stderr, errCut] = capped(answer.stderr, max);
      // (Its budget is each answer's: the next starts from nothing.)
      proc.settled?.();
      waiting.settle({ code, stdout, stderr, truncated: answer.truncated === true || outCut || errCut });
    });
    void proc.exited.then((code) => {
      clearTimeout(late);
      readied(false);
      if (this.proc === proc) this.end(proc.why ?? `it ended (exit ${code})`);
    });
    return this.ready;
  }

  /**
   * Ends it, its command answered as failed. `how`: "stalled" (its deadline and margin passed), or "broke" (it said
   * what no runner of ours says: no runner of ours, then, so its own is never waited on).
   */
  private end(why: string, how?: "stalled" | "broke", vmEnds = false): void {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    this.ready = null;
    this.ended = why;
    if (how === "broke") this.o.broke?.();
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    // (Nothing more of it is read from here, at once: what it says now is no one's. Its pipe stays open, so it waits.)
    proc.pause?.();
    // Its runner ended where it runs, by its id, while its exec's input is still held, and its exec's client after: a
    // Kata VM starts no other exec while an interactive one whose input has ended still runs, the one that would end
    // its runner among them. Each is told to end first (TERM: its handler ends the command it runs, its whole group,
    // then itself). One that broke the protocol is killed HELD_BROKE_TERM_MS on, whatever it did with that (the
    // security re-check's L3: killed outright, it left its command's group running), and its client as soon as that is
    // done; any other is killed with its client HELD_END_MS on, if it hasn't ended by then.
    if (this.runner !== null) {
      const pid = this.runner;
      const told = (signal: "TERM" | "KILL") => Promise.race([Promise.resolve(this.stopRunner(pid, signal)).catch(() => {}), Bun.sleep(HELD_END_MS)]);
      if (how === "broke") {
        void (async () => {
          await told("TERM");
          await Bun.sleep(HELD_BROKE_TERM_MS);
          await told("KILL");
        })().finally(() => proc.kill());
      } else {
        void Promise.resolve(this.stopRunner(pid, "TERM")).catch(() => {});
        if (vmEnds) proc.kill();
        const outright = setTimeout(() => {
          void Promise.resolve(this.stopRunner(pid, "KILL")).catch(() => {});
          proc.kill();
        }, HELD_END_MS);
        outright.unref?.();
        void proc.exited.finally(() => clearTimeout(outright));
      }
    } else proc.kill();
    this.runner = null;
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.settle({ code: 137, stdout: "", stderr: how === "stalled" ? `the held session stalled: ${why}. It was ended and is made again for the next command; this one's end isn't known, and it isn't run again.\n` : `the held session ended before it answered: ${why}. This command's end isn't known, and it isn't run again.\n`, truncated: false });
    }
  }
}
