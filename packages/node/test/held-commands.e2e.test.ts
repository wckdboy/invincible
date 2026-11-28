import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyFingerprint, ceilingThreads, KERNEL, REFERENCE_SINGLE, routes, type RouteName, type TeamSnapshot } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { OWN_IMAGES, type SessionProcess } from "@invincible/sandbox";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * An agent's held command session, wired through the node (docs/SECURITY.md): with the node's `heldCommands` on, a task's
 * own command goes from its runtime through execTeam and the exec route to its VM's held session; its gate, its review's
 * evidence and every command of the node's own go by exec. Real HTTP, controller, runtime and host, with stand-ins for
 * Docker, the session's exec and the models.
 */

const root = mkdtempSync(join(tmpdir(), "invincible-held-e2e-"));
const home = new Home(join(root, "node"));
const port = freePort();
const caps: Capabilities = { os: "linux", arch: "x64", hostname: "held-e2e", cores: 16, cpu: "test", memoryGb: 32, hasBattery: false, gpu: [], docker: true, vm: { kvm: true, tools: ["kata"] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true, vm: true, images: Object.keys(OWN_IMAGES) } };
const docker = fakeDocker();
/** Every command the VM was given by exec, and every one its held session was sent; each session started. */
const execs: string[] = [];
const held: string[] = [];
const started: string[][] = [];

/** The held session's exec as a stand-in: its runner says it is ready and sealed, then answers each command it is sent. */
const spawnSession = (args: string[]): SessionProcess => {
  let take: (line: string) => void = () => {};
  let end: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => (end = resolve));
  // (A desktop's session: this VM has no deskd.)
  if (!args.includes("python3")) {
    queueMicrotask(() => end(127));
    return { write: () => {}, onLine: () => {}, kill: () => end(137), exited, why: null };
  }
  started.push(args);
  queueMicrotask(() => take(JSON.stringify({ ready: 4242, sealed: true })));
  return {
    write: (text) => {
      const ask = JSON.parse(text) as { id: number; argv: string[] };
      held.push(ask.argv.join(" "));
      queueMicrotask(() => take(JSON.stringify({ id: ask.id, code: 0, stdout: "ran in the held session\n", stderr: "", truncated: false })));
    },
    onLine: (fn) => void (take = fn),
    kill: () => end(137),
    pause: () => {},
    exited,
    why: null,
  };
};

const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const body = (await request.json()) as { model: string; tools?: unknown[]; messages: { role: string }[] };
    const turns = body.messages.filter((message) => message.role !== "system");
    let text = "1. Make the change.\n2. Run the required gate.\nDone when: the gate and independent review pass.";
    const command = "printf made > result.txt # the-agents-own";
    if (body.model === "engineer") {
      // (Offered its own tools, it calls bash, as a real one does; on the text loop, a fenced command.)
      if (body.tools?.length && !turns.some((message) => message.role === "assistant")) {
        const call = { tool_calls: [{ index: 0, id: "call_work", function: { name: "bash", arguments: JSON.stringify({ command }) } }] };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: call }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      text = turns.some((message) => message.role === "assistant") ? "DONE\nMade it." : `\`\`\`sh\n${command}\n\`\`\``;
    }
    else if (body.model === "reviewer") text = "PASS\nThe gate passed and the evidence supports it.";
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});

async function api<T = any>(name: RouteName, input?: unknown): Promise<T> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" },
    body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
  });
  const body = (await response.json()) as { error?: string };
  if (!response.ok || body.error) throw new Error(`${name}: ${response.status} ${body.error ?? "request failed"}`);
  return body as T;
}
async function until(condition: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`not reached: ${JSON.stringify((await api<TeamSnapshot>("team")).tasks.map(({ status, error }) => ({ status, error })))}`);
}

let daemon: Daemon;
beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const mind = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(mind, identity, { fleetName: "held", nodeName: "keep" });
  mind.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1", heldCommands: true });
  docker.onExec = async (_container, command) => {
    const text = command.join(" ");
    execs.push(text);
    if (command.at(-1) === "/opt/engram/bin/engram version") return { code: 127, stdout: "", stderr: "no engram here" };
    return { code: 0, stdout: text.includes("gate-held") ? "required gate passed" : "command completed" };
  };
  daemon = await startDaemon(home, {
    capabilities: caps,
    proxyPort: freePort(),
    log: () => {},
    docker: docker.runner,
    spawnSession,
    measure: async (reason, body, limit) => {
      const threads = ceilingThreads(body, limit);
      return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads, kernel: KERNEL } };
    },
    shutdownGraceMs: 100,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
  });
  await until(() => daemon.store.lww(`calibration:${daemon.identity.id}`) !== null);
  await api("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  for (const role of ["planner", "engineer", "reviewer"]) await api("setRoster", { role, models: [`stand-in/${role}`] });
  await api("saveAgent", { id: "ada", name: "Ada", role: "engineer" });
  await api("saveTeamRoom", { id: "held-forge", name: "Held Forge", members: ["ada"] });
});
afterAll(async () => {
  await daemon?.stop();
  model.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("with heldCommands on, a task's own command reaches its VM's held session through execTeam and the exec route; its gate and the node's own commands go by exec", async () => {
  const { task } = await api<{ task: { id: string } }>("createTeamTask", { room: "held-forge", assignee: "ada", title: "Held", goal: "Make result.txt.", gates: ["test -f result.txt # gate-held"] });
  await until(async () => ["done", "failed"].includes((await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id)?.status ?? ""));
  const ended = (await api<TeamSnapshot>("team")).tasks.find((t) => t.id === task.id);
  expect([ended?.status, ended?.status === "done" ? "" : JSON.stringify({ error: ended?.error, progress: ended?.progress?.slice(-600), execs: execs.slice(-6), held })]).toEqual(["done", ""]);
  // The agent's own command, through its held session alone: one session, the VM's exec of the runner.
  expect(held.filter((command) => command.includes("the-agents-own"))).toHaveLength(1);
  expect(execs.some((command) => command.includes("the-agents-own"))).toBe(false);
  expect(started).toHaveLength(1);
  expect(started[0]!.slice(0, 3)).toEqual(["exec", "--interactive", "--workdir"]);
  // Its gate and everything of the node's own by exec, never through the session.
  expect(execs.some((command) => command.includes("gate-held"))).toBe(true);
  expect(held.some((command) => command.includes("gate-held"))).toBe(false);
  expect(held).toHaveLength(1);
});
