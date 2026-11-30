import { fileURLToPath } from "node:url";

/*
 * Whether a tool's structured answer has the shape its tool declares, checked in a process of its own (mcp-shape-check.ts):
 * both are the server's, and checking one can take as long as a hostile schema likes. It is given nothing of the node's
 * (no environment, no folder of its), a second to check once it has loaded, and is killed past that.
 */

export interface Shape {
  shape: "valid" | "invalid" | "unchecked";
  problem?: string;
}

/** How long a check may take once its process has loaded, and how long that may take to load (a loaded machine is slow). */
export const CHECK_MS = 1_000;
const LOAD_MS = 15_000;

export async function checkShape(schema: unknown, value: unknown, checkMs = CHECK_MS): Promise<Shape> {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./mcp-shape-check.ts", import.meta.url))], { cwd: "/", env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let late = false;
  let timer = setTimeout(() => child.kill("SIGKILL"), LOAD_MS);
  try {
    const decoder = new TextDecoder();
    let said = "";
    let given = false;
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      said += decoder.decode(chunk, { stream: true });
      if (given || !said.startsWith("ready\n")) continue;
      given = true;
      clearTimeout(timer);
      timer = setTimeout(() => ((late = true), child.kill("SIGKILL")), checkMs);
      child.stdin.write(JSON.stringify({ schema, value }));
      await child.stdin.end();
    }
    const line = said.split("\n")[1];
    if (line) return JSON.parse(line) as Shape;
    return { shape: "unchecked", problem: late ? `checking it took longer than ${checkMs / 1000} s` : "it couldn't be checked here" };
  } catch {
    return { shape: "unchecked", problem: "it couldn't be checked here" };
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}
