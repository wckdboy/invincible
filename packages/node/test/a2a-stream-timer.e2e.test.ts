import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routes, type TeamSnapshot } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { A2AApps, A2AAuthority, A2AGrant } from "../src/a2a/serve.ts";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { TeamStore } from "../src/team-store.ts";
import { freePort } from "./ports.ts";

/*
 * A stream of a task over A2A outlasts its listener's idle timer, through a real node: its own proxied listener, its own
 * app, its own way of letting an answer go on (server.ts `lasting`), and a timer of four seconds in place of the node's
 * 255, so a stream whose first word after the task itself comes at five is cut where nothing lets it outlast the timer.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "timer", cores: 4, cpu: "t", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const IDLE_S = 4;
const TOKEN = "tok-good-1234";

describe("a stream over A2A, at a listener with a short idle timer", () => {
  const root = mkdtempSync(join(tmpdir(), "invincible-a2a-timer-"));
  const home = new Home(join(root, "node"));
  const port = freePort();
  const proxyPort = freePort();
  const origin = `http://127.0.0.1:${proxyPort}`;
  const timers: (number | undefined)[] = [];
  const serve = Bun.serve;
  let daemon: Daemon;
  let store: TeamStore;

  const owner = async (name: keyof typeof routes, input?: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${port}${routes[name].path}`, { method: routes[name].method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: routes[name].method === "POST" ? JSON.stringify(input ?? {}) : undefined });
    const said = (await answer.json()) as any;
    expect([name, answer.status, said.error]).toEqual([name, 200, undefined]);
    return said;
  };
  const rpc = (method: string, params: unknown) =>
    fetch(`${origin}/a2a/rpc`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

  beforeAll(async () => {
    const { identity, keystore } = await home.createIdentity("file");
    const ledger = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(ledger, identity, { fleetName: "homelab", nodeName: "timer" });
    ledger.close();
    home.writeConfig({ v: 1, name: "timer", fleet, port, keystore, advertise: "127.0.0.1", publicOrigin: origin } as Parameters<typeof home.writeConfig>[0]);
    // (The node's own listeners, as daemon.ts makes them, but for how long the one the public origin reaches lets a request
    // be silent.)
    Bun.serve = ((options: Parameters<typeof serve>[0]) => {
      if ((options as { port?: number }).port !== proxyPort) return serve(options);
      timers.push((options as { idleTimeout?: number }).idleTimeout);
      return serve({ ...options, idleTimeout: IDLE_S } as Parameters<typeof serve>[0]);
    }) as typeof serve;
    try {
      daemon = await startDaemon(home, { capabilities: caps, proxyPort, log: () => {} });
    } finally {
      Bun.serve = serve;
    }
    await owner("saveAgent", { id: "ada", name: "Ada", role: "engineer" });
    await owner("exposeToA2a", { agent: "ada", on: true });
    await owner("setA2aServing", { on: true });
    const room = (await owner("directAgent", { id: "ada" })).room as TeamSnapshot["rooms"][number];
    store = new TeamStore(join(home.dir, "team.db"));
    const grant: A2AGrant = { id: "g1", client: { id: "https://acme.example.test/c.json", name: "Acme" }, scopes: ["chat"], agents: ["ada"], principal: "app.g1", expiresAt: Date.now() + 3600_000 };
    const authority: A2AAuthority = { verify: (bearer, resource) => (bearer === TOKEN && resource === "/a2a" ? { ok: true, grant } : { ok: false, why: "unknown" }), grant: (id) => (id === grant.id ? grant : null), alive: () => true, resourceMetadataUrl: (at, path) => `${at}/.well-known/oauth-protected-resource${path}` };
    const apps: A2AApps = { on: () => true, count: () => null, record: () => {}, ask: (by, { agent, ...task }) => ({ ok: true, task: store.createTask({ room: room.id, assignee: agent, ...task }, { words: { of: "app", app: { id: by.id, name: by.client.name, answered: true } } }) }) };
    daemon.a2aServer.attach({ authority: () => authority, apps: () => apps });
  });
  afterAll(async () => {
    await daemon?.stop();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("goes on past it, quiet or not, until its task ends, in either binding and however it was begun", async () => {
    // (The node's own timer is there to be outlasted: longer than this, but not none.)
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((t) => t === 255)).toBe(true);
    const asked = async () => {
      const said = (await (await rpc("SendMessage", { message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ text: "Fix it" }] } })).json()) as any;
      expect([said.error, typeof said.result?.task?.id]).toEqual([undefined, "string"]);
      return said.result.task.id as string;
    };
    const follow = async (open: () => Promise<Response>) => {
      const answer = await open();
      expect(answer.headers.get("content-type")).toBe("text/event-stream");
      const reader = answer.body!.getReader();
      const began = performance.now();
      let text = "";
      let comment: number | null = null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return { comment, text, how: "ended" };
          text += new TextDecoder().decode(value);
          // (Its first comment, past the timer: then its task is ended, as its caller may.)
          if (comment === null && text.includes(": still here")) {
            comment = (performance.now() - began) / 1000;
            const id = /"id":"([0-9a-f-]{36})"/.exec(text)![1]!;
            await (await rpc("CancelTask", { id })).text();
          }
        }
      } catch (error) {
        return { comment, text, how: `cut: ${(error as Error).message}` };
      }
    };
    const [one, two] = [await asked(), await asked()];
    const bare = { headers: { authorization: `Bearer ${TOKEN}`, "a2a-version": "1.0", "content-type": "application/a2a+json" } };
    const streams = await Promise.all([
      follow(() => rpc("SubscribeToTask", { id: one })),
      follow(() => fetch(`${origin}/a2a/tasks/${two}:subscribe`, { method: "POST", ...bare })),
      follow(() => rpc("SendStreamingMessage", { message: { messageId: "s1", role: "ROLE_USER", parts: [{ text: "Fix it" }] } })),
      follow(() => fetch(`${origin}/a2a/message:stream`, { method: "POST", ...bare, body: JSON.stringify({ message: { messageId: "s2", role: "ROLE_USER", parts: [{ text: "Fix it" }] } }) })),
    ]);
    for (const { comment, text, how } of streams) {
      expect([how, comment !== null && comment > IDLE_S, text.includes("TASK_STATE_CANCELED")]).toEqual(["ended", true, true]);
    }
  }, 40_000);
});
