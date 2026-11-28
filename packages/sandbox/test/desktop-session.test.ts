import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DesktopSession, SessionEnded, type SessionLimits, type SessionProcess, spawnSession } from "../src/desktop-session.ts";

/*
 * A desktop's held session, from the node's side (desktop-session.ts). What deskd says is the agent's to make (it runs
 * as the agent, and so may anything else that speaks on its socket), so the node reads it as a stranger's. deskd answers
 * each request with one line, in turn (deskd.py, handle), so a line that answers none of them ends the session; what one
 * answer may be is counted afresh for each; and the node's timers keep their time whatever it says. (The security
 * re-check's M1, 28 November 2026: a flood of lines that answered nothing held the node at 104 % of a core, its 10 ms
 * timer firing 60 times a second.) Its desktop here is a few lines of Python under the real spawnSession; on Linux the
 * relay between the two (`desktop --session` and `--owner-session`, desktop.c) is the image's own, built as it is built.
 */

const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-session-")));
const sessions: DesktopSession[] = [];
afterAll(() => {
  for (const session of sessions) session.close();
  rmSync(root, { recursive: true, force: true });
});

/** A desktop of a few lines of Python, its session the node's own (the real spawnSession), and each process it ran in. */
function desk(script: string, limits?: SessionLimits) {
  const procs: SessionProcess[] = [];
  const session = new DesktopSession(() => {
    const proc = spawnSession("python3")(["-I", "-c", script], limits);
    procs.push(proc);
    return proc;
  });
  sessions.push(session);
  return { session, procs };
}
/** Whether a process ends within `ms`. */
const endsWithin = (proc: SessionProcess, ms: number) => Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
/** What a call comes to: its answer, the error it was refused with, or nothing within `ms`. */
const within = <T,>(call: Promise<T>, ms: number): Promise<T | Error | string> => Promise.race([call.catch((error: Error) => error), Bun.sleep(ms).then(() => `nothing within ${ms / 1000} s`)]);
/** How a call that ended its session was refused (its message), or what came of it instead. */
const endedWith = (result: unknown): string => (result instanceof SessionEnded ? result.message : result instanceof Error ? `${result.constructor.name}: ${result.message}` : JSON.stringify(result));
/** What `f` comes to, and how late a 10 ms timer fired meanwhile at worst (since its last tick too). */
async function lateness<T>(f: () => Promise<T>): Promise<{ result: T; worstMs: number }> {
  let last = performance.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 10);
    last = now;
  }, 10);
  try {
    const result = await f();
    worst = Math.max(worst, performance.now() - last - 10);
    return { result, worstMs: worst };
  } finally {
    clearInterval(tick);
  }
}

/** deskd's way: each request answered with one line, in turn, after its `wait` seconds, saying its `say` and `n` characters more. */
const ANSWERS = `import json, sys, time\nfor line in sys.stdin:\n    ask = json.loads(line)\n    time.sleep(ask.get("wait", 0))\n    sys.stdout.write(json.dumps({"id": ask["id"], "ok": True, "said": ask.get("say"), "pad": "y" * ask.get("n", 0)}) + "\\n"); sys.stdout.flush()`;
/** A desktop that reads the first request, says `line` (and a newline), and then nothing more for 30 s. */
const saying = (line: string) => `import sys, time\nsys.stdin.readline()\nsys.stdout.write(${JSON.stringify(`${line}\n`)}); sys.stdout.flush()\ntime.sleep(30)`;

