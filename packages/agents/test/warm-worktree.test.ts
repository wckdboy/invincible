import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_FILE } from "@invincible/core";
import { REPO_TASK_START } from "../src/team-runtime.ts";

/*
 * An agent's own task starts in a worktree from a spare the node made before it (REPO_TASK_START with the node's word,
 * INVINCIBLE_TASK_WARM): moved where the task's goes and made as a fresh one is, and its repository's configuration, hooks,
 * info and refs as the node knows them. Nothing of the task before it is left: its files (untracked, ignored, changed,
 * deleted), a hook, a configuration line, a stash, a branch, a ref of its worktree's own. Another node's task's setup,
 * which the node gives no such word, changes nothing of the repository's and uses no spare. Here the agent's /work is a
 * temporary folder, and each start a process of its own.
 */

// (Each start, git and python as processes of their own; a spare is made in the background as one ends.)
setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

async function run(argv: string[], o: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, status };
}

/** An agent's /work: its repository (a clone, with origin's default branch), its HOME's lease (a gateway nothing answers at). */
async function vm() {
  const work = temp("warm-work-");
  const home = temp("warm-home-");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t.invalid" };
  const repo = join(work, "repo");
  const git = (cwd: string, ...a: string[]) => run(["git", "-C", cwd, ...a], { env });
  mkdirSync(repo);
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "the agent's repository\n");
  writeFileSync(join(repo, "kept.txt"), "kept\n");
  writeFileSync(join(repo, ".gitignore"), "build/\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "first");
  await git(repo, "remote", "add", "origin", "https://example.test/ada/repo.git");
  await git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(home, LEASE_FILE), JSON.stringify({ INVINCIBLE_TOKEN: "gw_not_a_real_token", INVINCIBLE_REPO_URL: "http://127.0.0.1:9/git/repo" }));
  const script = REPO_TASK_START.replaceAll("'/work/repo'", JSON.stringify(repo)).replaceAll("'/work/.agent/base/'", JSON.stringify(join(work, ".agent/base") + "/"));
  /** A task's start, the node's word that it is the agent's own (`own`) or none (another node's task's). */
  const start = (task: string, own = true) => run(["python3", "-I", "-c", script, join(work, "tasks", task), join(work, ".agent/base", task)], { env: { PATH: env.PATH, HOME: home, ...(own ? { INVINCIBLE_TASK_WARM: "1" } : {}) } });
  const spares = join(work, ".agent", "spares");
  /** The spare made after a start, once it is whole (its marker beside it). */
  const spareReady = async () => {
    for (let i = 0; i < 400; i++) {
      const ready = existsSync(spares) ? readdirSync(spares).filter((n) => n.endsWith(".ready")) : [];
      if (ready.length) return join(spares, ready[0]!.slice(0, -".ready".length));
      await Bun.sleep(25);
    }
    throw new Error("no spare was made");
  };
  /** Everything in a worktree but its .git pointer, git's view of it, and its git dir's name. */
  const tree = async (root: string) => ({
    files: (await run(["find", ".", "-path", "./.git", "-prune", "-o", "-print"], { cwd: root })).stdout.split("\n").filter(Boolean).sort(),
    status: (await git(root, "status", "--porcelain", "--ignored")).stdout,
    head: (await git(root, "rev-parse", "HEAD")).stdout.trim(),
    detached: (await git(root, "symbolic-ref", "-q", "HEAD")).status !== 0,
    gitDir: (await git(root, "rev-parse", "--absolute-git-dir")).stdout.trim(),
  });
  return { work, home, repo, env, git, start, spares, spareReady, tree };
}

