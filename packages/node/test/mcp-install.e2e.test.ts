import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LedgerEntry, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * `invincible mcp install stdio`: the memory and tools of a node for an app that starts MCP servers itself, with the scopes
 * you name and no others (--tools only hides tools: the app's own shells could use the rest of a wider token), in a folder
 * of its own that holds nothing else of the node (--into), and each line the node writes of it saying which thread.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "mcp-install", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "inv-mcp-install-"));
const home = new Home(join(root, "node"));
const into = join(root, "app-arm");
const port = freePort();
const CLI = join(import.meta.dir, "../src/cli.ts");
const SCOPES = ["mind:read", "mind:write", "connect", "sandbox"];
const TOOLS = ["recall", "remember", "archive_search", "archive_read", "connectors", "connector_tool", "connector_call", "sandbox_run", "ledger"];
let daemon: Daemon;
const service = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });

async function api<T = any>(name: RouteName, input?: unknown, token = home.adminToken()): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  return { status: response.status, body: (await response.json()) as T };
}
const env = (more: Record<string, string> = {}) => ({ INVINCIBLE_KEYSTORE: "file", HOME: root, NO_COLOR: "1", PATH: process.env.PATH ?? "", ...more });

async function cli(...args: string[]) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env: env(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

/** The MCP server as an app starts it: one call of each kind, then gone. */
async function serve<T>(command: string[], more: Record<string, string>, work: (ask: (method: string, params?: object) => Promise<any>) => Promise<T>): Promise<T> {
  const proc = Bun.spawn(command, { env: env(more), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const waiting = new Map<number, (message: any) => void>();
  const reading = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        waiting.get(message.id)?.(message);
      }
    }
  })();
  const write = (message: object) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    proc.stdin.flush();
  };
  let next = 0;
  const ask = (method: string, params: object = {}) =>
    new Promise<any>((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      write({ id, method, params });
    });
  await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "app", version: "1" } });
  write({ method: "notifications/initialized" });
  try {
    return await work(ask);
  } finally {
    proc.stdin.end();
    proc.kill();
    await Promise.all([reading, proc.exited]);
  }
}
const ledger = async () => (await api<{ entries: LedgerEntry[] }>("ledger")).body.entries;

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "keep" });
  store.close();
  home.writeConfig({ v: 1, name: "keep", fleet, port, keystore, advertise: "127.0.0.1" });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
  const tools = { post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } };
  expect((await api("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${service.port}`, auth: { secret: "forge", scheme: "bearer" }, tools } })).status).toBe(200);
  expect((await api("setSecret", { name: "forge", value: "fake-forge-token-for-mcp-tests", connector: "forge" })).status).toBe(200);
});
afterAll(async () => {
  await daemon?.stop();
  service.stop(true);
  rmSync(root, { recursive: true, force: true });
});

let command: string[] = [];

test("an app that starts MCP servers is given the scopes you name and no others, in a folder of its own", async () => {
  const { out, err, code } = await cli("mcp", "install", "stdio", "--label", "threads", "--scopes", SCOPES.join(","), "--tools", TOOLS.join(","), "--into", into, "--home", home.dir);
  expect(code, err).toBe(0);
  expect(out).toContain(`Arm "threads" ready · scopes: ${SCOPES.join(", ")}`);
  const { arms } = (await api<{ arms: { label: string; scopes: string[] }[] }>("arms")).body;
  expect(arms.find((arm) => arm.label === "threads")!.scopes.toSorted()).toEqual(SCOPES.toSorted());

  // The folder holds where the node is and its token: no key, nothing else of the node; and the node's home no copy.
  expect(readdirSync(into, { recursive: true }).map(String).toSorted()).toEqual(["arms", "arms/threads.token", "config.json"]);
  expect([statSync(into).mode & 0o777, statSync(join(into, "arms")).mode & 0o777, statSync(join(into, "arms/threads.token")).mode & 0o777]).toEqual([0o700, 0o700, 0o600]);
  expect(JSON.parse(readFileSync(join(into, "config.json"), "utf8"))).toEqual({ v: 1, name: "threads", fleet: null, port, keystore: "file", advertise: null });
  expect(() => statSync(home.armTokenPath("threads"))).toThrow();
  const token = readFileSync(join(into, "arms/threads.token"), "utf8").trim();
  expect(out + err).not.toContain(token);
  // What the token itself may do, not only what its tools are: a shell of the app's could hold it up by hand.
  expect((await api("chat", { messages: [{ role: "user", content: "hello" }] }, token)).status).toBe(403);
  expect((await api("secrets", undefined, token)).status).toBe(403);

  command = JSON.parse(out.slice(out.indexOf("{")).trim()).invincible.command;
  expect(command).toEqual([process.execPath, CLI, "mcp", "--arm", "threads", "--home", into, "--tools", TOOLS.join(",")]);
}, 30_000);

test("its tools are those named, and the node's ledger says which thread a call came from", async () => {
  const before = (await ledger()).length;
  const thread = "mcp:launch:8e80%3Afake-thread";
  const filed = await serve(command, { INVINCIBLE_THREAD: thread }, async (ask) => {
    expect((await ask("tools/list")).result.tools.map((tool: { name: string }) => tool.name).toSorted()).toEqual(TOOLS.toSorted());
    return (await ask("tools/call", { name: "connector_call", arguments: { connector: "forge", tool: "post", args: { text: "0.4 is out" }, why: "You asked." } })).result.content[0].text as string;
  });
  const id = /a_[A-Za-z0-9_-]{22}/.exec(filed)![0];
  const lines = (await ledger()).slice(0, -before || undefined);
  expect(lines.find((line) => line.resource === "connector.forge" && line.verdict === "ask")!.detail).toBe(`action ${id}, asked by arm:threads · in thread ${thread}`);
}, 30_000);

test("a thread that names none, or a name that isn't one, changes nothing of what is written", async () => {
  for (const more of [{}, { INVINCIBLE_THREAD: "two words\nand a line" }, { INVINCIBLE_THREAD: "x".repeat(300) }] as Record<string, string>[]) {
    const filed = await serve(command, more, async (ask) => (await ask("tools/call", { name: "connector_call", arguments: { connector: "forge", tool: "post", args: { text: `again ${Object.keys(more).length} ${more.INVINCIBLE_THREAD?.length}` }, why: "You asked." } })).result.content[0].text as string);
    const id = /a_[A-Za-z0-9_-]{22}/.exec(filed)![0];
    expect((await ledger()).find((line) => line.detail?.startsWith(`action ${id}`))!.detail).toBe(`action ${id}, asked by arm:threads`);
  }
}, 30_000);

test("a scope no agent may hold is refused, and a folder that is a node's home is never written to", async () => {
  const refused = await cli("mcp", "install", "stdio", "--label", "wide", "--scopes", "mind:read,fleet:admin", "--into", join(root, "wide"), "--home", home.dir);
  expect([refused.code, refused.err + refused.out]).toEqual([1, expect.stringContaining("fleet:admin")]);
  expect(() => statSync(join(root, "wide"))).toThrow();
  const unknown = await cli("mcp", "install", "stdio", "--label", "odd", "--scopes", "mind:reed", "--home", home.dir);
  expect(unknown.code).toBe(1);
  const config = readFileSync(home.configPath, "utf8");
  const over = await cli("mcp", "install", "stdio", "--label", "over", "--scopes", "mind:read", "--into", home.dir, "--home", home.dir);
  expect([over.code, over.err + over.out]).toEqual([1, expect.stringContaining("is a node's home")]);
  expect(readFileSync(home.configPath, "utf8")).toBe(config);
  expect((await api<{ arms: { label: string }[] }>("arms")).body.arms.map((arm) => arm.label)).toEqual(["threads"]);
}, 30_000);
