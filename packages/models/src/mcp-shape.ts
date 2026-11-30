import { fileURLToPath } from "node:url";

/*
 * Whether a tool's structured answer has the shape its tool declares, checked in a process of its own (mcp-shape-check.ts):
 * both are the server's, and checking one can take as long, and as much memory, as a hostile schema likes. It is given
 * nothing of the node's (no environment, no folder of its), a second to check once it has loaded, and is killed past that.
 * That is this node's own word; the kernel's is beside it, so a node that ends meanwhile leaves nothing behind it: so much
 * of the processor and no more, so much memory and no more, and it ends as its input does (mcp-shape-check.ts).
 */

export interface Shape {
  shape: "valid" | "invalid" | "unchecked";
  problem?: string;
}

/** How long a check may take once its process has loaded, and how long that may take to load (a loaded machine is slow). */
export const CHECK_MS = 1_000;
const LOAD_MS = 15_000;
/** The kernel's ceilings: seconds of the processor, all its threads', and MB of memory (ended a little past it; an honest check takes about 55). */
const CPU_S = 5;
const MEMORY_MB = 192;
/** So many are checked at a time; more wait their turn. */
const AT_ONCE = 4;

/**
 * The check's command, its ceilings before it: without them it isn't begun. macOS holds no process to RLIMIT_AS or
 * RLIMIT_DATA, but to taskpolicy's limit; on Linux it sets its own (mcp-shape-check.ts), which counts what its heap takes
 * only where that isn't reserved whole as it starts, as it is by default (measured on Bun 1.4.4: 1 GB): so much at a time.
 * It leaves no core file, and says nothing of its end to anyone (Bun's crash reports).
 */
export function shapeCheck(): { command: string[]; env: Record<string, string> } {
  const check = [process.execPath, fileURLToPath(new URL("./mcp-shape-check.ts", import.meta.url))];
  return {
    command: ["/bin/sh", "-c", `ulimit -c 0 && ulimit -t ${CPU_S} && exec "$@"`, "sh", ...(process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-m", String(MEMORY_MB)] : []), ...check],
    env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", MIMALLOC_ARENA_RESERVE: "16384", BUN_ENABLE_CRASH_REPORTING: "0", DO_NOT_TRACK: "1" },
  };
}

const STOPPED: Shape = { shape: "unchecked", problem: "it was stopped before it was checked" };
let checking = 0;
const waiting: (() => void)[] = [];
/** Its turn; false: stopped before it came. */
const turn = (stop?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    const come = () => (stop?.removeEventListener("abort", left), resolve(true));
    const left = () => (waiting.splice(waiting.indexOf(come), 1), resolve(false));
    if (stop?.aborted) return resolve(false);
    waiting.push(come);
    stop?.addEventListener("abort", left, { once: true });
  });

export async function checkShape(schema: unknown, value: unknown, checkMs = CHECK_MS, stop?: AbortSignal): Promise<Shape> {
  if (checking < AT_ONCE) checking++;
  else if (!(await turn(stop))) return STOPPED;
  try {
    return await checked(schema, value, checkMs, stop);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else checking--;
  }
}

async function checked(schema: unknown, value: unknown, checkMs: number, stop?: AbortSignal): Promise<Shape> {
  if (stop?.aborted) return STOPPED;
  const { command, env } = shapeCheck();
  const child = Bun.spawn(command, { cwd: "/", env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const kill = () => child.kill("SIGKILL");
  let late = false;
  let timer = setTimeout(kill, LOAD_MS);
  stop?.addEventListener("abort", kill, { once: true });
  try {
    const decoder = new TextDecoder();
    let said = "";
    let given = false;
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      said += decoder.decode(chunk, { stream: true });
      if (given || !said.startsWith("ready\n")) continue;
      given = true;
      clearTimeout(timer);
      timer = setTimeout(() => ((late = true), kill()), checkMs);
      // (Left open: it ends as its input does.)
      child.stdin.write(`${JSON.stringify({ schema, value })}\n`);
      await child.stdin.flush();
    }
    const line = said.split("\n")[1];
    if (line) return JSON.parse(line) as Shape;
    if (stop?.aborted) return STOPPED;
    return { shape: "unchecked", problem: late ? `checking it took longer than ${checkMs / 1000} s` : given ? "checking it took more than a check may" : "it couldn't be checked here" };
  } catch {
    return { shape: "unchecked", problem: "it couldn't be checked here" };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", kill);
    kill();
  }
}
