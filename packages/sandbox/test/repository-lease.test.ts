import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEASE_FILE, REPOSITORY_LEASE_NAME } from "@invincible/core";
import { spawned } from "../../../bench/spawned.ts";
import { containerName, LABEL, SandboxHost, type TokenMinter } from "../src/index.ts";

/*
 * A command run in a VM with a lease on one repository through the git gateway (the projects page of 28 November 2026,
 * approved): a project cloned on your agent's computer from a repository of your account's, without the VM ever holding
 * the account's token. Docker is a stand-in that answers each command; nothing here is real. What's held: the lease
 * reads one repository, lives in a file of its own beside the VM's model lease (never that one, which the VM keeps
 * using), is read by the command and appears in no command or answer, and is revoked once the command ends, whatever
 * happened.
 */

const ID = "0123456789";
const SCOPE = `git:@ac_${"F".repeat(22)}:wckdboy:invincible`;
const PATH = `/git/@ac_${"F".repeat(22)}/wckdboy/invincible.git`;
/** The clone, given its lease's name (lease:<name>): its checkout's folder last. */
const CMD = (lease: string) => ["python3", "-I", "-c", "print('cloned')", `lease:${lease}`, "/work/projects/invincible"];
const DEST = "/work/projects/invincible";
const lease = (n: number) => `test-only-repository-lease-${n}`;

