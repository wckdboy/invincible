import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCommand, startParts, vmProbed } from "../src/team-runtime.ts";

/*
 * A task's start in its agent's own VM, in one command where it was up to four (each a round trip to the VM, 28
 * November 2026): its parts run in order in one shell, each told apart by a line of its mark, and after a setup that
 * failed nothing more. Run here in a real bash; it needs `timeout`, as a VM's image has (a Mac's shell has none).
 */

const dir = mkdtempSync(join(tmpdir(), "invincible-task-start-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const mark = "__invincible_start_testmark";
const bash = async (command: string) => {
  const run = Bun.spawn(["bash", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: dir } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  return { exitCode, stdout, stderr };
};

test.skipIf(!Bun.which("timeout"))("its parts run in one shell in order, each answer its own, and after a setup that fails nothing more", async () => {
  const made = join(dir, "work");
  const ran = startParts(mark, await bash(startCommand(mark, { setup: `mkdir -p '${made}' && echo made`, config: "echo named >&2; exit 3", engram: true })));
  expect(ran.get("setup")).toEqual({ exitCode: 0, stdout: "made\n", stderr: "" });
  expect(existsSync(made)).toBe(true);
  // A part that fails is said so, alone: the setup's answer and the others' stand.
  expect(ran.get("config")).toEqual({ exitCode: 3, stdout: "", stderr: "named\n" });
  expect(vmProbed(ran.get("probe")!.stdout).home).toBe(dir);
  // (No Engram here: its probe's exit is its own, not the command's.)
  expect(ran.get("engram")!.exitCode).not.toBe(0);
  // A setup that fails: nothing after it runs, and its answer is what it said.
  const after = join(dir, "after");
  const failed = startParts(mark, await bash(startCommand(mark, { setup: "echo 'no space left' >&2; exit 5", config: `mkdir -p '${after}'`, engram: true })));
  expect(failed.get("setup")).toEqual({ exitCode: 5, stdout: "", stderr: "no space left\n" });
  expect([...failed.keys()]).toEqual(["setup"]);
  expect(existsSync(after)).toBe(false);
});

test("an answer with no marks of its own (an engine stood in for the VM) is read as its setup's, and nothing else as said", () => {
  const whole = startParts(mark, { exitCode: 1, stdout: "fatal: no repository", stderr: "not a git repository" });
  expect([...whole.entries()]).toEqual([["setup", { exitCode: 1, stdout: "fatal: no repository", stderr: "not a git repository" }]]);
});