describe("an agent's own task's start, from a spare (REPO_TASK_START with the node's word)", () => {
  test("leaves nothing of the task before it: its files, a hook, a configuration line, a stash, a branch, a ref of its worktree's own", async () => {
    const v = await vm();
    expect((await v.start("task-one")).status).toBe(0);
    const one = join(v.work, "tasks/task-one");
    const base = (await v.git(v.repo, "rev-parse", "HEAD")).stdout.trim();
    const pristine = await v.tree(one);
    // What the first task leaves: in its worktree, and in the repository all its worktrees share.
    writeFileSync(join(one, "kept.txt"), "changed by the first task\n");
    rmSync(join(one, "README.md"));
    writeFileSync(join(one, "untracked.txt"), "left\n");
    mkdirSync(join(one, "build"));
    writeFileSync(join(one, "build/out.js"), "ignored, left\n");
    await v.git(one, "stash", "push", "-q", "--include-untracked", "-m", "the first task's");
    writeFileSync(join(one, "kept.txt"), "changed again\n");
    await v.git(one, "branch", "first-task-branch");
    await v.git(one, "config", "first.task", "left this");
    writeFileSync(join(v.repo, ".git/hooks/pre-commit"), "#!/bin/sh\necho the first task's hook\n");
    chmodSync(join(v.repo, ".git/hooks/pre-commit"), 0o755);
    writeFileSync(join(v.repo, ".git/info/exclude"), "*.secret\n");
    // And what the agent did to the spare as it waited: files in it, a branch out there, a ref of its own.
    const spare = await v.spareReady();
    writeFileSync(join(spare, "kept.txt"), "the agent wrote in the spare\n");
    writeFileSync(join(spare, "planted.txt"), "planted\n");
    await v.git(spare, "update-ref", "refs/worktree/planted", "HEAD");
    await v.git(spare, "checkout", "-q", "-b", "spare-branch");
    // Files it told git to trust as they are (assume-unchanged) or to skip (skip-worktree), then changed: any checkout or
    // reset keeps such a file as it was left.
    await v.git(spare, "update-index", "--assume-unchanged", "README.md");
    writeFileSync(join(spare, "README.md"), "changed in the spare, unseen\n");
    await v.git(spare, "update-index", "--skip-worktree", ".gitignore");
    writeFileSync(join(spare, ".gitignore"), "skipped in the spare\n");

    const two = await v.start("task-two");
    expect([two.status, two.stderr]).toEqual([0, ""]);
    expect(two.stdout.trim()).toBe(`${base} stale`);
    const root = join(v.work, "tasks/task-two");
    const now = await v.tree(root);
    // Its worktree: the spare, moved there, as a fresh one is.
    expect(now.gitDir).toContain("/worktrees/spare-");
    expect(existsSync(spare)).toBe(false);
    expect({ files: now.files, status: now.status, head: now.head, detached: now.detached }).toEqual({ files: pristine.files, status: pristine.status, head: base, detached: true });
    expect(readFileSync(join(root, "kept.txt"), "utf8")).toBe("kept\n");
    expect([readFileSync(join(root, "README.md"), "utf8"), readFileSync(join(root, ".gitignore"), "utf8")]).toEqual(["the agent's repository\n", "build/\n"]);
    expect((await v.git(root, "ls-files", "-v")).stdout.split("\n").filter((line) => line && !line.startsWith("H "))).toEqual([]);
    expect((await v.git(root, "for-each-ref", "--format=%(refname)", "refs/worktree/")).stdout).toBe("");
    // The repository the worktrees share, as the node knows it.
    expect(existsSync(join(v.repo, ".git/hooks/pre-commit"))).toBe(false);
    expect((await v.git(v.repo, "config", "--get", "first.task")).stdout).toBe("");
    expect(readFileSync(join(v.repo, ".git/info/exclude"), "utf8")).not.toContain("*.secret");
    expect((await v.git(v.repo, "stash", "list")).stdout).toBe("");
    expect((await v.git(v.repo, "branch", "--list", "first-task-branch", "spare-branch")).stdout).toBe("");
    // The first task's own worktree is its own still (the apps' Changes view reads it), and its origin is kept.
    expect(readFileSync(join(one, "kept.txt"), "utf8")).toBe("changed again\n");
    expect((await v.git(v.repo, "config", "--get", "remote.origin.url")).stdout.trim()).toBe("https://example.test/ada/repo.git");
    // And the next one's spare is being made.
    expect(await v.spareReady()).not.toBe(spare);
  });

  test("what the node knows of the repository is none of the VM's to keep: a task that writes there too leaves the next one its repository's configuration as a clone has it", async () => {
    const v = await vm();
    expect((await v.start("task-one")).status).toBe(0);
    await v.spareReady();
    // What would run in the next task's own commands, written by the first wherever it may write: the repository's
    // configuration, and any configuration the node keeps in the VM (all of /work is the agent's to change).
    await v.git(v.repo, "config", "core.hooksPath", "/tmp/planted-hooks");
    await v.git(v.repo, "config", "alias.st", "!echo planted");
    const planted = "[core]\n\thooksPath = /tmp/planted-hooks\n[alias]\n\tst = !echo planted\n";
    const kept = join(v.work, ".agent");
    for (const at of readdirSync(kept, { recursive: true }) as string[]) if (at.endsWith("config") && statSync(join(kept, at)).isFile()) appendFileSync(join(kept, at), planted);
    const two = await v.start("task-two");
    expect([two.status, two.stderr]).toEqual([0, ""]);
    expect((await v.git(v.repo, "config", "--get", "core.hooksPath")).stdout).toBe("");
    expect((await v.git(v.repo, "config", "--get", "alias.st")).stdout).toBe("");
    // A clone's own keys are kept: its origin, its format, and its worktree.
    expect((await v.git(v.repo, "config", "--get", "remote.origin.url")).stdout.trim()).toBe("https://example.test/ada/repo.git");
    expect((await v.git(v.repo, "config", "--get", "core.bare")).stdout.trim()).toBe("false");
    expect((await v.git(join(v.work, "tasks/task-two"), "status", "--porcelain")).status).toBe(0);
  });

  test("a spare is ready with its index written a second after its files, so no entry of it is racily clean: the next task's first git reads no file again", async () => {
    // (Ultra, 28 November 2026, Kata: a spare made and moved at once had its first \`git status\` take 240 ms, every one of
    // 1,628 files read again, as git's racy check compares whole seconds; one whose index was written again a second
    // on took 41 ms.)
    const v = await vm();
    expect((await v.start("task-one")).status).toBe(0);
    const spare = await v.spareReady();
    const gitDir = (await v.git(spare, "rev-parse", "--absolute-git-dir")).stdout.trim();
    const second = (path: string) => Math.floor(statSync(path).mtimeMs / 1000);
    const files = (await v.git(spare, "ls-files", "-z")).stdout.split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    expect(second(join(gitDir, "index"))).toBeGreaterThan(Math.max(...files.map((file) => second(join(spare, file)))));
  });

  test("another node's task's setup, given no word, changes nothing of the repository's and takes no spare", async () => {
    const v = await vm();
    expect((await v.start("task-own")).status).toBe(0);
    await v.spareReady();
    await v.git(v.repo, "config", "agent.own", "kept");
    const handed = await v.start("task-handed", false);
    expect(handed.status).toBe(0);
    expect((await v.tree(join(v.work, "tasks/task-handed"))).gitDir).toContain("/worktrees/task-handed");
    expect((await v.git(v.repo, "config", "--get", "agent.own")).stdout.trim()).toBe("kept");
    expect(readdirSync(v.spares).filter((n) => n.endsWith(".ready"))).toHaveLength(1);
  });

  test("a spare that isn't whole, or that was taken apart, is passed over: a fresh worktree is made, and the start says what it says", async () => {
    const v = await vm();
    expect((await v.start("task-a")).status).toBe(0);
    const spare = await v.spareReady();
    // Taken apart while it waited: its files gone, git still naming it.
    rmSync(spare, { recursive: true, force: true });
    const b = await v.start("task-b");
    expect([b.status, b.stderr]).toEqual([0, ""]);
    const now = await v.tree(join(v.work, "tasks/task-b"));
    expect(now.gitDir).toContain("/worktrees/task-b");
    expect(now.files).toContain("./README.md");
    // One half made (no marker): taken away as the next is made.
    const half = join(v.spares, "spare-halfmade");
    mkdirSync(join(half, "sub"), { recursive: true });
    for (const n of readdirSync(v.spares).filter((n) => n.endsWith(".ready"))) rmSync(join(v.spares, n));
    const c = await v.start("task-c");
    expect(c.status).toBe(0);
    await v.spareReady();
    expect(existsSync(half)).toBe(false);
  });
});
