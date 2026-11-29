import { lstatSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The one file every stand-in runs as (bench/stand-in). */
const LAUNCHER = join(import.meta.dir, "stand-in");

/**
 * A stand-in that a test writes and runs (a `qamp`, a `git` or a `bun` of its own): `path` is made a link to
 * bench/stand-in, which runs `script`, kept beside it at `<path>.script`, by its shebang. A shell's script sees `$0` as
 * `path`. Written again, the script changes and the link stays.
 *
 * Why: macOS scans each newly written executable on its first exec, and the exec waits for it: 28 to 33 ms for a small
 * script, up to 174 ms for one that names files by their paths, and past 5 s at a load of 333. A link to a file it has
 * already scanned waits for none of that: 21 to 28 ms for a new stand-in so, against 133 to 174 ms for one written as
 * itself (29 November 2026; bench/exec-scan.ts measures it). A test that reads, copies or hashes its stand-in as a file,
 * or that checks how it was written, writes it as itself.
 */
export function standInProgram(path: string, script: string): string {
  writeFileSync(`${path}.script`, script);
  let linked = false;
  try {
    linked = lstatSync(path).isSymbolicLink();
  } catch {
    // (None there yet.)
  }
  if (!linked) {
    rmSync(path, { force: true });
    symlinkSync(LAUNCHER, path);
  }
  return path;
}
