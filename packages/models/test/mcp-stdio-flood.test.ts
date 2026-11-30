import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConnectorManifest, type ConnectorPackage, packageOrigin } from "@invincible/core";
import { Vault } from "@invincible/ledger";
import { redactValue } from "../src/bounded-redact.ts";
import { callMcpTool, discoverMcpTools, StdioBroken, StdioMcpServer, type StdioServer } from "../src/index.ts";

/*
 * A package's server against the node that reads it (mcp-stdio.ts): whatever it floods its stdout with, and whatever text it
 * answers with to be checked for keys, this node's own turns keep coming, its times still run out, and the server ends.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "flood-server.ts");
const running: StdioServer[] = [];
afterEach(async () => {
  for (const server of running.splice(0)) await server.stop();
});

function spawn(kind: string): StdioServer & { stopped: () => boolean } {
  const proc = Bun.spawn([process.execPath, FIXTURE, kind], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let stopped = false;
  const server = {
    write: (line: string) => {
      proc.stdin.write(line);
      proc.stdin.flush();
    },
    stdout: proc.stdout,
    exited: proc.exited,
    stopped: () => stopped,
    stop: async () => {
      stopped = true;
      proc.kill("SIGKILL");
      await proc.exited;
    },
  };
  running.push(server);
  return server;
}

/** A stream with more to read whenever it is asked: what it gives is ready already, so reading it alone is never a turn. */
function ready(line: string, most = Number.POSITIVE_INFINITY): StdioServer & { given: () => number; stopped: () => boolean } {
  const chunk = new Uint8Array(Buffer.from(line.repeat(Math.max(1, Math.floor((64 * 1024) / line.length)))));
  let given = 0;
  let stopped = false;
  let end: (code: number) => void = () => {};
  return {
    write: () => {},
    stdout: new ReadableStream<Uint8Array>({ pull: (c) => (stopped || given >= most ? c.close() : ((given += chunk.length), c.enqueue(chunk.slice()))) }),
    exited: new Promise((resolve) => (end = resolve)),
    given: () => given,
    stopped: () => stopped,
    stop: async () => ((stopped = true), end(137)),
  };
}

/** The turns this node got while `work` went on: the longest it went without one, and how many it had. */
async function turns<T>(work: Promise<T>): Promise<{ value: T; longest: number; count: number }> {
  let count = 0;
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    count++;
  }, 5);
  const value = await work;
  clearInterval(timer);
  return { value, longest: Math.max(longest, performance.now() - last), count };
}

const KINDS = ["newline", "carriage return", "spaces", "notification", "list changed", "progress", "ping", "request", "answer", "error", "answer to a number", "large", "batch", "junk", "no line's end"];

