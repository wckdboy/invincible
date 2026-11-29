import { describe, expect, test } from "bun:test";
import { LEASE_FILE, REPOSITORY_LEASE_FILE } from "@invincible/core";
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
const CMD = ["python3", "-I", "-c", "print('cloned')", "/work/projects/invincible"];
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
      if (args[0] === "exec" && args.at(-1) === CMD.at(-1)) {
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
    const write = f.commands.find((args) => args[0] === "exec" && args.at(-1) !== CMD.at(-1))!;
    expect(write.slice(0, 4)).toEqual(["exec", "--workdir", "/work", containerName(ID)]);
    // (Its own file, never the model lease the VM keeps using.)
    expect(write.join(" ")).toContain(`'${REPOSITORY_LEASE_FILE}'`);
    expect(write.join(" ")).not.toContain(LEASE_FILE);
    expect(JSON.parse(Buffer.from(write.at(-1)!, "base64").toString())).toEqual({ INVINCIBLE_TOKEN: lease(1), INVINCIBLE_REPO_URL: `http://172.31.248.1:7402${PATH}` });
    // The command is what it was given, with no lease in it.
    const run = f.commands.find((args) => args[0] === "exec" && args.at(-1) === CMD.at(-1))!;
    expect(run.slice(-CMD.length)).toEqual(CMD);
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
