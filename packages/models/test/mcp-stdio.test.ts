import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildMcpCall, ConnectorManifest, type ConnectorPackage, packageOrigin, toolPin } from "@invincible/core";
import { Vault } from "@invincible/ledger";
import { callMcpTool, describeMcpTool, discoverMcpTools, StdioBroken, StdioMcpServer, type StdioServer } from "../src/index.ts";

/*
 * An MCP server over its stdio (mcp-stdio.ts), as a package's server is spoken to from its sandbox: a real process of the
 * SDK's own server, reached through the remote MCP client's own code (mcp-connectors.ts) with a transport of its own.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "stdio-server.ts");
const KEY = ["fixture", "k".repeat(24)].join("_");
const running: StdioServer[] = [];
afterEach(async () => {
  for (const server of running.splice(0)) await server.stop();
});

/** The fixture as a process: its stdin written a line at a time, its stdout read by the channel. */
function spawn(mode = "", env: Record<string, string> = {}): StdioServer {
  const proc = Bun.spawn([process.execPath, FIXTURE, mode], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", ...env } });
  const server: StdioServer = {
    write: (line) => {
      const held = [proc.stdin.write(line), proc.stdin.flush()].filter((one) => (one as unknown) instanceof Promise);
      return held.length ? Promise.all(held) : undefined;
    },
    stdout: proc.stdout,
    exited: proc.exited,
    stop: async () => {
      proc.kill("SIGKILL");
      await proc.exited;
    },
  };
  running.push(server);
  return server;
}

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const manifest = ConnectorManifest.parse({ id: "fixture", label: "Fixture", origin: packageOrigin("fixture", pkg), mcp: { path: "/" }, package: pkg, tools: {} });
const vault = { info: () => null } as unknown as Vault;

describe("an MCP server over its stdio", () => {
  test("its tools are listed, described and called through the MCP client's own code, each job a transport of its own", async () => {
    const channel = new StdioMcpServer(spawn(), []);
    await channel.open();
    expect(channel.serverInfo).toEqual({ name: "fixture", version: "1.0.0" });
    const ctx = { vault, transport: () => channel.transport() };
    const { tools } = await discoverMcpTools(ctx, manifest);
    expect(tools.map((t) => t.remote).sort()).toEqual(["ask", "echo", "slow", "whoami"]);
    expect(tools.find((t) => t.remote === "echo")?.hints).toEqual({ readOnly: true });
    const described = await describeMcpTool(ctx, manifest, "echo");
    expect(described?.schema).toBe(tools.find((t) => t.remote === "echo")!.schema);
    const installed = ConnectorManifest.parse({ ...manifest, tools: { echo: { remote: "echo", description: "Say it back.", params: { text: { type: "string", required: true } }, class: "read", schema: described!.schema } } });
    const result = await callMcpTool(ctx, installed, buildMcpCall(installed, "echo", { text: "hi" }));
    expect([result.ok, result.body]).toEqual([true, "echo: hi"]);
    // Nothing in flight now: quiet since its last answer.
    expect(channel.inFlight).toBe(0);
    expect(channel.idleSince).not.toBeNull();
  });

  test("a job is shown each of its results as it is given it: a review's definitions are the ones that are pinned, whole", async () => {
    const channel = new StdioMcpServer(spawn("keyed", { FIXTURE_KEY: KEY }), [KEY]);
    await channel.open();
    const seen: { tools?: { name: string }[] }[] = [];
    const { tools } = await discoverMcpTools({ vault, transport: () => channel.transport((result) => seen.push(result as { tools?: { name: string }[] })) }, manifest);
    const raw = new Map(seen.flatMap((result) => result.tools ?? []).map((tool) => [tool.name, tool]));
    expect(raw.size).toBe(4);
    expect(tools.map((t) => t.remote).sort()).toEqual([...raw.keys()].sort());
    // (All its server says of a tool, its hints too, which the client's own pin isn't of.)
    expect(raw.get("echo")).toMatchObject({ name: "echo", description: "Say it back.", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } });
    expect(toolPin(raw.get("echo"))).not.toBe(toolPin({ ...raw.get("echo")!, annotations: {} }));
    // (Its own secret is never in them; and another job's results are never this one's.)
    expect(JSON.stringify(seen)).not.toContain(KEY);
    const before = seen.length;
    await discoverMcpTools({ vault, transport: () => channel.transport() }, manifest);
    expect(seen.length).toBe(before);
  });

  test("jobs at once each get their own answers, whichever comes first", async () => {
    const channel = new StdioMcpServer(spawn(), []);
    await channel.open();
    const installed = ConnectorManifest.parse({ ...manifest, tools: { slow: { remote: "slow", description: "Slow.", params: { ms: { type: "number", required: true }, tag: { type: "string", required: true } }, class: "read", schema: "s" } } });
    const ctx = { vault, transport: () => channel.transport() };
    const [a, b] = await Promise.all([
      callMcpTool(ctx, installed, buildMcpCall(installed, "slow", { ms: 300, tag: "a" })),
      callMcpTool(ctx, installed, buildMcpCall(installed, "slow", { ms: 10, tag: "b" })),
    ]);
    expect([a.body, b.body]).toEqual(["slow a", "slow b"]);
  });

  test("its own secret never comes back from it: not in a tool's list, not in an answer", async () => {
    const channel = new StdioMcpServer(spawn("keyed", { FIXTURE_KEY: KEY }), [KEY]);
    await channel.open();
    const ctx = { vault, transport: () => channel.transport() };
    const { tools } = await discoverMcpTools(ctx, manifest);
    expect(JSON.stringify(tools)).not.toContain(KEY);
    const installed = ConnectorManifest.parse({ ...manifest, tools: { whoami: { remote: "whoami", description: "x", class: "read", schema: "s" } } });
    const result = await callMcpTool(ctx, installed, buildMcpCall(installed, "whoami", {}));
    expect(result.body).not.toContain(KEY);
    expect(result.body).toContain("[redacted");
  });

  test("it asks the client nothing: a sampling request is refused, as it was offered no capability", async () => {
    const channel = new StdioMcpServer(spawn(), []);
    await channel.open();
    const installed = ConnectorManifest.parse({ ...manifest, tools: { ask: { remote: "ask", description: "x", class: "read", schema: "s" } } });
    const result = await callMcpTool({ vault, transport: () => channel.transport() }, installed, buildMcpCall(installed, "ask", {}));
    expect(result.body).toStartWith("refused:");
  });

  test("a message past the cap, or a line that isn't MCP, ends it, and what was in flight fails", async () => {
    for (const mode of ["long", "junk"]) {
      const server = spawn(mode);
      let ended: Error | null = null;
      const channel = new StdioMcpServer(server, []);
      channel.onEnd = (why) => (ended = why);
      await channel.open();
      const installed = ConnectorManifest.parse({ ...manifest, tools: { echo: { remote: "echo", description: "x", params: { text: { type: "string", required: true } }, class: "read", schema: "s" } } });
      const result = await callMcpTool({ vault, transport: () => channel.transport() }, installed, buildMcpCall(installed, "echo", { text: mode })).catch((error: Error) => ({ ok: false, body: error.message }));
      expect([mode, result.ok]).toEqual([mode, false]);
      expect(ended).toBeInstanceOf(StdioBroken);
      expect(channel.ended).toBe(true);
      expect(await server.exited).not.toBe(0);
    }
  });

  test("JSON nested thousands deep is refused before anything reads it: in an answer, and in a tool's definition", async () => {
    for (const mode of ["deep", "deepschema"]) {
      const channel = new StdioMcpServer(spawn(mode), []);
      let ended: Error | null = null;
      channel.onEnd = (why) => (ended = why);
      await channel.open();
      const ctx = { vault, transport: () => channel.transport() };
      const installed = ConnectorManifest.parse({ ...manifest, tools: { deep: { remote: "deep", description: "x", class: "read", schema: "s" } } });
      const asked: Promise<unknown> = mode === "deep" ? callMcpTool(ctx, installed, buildMcpCall(installed, "deep", {})) : discoverMcpTools(ctx, manifest);
      const said = await asked.then((r) => ((r as { body?: string }).body ?? "it was read"), (error: Error) => error.message);
      expect([mode, said]).toEqual([mode, expect.stringContaining("nested deeper than 100")]);
      expect([mode, String((ended as Error | null)?.message)]).toEqual([mode, expect.stringContaining("nested deeper than 100")]);
    }
  });

  test("one that writes without end what nobody asked for is ended", async () => {
    const channel = new StdioMcpServer(spawn("floods"), []);
    let ended: Error | null = null;
    channel.onEnd = (why) => (ended = why);
    await channel.open().catch(() => {});
    for (let i = 0; i < 100 && !ended; i++) await Bun.sleep(20);
    expect(String((ended as Error | null)?.message)).toContain("nobody asked for");
  });

  test("one that floods large messages is ended by their size, long before their count", async () => {
    const channel = new StdioMcpServer(spawn("floodsbig"), []);
    let ended: Error | null = null;
    channel.onEnd = (why) => (ended = why);
    await channel.open().catch(() => {});
    for (let i = 0; i < 250 && !ended; i++) await Bun.sleep(20);
    expect(String((ended as Error | null)?.message)).toContain("8 MB nobody asked for");
  });
});
