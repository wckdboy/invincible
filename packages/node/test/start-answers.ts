import { ENGRAM_PROBE, VM_PROBE } from "@invincible/agents";

/** What a command says back: its exit and its two streams. */
export interface Said {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * A stand-in VM's answer to a task's start (team-runtime's startCommand: its parts in one command), as a shell runs it:
 * each part answered as `answer` answers that command alone, its mark's line after it on both streams, and after a
 * setup that failed nothing more. Null for any other command, which a stand-in answers as it is.
 */
export async function answeringStarts(command: string, answer: (command: string) => Promise<Said>): Promise<Said | null> {
  const mark = /^\{ [\s\S]*?\n\}; s=\$\?; printf '\\n(__invincible_start_[A-Za-z0-9]+) setup %s\\n'/.exec(command)?.[1];
  if (!mark) return null;
  const quoted = /\ntimeout --signal=KILL 30 sh -c ('(?:[^']|'\\'')*'); s=\$\?/.exec(command)?.[1];
  const parts: [string, string][] = [["setup", command.slice(2, command.indexOf("\n}; s=$?; printf"))]];
  if (quoted) parts.push(["config", quoted.slice(1, -1).replaceAll("'\\''", "'")]);
  if (command.includes(`${mark} probe`)) parts.push(["probe", VM_PROBE]);
  if (command.includes(`${mark} engram`)) parts.push(["engram", ENGRAM_PROBE]);
  let stdout = "";
  let stderr = "";
  for (const [name, part] of parts) {
    const said = await answer(part);
    stdout += `${said.stdout}\n${mark} ${name} ${said.exitCode}\n`;
    stderr += `${said.stderr}\n${mark} ${name}\n`;
    if (name === "setup" && said.exitCode !== 0) break;
  }
  return { exitCode: 0, stdout, stderr };
}
