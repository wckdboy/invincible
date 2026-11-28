import { describe, expect, test } from "bun:test";
import { VM_GATE_UID_FIRST } from "@invincible/core";
import { RUNNER } from "../src/command-session.ts";
import { type SessionProcess } from "../src/desktop-session.ts";
import { containerName, execArgs, LABEL, SandboxHost, withoutInput, type DockerRunner, type LedgerEntryInput } from "../src/index.ts";

/*
 * The held command session from the host's side (the node's `heldCommands`; docs/SECURITY.md), held to its rules with a
 * stand-in for Docker and one for the session's exec: it is off unless the node says so; it runs only a command its
 * caller asks to be held, and never one run as another user (a gate's); its exec is an exec's, the agent's user, /work
 * and its environment; there is one a VM, and a command asked while it runs another goes by exec; it ends with its VM
 * and with each lease written into it; and one that can't be started leaves its command to an exec.
 */

const ID = "0123456789";
const RUN = "arm.team.abcdef0123.builder";
const RUNNER_PID = 4242;
const MAX_OUTPUT = 1024 * 1024;

/**
 * The VM's engine as a stand-in: an agent's persistent VM, running (`gate`: a VM made for a round of another node's
 * task's gates, which alone has their own user); each exec's command written down and answered. `deaf`: its runner
 * never hears the exec that tells it to end, as when its VM is removed before that exec runs.
 */
