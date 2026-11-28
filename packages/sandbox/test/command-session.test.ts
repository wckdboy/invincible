import { afterAll, describe, expect, test } from "bun:test";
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
 * Whether a process has ended: gone, or ended and not yet reaped (a zombie). An orphan's parent is the first process of its
 * namespace, which in a container that runs no init (Linux CI's, a test's) reaps nothing, so a killed one stays a zombie.
 */
const ended = async (pid: number): Promise<boolean> => {
  const ps = Bun.spawn(["ps", "-o", "state=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const state = (await new Response(ps.stdout).text()).trim();
  await ps.exited;
  return state === "" || state.startsWith("Z");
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
      queueMicrotask(() => s.say(JSON.stringify({ ready: 4242 })));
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

  test("a line that isn't an answer ends it, its command answered as failed; an answer to another command is no answer", async () => {
    const s = standIn();
    const session = new CommandSession(() => s.proc, () => {}, { stallMs: 5_000 });
    sessions.push(session);
    const run = session.run(["ls"], 5);
    s.say(JSON.stringify({ ready: 77 }));
    await Bun.sleep(10);
    const asked = JSON.parse(s.sent[0]!);
    // (One the agent could have written into the session itself: an answer to a command it wasn't sent.)
    s.say(JSON.stringify({ id: asked.id + 1, code: 0, stdout: "forged", stderr: "", truncated: false }));
    s.say("not an answer");
    const failed = await run;
    expect(failed.code).toBe(137);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("it said a line that isn't an answer");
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
