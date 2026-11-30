import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConnectorManifest, type ConnectorPackage, HlcClock, newNodeIdentity, packageOrigin } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { StdioMcpServer } from "@invincible/models";
import { McpServerHost, type ServerProcess, spawnServer } from "@invincible/sandbox";
import { McpPackages } from "../src/mcp-packages.ts";

/*
 * A package's server that dies, or is ended, while this node writes to it: its channel over the host's own process, as the
 * node runs one (a process of its own here, where Docker's client would be). Whatever it was being answered, nothing of it
 * is left to nobody: a failure nothing waits for would be the node's.
 */

const FIXTURE = join(import.meta.dir, "..", "..", "models", "test", "fixtures", "flood-server.ts");
const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n_owner" } };
const root = mkdtempSync("/tmp/inv-flood-");
const unhandled: string[] = [];
const caught = (reason: unknown) => void unhandled.push(String((reason as Error)?.stack ?? reason));
beforeAll(() => void process.on("unhandledRejection", caught).on("uncaughtException", caught));
afterAll(() => {
  process.off("unhandledRejection", caught).off("uncaughtException", caught);
  rmSync(root, { recursive: true, force: true });
});

const procs: ServerProcess[] = [];
const host = (argv: string[]) =>
  new McpServerHost({
    node: "n1",
    root,
    bin: "/usr/bin/docker",
    pause: async () => {},
    runner: async (args) => ({ code: 0, stdout: args[0] === "info" ? "linux\n" : `${args.at(-1)}\n`, stderr: "" }),
    spawn: (_, env) => {
      const proc = spawnServer(argv, { PATH: process.env.PATH ?? "", ...env });
      procs.push(proc);
      return proc;
    },
  });
const start = (of: McpServerHost, id = "fixture") => of.start(id, pkg, { volume: "vol", secrets: {} });

/** A server that lists no tools. */
    const LISTS = `let rest = "";
for await (const chunk of process.stdin) {
  const lines = (rest + chunk).split("\\n");
  rest = lines.pop();
  for (const line of lines) {
    const { id, method } = JSON.parse(line);
    const result = { initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }, "tools/list": { tools: [] } }[method];
    if (result) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  }
}
`;
const manifest = ConnectorManifest.parse({ id: "fixture", label: "Fixture", origin: packageOrigin("fixture", pkg), mcp: { path: "/" }, package: pkg, tools: {} });
/** A node's packages with it installed, over this host. */
function node(of: McpServerHost, ledger: (reason: string) => void) {
  const local = new Database(":memory:");
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => Date.now()));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  store.emit(identity, "connector.set", { id: "fixture", manifest: manifest as unknown as Record<string, unknown> });
  of.install = async () => ({ lock: pkg.lock!, command: "fixture", volume: "vol", pins: null });
  const packages = new McpPackages({ host: of, vault: { info: () => null } as never, store, identity, node: "box", local, log: () => {}, ledger: (entry) => ledger(entry.reason ?? "") });
  const close = async () => {
    await packages.close();
    store.close();
    local.close();
  };
  return { packages, close };
}

