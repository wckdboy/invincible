/*
 * The held command session under a flood (its security review's H1, 28 November 2026). Run as root on a sandbox host
 * (Ultra), from this checkout, beside a live node:
 *
 *   bun bench/speed/held-flood.ts --runtime runc|kata --scenario command|runner [--image speed/sandbox:1]
 *       [--seconds 5] [--out x.json]
 *
 * - Its VM is a scratch one of its own (`speed-flood-<hex>`: no network, the agent's user, no capabilities), removed as
 *   it ends, never a live node's. The node's side is the host's own: CommandSession over the real spawnSession, its
 *   runner under `docker exec --interactive`, as host.ts heldCommand starts it.
 * - `command`: a held command floods its runner's own stdout from inside the VM (/proc/$PPID/fd/1, as the agent's user
 *   may reach its own processes' files) with lines that are valid JSON and no answer, for --seconds.
 * - `runner`: the runner itself floods once it has said it is ready, as one the agent replaced would.
 * - Meanwhile a 10 ms timer counts how late it fires. Said: what became of the command (answered, failed, or nothing
 *   within 90 s), the session's end and why, the timer's worst lateness and how often it fired, and whether the next
 *   command is answered.
 */
import { randomBytes } from "node:crypto";
import { CommandSession, HELD_BYTES_MAX, HELD_LINE_MAX, RUNNER } from "../../packages/sandbox/src/command-session.ts";
import { type SessionProcess, spawnSession } from "../../packages/sandbox/src/desktop-session.ts";
import { KATA_RUNTIME } from "../../packages/sandbox/src/spec.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const RUNTIME = flag("runtime") === "kata" ? "kata" : "runc";
const SCENARIO = flag("scenario") === "runner" ? "runner" : "command";
const IMAGE = flag("image") ?? "speed/sandbox:1";
const SECONDS = Number(flag("seconds") ?? 5);
const OUT = flag("out");
const MAX_OUTPUT = 1024 * 1024;
/** A line that is valid JSON and no answer: an id no command was ever given. */
const NOT_AN_ANSWER = '{"id": 0}';

const docker = async (args: string[], timeoutMs = 120_000) => {
  const proc = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const late = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(late);
  return { code, stdout, stderr };
};

const name = `speed-flood-${randomBytes(5).toString("hex")}`;
const results: Record<string, unknown> = { runtime: RUNTIME, scenario: SCENARIO, seconds: SECONDS, at: new Date().toISOString(), vm: name };
// (The runner flooding of its own: a ready line saying all a runner of ours says, sealed too, then that line without end.)
const FLOODING_RUNNER = `import os, sys\nsys.stdout.write('{"ready": %d, "sealed": true}\\n' % os.getpid()); sys.stdout.flush()\nline = (${JSON.stringify(NOT_AN_ANSWER)} + "\\n") * 4096\nwhile True: sys.stdout.write(line)`;
let session: CommandSession | null = null;
/** Each session's exec client it started, killed as it ends (a client whose VM is gone otherwise waits on, as found). */
const clients: SessionProcess[] = [];
try {
  const made = await docker(["run", "-d", "--name", name, ...(RUNTIME === "kata" ? ["--runtime", KATA_RUNTIME] : []), "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", IMAGE, "sleep", "600"]);
  if (made.code !== 0) throw new Error(`its VM couldn't be made: ${made.stderr.trim()}`);
  const runner = SCENARIO === "runner" ? FLOODING_RUNNER : RUNNER;
  session = new CommandSession(
    () => {
      const client = spawnSession("docker")(["exec", "--interactive", "--workdir", "/work", name, "python3", "-I", "-c", runner, String(MAX_OUTPUT)], { lineMax: HELD_LINE_MAX, bytesMax: HELD_BYTES_MAX, what: "its held command session" });
      clients.push(client);
      return client;
    },
    (pid) => void docker(["exec", name, "kill", "-TERM", String(pid)], 30_000),
  );
  if (SCENARIO === "command") {
    const warm = await session.run(["true"], 30);
    results.warm = { code: warm.code };
  }
  // The timer: how late each 10 ms tick comes, while the flood runs.
  let last = performance.now();
  let worst = 0;
  let ticks = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 10);
    last = now;
    ticks++;
  }, 10);
  const began = performance.now();
  const flood = `timeout ${SECONDS} yes ${JSON.stringify(NOT_AN_ANSWER)} > /proc/$PPID/fd/1; echo "flood ended: $?"`;
  const asked = session.run(SCENARIO === "command" ? ["bash", "-c", flood] : ["true"], SECONDS + 5).then(
    (run) => ({ answered: Math.round(performance.now() - began), code: run.code, stdout: run.stdout.slice(0, 200), stderr: run.stderr.slice(0, 300) }),
    (error: Error) => ({ refused: Math.round(performance.now() - began), why: String(error.message).slice(0, 300) }),
  );
  const outcome = await Promise.race([asked, Bun.sleep(90_000).then(() => ({ nothing: "within 90 s" }))]);
  clearInterval(tick);
  // (Since its last tick too: a timer that never fired was late the whole time.)
  worst = Math.max(worst, performance.now() - last - 10);
  results.command = outcome;
  results.timer = { worstLateMs: Math.round(worst), ticks, overMs: Math.round(performance.now() - began) };
  results.sessionEnded = session.ended;
  // The next command: answered (by a session made again, or this one), or refused to go by exec.
  const next = await Promise.race([
    session.run(["echo", "next"], 30).then(
      (run) => ({ answered: true, code: run.code, stdout: run.stdout.trim() }),
      (error: Error) => ({ refused: String(error.message).slice(0, 200) }),
    ),
    Bun.sleep(60_000).then(() => ({ nothing: "within 60 s" })),
  ]);
  results.next = next;
} catch (error) {
  results.error = String((error as Error).message ?? error);
} finally {
  session?.close("the probe ended");
  const removed = await docker(["rm", "-f", name], 60_000);
  for (const client of clients) client.kill();
  await Promise.race([Promise.all(clients.map((client) => client.exited)), Bun.sleep(10_000)]);
  results.removed = removed.code === 0;
  results.loadAtEnd = (await Bun.file("/proc/loadavg").text().catch(() => "")).split(" ").slice(0, 3).join(" ");
  const text = `${JSON.stringify(results, null, 2)}\n`;
  if (OUT) await Bun.write(OUT, text);
  console.log(text);
  process.exit(0);
}