describe("a desktop's held session, from the node", () => {
  test.skipIf(!Bun.which("python3"))("a desktop that floods lines answering nothing it was asked is ended at the first, saying so, and the node's timers keep their time", async () => {
    // (As the re-check found it: lines that are valid JSON and answer no request, without end.)
    const { session, procs } = desk(`import sys\nsys.stdin.readline()\nline = '{"id": 0}\\n' * 4096\nwhile True: sys.stdout.write(line)`);
    const { result, worstMs } = await lateness(() => within(session.call({ name: "hold" }, 10_000), 3_000));
    expect(endedWith(result)).toBe("the desktop session was ended: its desktop answered something it wasn't asked");
    expect(worstMs).toBeLessThan(250);
    expect(await endsWithin(procs[0]!, 3_000)).toBe(true);
  }, 15_000);

  test.skipIf(!Bun.which("python3"))("a line that isn't an answer, or that answers what it wasn't asked, ends the session at once, saying which", async () => {
    const lines: [string, string][] = [
      ["not a line of JSON", "its desktop said a line that isn't an answer"],
      ["null", "its desktop said a line that isn't an answer"],
      ["[1]", "its desktop said a line that isn't an answer"],
      ['"text"', "its desktop said a line that isn't an answer"],
      ['{"id": 2, "ok": true}', "its desktop answered something it wasn't asked"],
      ['{"id": "1", "ok": true}', "its desktop answered something it wasn't asked"],
      ['{"ok": true}', "its desktop answered something it wasn't asked"],
    ];
    for (const [line, why] of lines) {
      const { session, procs } = desk(saying(line));
      expect([line, endedWith(await within(session.call({ name: "hold" }, 10_000), 2_000))]).toEqual([line, `the desktop session was ended: ${why}`]);
      expect([line, await endsWithin(procs[0]!, 3_000)]).toEqual([line, true]);
    }
  }, 60_000);

  test.skipIf(!Bun.which("python3"))("an answer said twice: the first is taken, and the second ends the session", async () => {
    const { session, procs } = desk(`import json, sys, time\nask = json.loads(sys.stdin.readline())\nline = json.dumps({"id": ask["id"], "ok": True}) + "\\n"\nsys.stdout.write(line + line); sys.stdout.flush()\ntime.sleep(30)`);
    expect((await session.call({ name: "hold" }, 10_000)).ok).toBe(true);
    expect(await endsWithin(procs[0]!, 3_000)).toBe(true);
  }, 15_000);

  test.skipIf(!Bun.which("python3"))("an answer that comes after its caller stopped waiting is still owed: it is taken for nothing, and the session goes on", async () => {
    const { session, procs } = desk(ANSWERS);
    const late = await within(session.call({ wait: 0.6, say: "late" }, 200), 3_000);
    expect(late instanceof Error && !(late instanceof SessionEnded) ? late.message : endedWith(late)).toStartWith("the desktop didn't answer within");
    expect((await session.call({ say: "next" }, 10_000)).said).toBe("next");
    expect([session.open, procs.length]).toEqual([true, 1]);
  }, 15_000);

  test.skipIf(!Bun.which("python3"))("what one answer may be is counted for each: many answers, each within it, never end the session; one past it does", async () => {
    // (Each answer here is 0.7 MB, what one may be 2 MB: counted over the session, the third would end it.)
    const { session, procs } = desk(ANSWERS, { bytesMax: 2 * 1024 * 1024 });
    for (const each of ["one", "two", "three", "four", "five"]) {
      const answer = await within(session.call({ say: each, n: 700_000 }, 10_000), 5_000);
      expect([each, (answer as { said?: unknown }).said ?? endedWith(answer)]).toEqual([each, each]);
    }
    expect(procs).toHaveLength(1);
    const big = await within(session.call({ say: "big", n: 2_500_000 }, 10_000), 5_000);
    expect(endedWith(big)).toBe("the desktop session was ended: its desktop said more than 2 MB for one answer, more than it may");
  }, 30_000);
});

/** Whether this process may trace any process (CAP_SYS_PTRACE, bit 19 of its effective set): from it, no seal is seen. */
const tracesAny = (): boolean => {
  const caps = /^CapEff:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  return caps !== undefined && (BigInt(`0x${caps}`) & (1n << 19n)) !== 0n;
};
/** Decided as the test is defined, so a run that can't see a seal says it skipped, never that it passed. */
const TRACES_ANY = process.platform === "linux" && tracesAny();
/**
 * deskd's stand-in for the relay: its two sockets (the agent's in the run directory, the owner's beside it), each request
 * answered with the pid of the process that connected (SO_PEERCRED), which is the relay itself.
 */