describe("what a package's server leaves to nobody", () => {
  test("nothing, as it floods this node with what it must answer, and is ended in the middle of it", async () => {
    for (const kind of ["ping", "request", "answered:ping", "answered:request", "list changed", "junk"]) {
      for (let round = 0; round < 8; round++) {
        const server = await start(host([process.execPath, FIXTURE, kind]));
        const channel = new StdioMcpServer(server, []);
        let ended = false;
        channel.onEnd = () => (ended = true);
        await channel.open(20_000).catch(() => {});
        for (const end = Date.now() + 20_000; !ended && Date.now() < end; ) await Bun.sleep(2);
        expect([kind, ended]).toEqual([kind, true]);
        await server.stop();
      }
      await Bun.sleep(20);
      expect([kind, unhandled]).toEqual([kind, []]);
    }
  }, 60_000);

  test("nor one that died, with what it was sent still being written, or written after", async () => {
    // (It answers its initialize, reads no more than that, and dies by itself, or is killed; it is sent what its pipe can't
    // hold, before and after, by jobs and by whoever waits for none of it.)
    const answers = `const { readSync, writeSync } = require("node:fs");
const asked = Buffer.alloc(64 * 1024);
const { id } = JSON.parse(asked.subarray(0, readSync(0, asked)).toString().split("\\n")[0]);
writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } }) + "\\n");
`;
    for (const then of ["", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);"]) {
      for (let round = 0; round < 10; round++) {
        const server = await start(host([process.execPath, "-e", answers + then]));
        const channel = new StdioMcpServer(server, []);
        await channel.open(20_000).catch(() => {});
        // (A job's own failure is its own: here, that its server had died.)
        const job = async (i: number) => {
          const transport = channel.transport();
          await transport.start();
          if (i % 2) await server.exited;
          await transport.send({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "t", arguments: { text: "x".repeat(i % 3 ? 100 : 150_000) } } });
        };
        const jobs = Array.from({ length: 6 }, (_, i) => job(i).catch(() => {}));
        if (round % 2) void server.write("y".repeat(300_000));
        await Bun.sleep(1);
        if (then) procs.at(-1)!.kill("SIGKILL");
        await Promise.all(jobs);
        for (const end = Date.now() + 5_000; !channel.ended && Date.now() < end; ) await Bun.sleep(2);
        expect([then, channel.ended]).toEqual([then, true]);
        await server.stop();
        for (let i = 0; i < 3; i++) void server.write("x".repeat(200_000));
      }
      await Bun.sleep(50);
      expect([then, unhandled]).toEqual([then, []]);
    }
  }, 60_000);

  test("nor an end of one that went wrong itself: its container's, its way out's, or what is written of it", async () => {
    // Its channel's: what ends it fails.
    const line = JSON.stringify({ jsonrpc: "2.0", method: "x" });
    for (const stop of [() => Promise.reject(new Error("STOP")), () => { throw new Error("STOP"); }]) {
      const channel = new StdioMcpServer({ write: () => {}, stdout: new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(Buffer.from(`${line}\nnot json\n`))) }), exited: new Promise(() => {}), stop }, []);
      for (const end = Date.now() + 5_000; !channel.ended && Date.now() < end; ) await Bun.sleep(2);
      expect(channel.ended).toBe(true);
    }
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
    // Its host's: what clears its container fails, as it ends on its own, and as nobody waits for its stop.
    for (const how of ["it ended", "it was stopped"]) {
      const of = host(["sh", "-c", how === "it ended" ? "exit 1" : "cat"]);
      const server = await start(of);
      (of as unknown as { clear: () => Promise<boolean> }).clear = () => Promise.reject(new Error("CLEAR"));
      if (how === "it was stopped") void server.stop();
      await server.exited;
      await Bun.sleep(20);
      expect([how, unhandled]).toEqual([how, []]);
      // (Whoever does wait for it is told.)
      expect([how, await server.stop().then(() => "stopped", (error: Error) => error.message)]).toEqual([how, "CLEAR"]);
    }
  });

  test("nor where what is kept of its end can't be: this node's own database has gone, as it stops", async () => {
    for (const how of ["its channel broke", "it was stopped", "it was left on its way up"]) {
      let gone = false;
      const of = host([process.execPath, "-e", LISTS]);
      const { packages, close } = node(of, () => {
        if (gone) throw new Error("LEDGER");
      });
      await packages.transport(manifest);
      gone = true;
      if (how === "its channel broke") {
        (packages as unknown as { running: Map<string, { channel: StdioMcpServer }> }).running.get("fixture")!.channel.fail("it broke");
        for (const end = Date.now() + 5_000; packages.sandbox("fixture").state === "running" && Date.now() < end; ) await Bun.sleep(2);
      } else if (how === "it was stopped") await packages.stop("fixture", "you stopped it").catch(() => {});
      else {
        // (The one before it is still being stopped.)
        const clear = (of as unknown as { clear: (...args: unknown[]) => Promise<boolean> }).clear.bind(of);
        (of as unknown as { clear: (...args: unknown[]) => Promise<boolean> }).clear = async (...args) => (await Bun.sleep(40), await clear(...args));
        const stopping = packages.stop("fixture", "you stopped it").catch(() => {});
        const starting = packages.transport(manifest).catch(() => {});
        await Bun.sleep(5);
        await packages.stop("fixture", "you stopped it").catch(() => {});
        await Promise.all([starting, stopping]);
      }
      await Bun.sleep(30);
      expect([how, unhandled]).toEqual([how, []]);
      expect(packages.sandbox("fixture").state).not.toBe("running");
      await close();
    }
  }, 20_000);

  test("one that ended is started anew at its next call, and why it was stopped is that it ended, however soon that comes", async () => {
    // (Something of it holds its output open, so its channel reads on for a moment.)
    const reasons: string[] = [];
    const { packages, close } = node(host([process.execPath, "-e", `require("node:child_process").spawn("sleep", ["1"], { stdio: ["ignore", "inherit", "ignore"] });\n${LISTS}`]), (reason) => void reasons.push(reason));
    await packages.transport(manifest);
    const first = procs.at(-1)!;
    first.kill("SIGKILL");
    await first.exited;
    await packages.transport(manifest);
    expect(procs.at(-1)).not.toBe(first);
    expect(reasons).toContain("its server ended");
    expect(reasons).not.toContain("it ran its time: started anew");
    await close();
    expect(unhandled).toEqual([]);
  }, 20_000);
});
