#!/usr/bin/env bun
/**
 * What macOS's scan of a newly written executable costs a test that writes a stand-in and runs it, and the overload under
 * which that scan held the sidecar's stdin test past its 5 s (29 November 2026). macOS scans each executable on its first
 * exec (syspolicyd, XprotectService), keyed on the file, and the exec waits for it; Linux has no such scan.
 *
 *   bun bench/exec-scan.ts measure [n]                   from spawn to a script's first command: a new script run as
 *                                                        itself, the same one again, a new one read by /bin/sh, and a
 *                                                        new stand-in made by bench/stand-in.ts (n of each, 12 by default)
 *   bun bench/exec-scan.ts overload [loops] [runs] [file]
 *                                                        a test file (packages/node/test/fabric-sidecar.test.ts by
 *                                                        default) in parallel loops (8) of runs (25): which runs failed,
 *                                                        which tests ran past 5 s, and the load before and after
 *
 * What it writes is in a folder of its own under the system's temp folder, removed when it ends.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { standInProgram } from "./stand-in.ts";

const [what = "measure", ...rest] = process.argv.slice(2);
const root = mkdtempSync(join(tmpdir(), "exec-scan-"));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const load = () => loadavg().map((l) => l.toFixed(1)).join(" ");

/** From spawning `argv` to its first command: the time its marker file was written, less the time it was spawned. */
async function firstCommand(argv: string[], marker: string): Promise<number> {
  const began = Date.now();
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if ((await child.exited) !== 0) throw new Error(`${argv.join(" ")} exited ${child.exitCode}`);
  return statSync(marker).mtimeMs - began;
}

async function measure(n: number): Promise<void> {
  // A small script, and one like the stdin test's stand-in, which names its files by their paths (a scan of it took
  // about four times as long).
  const bodies = {
    small: (marker: string) => `#!/bin/sh\n: > ${JSON.stringify(marker)}\nexit 0\n`,
    "naming its files": (marker: string) => `#!/bin/sh\n: > ${JSON.stringify(marker)}\nif [ "$1" = "sidecar" ] && [ "$2" = "--key" ]; then cat "$3" > ${JSON.stringify(`${marker}.read`)}; fi\nexit 0\n`,
  };
  const rows: Record<string, number[]> = {};
  const row = (name: string, ms: number) => (rows[name] ??= []).push(ms);
  // (bench/stand-in itself, run once first: its one scan, as a checkout's first test that uses it pays.)
  const warm = join(root, "warm");
  standInProgram(warm, `#!/bin/sh\n: > ${JSON.stringify(`${warm}.ran`)}\n`);
  await firstCommand([warm], `${warm}.ran`);
  for (let i = 0; i < n; i++) {
    for (const [kind, body] of Object.entries(bodies)) {
      const dir = join(root, `${i}-${kind.replace(/ /g, "-")}`);
      mkdirSync(dir);
      const asItself = join(dir, "itself");
      writeFileSync(asItself, body(join(dir, "a")));
      chmodSync(asItself, 0o755);
      row(`${kind}: a new script, run as itself`, await firstCommand([asItself], join(dir, "a")));
      writeFileSync(asItself, body(join(dir, "b")));
      row(`${kind}: the same script, again`, await firstCommand([asItself], join(dir, "b")));
      const read = join(dir, "read");
      writeFileSync(read, body(join(dir, "c")));
      row(`${kind}: a new script, read by /bin/sh`, await firstCommand(["/bin/sh", read], join(dir, "c")));
      const linked = standInProgram(join(dir, "stand-in"), body(join(dir, "d")));
      row(`${kind}: a new stand-in (bench/stand-in)`, await firstCommand([linked], join(dir, "d")));
    }
  }
  console.log(`${process.platform}, ${cpus().length} cores, load ${load()}: from spawn to a script's first command, ${n} of each`);
  for (const [name, ms] of Object.entries(rows)) console.log(`  ${name.padEnd(54)} median ${median(ms).toFixed(0).padStart(4)} ms, max ${Math.max(...ms).toFixed(0).padStart(4)} ms`);
}

async function overload(loops: number, runs: number, file: string): Promise<void> {
  console.log(`${loops} loops of ${runs} runs of ${file}, load ${load()} at the start (${cpus().length} cores)`);
  const failed: string[] = [];
  const slow = new Map<string, number>();
  const took: number[] = [];
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, loadavg()[0]!)), 1000);
  await Promise.all(
    Array.from({ length: loops }, async (_, loop) => {
      for (let run = 1; run <= runs; run++) {
        const began = performance.now();
        const child = Bun.spawn([process.execPath, "test", file], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, INVINCIBLE_KEYSTORE: "file" } });
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        if ((await child.exited) !== 0) failed.push(`loop ${loop + 1} run ${run}`);
        took.push(performance.now() - began);
        for (const line of `${out}\n${err}`.split("\n")) {
          const m = /^\(fail\) (.*) \[([\d.]+)ms\]$/.exec(line.trim());
          if (m && Number(m[2]) >= 5000) slow.set(m[1]!, (slow.get(m[1]!) ?? 0) + 1);
        }
      }
    }),
  );
  clearInterval(watch);
  console.log(`  ${failed.length} of ${loops * runs} runs failed${failed.length ? `: ${failed.join(", ")}` : ""}; a run took ${(median(took) / 1000).toFixed(2)} s (median), ${(Math.max(...took) / 1000).toFixed(2)} s at most; the load's peak ${peak.toFixed(0)}, ${load()} at the end`);
  for (const [name, times] of slow) console.log(`  past 5 s, ${times}×: ${name}`);
}

try {
  if (what === "measure") await measure(Number(rest[0] ?? 12));
  else if (what === "overload") await overload(Number(rest[0] ?? 8), Number(rest[1] ?? 25), resolve(rest[2] ?? "packages/node/test/fabric-sidecar.test.ts"));
  else throw new Error(`no such measure: ${what} (measure, overload)`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