function engine(o: { gate?: boolean; deaf?: boolean } = {}) {
  const execs: string[][] = [];
  const labels = { [LABEL]: "1", [`${LABEL}.id`]: ID, [`${LABEL}.node`]: "test", [`${LABEL}.run`]: RUN, [`${LABEL}.network`]: "online", [`${LABEL}.ephemeral`]: "false", [`${LABEL}.isolation`]: "vm", ...(o.gate ? { [`${LABEL}.gate`]: "1" } : {}) };
  let stopped: (() => void) | null = null;
  const runner: DockerRunner = async (args) => {
    if (args[0] === "info") return { code: 0, stdout: "29.0.0", stderr: "" };
    if (args[0] === "ps") return { code: 0, stdout: ID, stderr: "" };
    if (args[0] === "inspect") return { code: 0, stdout: JSON.stringify([{ Config: { Labels: labels, Image: "invincible/sandbox:1" }, State: { Status: "running" } }]), stderr: "" };
    if (args[0] === "exec") {
      const after = args.slice(args.indexOf(containerName(ID)) + 4);
      const none = withoutInput([]);
      const cmd = none.every((part, i) => after[i] === part) ? after.slice(none.length) : after;
      execs.push(cmd);
      // (The session's runner told to end, by the id it said: it ends, as a runner does on SIGTERM.)
      if (cmd[0] === "kill" && cmd[2] === String(RUNNER_PID) && !o.deaf) stopped?.();
      return { code: 0, stdout: `by exec: ${cmd.join(" ")}`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { runner, execs, onStop: (fn: () => void) => void (stopped = fn) };
}

/**
 * The session's exec as a stand-in: what it was started with, each command it was sent, and a runner that says it is
 * ready and answers each command, at once or when `release` is called. `broken`: it ends before it says it is ready, as
 * one in an image with no python3 would.
 */
function sessions(e: ReturnType<typeof engine>, o: { broken?: boolean; breaking?: boolean } = {}) {
  const started: string[][] = [];
  const sent: { id: number; argv: string[]; timeoutSec: number }[] = [];
  let holding = false;
  const held: (() => void)[] = [];
  let ended = 0;
  const spawnSession = (args: string[]): SessionProcess => {
    started.push(args);
    let take: (line: string) => void = () => {};
    let end: (code: number) => void = () => {};
    const exited = new Promise<number>((resolve) => (end = resolve));
    // (A process ends once: a kill after its end does nothing.)
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      ended += 1;
      end(code);
    };
    e.onStop(() => finish(0));
    queueMicrotask(() => (o.broken ? finish(127) : take(JSON.stringify({ ready: RUNNER_PID, sealed: true }))));
    return {
      write: (text: string) => {
        const ask = JSON.parse(text) as { id: number; argv: string[]; timeoutSec: number };
        sent.push(ask);
        // (`breaking`: it answers another command than it was asked, as a runner the agent replaced may.)
        const answer = () => take(JSON.stringify({ id: o.breaking ? ask.id + 1 : ask.id, code: 0, stdout: `held: ${ask.argv.join(" ")}`, stderr: "", truncated: false }));
        if (holding) held.push(answer);
        else queueMicrotask(answer);
      },
      onLine: (fn: (line: string) => void) => void (take = fn),
      kill: () => finish(-15),
      exited,
      why: null,
    };
  };
  return { spawnSession, started, sent, ended: () => ended, hold: () => void (holding = true), release: () => { holding = false; for (const answer of held.splice(0)) answer(); } };
}

function hostOf(o: { heldCommands?: boolean; broken?: boolean; breaking?: boolean; gate?: boolean; deaf?: boolean } = {}) {
  const e = engine(o);
  const s = sessions(e, o);
  const ledger: LedgerEntryInput[] = [];
  const host = new SandboxHost({
    node: "test",
    maxCpus: 8,
    maxMemoryGb: 16,
    tokens: { mint: () => ({ token: "t", info: { hash: "h" } }), revoke: () => true },
    ledger: (entry) => void ledger.push(entry),
    runner: e.runner,
    spawnSession: s.spawnSession,
    ...(o.heldCommands === undefined ? {} : { heldCommands: o.heldCommands }),
  });
  return { host, e, s, ledger };
}

const COMMAND = ["bash", "-lc", "echo the agent's own"];
/** An agent's own command, asked held, as executeTask asks one (no check of the caller's, as its own user). */
const asHeld = (host: SandboxHost, cmd = COMMAND) => host.exec(ID, cmd, 30, undefined, undefined, true);

describe("an agent's held command session, from the host", () => {
  test("off unless the node says so: a command asked held is an exec of its own, and no session is started", async () => {
    for (const heldCommands of [undefined, false]) {
      const { host, s } = hostOf(heldCommands === undefined ? {} : { heldCommands });
      expect((await asHeld(host)).stdout).toBe(`by exec: ${COMMAND.join(" ")}`);
      expect(s.started).toEqual([]);
    }
  });

  test("on: a command asked held runs in its VM's session, the agent's user, /work and its environment, as an exec has them", async () => {
    const { host, s, e, ledger } = hostOf({ heldCommands: true });
    const ran = await asHeld(host);
    expect([ran.exitCode, ran.stdout, ran.truncated]).toEqual([0, `held: ${COMMAND.join(" ")}`, false]);
    expect(s.sent.map((ask) => [ask.argv, ask.timeoutSec])).toEqual([[COMMAND, 30]]);
    // Its exec is an exec's (spec.ts execArgs: no user of its own, /work, the VM's environment), kept open to read from.
    const exec = execArgs(ID, ["true"], 30);
    const before = (args: string[]) => args.slice(0, args.indexOf(containerName(ID)));
    expect(s.started).toEqual([["exec", "--interactive", "--workdir", "/work", containerName(ID), "python3", "-I", "-c", RUNNER, String(MAX_OUTPUT)]]);
    expect(before(s.started[0]!).filter((part) => part !== "--interactive")).toEqual(before(exec));
    // Nothing of it went by exec, and its line is in the ledger as an exec's is.
    expect(e.execs).toEqual([]);
    expect(ledger.filter((entry) => entry.resource === "docker.exec" || entry.detail?.includes("echo the agent's own")).length).toBeGreaterThan(0);
    // The next one is the same session's: one exec for both.
    expect((await asHeld(host, ["bash", "-lc", "echo again"])).stdout).toBe("held: bash -lc echo again");
    expect(s.started).toHaveLength(1);
  });

  test("only what its caller asks to be held: any other command (a gate, a check, evidence, the node's own) is an exec, and so is one run as a gate's user", async () => {
    const { host, s, e } = hostOf({ heldCommands: true });
    await asHeld(host);
    expect((await host.exec(ID, ["bash", "-lc", "the node's own"], 30)).stdout).toBe("by exec: bash -lc the node's own");
    expect(e.execs).toEqual([["bash", "-lc", "the node's own"]]);
    expect(s.sent).toHaveLength(1);
    // A gates' VM's command as a gate's own user, asked held all the same: an exec as that user, its session never started.
    const gates = hostOf({ heldCommands: true, gate: true });
    expect((await gates.host.exec(ID, ["bash", "-lc", "a gate"], 30, undefined, VM_GATE_UID_FIRST, true)).stdout).toBe("by exec: bash -lc a gate");
    expect([gates.e.execs, gates.s.started]).toEqual([[["bash", "-lc", "a gate"]], []]);
  });

  test("one a VM: a command asked while it runs another goes by exec, and no second session is started", async () => {
    const { host, s } = hostOf({ heldCommands: true });
    await asHeld(host);
    s.hold();
    const first = asHeld(host, ["bash", "-lc", "the first"]);
    await Bun.sleep(10);
    expect((await asHeld(host, ["bash", "-lc", "the second"])).stdout).toBe("by exec: bash -lc the second");
    s.release();
    expect((await first).stdout).toBe("held: bash -lc the first");
    expect(s.started).toHaveLength(1);
  });

  test("it ends with each lease written into its VM, its runner ended by its id, and the next command has a new one", async () => {
    const { host, s, e } = hostOf({ heldCommands: true });
    await asHeld(host);
    await host.prepareTeam(ID, RUN);
    expect(e.execs.some((cmd) => cmd.join(" ") === `kill -TERM ${RUNNER_PID}`)).toBe(true);
    expect(s.ended()).toBe(1);
    expect((await asHeld(host)).stdout).toBe(`held: ${COMMAND.join(" ")}`);
    expect(s.started).toHaveLength(2);
  });

  test("it ends with its VM", async () => {
    const { host, s, e } = hostOf({ heldCommands: true });
    await asHeld(host);
    await host.destroy(ID, { approvedBy: "test-owner", run: RUN });
    expect(e.execs.some((cmd) => cmd.join(" ") === `kill -TERM ${RUNNER_PID}`)).toBe(true);
    expect(s.ended()).toBe(1);
  });

  test("as its VM ends, its client is killed at once, whatever its runner heard; a lease written leaves the client until its runner was told", async () => {
    // (Ultra, 28 November 2026: a node removed its agent's Kata VM and stopped within HELD_END_MS. The runner never heard
    // its TERM, the VM gone first, and the session's `docker exec` client, whose VM never said its exec ended, waited on
    // with no parent.)
    const removed = hostOf({ heldCommands: true, deaf: true });
    await asHeld(removed.host);
    await removed.host.destroy(ID, { approvedBy: "test-owner", run: RUN });
    expect(removed.s.ended()).toBe(1);
    // A lease written into a VM that goes on: its runner told to end first, its client left until then (a Kata VM starts
    // no other exec while an interactive one whose input has ended runs).
    const leased = hostOf({ heldCommands: true, deaf: true });
    await asHeld(leased.host);
    await leased.host.prepareTeam(ID, RUN);
    expect(leased.e.execs.some((cmd) => cmd.join(" ") === `kill -TERM ${RUNNER_PID}`)).toBe(true);
    expect(leased.s.ended()).toBe(0);
  });

  test("a VM whose sessions broke the protocol three times runs its commands by exec, until it is made again", async () => {
    const { host, s } = hostOf({ heldCommands: true, breaking: true });
    for (let i = 0; i < 3; i++) {
      const ran = await asHeld(host);
      expect([ran.exitCode, ran.stderr.includes("it answered a command it wasn't asked")]).toEqual([137, true]);
    }
    expect(s.started).toHaveLength(3);
    // The fourth: an exec of its own, no session started.
    expect((await asHeld(host)).stdout).toBe(`by exec: ${COMMAND.join(" ")}`);
    expect(s.started).toHaveLength(3);
    // Made again (here, removed): its count starts over.
    await host.destroy(ID, { approvedBy: "test-owner", run: RUN });
  });

  test("one that can't be started (no python3 in its image) runs nothing: its command goes by exec", async () => {
    const { host, s, e } = hostOf({ heldCommands: true, broken: true });
    expect((await asHeld(host)).stdout).toBe(`by exec: ${COMMAND.join(" ")}`);
    expect(s.sent).toEqual([]);
    expect(e.execs).toEqual([COMMAND]);
  });
});