function computer(said: { run?: { code: number; stdout?: string; stderr?: string }; failWrite?: boolean; reach?: string } = {}) {
  const commands: string[][] = [];
  const minted: Parameters<TokenMinter["mint"]>[0][] = [];
  const events: string[] = [];
  const ledgered: { resource: string; detail?: string }[] = [];
  // Your agent's computer: an agent's VM, not an eval's sandbox (no ephemeral label).
  const labels = { [LABEL]: "1", [`${LABEL}.id`]: ID, [`${LABEL}.node`]: "test", [`${LABEL}.run`]: "team:primary", [`${LABEL}.network`]: said.reach ?? "online", [`${LABEL}.isolation`]: "vm", [`${LABEL}.providers`]: "search" };
  const host = new SandboxHost({
    node: "test", maxCpus: 8, maxMemoryGb: 16,
    tokens: {
      mint: (scope) => {
        minted.push(scope);
        events.push("mint");
        return { token: lease(minted.length), info: { hash: `test-only-repository-hash-${minted.length}` } };
      },
      revoke: (hash) => { events.push(`revoke:${hash}`); return true; },
    },
    ledger: (entry) => void ledgered.push(entry as { resource: string; detail?: string }),
    runner: async (args) => {
      commands.push(args);
      if (args[0] === "ps") return { code: 0, stdout: ID, stderr: "" };
      if (args[0] === "inspect") return { code: 0, stdout: JSON.stringify([{ Config: { Labels: labels, Image: "invincible/sandbox:1" }, State: { Status: "running" } }]), stderr: "" };
      if (args[0] === "exec" && args.at(-1) === DEST) {
        events.push("run");
        return { stdout: "", stderr: "", ...(said.run ?? { code: 0, stdout: "cloned\n" }) };
      }
      if (args[0] === "exec") {
        events.push("write");
        return said.failWrite ? { code: 1, stdout: "", stderr: "no space left" } : { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  return { host, commands, minted, events, ledgered };
}

describe("a command with a lease on one repository, in an agent's VM", () => {
  test("its lease is for that repository alone, in a file of its own beside the model lease, read by the command, revoked after", async () => {
    const f = computer();
    expect(await f.host.withRepositoryLease(ID, SCOPE, PATH, CMD, 600)).toMatchObject({ exitCode: 0, stdout: "cloned\n" });
    expect(f.minted).toEqual([{ label: `sandbox:${ID}`, providers: [SCOPE], ttlMinutes: 15, maxRequests: 200 }]);
    expect(f.events).toEqual(["mint", "write", "run", "revoke:test-only-repository-hash-1"]);
    const write = f.commands.find((args) => args[0] === "exec" && args.at(-1) !== DEST)!;
    expect(write.slice(0, 4)).toEqual(["exec", "--workdir", "/work", containerName(ID)]);
    // (Its own file, named for it alone, never the model lease the VM keeps using.)
    const name = write.at(-1)!;
    expect(name).toMatch(REPOSITORY_LEASE_NAME);
    expect(write.join(" ")).not.toContain(LEASE_FILE);
    expect(JSON.parse(Buffer.from(write.at(-2)!, "base64").toString())).toEqual({ INVINCIBLE_TOKEN: lease(1), INVINCIBLE_REPO_URL: `http://172.31.248.1:7402${PATH}` });
    // The command is what it was given, its lease's name in it (no secret), never the lease.
    const run = f.commands.find((args) => args[0] === "exec" && args.at(-1) === DEST)!;
    expect(run.slice(-CMD(name).length)).toEqual(CMD(name));
    expect(run.join(" ")).not.toContain(lease(1));
    // It ran as exec runs a command: a ledger line of it, with no lease in it.
    expect(f.ledgered.map((entry) => entry.resource)).toEqual(["sandbox.exec"]);
    expect(f.ledgered[0]!.detail).not.toContain(lease(1));
  });

  test("what the command says comes back with the lease taken out; it is revoked all the same when the command fails", async () => {
    const f = computer({ run: { code: 1, stderr: `fatal: could not read from ${lease(1)}` } });
    const ran = await f.host.withRepositoryLease(ID, SCOPE, PATH, CMD, 600);
    expect(ran.exitCode).toBe(1);
    expect(ran.stderr).not.toContain(lease(1));
    expect(f.events.at(-1)).toBe("revoke:test-only-repository-hash-1");
  });

  test("a lease that can't be written is revoked at once, and nothing runs; a VM with no network, or a scope that isn't one repository's, gets none", async () => {
    const f = computer({ failWrite: true });
    await expect(f.host.withRepositoryLease(ID, SCOPE, PATH, CMD, 600)).rejects.toMatchObject({ status: 424 });
    expect(f.events).toEqual(["mint", "write", "revoke:test-only-repository-hash-1"]);
    const isolated = computer({ reach: "isolated" });
    await expect(isolated.host.withRepositoryLease(ID, SCOPE, PATH, CMD, 600)).rejects.toMatchObject({ status: 409 });
    expect(isolated.minted).toEqual([]);
    const wide = computer();
    await expect(wide.host.withRepositoryLease(ID, "anthropic", PATH, CMD, 600)).rejects.toMatchObject({ status: 400 });
    await expect(wide.host.withRepositoryLease(ID, SCOPE, "/gw/anthropic", CMD, 600)).rejects.toMatchObject({ status: 400 });
    expect(wide.minted).toEqual([]);
  });
});

describe("two at once on one VM (the security review of 29 November 2026, F2)", () => {
  test("each command reads its own lease, never another's, one at a time: a lease's write, its command and its revoke before the next", async () => {
    // (Two chats' first turns in two projects at once: the reviewer's lease-race. The VM's HOME as files by name: a lease
    // written to its own file, read and removed by the command that names it.)
    const home = new Map<string, string>();
    const events: string[] = [];
    let n = 0;
    const labels = { [LABEL]: "1", [`${LABEL}.id`]: ID, [`${LABEL}.node`]: "test", [`${LABEL}.run`]: "team:primary", [`${LABEL}.network`]: "online", [`${LABEL}.isolation`]: "vm", [`${LABEL}.providers`]: "search" };
    const host = new SandboxHost({
      node: "test", maxCpus: 8, maxMemoryGb: 16,
      tokens: { mint: () => ({ token: lease(++n), info: { hash: `test-only-repository-hash-${n}` } }), revoke: (hash) => (events.push(`revoke:${hash.slice(-1)}`), true) },
      ledger: () => {},
      runner: async (args) => {
        if (args[0] === "ps") return { code: 0, stdout: ID, stderr: "" };
        if (args[0] === "inspect") return { code: 0, stdout: JSON.stringify([{ Config: { Labels: labels, Image: "invincible/sandbox:1" }, State: { Status: "running" } }]), stderr: "" };
        if (args[0] === "exec" && String(args.at(-1)).startsWith("/work/projects/")) {
          // The clone: python starts, then reads and removes the lease it was named.
          await Bun.sleep(40);
          const named = String(args.at(-2)).slice("lease:".length);
          const read = home.get(named) ?? null;
          home.delete(named);
          events.push(`run:${String(args.at(-1)).split("/").at(-1)}`);
          return { code: 0, stdout: `${args.at(-1)} cloned from ${read ? (JSON.parse(read) as { INVINCIBLE_REPO_URL: string }).INVINCIBLE_REPO_URL : "(no lease)"}\n`, stderr: "" };
        }
        if (args[0] === "exec") {
          await Bun.sleep(20);
          home.set(String(args.at(-1)), Buffer.from(String(args.at(-2)), "base64").toString());
          events.push("write");
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const A = `git:@ac_${"A".repeat(22)}:owner:public-site`;
    const B = `git:@ac_${"B".repeat(22)}:client-org:private-app`;
    const clone = (dest: string) => (name: string) => ["python3", "-I", "-c", "CLONE_INTO", `lease:${name}`, dest];
    const first = host.withRepositoryLease(ID, A, `/git/@ac_${"A".repeat(22)}/owner/public-site.git`, clone("/work/projects/public-site"), 600);
    await Bun.sleep(5);
    const second = host.withRepositoryLease(ID, B, `/git/@ac_${"B".repeat(22)}/client-org/private-app.git`, clone("/work/projects/private-app"), 600);
    const said = (await Promise.all([first, second])).map((ran) => ran.stdout.trim());
    expect(said).toEqual([
      `/work/projects/public-site cloned from http://172.31.248.1:7402/git/@ac_${"A".repeat(22)}/owner/public-site.git`,
      `/work/projects/private-app cloned from http://172.31.248.1:7402/git/@ac_${"B".repeat(22)}/client-org/private-app.git`,
    ]);
    // (One at a time: the first's write, command and revoke, then the second's; nothing left behind in HOME.)
    expect(events).toEqual(["write", "run:public-site", "revoke:1", "write", "run:private-app", "revoke:2"]);
    expect([...home.keys()]).toEqual([]);
  });
});

describe("a lease whose command threw before its read (the re-check of 29 November 2026, R2)", () => {
  test("its file, left in HOME, is removed as the VM's next lease is written: the next one's own file alone, beside the model lease and yours", async () => {
    // (The VM's HOME a real folder, each lease written by the node's own script run by python3 as the VM runs it; the
    // command a stand-in that reads and removes the lease it was named, or throws first, as a VM gone away does.)
    const home = mkdtempSync(join(tmpdir(), "invincible-lease-home-"));
    try {
      writeFileSync(join(home, LEASE_FILE), "{}");
      writeFileSync(join(home, ".invincible-repository-notes.txt"), "yours");
      const leases = (): string[] => readdirSync(home).filter((name) => REPOSITORY_LEASE_NAME.test(name));
      const seen: string[][] = [];
      let fail = true;
      let n = 0;
      const labels = { [LABEL]: "1", [`${LABEL}.id`]: ID, [`${LABEL}.node`]: "test", [`${LABEL}.run`]: "team:primary", [`${LABEL}.network`]: "online", [`${LABEL}.isolation`]: "vm", [`${LABEL}.providers`]: "search" };
      const host = new SandboxHost({
        node: "test", maxCpus: 8, maxMemoryGb: 16,
        tokens: { mint: () => ({ token: lease(++n), info: { hash: `test-only-repository-hash-${n}` } }), revoke: () => true },
        ledger: () => {},
        runner: async (args) => {
          if (args[0] === "ps") return { code: 0, stdout: ID, stderr: "" };
          if (args[0] === "inspect") return { code: 0, stdout: JSON.stringify([{ Config: { Labels: labels, Image: "invincible/sandbox:1" }, State: { Status: "running" } }]), stderr: "" };
          if (args[0] === "exec" && args.at(-1) === DEST) {
            seen.push(leases());
            if (fail) {
              fail = false;
              throw new Error("docker went away mid-command");
            }
            const named = String(args.at(-2)).slice("lease:".length);
            readFileSync(join(home, named));
            rmSync(join(home, named));
            return { code: 0, stdout: "cloned\n", stderr: "" };
          }
          if (args[0] === "exec") {
            const ran = await spawned(args.slice(args.indexOf("python3")), { env: { PATH: process.env.PATH, HOME: home }, stdout: "pipe", stderr: "pipe" });
            return { code: ran.exitCode ?? 1, stdout: ran.stdout.toString(), stderr: ran.stderr.toString() };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      const clone = (name: string) => ["python3", "-I", "-c", "CLONE_INTO", `lease:${name}`, DEST];
      await expect(host.withRepositoryLease(ID, SCOPE, PATH, clone, 600)).rejects.toThrow("docker went away mid-command");
      // (Left behind, its token revoked: dead.)
      const [left] = leases();
      expect(left).toMatch(REPOSITORY_LEASE_NAME);
      expect(await host.withRepositoryLease(ID, SCOPE, PATH, clone, 600)).toMatchObject({ exitCode: 0 });
      // The next lease's command found its own file alone; once it read it, none is left. The model lease and your file stay.
      expect(seen[1]).toHaveLength(1);
      expect(seen[1]).not.toContain(left);
      expect(leases()).toEqual([]);
      expect(readdirSync(home).filter((name) => !name.startsWith(".invincible-gateway-")).sort()).toEqual([LEASE_FILE, ".invincible-repository-notes.txt"].sort());
      expect(readFileSync(join(home, LEASE_FILE), "utf8")).toBe("{}");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
