import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandSession, RUNNER, SessionBusy } from "../src/command-session.ts";
import { type SessionProcess, spawnSession } from "../src/desktop-session.ts";

/*
 * A held session for an agent's own commands (command-session.ts): its runner, run here as it runs in a VM (python3,
 * under the session's directory and environment, with no Docker between), runs each command as an exec runs one, and
 * the session around it is ended and replaced, never waited on, whatever its runner does.
 */

const sessions: CommandSession[] = [];
afterAll(() => {
  for (const session of sessions) session.close();
});
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * Whether a process ends within `ms`: gone, ended and not yet reaped (Z, a zombie), or ending (macOS's E, exiting: the
 * security re-check's L4, a flake there). An orphan's parent is the first process of its namespace, which in a container
 * that runs no init (Linux CI's, a test's) reaps nothing, so a killed one stays a zombie. Asked until then, since an end
 * isn't seen the moment it is sent.
 */
const ended = async (pid: number, ms = 5_000): Promise<boolean> => {
  const until = Date.now() + ms;
  for (;;) {
    const ps = Bun.spawn(["ps", "-o", "state=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const state = (await new Response(ps.stdout).text()).trim();
    await ps.exited;
    if (state === "" || state.startsWith("Z") || state.startsWith("E")) return true;
    if (Date.now() > until) return false;
    await Bun.sleep(25);
  }
};
/** A session of the real runner, here; `stopped`: the runners it was told to end, by their ids. */
const real = (max = 1024 * 1024, o: { idleMs?: number } = {}) => {
  const stopped: number[] = [];
  const session = new CommandSession(() => spawnSession("python3")(["-I", "-c", RUNNER, String(max)]), (pid) => {
    stopped.push(pid);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* gone */
    }
  }, o);
  sessions.push(session);
  return { session, stopped };
};
/** Whether this process may trace any process (CAP_SYS_PTRACE, bit 19 of its effective set): from it, no seal is seen. */
const tracesAny = (): boolean => {
  const caps = /^CapEff:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
  return caps !== undefined && (BigInt(`0x${caps}`) & (1n << 19n)) !== 0n;
};
/** Decided as the test is defined, so a run that can't see a seal says it skipped, never that it passed. */
const TRACES_ANY = process.platform === "linux" && tracesAny();
/** A process that answers as a test says, for what a runner never would. */
function standIn() {
  const sent: string[] = [];
  let take: (line: string) => void = () => {};
  let end: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => (end = resolve));
  let killed = false;
  const proc: SessionProcess = { write: (text) => void sent.push(text), onLine: (t) => void (take = t), kill: () => ((killed = true), end(137)), exited, why: null };
  return { proc, sent, say: (line: string) => take(line), killed: () => killed };
}

describe("its runner runs a command as an exec runs one", () => {
  test.skipIf(!Bun.which("python3"))("its output and exit; the session's directory and environment; a process group of its own; nothing to read", async () => {
    const { session } = real();
    const run = await session.run(["bash", "-c", 'pwd; ps -o pgid= -p $$ | tr -d " "; echo $$; read -r line || echo "no input"; echo said >&2; exit 3'], 30);
    const [where, group, pid, read] = run.stdout.trim().split("\n");
    expect(run.code).toBe(3);
    expect(where).toBe(process.cwd());
    // Its own group, led by it (what it starts is in it, and the deadline ends them all), never the runner's.
    expect(group).toBe(pid);
    expect(read).toBe("no input");
    expect(run.stderr).toBe("said\n");
    expect(run.truncated).toBe(false);
    // The runner's environment is its exec's: a command sees what the runner was given, nothing added.
    expect((await session.run(["bash", "-c", 'printf %s "$PATH"'], 30)).stdout).toBe(process.env.PATH ?? "");
  });

  test.skipIf(!Bun.which("python3"))("its deadline ends its whole group, what it started included, with 137 as `timeout --signal=KILL` leaves it", async () => {
    const { session } = real();
    const began = Date.now();
    const run = await session.run(["bash", "-c", "sleep 60 & echo $!; sleep 60"], 1);
    expect(run.code).toBe(137);
    expect(Date.now() - began).toBeLessThan(10_000);
    const started = Number(run.stdout.trim());
    expect(started).toBeGreaterThan(1);
    expect(await ended(started)).toBe(true);
  });

  test.skipIf(!Bun.which("python3"))("each stream is read to its cap, drained past it, and said cut", async () => {
    const { session } = real(1000);
    const run = await session.run(["bash", "-c", "head -c 50000 /dev/zero | tr '\\0' a; echo done >&2"], 30);
    expect(run.stdout).toBe("a".repeat(1000));
    expect(run.stderr).toBe("done\n");
    expect(run.truncated).toBe(true);
  });

  test.skipIf(!Bun.which("python3"))("one command at a time: one asked while another runs is refused, to go by exec", async () => {
    const { session } = real();
    const first = session.run(["bash", "-c", "sleep 0.5; echo first"], 30);
    expect(session.busy).toBe(true);
    await expect(session.run(["bash", "-c", "echo second"], 30)).rejects.toBeInstanceOf(SessionBusy);
    expect((await first).stdout).toBe("first\n");
    expect(session.busy).toBe(false);
  });

  test.skipIf(!Bun.which("python3"))("with no command for a while it ends, and its runner with it, by the id it said", async () => {
    const { session, stopped } = real(1024, { idleMs: 200 });
    await session.run(["true"], 30);
    await Bun.sleep(600);
    expect(stopped).toHaveLength(1);
    expect(alive(stopped[0]!)).toBe(false);
    expect(session.ended).toBe("no command came for a while");
  });
});

describe("a session is ended and replaced, never waited on", () => {
  test("one that stalls answers its command as failed, never sends it again, and the next command has a new one", async () => {
    const made: ReturnType<typeof standIn>[] = [];
    const stopped: number[] = [];
    const session = new CommandSession(() => {
      const s = standIn();
      made.push(s);
      queueMicrotask(() => s.say(JSON.stringify({ ready: 4242, sealed: true })));
      return s.proc;
    }, (pid) => void stopped.push(pid), { stallMs: 100 });
    sessions.push(session);
    const run = await session.run(["make"], 1);
    expect(run.code).toBe(137);
    expect(run.stderr).toContain("the held session stalled");
    expect(run.stderr).toContain("isn't run again");
    // Sent once; its runner ended where it runs, by its id; the exec's client ended after it.
    expect(made[0]!.sent).toHaveLength(1);
    expect(stopped).toEqual([4242]);
    // The next command: a session of its own.
    const next = session.run(["true"], 1);
    await Bun.sleep(20);
    expect(made).toHaveLength(2);
    const asked = JSON.parse(made[1]!.sent[0]!);
    made[1]!.say(JSON.stringify({ id: asked.id, code: 0, stdout: "ok", stderr: "", truncated: false }));
    expect(await next).toEqual({ code: 0, stdout: "ok", stderr: "", truncated: false });
  });

  test("anything but the awaited answer ends it at once, its command answered as failed: an answer to another, a line that is no answer, an exit no command has", async () => {
    const asked = async (said: string) => {
      const s = standIn();
      const session = new CommandSession(() => s.proc, () => {}, { stallMs: 5_000 });
      sessions.push(session);
      const run = session.run(["ls"], 5);
      s.say(JSON.stringify({ ready: 77, sealed: true }));
      await Bun.sleep(10);
      const id = JSON.parse(s.sent[0]!).id as number;
      s.say(said.replace("$ID", String(id)).replace("$OTHER", String(id + 1)));
      const failed = await run;
      // (Whatever came after it is never read: what the agent forged never reaches the caller.)
      s.say(JSON.stringify({ id, code: 0, stdout: "too late", stderr: "", truncated: false }));
      // (Its client killed once its runner was told TERM and then KILL, 200 ms apart.)
      await Bun.sleep(300);
      return { failed, killed: s.killed() };
    };
    const cases: [string, string][] = [
      ['{"id": $OTHER, "code": 0, "stdout": "forged", "stderr": "", "truncated": false}', "it answered a command it wasn't asked"],
      ["not an answer", "it said a line that isn't an answer"],
      ["null", "it said a line that isn't an answer"],
      ["[1, 2]", "it said a line that isn't an answer"],
      ['{"id": $ID, "code": 300, "stdout": "", "stderr": ""}', "it said an exit no command has"],
      ['{"id": $ID, "code": 1.5, "stdout": "", "stderr": ""}', "it said an exit no command has"],
      ['{"id": $ID, "code": -2, "stdout": "", "stderr": ""}', "it said an exit no command has"],
      ['{"id": $ID, "code": 0, "stdout": 7, "stderr": ""}', "it said an answer that isn't one"],
    ];
    for (const [said, why] of cases) {
      const { failed, killed } = await asked(said);
      expect([said, failed.code, failed.stdout, failed.stderr.includes(why), killed]).toEqual([said, 137, "", true, true]);
    }
  });

  test("a line while no command waits ends it, and the next command has a new one", async () => {
    const made: ReturnType<typeof standIn>[] = [];
    const session = new CommandSession(() => {
      const s = standIn();
      made.push(s);
      queueMicrotask(() => s.say(JSON.stringify({ ready: 77, sealed: true })));
      return s.proc;
    }, () => {});
    sessions.push(session);
    const first = session.run(["true"], 5);
    await Bun.sleep(10);
    made[0]!.say(JSON.stringify({ id: JSON.parse(made[0]!.sent[0]!).id, code: 0, stdout: "", stderr: "" }));
    expect((await first).code).toBe(0);
    made[0]!.say('{"id": 0}');
    await Bun.sleep(300);
    expect([session.ended, made[0]!.killed()]).toEqual(["it said something while no command waited for an answer", true]);
    const next = session.run(["true"], 5);
    await Bun.sleep(10);
    made[1]!.say(JSON.stringify({ id: JSON.parse(made[1]!.sent[0]!).id, code: 0, stdout: "again", stderr: "" }));
    expect((await next).stdout).toBe("again");
  });

  test("each stream is held to the exec's cap here again, whatever its runner says, and said cut", async () => {
    const s = standIn();
    const session = new CommandSession(() => s.proc, () => {}, { outputMax: 1000 });
    sessions.push(session);
    const run = session.run(["cat", "big"], 5);
    s.say(JSON.stringify({ ready: 77, sealed: true }));
    await Bun.sleep(10);
    s.say(JSON.stringify({ id: JSON.parse(s.sent[0]!).id, code: 0, stdout: "é".repeat(1000), stderr: "small", truncated: false }));
    const ran = await run;
    expect([Buffer.byteLength(ran.stdout) <= 1000, ran.stdout.startsWith("éé"), ran.stderr, ran.truncated]).toEqual([true, true, "small", true]);
  });

  test("a runner that says it couldn't seal itself is never used: its command goes by exec", async () => {
    const s = standIn();
    const session = new CommandSession(() => s.proc, () => {});
    sessions.push(session);
    queueMicrotask(() => s.say(JSON.stringify({ ready: 77, sealed: false })));
    await expect(session.run(["ls"], 5)).rejects.toThrow("its runner couldn't keep its channel from the commands it runs");
    expect([s.sent, s.killed()]).toEqual([[], true]);
  });

  test("one that never says it is ready runs nothing: its command goes by exec", async () => {
    const s = standIn();
    const session = new CommandSession(() => s.proc, () => {}, { readyMs: 100 });
    sessions.push(session);
    await expect(session.run(["ls"], 5)).rejects.toThrow("the held session couldn't be started");
    expect(s.sent).toEqual([]);
    expect(s.killed()).toBe(true);
  });
});

describe("through the real reader (spawnSession): what the VM says can't hold the node", () => {
  /** A session whose runner is `script` (python3, here), read as the host reads one; `limits`, its reader's. */
  /** `args`: what the script is given after it (the real runner's stream cap, for one). */
  const scripted = (script: string, limits: Parameters<ReturnType<typeof spawnSession>>[1] = {}, args: string[] = []) => {
    const stopped: [number, string][] = [];
    const session = new CommandSession(() => spawnSession("python3")(["-I", "-c", script, ...args], limits), (pid, signal) => {
      stopped.push([pid, signal]);
      try {
        process.kill(pid, signal === "KILL" ? "SIGKILL" : "SIGTERM");
      } catch {
        /* gone */
      }
    });
    sessions.push(session);
    return { session, stopped };
  };
  /** How late a 10 ms timer came at worst while `f` ran (one that never fired: late all along). */
  const lateness = async <T,>(f: () => Promise<T>): Promise<{ result: T; worstMs: number }> => {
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
  };
  const READY = `import os, sys\nsys.stdout.write('{"ready": %d, "sealed": true}\\n' % os.getpid()); sys.stdout.flush()\n`;

  test.skipIf(!Bun.which("python3"))("a runner that floods lines no command waits for is ended at the first, told to end and then killed, and the node's timers keep their time", async () => {
    // (As the security review's H1 found it: lines that are valid JSON and no answer, without end.)
    const { session, stopped } = scripted(`${READY}line = '{"id": 0}\\n' * 4096\nwhile True: sys.stdout.write(line)`);
    const { result, worstMs } = await lateness(() => session.run(["true"], 5).then((run) => run, (error: Error) => error));
    // Refused before it was sent (it flooded before any command waited) or answered as failed: either way at once.
    expect(result instanceof Error ? result.message : (result as { code: number }).code).toBeOneOf(["the held session couldn't be started: it said something while no command waited for an answer", 137]);
    expect(worstMs).toBeLessThan(250);
    await Bun.sleep(400);
    expect(stopped.map(([, signal]) => signal)).toEqual(["TERM", "KILL"]);
  });

  test.skipIf(!Bun.which("python3"))("a runner that answers with a line without end is ended at its line cap, the node's timers on time", async () => {
    const { session } = scripted(`${READY}import sys\nfor line in sys.stdin:\n    chunk = "x" * 65536\n    while True: sys.stdout.write(chunk)`, { lineMax: 1024 * 1024, what: "its runner" });
    const { result, worstMs } = await lateness(() => session.run(["true"], 30));
    expect(result.code).toBe(137);
    expect(result.stderr).toContain("its runner answered with a line of more than 1 MB");
    expect(worstMs).toBeLessThan(250);
  });

  test.skipIf(!Bun.which("python3"))("its bytes are counted for each answer: many answers, each within them, never end it; one past them does", async () => {
    // (The security re-check's L1: counted over a whole session, its 129th answer of 2 MB would have been taken for a
    // flood, and a command that ran answered as never run.) Each answer here is 0.7 MB, the budget 2 MB.
    const { session } = scripted(`${READY}import json, sys\nfor line in sys.stdin:\n    ask = json.loads(line)\n    n = 2500000 if ask["argv"][0] == "big" else 700000\n    sys.stdout.write(json.dumps({"id": ask["id"], "code": 0, "stdout": "y" * n, "stderr": ""}) + "\\n"); sys.stdout.flush()`, { bytesMax: 2 * 1024 * 1024, what: "its runner" });
    for (const each of ["one", "two", "three", "four", "five"]) expect([each, (await session.run([each], 30)).code]).toEqual([each, 0]);
    const big = await session.run(["big"], 30);
    expect([big.code, big.stderr.includes("its runner said more than 2 MB")]).toEqual([137, true]);
  });

  test.skipIf(!Bun.which("python3"))("a session that broke its protocol ends the command its runner runs, its whole group, before the runner: TERM, then KILL", async () => {
    // (The security re-check's L3: KILL first left the command's own group running, a `sleep 30` 8 s after its 137.)
    // The real runner, made to say a line that is no answer a moment after its command has started.
    const breaking = RUNNER.replace("    so, se = running.stdout.fileno(), running.stderr.fileno()", "    __import__('threading').Timer(0.3, lambda: say({'id': 0})).start()\n    so, se = running.stdout.fileno(), running.stderr.fileno()");
    expect(breaking).not.toBe(RUNNER);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "held-l3-")));
    try {
      const { session, stopped } = scripted(breaking, {}, [String(1024 * 1024)]);
      const pidFile = join(dir, "pid");
      const ran = await session.run(["bash", "-c", `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; sleep 30`], 60);
      expect([ran.code, ran.stderr.includes("it answered a command it wasn't asked")]).toEqual([137, true]);
      const started = Number(readFileSync(pidFile, "utf8").trim());
      expect(started).toBeGreaterThan(1);
      expect(await ended(started, 3_000)).toBe(true);
      // Its runner told to end first (its handler ends the command's group), killed outright after.
      await Bun.sleep(400);
      expect(stopped.map(([, signal]) => signal)).toEqual(["TERM", "KILL"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.skipIf(!Bun.which("python3"))("a line its reader can't take (here, a reader that throws) ends the process, saying why, never the reader alone", async () => {
    const proc = spawnSession("python3")(["-I", "-c", "import sys, time\nsys.stdout.write('null\\n'); sys.stdout.flush(); time.sleep(30)"], { what: "its runner" });
    proc.onLine(() => {
      throw new Error("not an object");
    });
    const code = await Promise.race([proc.exited, Bun.sleep(5_000).then(() => "still running")]);
    expect(code).not.toBe("still running");
    expect(proc.why).toContain("its runner said a line its reader couldn't take: not an object");
  });

  // (Skipped, as such, off Linux, with no python3, or where this test may trace any process (CAP_SYS_PTRACE): from there
  // no seal is seen.)
  test.skipIf(process.platform !== "linux" || !Bun.which("python3") || TRACES_ANY)("on Linux its runner seals itself: no command it runs opens its fds, its channel among them", async () => {
    // Its stdout a pipe, as docker exec gives it. (Bun's own is a socket, which /proc/<pid>/fd opens for no one, sealed or
    // not: through that alone, this test passed for a runner that never sealed itself.)
    const session = new CommandSession(() => spawnSession("sh")(["-c", '"$@" | cat', "sh", "python3", "-I", "-c", RUNNER, String(1024 * 1024)]), (pid) => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* gone */
      }
    });
    sessions.push(session);
    const tried = await session.run(["bash", "-c", 'echo forged > /proc/$PPID/fd/1 && echo "opened" || echo "refused"'], 30);
    expect([tried.stdout.trim().split("\n").at(-1), tried.stderr.includes("Permission denied")]).toEqual(["refused", true]);
    expect(session.ended).toBe(null);
  });
});
