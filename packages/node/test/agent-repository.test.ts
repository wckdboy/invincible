import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_FILE } from "@invincible/core";
import { spawned } from "../../../bench/spawned.ts";
import { psDuring, smartHttp } from "../../agents/test/smart-http.ts";
import { AGENT_REPOSITORY_CLONE } from "../src/agent-repository.ts";

/*
 * An agent's repository cloned into its VM through the git gateway, on the lease in its HOME (the lead's ask of 29
 * November 2026): the script really run, against git's own smart-HTTP server behind a stand-in for the gateway that
 * takes the lease's token alone and holds each answer while ps is read. Its token is in no command line, the clone then
 * points at the repository's own address, and keeps no credential. The token is obviously fake.
 */

// (Processes, git's and python's: a busy machine's time, never what a test checks.)
setDefaultTimeout(120_000);
const TOKEN = "gw_test-only-agent-repository-lease";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "invincible-agent-repo-"));
  dirs.push(dir);
  return dir;
};
const env = (home: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });

test("its lease's token is in no command line: ps shows git cloning from the gateway, never the token; the clone points at its own address", async () => {
  const home = folder();
  const served = folder();
  const work = join(folder(), "src");
  mkdirSync(work);
  const git = async (cwd: string, ...a: string[]) => spawned(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { env: env(home) });
  await git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "README.md"), "# Ada's\n");
  await git(work, "add", "-A");
  await git(work, "commit", "-q", "-m", "first");
  await git(served, "clone", "-q", "--bare", work, join(served, "ada.git"));
  const gate = await smartHttp(served, { token: TOKEN, holdMs: 400 });
  try {
    writeFileSync(join(home, LEASE_FILE), JSON.stringify({ INVINCIBLE_TOKEN: TOKEN, INVINCIBLE_REPO_URL: `${gate.url}/ada.git` }));
    const repo = join(folder(), "repo");
    // (Its VM's /work/repo, here a folder of the test's own.)
    const script = AGENT_REPOSITORY_CLONE.replaceAll("'/work/repo'", JSON.stringify(repo));
    const { result, lines } = await psDuring(spawned(["python3", "-I", "-c", script, "https://github.com/ada/widgets.git"], { env: env(home) }));
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
    // (Seen while it ran: git's command line names the gateway, so the look reached it.)
    expect(lines.some((line) => line.includes(gate.url))).toBe(true);
    expect(lines.filter((line) => line.includes(TOKEN))).toEqual([]);
    expect(gate.asked.length).toBeGreaterThan(0);
    expect(gate.asked.every((one) => one.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(existsSync(join(repo, "README.md"))).toBe(true);
    expect((await git(repo, "remote", "get-url", "origin")).stdout.toString().trim()).toBe("https://github.com/ada/widgets.git");
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain(TOKEN);
  } finally {
    gate.stop();
  }
});
