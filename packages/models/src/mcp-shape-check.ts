import { dlopen } from "bun:ffi";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

/*
 * Checks one value against one schema, in a process of its own (mcp-shape.ts starts it): both are an MCP server's, and a
 * small schema can take as long and as much memory as it likes to check (references that double at each level), so it is
 * never checked on the node's own thread, and nothing of this is bounded by that alone:
 *
 * - the kernel ends it past its processor time, and past its memory: as it was started (mcp-shape.ts: ulimit, and on macOS
 *   taskpolicy), and on Linux by the limit it sets on itself here before it reads anything;
 * - the check runs on a worker's thread, and this one watches: its input ends only as whoever began it ends, and it with
 *   it; and what it holds of memory, beside the kernel's own watch.
 *
 * It says it's ready once it's loaded and bounded, reads { schema, value } from its input as one line, says what came of it
 * in one line, and ends.
 */

/** What it may hold in all; and (Linux) what it may map to write beside what it has once it has loaded, RLIMIT_DATA. */
const MOST_BYTES = 256 * 1024 * 1024;
const MORE_BYTES = 160 * 1024 * 1024;
const end = (): void => void process.kill(process.pid, "SIGKILL");

/** On Linux: it may map so much more, and no more (an allocation past it fails, and it ends of that). False: it can't be held to it. */
async function held(): Promise<boolean> {
  if (process.platform !== "linux") return true;
  const data = /^VmData:\s+(\d+) kB$/m.exec(await Bun.file("/proc/self/status").text())?.[1];
  if (!data) return false;
  for (const libc of ["libc.so.6", `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`])
    try {
      const { symbols } = dlopen(libc, { setrlimit: { args: ["int", "ptr"], returns: "int" } });
      const most = BigInt(data) * 1024n + BigInt(MORE_BYTES);
      return symbols.setrlimit(2 /* RLIMIT_DATA */, new BigUint64Array([most, most])) === 0;
    } catch {
      // (Not this libc.)
    }
  return false;
}

/** Whether a schema says it checks later ($async): its check answers with a promise, which would read as a yes. */
const later = (at: unknown): boolean => (Array.isArray(at) ? at.some(later) : !!at && typeof at === "object" && ((at as { $async?: unknown }).$async === true || Object.values(at).some(later)));
function check(line: string): { shape: "valid" | "invalid" | "unchecked"; problem?: string } {
  try {
    const { schema, value } = JSON.parse(line) as { schema: unknown; value: unknown };
    if (later(schema)) throw new Error("it says it checks later ($async), which isn't waited for");
    const checked = new AjvJsonSchemaValidator().getValidator(schema as never)(value);
    return checked.valid === true ? { shape: "valid" } : { shape: "invalid", problem: String(checked.errorMessage ?? "").slice(0, 2000) };
  } catch (error) {
    return { shape: "unchecked", problem: String((error as Error)?.message ?? error).slice(0, 2000) };
  }
}

if (!Bun.isMainThread) {
  const worker = self as unknown as { onmessage: (event: { data: string }) => void; postMessage(said: unknown): void };
  worker.onmessage = ({ data }) => worker.postMessage(check(data));
  worker.postMessage("ready");
} else {
  const worker = new Worker(import.meta.url, { smol: true });
  worker.onerror = end;
  worker.onmessage = async ({ data }: { data: unknown }) => {
    if (data !== "ready") return void process.stdout.write(`${JSON.stringify(data)}\n`, () => process.exit(0));
    if (!(await held())) end();
    process.stdout.write("ready\n");
  };
  setInterval(() => process.memoryUsage.rss() > MOST_BYTES && end(), 10);
  let line = "";
  const decoder = new TextDecoder();
  for await (const chunk of Bun.stdin.stream()) {
    const before = line.length;
    line += decoder.decode(chunk, { stream: true });
    const at = line.indexOf("\n", before);
    if (at >= 0) worker.postMessage(line.slice(0, at));
  }
  // (Whoever began it has gone.)
  end();
}