describe("a flood of its stdout", () => {
  for (const kind of KINDS) {
    test(`${kind}: it is ended, its process with it, and this node's turns keep coming`, async () => {
      for (const said of [kind, `answered:${kind}`]) {
        const server = spawn(said);
        let ended: Error | null = null;
        const channel = new StdioMcpServer(server, []);
        channel.onEnd = (why) => (ended = why);
        const { longest } = await turns(
          (async () => {
            await channel.open(20_000).catch(() => {});
            for (const end = Date.now() + 20_000; !ended && Date.now() < end; ) await Bun.sleep(5);
          })(),
        );
        expect([said, ended === null ? "ran on" : (ended as Error) instanceof StdioBroken]).toEqual([said, true]);
        expect([said, server.stopped()]).toEqual([said, true]);
        expect([said, longest < 2_000 ? "turns came" : `none for ${Math.round(longest)} ms`]).toEqual([said, "turns came"]);
      }
    }, 60_000);
  }

  test("every line counts, a blank one too: one is ended long before its flood is a load", async () => {
    for (const line of ["\n", "\r\n", "   \n", `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" })}\n`]) {
      const server = ready(line);
      const channel = new StdioMcpServer(server, []);
      let ended: Error | null = null;
      channel.onEnd = (why) => (ended = why);
      for (const end = Date.now() + 10_000; !ended && Date.now() < end; ) await Bun.sleep(1);
      expect([line, String(ended)]).toEqual([line, expect.stringContaining("nobody asked for")]);
      expect([line, server.given() <= 1024 * 1024 ? "at most 1 MB read" : `${server.given()} read`]).toEqual([line, "at most 1 MB read"]);
    }
  }, 30_000);

  test("its reading gives way: what is always there to be read never takes every turn", async () => {
    // (7 MB of frames under every bound, each some work to read, from a dozen servers at once: read to the end, with turns of
    // the event loop all through it, however fast this machine is. The turns are counted, never timed.)
    const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: Array.from({ length: 1_000 }, () => ({})) } })}\n`;
    const ends = Array.from({ length: 12 }, () => {
      const channel = new StdioMcpServer(ready(frame, 7 * 1024 * 1024), []);
      return new Promise<Error>((resolve) => (channel.onEnd = resolve));
    });
    let reading = true;
    let count = 0;
    const turn = () => void (reading && (count++, setImmediate(turn)));
    setImmediate(turn);
    const why = await Promise.all(ends);
    reading = false;
    for (const end of why) expect(String(end)).toMatch(/nobody asked for|closed its output/);
    // (84 MB read: a turn each 8 ms of it. One server's share of one each would be a dozen times fewer.)
    expect(count >= 20 ? "turns came" : `${count} turns`).toBe("turns came");
  }, 60_000);

  test("the time it has to answer runs out while it floods, and it is stopped", async () => {
    // (A blank line each millisecond: below every bound for as long as it has.)
    let stopped = false;
    const server: StdioServer = {
      write: () => {},
      stdout: new ReadableStream<Uint8Array>({
        pull: async (c) => {
          await Bun.sleep(1);
          if (stopped) c.close();
          else c.enqueue(new Uint8Array([10]));
        },
      }),
      exited: new Promise(() => {}),
      stop: async () => void (stopped = true),
    };
    const channel = new StdioMcpServer(server, []);
    const began = performance.now();
    await expect(channel.open(300)).rejects.toThrow(/didn't answer/);
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(stopped).toBe(true);
  });
});

// ---- text made to be slow to check for keys -----------------------------------------------------------------------------

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const manifest = ConnectorManifest.parse({ id: "fixture", label: "Fixture", origin: packageOrigin("fixture", pkg), mcp: { path: "/" }, package: pkg, tools: { t: { remote: "t", description: "x", class: "read", schema: "s" } } });
const vault = { info: () => null } as unknown as Vault;

/** A server that answers initialize, and each other request with `answer(method)`. */
function answering(answer: (method: string, params: Record<string, unknown>) => object): StdioServer {
  let push: (line: string) => void = () => {};
  const stdout = new ReadableStream<Uint8Array>({ start: (c) => void (push = (line) => c.enqueue(new Uint8Array(Buffer.from(`${line}\n`)))) });
  return {
    stdout,
    exited: new Promise(() => {}),
    stop: async () => {},
    write: (line) => {
      const asked = JSON.parse(line) as { id?: unknown; method: string; params?: Record<string, unknown> };
      if (asked.id === undefined) return;
      const result = asked.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } : answer(asked.method, asked.params ?? {});
      push(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result }));
    },
  };
}
/** Text that takes a key scan long, each in its own way, `n` characters of it. */
const SLOW: Record<string, (n: number) => string> = {
  "words and dashes": (n) => "a-".repeat(n / 2),
  "a name, and a name": (n) => "password_".repeat(n / 9),
  "a value of ends": (n) => `password=${"!".repeat(n)}a`,
  "an open quote": (n) => `password="${"x".repeat(n)}`,
  "a placeholder that isn't one": () => `password=your${"a".repeat(60)}`,
  "references, and references": (n) => "token=process.env.A(((( ".repeat(n / 24),
  "keys, and keys": (n) => `sk-${"a1B2".repeat(8)} `.repeat(n / 36),
};

