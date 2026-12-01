import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { ConnectorManifest, type ConnectorPackage, HlcClock, newNodeIdentity, packageOrigin } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { StdioMcpServer } from "@invincible/models";
import { type Caller, ConnectorService } from "../src/connectors.ts";
import { TurnToolCalls } from "../src/tool-calls.ts";

/*
 * A turn's call to a package's server, stopped by you while its sandbox is still on its way up (which may take minutes):
 * it ends then, nothing of it is sent, and the sandbox goes on starting for the next one.
 */

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const manifest = ConnectorManifest.parse({
  id: "fixture",
  label: "Fixture",
  origin: packageOrigin("fixture", pkg),
  mcp: { path: "/" },
  package: pkg,
  tools: { make: { remote: "make", description: "Make one.", params: {}, class: "create", schema: "x".repeat(43) } },
});
const primary: Caller = { kind: "agent", by: "primary" };
const unhandled: unknown[] = [];
const hear = (error: unknown) => void unhandled.push(error);
process.on("unhandledRejection", hear);
afterEach(() => void expect(unhandled.splice(0)).toEqual([]));

/** A package's server whose sandbox is up once `up` says so; what it was called with. */
function world() {
  const called: string[] = [];
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const say = (message: unknown) => out.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  const channel = new StdioMcpServer(
    {
      write: (line) => {
        const asked = JSON.parse(line) as { id?: string; method: string };
        if (asked.method === "initialize") say({ jsonrpc: "2.0", id: asked.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } });
        if (asked.method === "tools/call") called.push(asked.method), say({ jsonrpc: "2.0", id: asked.id, result: { content: [{ type: "text", text: "made" }] } });
      },
      stdout: new ReadableStream({ start: (c) => void (out = c) }),
      exited: new Promise(() => {}),
      stop: async () => {},
    },
    [],
  );
  let up!: { open: () => void; fail: (error: Error) => void };
  const started = new Promise<void>((open, fail) => (up = { open, fail }));
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => Date.UTC(2026, 11, 1, 9)));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  store.emit(identity, "connector.set", { id: "fixture", manifest: manifest as unknown as Record<string, unknown> });
  const service = new ConnectorService({
    store,
    vault: new Vault(store, identity),
    identity,
    local: new Database(":memory:"),
    ledger: () => {},
    log: () => {},
    // (Nothing of a package's goes anywhere but its sandbox.)
    fetch: (async (url: unknown) => (called.push(`fetch ${String(url)}`), new Response(null, { status: 500 }))) as unknown as typeof fetch,
    packages: {
      transport: async () => (await started, await channel.open(), { transport: () => channel.transport(), redact: (text) => channel.redact(text), secrets: channel.secrets }),
      describe: async () => ({ description: "", inputSchema: {} }),
    },
  });
  const turn = new TurnToolCalls();
  const call = () => turn.run("call-1", () => service.call({ connector: "fixture", tool: "make" }, primary)).then((o) => (o.status === "done" ? o.result : o));
  return { call, turn, up, called };
}

describe("a turn's call to a package's server, as its sandbox starts", () => {
  test("stopped by you ends then, and nothing of it is sent, whatever becomes of the start", async () => {
    for (const how of ["up after", "failed after"]) {
      const { call, turn, up, called } = world();
      const going = call();
      await Bun.sleep(20);
      expect([how, turn.cancel("call-1")]).toEqual([how, true]);
      expect([how, await Promise.race([going, Bun.sleep(1_000).then(() => "still going")])]).toEqual([how, expect.objectContaining({ ok: false, body: "Stopped by you before Fixture answered." })]);
      if (how === "up after") up.open();
      else up.fail(new Error("no Docker"));
      await Bun.sleep(50);
      expect([how, called]).toEqual([how, []]);
    }
  });

  test("not stopped, it is sent once it is up", async () => {
    const { call, up, called } = world();
    const going = call();
    up.open();
    expect(await going).toMatchObject({ ok: true, body: "made" });
    expect(called).toEqual(["tools/call"]);
  });
});