const STAND_IN_DESKD = `import json, os, socket, struct, sys, threading
run = sys.argv[1]
os.makedirs(run, mode=0o700, exist_ok=True)
def answer(conn):
    pid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[0]
    f = conn.makefile("rwb")
    if f.readline() != b"SESSION\\n":
        return
    for line in f:
        ask = json.loads(line)
        f.write((json.dumps({"id": ask["id"], "ok": True, "peer": pid}) + "\\n").encode())
        f.flush()
def serve(s):
    while True:
        conn, _ = s.accept()
        threading.Thread(target=answer, args=(conn,), daemon=True).start()
for path in (os.path.join(run, "deskd.sock"), run.rstrip("/") + ".owner.sock"):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    s.listen(4)
    threading.Thread(target=serve, args=(s,), daemon=True).start()
sys.stdout.write("serving\\n"); sys.stdout.flush()
threading.Event().wait()
`;

describe("the relay between them (desktop --session and --owner-session, desktop.c)", () => {
  let built: string | null = null;
  let why = "";
  beforeAll(async () => {
    if (process.platform !== "linux") return;
    const client = join(root, "desktop");
    try {
      const cc = Bun.spawn(["cc", "-O2", "-Wall", "-Wextra", "-Werror", "-o", client, fileURLToPath(new URL("../../../sandbox/desktop/desktop.c", import.meta.url))], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      why = await new Response(cc.stderr).text();
      if ((await cc.exited) === 0) built = client;
    } catch (error) {
      // (No cc on the PATH at all: Bun throws for a command it can't find.)
      why = (error as Error).message;
    }
  }, 60_000);

  // (Skipped, as such, off Linux, with no python3 or C compiler, or where this test may trace any process (CAP_SYS_PTRACE),
  // as from there no seal is seen. A relay that doesn't build where a compiler is fails it.)
  test.skipIf(process.platform !== "linux" || !Bun.which("python3") || !Bun.which("cc") || TRACES_ANY)("on Linux each seals itself: a write of the agent's user to its stdout, the node's channel, through /proc is refused", async () => {
    if (!built) throw new Error(`the relay didn't build here, where a C compiler is: ${why.slice(0, 300)}`);
    const run = join(root, "run");
    const deskd = Bun.spawn(["python3", "-I", "-c", STAND_IN_DESKD, run], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    try {
      const reader = deskd.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("serving\n");
      for (const mode of ["--session", "--owner-session"]) {
        // (Its stdout a pipe, as docker exec gives it: Bun's own is a socket, which /proc/<pid>/fd opens for no one.)
        const session = new DesktopSession(() => spawnSession("sh")(["-c", '"$@" | cat', "sh", "env", `INVINCIBLE_DESKTOP_RUN=${run}`, built!, mode]));
        sessions.push(session);
        const relay = Number((await session.call({ name: "hold" }, 10_000)).peer);
        expect(relay).toBeGreaterThan(1);
        // A process of the same user writing into the relay's stdout, the node's channel: refused.
        const forging = Bun.spawn(["sh", "-c", `printf '{"id": 0}\\n' > /proc/${relay}/fd/1 && echo opened || echo refused`], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [said, err] = await Promise.all([new Response(forging.stdout).text(), new Response(forging.stderr).text()]);
        expect([mode, said.trim(), err.includes("Permission denied")]).toEqual([mode, "refused", true]);
        // Its session goes on, the same relay: nothing forged reached it.
        expect([mode, Number((await session.call({ name: "hold" }, 10_000)).peer)]).toEqual([mode, relay]);
        session.close();
      }
    } finally {
      deskd.kill();
    }
  }, 30_000);
});