describe("text made to be slow to check for keys", () => {
  const call = async (text: string | string[]) => {
    const channel = new StdioMcpServer(answering(() => ({ content: (Array.isArray(text) ? text : [text]).map((t) => ({ type: "text", text: t })) })), []);
    await channel.open(5_000);
    return await callMcpTool({ vault, clean: true, transport: () => channel.transport() }, manifest, { kind: "mcp", connector: "fixture", tool: "t", remote: "t", args: {}, class: "read", target: "t" } as Parameters<typeof callMcpTool>[2]);
  };
  for (const [name, text] of Object.entries(SLOW)) {
    test(`${name}: an answer of it holds this node for no more than a moment, and so does a list`, async () => {
      const called = await turns(call(text(460_000)));
      expect([name, called.value.body.length > 0, called.longest < 1_000 ? "turns came" : `none for ${Math.round(called.longest)} ms`]).toEqual([name, true, "turns came"]);
      const tool = (i: number) => ({ name: `t${i}`, description: text(8_000), inputSchema: { type: "object", properties: {} } });
      const channel = new StdioMcpServer(answering(() => ({ tools: Array.from({ length: 20 }, (_, i) => tool(i)) })), []);
      await channel.open(5_000);
      const listed = await turns(discoverMcpTools({ vault, transport: () => channel.transport() }, manifest).catch((error: Error) => error.message));
      expect([name, listed.longest < 1_000 ? "turns came" : `none for ${Math.round(listed.longest)} ms`]).toEqual([name, "turns came"]);
    }, 120_000);
  }

  test("a call's answer past what is checked is cut there, and says so; nothing unchecked is passed on", async () => {
    const key = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`;
    const long = await call(`${"plain words ".repeat(20_000)}${key}`);
    expect(long.body.length).toBeLessThanOrEqual(64 * 1024 + 200);
    expect(long.body).not.toContain(key);
    expect(long.truncated).toBe(true);
    // In parts, all together.
    const parts = await call(Array.from({ length: 12 }, (_, i) => `part ${i} ${"words ".repeat(5_000)}${key}`));
    expect(parts.body.length).toBeLessThanOrEqual(64 * 1024 + 4_000);
    expect(parts.body).not.toContain(key);
    expect(parts.truncated).toBe(true);
  });

  test("no more of a value is checked than is said: cut there, or refused whole; its kinds and names are as they are", async () => {
    const cut = await redactValue({ content: [{ type: "text", text: "a word ".repeat(30_000) }, { type: "text", text: "more ".repeat(100) }] }, [], { most: 64 * 1024, cut: true });
    expect(cut.checked).toBe(64 * 1024);
    expect(cut.value.content[0]!.text.length).toBeLessThan(64 * 1024 + 100);
    expect(cut.value.content.map((part) => part.type)).toEqual(["text", "text"]);
    expect(cut.value.content[1]!.text).toBe("(left out: the answer is too long)");
    await expect(redactValue({ text: "a word ".repeat(30_000) }, [], { most: 64 * 1024, cut: false })).rejects.toThrow("too long to check");
  });

  test("a key is found wherever it is in a long text, and what isn't one is as it came", async () => {
    const key = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`;
    const words = "plain words and a path/to/some-file_name.ts, ";
    for (const at of [0, 100, 1_500, 2_040, 2_048, 2_060, 5_000, 20_000]) {
      const text = `${words.repeat(400).slice(0, at)} ${key} ${words.repeat(200)}`;
      const { body } = await call(text);
      expect([at, body.includes(key), body.replace("[redacted GitHub token]", key)]).toEqual([at, false, text.trim()]);
    }
  });

  test("a list that comes to more than is checked is refused whole, by its answer and by all of them together", async () => {
    const tool = (i: number, n: number) => ({ name: `t${i}`, description: "words ".repeat(n), inputSchema: { type: "object", properties: {} } });
    const list = async (answer: (params: Record<string, unknown>) => object) => {
      const channel = new StdioMcpServer(answering((_m, params) => answer(params)), []);
      await channel.open(5_000);
      return await discoverMcpTools({ vault, transport: () => channel.transport() }, manifest).then((r) => r.tools.length, (error: Error) => error.message);
    };
    expect(await list(() => ({ tools: [tool(1, 60_000)] }))).toContain("too long to check");
    const page = (params: Record<string, unknown>) => ({ tools: Array.from({ length: 8 }, (_, i) => tool(Number(params.cursor ?? 0) * 8 + i, 4_000)), nextCursor: String(Number(params.cursor ?? 0) + 1) });
    expect(await list(page)).toContain("too long to check");
    expect(await list(() => ({ tools: Array.from({ length: 90 }, (_, i) => tool(i, 200)) }))).toBe(90);
  }, 60_000);
});
