import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkShape, shapeCheck } from "../src/mcp-shape.ts";

/*
 * The process a structured answer's shape is checked in (mcp-shape.ts): an MCP server's schema decides what it does, so it
 * is bounded by the kernel (its processor time, its memory) and by itself (its parent gone, it ends), never by a timer of
 * its parent's alone. The lead's finding of 30 November 2026: four whose parents had been killed held 101 GB.
 */

/** References that double at each level, 1.5 KB that asks for 2^40 checks: of what fails, each failure kept; of what passes, nothing is. */
const doubling = (how: "anyOf" | "allOf") => {
  const defs: Record<string, unknown> = { d0: { type: "string" } };
  for (let i = 1; i <= 40; i++) defs[`d${i}`] = { [how]: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
  return { $defs: defs, $ref: "#/$defs/d40" };
};
/** The memory, and the processor; and the processor alone. */
const growing = doubling("anyOf");
const spinning = doubling("allOf");
const spun = "a";

const started: number[] = [];
const endAll = (left: number[]) => {
  for (const pid of left.splice(0))
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // (Ended already.)
    }
};
/** (Whatever a test leaves, it doesn't outlive it here.) */
afterEach(() => endAll(started));
const lefts: number[][] = [];
afterAll(() => lefts.forEach(endAll));
/** A test whose processes run beside others': what it leaves, and nothing of theirs, is ended with it (one whose time was up, with the file). */
const beside = (test: (left: number[]) => Promise<void>) => async () => {
  const left: number[] = [];
  lefts.push(left);
  try {
    await test(left);
  } finally {
    endAll(left);
  }
};

/** Every process there is: whose child it is, and whether it has ended (a zombie nobody has reaped has). */
async function processes(): Promise<Map<number, { parent: number; command: string }>> {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid=,stat=,args="], { stdout: "pipe", stderr: "ignore" });
  const lines = (await new Response(ps.stdout).text()).split("\n");
  return new Map(
    lines.flatMap((line) => {
      const [, pid, parent, stat, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
      return pid && !stat!.startsWith("Z") ? [[Number(pid), { parent: Number(parent), command: command! }] as const] : [];
    }),
  );
}
const until = async (what: string, of: () => Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; ; ) {
    if (await of()) return;
    if (Date.now() > end) throw new Error(`not in ${ms / 1000} s: ${what}`);
    await Bun.sleep(100);
  }
};

/** One check begun as checkShape begins it, with nothing here to end it. */
function alone(schema: unknown, value: unknown, given = true, left = started) {
  const { command, env } = shapeCheck();
  const child = Bun.spawn(command, { cwd: "/", env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  left.push(child.pid);
  if (given) {
    child.stdin.write(`${JSON.stringify({ schema, value })}\n`);
    child.stdin.flush();
  }
  return child;
}
/**
 * The most a child has held, in MB, once it has ended: to be asked as it is begun. On Linux its own high-water mark
 * (VmHWM, which begins anew as a program does), read as it runs, since it is killed and can't say: what getrusage says
 * there begins at what the process that spawned it had held, a run of every test among them.
 */
async function peakMb(child: Pick<ReturnType<typeof alone>, "pid" | "exited" | "resourceUsage">): Promise<number> {
  let most = 0;
  if (process.platform === "linux")
    for (;;) {
      let mark: string | undefined;
      try {
        mark = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))?.[1];
      } catch {
        // (It has ended, and is gone.)
      }
      if (mark === undefined) break;
      most = Math.max(most, Number(mark) * 1024);
      await Bun.sleep(1);
    }
  await child.exited;
  return Math.round((process.platform === "linux" ? most : child.resourceUsage()!.maxRSS) / 1024 / 1024);
}

test("how much a child held is what it held itself, never what this process has", async () => {
  const holding = (mb: number) => Bun.spawn([process.execPath, "-e", `const held = new Uint8Array(${mb} << 20).fill(1); await Bun.sleep(300); if (!held.length) throw 0;`], { cwd: "/", env: {}, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const [little, much] = await Promise.all([peakMb(holding(1)), peakMb(holding(500))]);
  expect([little > 5 && little < 200, much > 480 && much < 800]).toEqual([true, true]);
}, 30_000);

describe("the process a shape is checked in", () => {
  for (const [how, schema, value] of [["takes memory", growing, 5], ["takes the processor", spinning, spun]] as const) {
    test(`ends by itself once its parent is killed in the middle of one that ${how} without end`, async () => {
      const parent = Bun.spawn(
        [process.execPath, "-e", `const { checkShape } = await import(${JSON.stringify(fileURLToPath(new URL("../src/mcp-shape.ts", import.meta.url)))}); for (;;) await checkShape(${JSON.stringify(schema)}, ${JSON.stringify(value)}, 60_000);`],
        { stdout: "ignore", stderr: "ignore" },
      );
      started.push(parent.pid);
      // (In the middle of one: the parent held still, so the one that is there is the one it leaves.)
      let children: number[] = [];
      await until("a check began", async () => {
        await Bun.sleep(150);
        parent.kill("SIGSTOP");
        children = [...(await processes())].flatMap(([pid, p]) => (p.parent === parent.pid && p.command.includes("mcp-shape-check") ? [pid] : []));
        if (!children.length) parent.kill("SIGCONT");
        return children.length > 0;
      }, 20_000);
      started.push(...children);
      parent.kill("SIGKILL");
      await until("it ended", async () => ((now) => !children.some((pid) => now.has(pid)))(await processes()), 15_000);
    }, 60_000);
  }

  test("ends as its input does, in the middle of a check or before one, long before the kernel would end it", async () => {
    const busy = alone(spinning, spun);
    await Bun.sleep(500);
    busy.stdin.end();
    await busy.exited;
    expect([busy.signalCode, Number(busy.resourceUsage()!.cpuTime.total) / 1e6 < 4]).toEqual(["SIGKILL", true]);
    const idle = alone(undefined, undefined, false);
    await Bun.sleep(500);
    idle.stdin.end();
    expect(await Promise.race([idle.exited.then(() => "ended"), Bun.sleep(10_000).then(() => "still there")])).toBe("ended");
  }, 60_000);

  /** What it is begun with, around another script than its own: what holds that is the kernel alone. */
  const bounded = (script: string, left: number[]) => {
    const { command, env } = shapeCheck();
    const child = Bun.spawn([...command.slice(0, -1), "-e", script], { cwd: "/", env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    left.push(child.pid);
    return child;
  };
  test.concurrent("is held by the kernel to its processor time, whatever runs", beside(async (left) => {
    const child = bounded("for(;;);", left);
    await child.exited;
    expect([child.exitCode, Number(child.resourceUsage()!.cpuTime.total) / 1e6 < 8]).toEqual([null, true]);
  }), 60_000);
  test.concurrent.if(process.platform === "darwin")("is held by the kernel to its memory, whatever runs (macOS: Linux's is its own, set as it begins)", beside(async (left) => {
    const child = bounded("const kept = []; for (let i = 0; i < 1000; i++) kept.push(new Uint8Array(1 << 20).fill(1));", left);
    const peak = await peakMb(child);
    expect([child.exitCode, peak < 300]).toEqual([null, true]);
  }), 60_000);

  test.concurrent("is ended where it takes more memory than one check may, whatever else isn't there to end it", beside(async (left) => {
    const child = alone(growing, 5, true, left);
    const peak = await peakMb(child);
    // (Killed, or told by its own runtime that there is no more: either way it says nothing of the shape.)
    expect([/"(in)?valid"/.test(await new Response(child.stdout).text()), peak > 50 && peak < 300 ? "bounded" : `${peak} MB`]).toEqual([false, "bounded"]);
  }), 60_000);

  test.concurrent("is ended where it takes more of the processor than one check may, whatever else isn't there to end it", beside(async (left) => {
    const child = alone(spinning, spun, true, left);
    const began = performance.now();
    await child.exited;
    expect(Number(child.resourceUsage()!.cpuTime.total) / 1e6).toBeLessThan(8);
    expect(performance.now() - began).toBeLessThan(45_000);
  }), 60_000);

  test("is ended by your Stop, and by its own time; one that is checked says so", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("you stopped it")), 300);
    const began = performance.now();
    expect(await checkShape(spinning, spun, 30_000, stop.signal)).toMatchObject({ shape: "unchecked" });
    expect(performance.now() - began).toBeLessThan(3_000);
    expect(await checkShape(spinning, spun)).toEqual({ shape: "unchecked", problem: "checking it took longer than 1 s" });
    expect(await checkShape(growing, 5)).toMatchObject({ shape: "unchecked" });
    expect(await checkShape({ type: "integer" }, 5)).toEqual({ shape: "valid" });
    expect(await checkShape({ type: "integer" }, "five")).toMatchObject({ shape: "invalid" });
    // (None is left.)
    const mine = [...(await processes()).values()].filter((p) => p.parent === process.pid && p.command.includes("mcp-shape-check"));
    expect(mine).toEqual([]);
  }, 60_000);

  test("is one of a few at a time: more wait their turn, and each is checked", async () => {
    let most = 0;
    let counting = true;
    const count = (async () => {
      while (counting) {
        most = Math.max(most, [...(await processes()).values()].filter((p) => p.parent === process.pid && p.command.includes("mcp-shape-check")).length);
        await Bun.sleep(50);
      }
    })();
    const held = await Promise.all(Array.from({ length: 7 }, () => checkShape(spinning, spun, 700)));
    expect(held.map((s) => s.problem)).toEqual(Array.from({ length: 7 }, () => "checking it took longer than 0.7 s"));
    expect(await Promise.all(Array.from({ length: 12 }, (_, i) => checkShape({ type: "integer" }, i)))).toEqual(Array.from({ length: 12 }, () => ({ shape: "valid" })));
    counting = false;
    await count;
    // (One that waits its turn hears your Stop too.)
    const busy = Array.from({ length: 4 }, () => checkShape(spinning, spun, 700));
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("you stopped it")), 100);
    const began = performance.now();
    expect(await checkShape({ type: "integer" }, 5, 700, stop.signal)).toEqual({ shape: "unchecked", problem: "it was stopped before it was checked" });
    expect(performance.now() - began).toBeLessThan(600);
    await Promise.all(busy);
    expect(await checkShape({ type: "integer" }, 5)).toEqual({ shape: "valid" });
    expect([most >= 2, most <= 4]).toEqual([true, true]);
  }, 60_000);

  test("leaves no core file of what it held", async () => {
    const [sh, flag, limits, name] = shapeCheck().command;
    const said = Bun.spawn(["/bin/sh", "-c", 'ulimit -c unlimited 2>/dev/null; exec "$@"', "sh", sh!, flag!, limits!, name!, "/bin/sh", "-c", "ulimit -c; ulimit -t"], { stdout: "pipe", stderr: "ignore" });
    expect((await new Response(said.stdout).text()).trim().split(/\s+/)).toEqual(["0", "5"]);
  });
});
