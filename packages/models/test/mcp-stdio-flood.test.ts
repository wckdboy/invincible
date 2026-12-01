import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConnectorManifest, type ConnectorPackage, packageOrigin } from "@invincible/core";
import { Vault } from "@invincible/ledger";
import { redactValue } from "../src/bounded-redact.ts";
import { callMcpTool, discoverMcpTools, redactShort, StdioBroken, StdioMcpServer, type StdioServer } from "../src/index.ts";

/*
 * A package's server against the node that reads it (mcp-stdio.ts): whatever it floods its stdout with, and whatever text it
 * answers with to be checked for keys, this node's own turns keep coming, its times still run out, and the server ends.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "flood-server.ts");
const running: StdioServer[] = [];
/** What is left to nobody, in all of this file: a failure nothing waits for is the node's. */
const unhandled: string[] = [];
const nobodys = (reason: unknown) => void unhandled.push(String((reason as Error)?.stack ?? reason));
beforeAll(() => void process.on("unhandledRejection", nobodys).on("uncaughtException", nobodys));
afterAll(() => void process.off("unhandledRejection", nobodys).off("uncaughtException", nobodys));
afterEach(async () => {
  for (const server of running.splice(0)) await server.stop();
});

function spawn(kind: string): StdioServer & { stopped: () => boolean } {
  const proc = Bun.spawn([process.execPath, FIXTURE, kind], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  let stopped = false;
  const server = {
    // (As the node's own host writes: what isn't read yet is waited for, and one that never is says so.)
    write: (line: string) => {
      const held = [proc.stdin.write(line), proc.stdin.flush()].filter((one) => (one as unknown) instanceof Promise);
      return held.length ? Promise.all(held) : undefined;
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

  test("a dozen that flood hold up neither the loop nor an honest one's call: each has its share, and a turn of the loop comes between", async () => {
    // (Frames of 400 KB, each some work to read. What is read of the floods by the time the honest one's call is answered is
    // counted, never timed: with a share each, it is a few of them; without, they are read to their ends first.)
    const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: Array.from({ length: 100_000 }, () => ({})) } })}\n`;
    const floods = Array.from({ length: 12 }, () => ready(frame));
    const honest = new StdioMcpServer(answering(() => ({ content: [{ type: "text", text: "here" }] })), []);
    await honest.open(20_000);
    const ends = floods.map((server) => new Promise<Error>((resolve) => (new StdioMcpServer(server, []).onEnd = resolve)));
    let count = 0;
    let reading = true;
    const loop = () => void (reading && (count++, setImmediate(loop)));
    setImmediate(loop);
    await Bun.sleep(0);
    const result = await callMcpTool({ vault, transport: () => honest.transport() }, manifest, CALL);
    const read = floods.reduce((sum, server) => sum + server.given(), 0);
    expect(result.body).toBe("here");
    await Promise.all(ends);
    reading = false;
    const all = floods.reduce((sum, server) => sum + server.given(), 0);
    expect(read < all / 2 ? "answered among them" : `answered when ${Math.round((100 * read) / all)} % of them was read`).toBe("answered among them");
    // (A turn of the loop after each share of each: were they all let on at once, a turn for a dozen frames.)
    expect(count >= 45 ? "turns came" : `${count} turns`).toBe("turns came");
  }, 120_000);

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

describe("what it makes this node write to it", () => {
  /** A server that reads nothing it is sent (each write is held), says `said` at once, and then each of `next` when its turn comes. */
  function deaf(said: (push: (line: string) => void) => void | Promise<void>, o: { reads?: boolean } = {}) {
    let written = 0;
    const lines: string[] = [];
    let stopped = false;
    let end: (code: number) => void = () => {};
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const push = (line: string) => void (stopped || controller.enqueue(new Uint8Array(Buffer.from(`${line}\n`))));
    const server: StdioServer = {
      write: (line) => {
        written += line.length;
        lines.push(line);
        const asked = JSON.parse(line) as { id?: unknown; method?: string };
        if (asked.method === "initialize") return push(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } }));
        if (asked.method === "notifications/initialized") return void said(push);
        return o.reads ? undefined : new Promise(() => {});
      },
      stdout: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }),
      exited: new Promise((resolve) => (end = resolve)),
      stop: async () => ((stopped = true), end(137)),
    };
    return { server, written: () => written, lines, stopped: () => stopped };
  }
  const ended = async (channel: StdioMcpServer): Promise<string> => {
    let why: Error | null = null;
    channel.onEnd = (error) => (why = error);
    for (const until = Date.now() + 20_000; !why && Date.now() < until; ) await Bun.sleep(2);
    return String(why);
  };
  const ping = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });
  const ask = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method: "roots/list" });
  /** One that reads what it is sent when `reading` says, and answers it then. */
  function slow(reading: () => Promise<void>) {
    const said = { called: 0, answered: [] as string[] };
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let end: (code: number) => void = () => {};
    const push = (line: string) => controller.enqueue(new Uint8Array(Buffer.from(`${line}\n`)));
    const server: StdioServer = {
      write: (line) => {
        const asked = JSON.parse(line) as { id?: unknown; method?: string };
        if (asked.method === "initialize") return push(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } } }));
        if (asked.method === "notifications/initialized") return undefined;
        return reading().then(() => {
          if (asked.method !== "tools/call") return void said.answered.push(line);
          said.called++;
          push(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: { content: [{ type: "text", text: "ok" }] } }));
        });
      },
      stdout: new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) }),
      exited: new Promise((resolve) => (end = resolve)),
      stop: async () => end(137),
    };
    return Object.assign(said, { server, push });
  }

  test("a request of its own by an id over 256 characters, or by what is no id, ends it: no more of it is said back", async () => {
    for (const id of ["x".repeat(257), "x".repeat(400_000), null, true, [1], { a: 1 }, 1.5, 1e300]) {
      for (const line of [ping(id), JSON.stringify({ jsonrpc: "2.0", id, result: {} })]) {
        const s = deaf((push) => push(line), { reads: true });
        const channel = new StdioMcpServer(s.server, []);
        const end = ended(channel);
        await channel.open(5_000);
        expect([JSON.stringify(id)?.slice(0, 20), (await end).slice(0, 80)]).toEqual([JSON.stringify(id)?.slice(0, 20), expect.stringMatching(/isn't an MCP message|an id of over 256/)]);
        expect(s.written()).toBeLessThan(1_000);
      }
    }
    // (As long as any real one is.)
    const s = deaf((push) => (push(ping("y".repeat(256))), push(ping(7))), { reads: true });
    const channel = new StdioMcpServer(s.server, []);
    await channel.open(5_000);
    await channel.settled();
    for (const until = Date.now() + 5_000; s.lines.length < 4 && Date.now() < until; ) await Bun.sleep(2);
    expect(s.lines.slice(2).map((line) => JSON.parse(line).id)).toEqual(["y".repeat(256), 7]);
    await channel.close();
  });

  test("one that reads nothing of what it is answered is ended, with a little unread", async () => {
    const asks = deaf(async (push) => {
      for (let i = 0; i < 500; i++) push(ask(`${i}`.padEnd(256, "x")));
    });
    const channel = new StdioMcpServer(asks.server, []);
    const end = ended(channel);
    await channel.open(5_000);
    expect(await end).toContain("reads nothing");
    expect(asks.written()).toBeLessThan(200_000);
  }, 30_000);

  test("N3: a job whose request doesn't fit beside what it hasn't read yet isn't sent, and it is nobody else's trouble: those in flight, and what it asks itself, are answered as it reads", async () => {
    // (It reads nothing for a while, then all of it, as a slow one does; it asks for something of its own meanwhile.)
    let read!: () => void;
    let reading = new Promise<void>((resolve) => (read = resolve));
    const s = slow(() => reading);
    const channel = new StdioMcpServer(s.server, []);
    await channel.open(5_000);
    const call = (text: string) => callMcpTool({ vault, redact: (said) => channel.redact(said), transport: () => channel.transport() }, manifest, { ...CALL, args: { text } }).then((r) => r.body, (e: Error) => `${e.constructor.name}: ${e.message}`);
    const big = "a ".repeat(100_000);
    const first = Array.from({ length: 5 }, () => call(big));
    await Bun.sleep(20);
    const past = await Promise.all([call(big), call(big)]);
    for (const said of past) expect(said).toMatch(/^StdioUnsent: it hasn't read what it was sent before/);
    // (A small one still fits.)
    const small = call("b");
    for (let i = 0; i < 100; i++) s.push(ask(i));
    s.push(ping("p"));
    await Bun.sleep(20);
    expect([channel.ended, channel.inFlight]).toEqual([false, 6]);
    read();
    reading = Promise.resolve();
    expect((await Promise.all([...first, small])).join(" ")).toBe("ok ok ok ok ok ok");
    for (const until = Date.now() + 5_000; s.answered.length < 101 && Date.now() < until; ) await Bun.sleep(5);
    expect(s.answered.length).toBe(101);
    // And once it has read it all, the next is sent.
    expect(await call(big)).toBe("ok");
    expect(s.called).toBe(7);
    await channel.close();
  }, 30_000);

  test("what answers a job is what read its request: an answer made up by its number is one nobody asked for", async () => {
    let told = 0;
    const s = deaf(async (push) => {
      for (let i = 0; i < 40; i++) {
        for (const id of [`j${i}`, `j${i + 1}`, `${i}`, i]) push(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }));
        for (let n = 0; n < 30; n++) push(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "x".repeat(16_000) } })), (told += 16_000);
        await Bun.sleep(0);
      }
    }, { reads: true });
    const channel = new StdioMcpServer(s.server, []);
    const end = ended(channel);
    await channel.open(5_000);
    const jobs = Array.from({ length: 8 }, () => discoverMcpTools({ vault, transport: () => channel.transport() }, manifest).then(() => "listed", (e: Error) => e.message));
    expect(await end).toContain("8 MB nobody asked for");
    expect((await Promise.all(jobs)).filter((said) => said === "listed")).toEqual([]);
    // Its ids are no two alike, and none tells the next.
    const ids = s.lines.map((line) => JSON.parse(line).id).filter((id) => id !== undefined);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(String(id)).toMatch(/[A-Za-z0-9_-]{16,}/);
  }, 30_000);

  test("its own requests are answered so many times between two answers of its, and no more", async () => {
    const s = deaf(async (push) => {
      for (let i = 0; i < 1_500; i++) push(ask(i));
    }, { reads: true });
    const channel = new StdioMcpServer(s.server, []);
    await channel.open(5_000);
    for (const until = Date.now() + 10_000; s.lines.length < 502 && Date.now() < until; ) await Bun.sleep(5);
    await Bun.sleep(50);
    expect([channel.ended, s.lines.length - 2]).toEqual([false, 500]);
    await channel.close();
    // After an answer of its, as many again.
    let more: (line: string) => void = () => {};
    const answers = deaf((push) => {
      more = push;
      for (let i = 0; i < 500; i++) push(ask(i));
    }, { reads: true });
    const other = new StdioMcpServer(answers.server, []);
    await other.open(5_000);
    for (const until = Date.now() + 10_000; answers.lines.length < 502 && Date.now() < until; ) await Bun.sleep(5);
    const job = discoverMcpTools({ vault, transport: () => other.transport() }, manifest);
    for (const until = Date.now() + 5_000; answers.lines.length < 503 && Date.now() < until; ) await Bun.sleep(5);
    more(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(answers.lines.at(-1)!).id, result: { tools: [] } }));
    await job;
    more(ask("again"));
    for (const until = Date.now() + 5_000; answers.lines.length < 504 && Date.now() < until; ) await Bun.sleep(5);
    expect(JSON.parse(answers.lines.at(-1)!)).toMatchObject({ id: "again", error: { code: -32601 } });
    await other.close();
  }, 30_000);

  test("N6: its pings have a rate of their own, never a count: one every few seconds is answered for as long as it runs, and is nothing nobody asked for", async () => {
    let now = Date.UTC(2026, 11, 1, 9);
    let push!: (line: string) => void;
    const s = deaf((to) => void (push = to), { reads: true });
    const channel = new StdioMcpServer(s.server, [], () => now);
    await channel.open(5_000);
    const answers = () => s.lines.slice(2).map((line) => JSON.parse(line) as { id: unknown; result?: unknown });
    const pongs = () => answers().filter((a) => a.result).length;
    /** Once all it wrote until now is read: what it asks last is refused last. */
    let marks = 0;
    const read = async () => {
      const mark = `mark${marks++}`;
      push(ask(mark));
      for (const until = Date.now() + 10_000; answers().at(-1)?.id !== mark && Date.now() < until; ) await Bun.sleep(1);
      return pongs();
    };
    // Six hours of one every three seconds, with no call between them (it runs no longer than that).
    const all = (6 * 60 * 60) / 3;
    for (let i = 1; i <= all; i++) {
      now += 3_000;
      push(ping(i));
      if (i % 20 === 0) for (const until = Date.now() + 10_000; s.lines.length < i + 2 && Date.now() < until; ) await Bun.sleep(1);
    }
    expect([channel.ended, await read()]).toEqual([false, all]);
    // At once, so many and no more; and as many again as time has passed for.
    now += 60_000;
    for (let i = 0; i < 1_000; i++) push(ping(`f${i}`));
    expect((await read()) - all).toBe(60);
    now += 5_000;
    for (let i = 0; i < 500; i++) push(ping(`g${i}`));
    expect((await read()) - all).toBe(70);
    // (A clock set back gives none, and takes none for good.)
    now -= 60 * 60_000;
    push(ping("back"));
    expect((await read()) - all).toBe(70);
    now += 5_000;
    push(ping("on"));
    expect((await read()) - all).toBe(71);
    // A flood of them is one all the same.
    const end = ended(channel);
    for (let i = 0; i < 2_100; i++) push(ping(`h${i}`));
    expect(await end).toContain("nobody asked for");
  }, 30_000);

  test("a write that fails ends it, and is nobody's unhandled failure", async () => {
    const unhandled: unknown[] = [];
    const caught = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", caught);
    const s = deaf((push) => push(ping(1)));
    const write = s.server.write;
    s.server.write = (line) => (line.includes('"result":{}') ? Promise.reject(new Error("EPIPE: broken pipe, write")) : write(line));
    const channel = new StdioMcpServer(s.server, []);
    const end = ended(channel);
    await channel.open(5_000);
    expect(await end).toContain("closed its input");
    await Bun.sleep(20);
    process.off("unhandledRejection", caught);
    expect(unhandled).toEqual([]);
  });

  test("a list's pages are bounded by their size, whatever they are made of", async () => {
    // (Numbers are no text to check: what they come to counts as it was written.)
    let pages = 0;
    const channel = new StdioMcpServer(
      answering(() => ({ tools: [{ name: `t${pages++}`, inputSchema: { type: "object", default: Array.from({ length: 200_000 }, () => 1) } }], nextCursor: `${pages}` })),
      [],
    );
    await channel.open(5_000);
    const said = await discoverMcpTools({ vault, transport: () => channel.transport() }, manifest).then(() => "listed", (e: Error) => e.message);
    expect(said).toContain("too long");
    expect(pages).toBeLessThanOrEqual(6);
  });
});

// ---- text made to be slow to check for keys -----------------------------------------------------------------------------

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const manifest = ConnectorManifest.parse({ id: "fixture", label: "Fixture", origin: packageOrigin("fixture", pkg), mcp: { path: "/" }, package: pkg, tools: { t: { remote: "t", description: "x", class: "read", schema: "s" } } });
const vault = { info: () => null } as unknown as Vault;

/** One that answers every request but initialize with this error. */
const failing = (message: string): StdioServer => answering(() => ({}), message);
/** A server that answers initialize, and each other request with `answer(method)`. */
function answering(answer: (method: string, params: Record<string, unknown>) => object, error?: string, after?: (method: string) => string): StdioServer {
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
      push(JSON.stringify(error !== undefined && asked.method !== "initialize" ? { jsonrpc: "2.0", id: asked.id, error: { code: -32000, message: error } } : { jsonrpc: "2.0", id: asked.id, result }) + (after?.(asked.method) ?? ""));
    },
  };
}
const CALL = { kind: "mcp", connector: "fixture", tool: "t", remote: "t", args: {}, class: "read", target: "t" } as Parameters<typeof callMcpTool>[2];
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
  const answered = async (result: object, secrets: string[] = []) => {
    const channel = new StdioMcpServer(answering(() => result), secrets);
    await channel.open(5_000);
    return await callMcpTool({ vault, redact: (text) => channel.redact(text), transport: () => channel.transport() }, manifest, CALL);
  };
  const call = (text: string | string[]) => answered({ content: (Array.isArray(text) ? text : [text]).map((t) => ({ type: "text", text: t })) });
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

  test("what it wrote in one breath with an answer is known of once it has settled, however long that took to read", async () => {
    const tools = Array.from({ length: 20 }, (_, i) => ({ name: `t${i}`, description: SLOW["keys, and keys"]!(8_000), inputSchema: { type: "object", properties: {} } }));
    const more = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "words ".repeat(60_000) } })}\n`.repeat(6);
    const channel = new StdioMcpServer(answering(() => ({ tools }), undefined, (method) => (method === "tools/list" ? `\n${more}${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}` : "")), []);
    let changed = 0;
    channel.onToolsChanged = () => void changed++;
    await channel.open(5_000);
    await discoverMcpTools({ vault, transport: () => channel.transport() }, manifest).catch(() => {});
    await channel.settled();
    expect(changed).toBe(1);
  });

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

  test("a picture, a sound or a file in an answer is said by its size, whatever it is, and the answer's words are all there", async () => {
    const data = Buffer.alloc(67_500, 7).toString("base64");
    const words = "The page, as it is now. ".repeat(100).trim();
    expect((await answered({ content: [{ type: "image", mimeType: "image/png", data }, { type: "text", text: words }] })).body).toBe(`[image image/png, 67500 bytes]\n${words}`);
    // (As large as a line of it may be, and several of them.)
    const large = Buffer.alloc(120_000, 7).toString("base64");
    const several = await answered({ content: [{ type: "image", mimeType: "image/png", data: large }, { type: "audio", mimeType: "audio/wav", data: large }, { type: "resource", resource: { uri: "file:///x.bin", mimeType: "application/octet-stream", blob: data } }, { type: "text", text: words }] });
    expect([several.ok, several.body]).toEqual([true, `[image image/png, 120000 bytes]\n[audio audio/wav, 120000 bytes]\n[resource file:///x.bin]\n${words}`]);
    // What it says besides its content never takes its content's place.
    const structured = await answered({ structuredContent: { rows: "row ".repeat(40_000) }, _meta: { note: "n ".repeat(20_000) }, content: [{ type: "text", text: words }] });
    expect([structured.ok, structured.body]).toEqual([true, words]);
  });

  test("what is a key only where its parts are read together is one: an answer's parts, and what it says as JSON", async () => {
    for (const result of [
      { content: [], structuredContent: { password: "hunter2hunter2" } },
      { content: [], structuredContent: { settings: [{ DB_PASSWORD: "hunter2hunter2" }] } },
      { content: [{ type: "text", text: "DB_PASSWORD:" }, { type: "text", text: "hunter2hunter2" }] },
      { content: [{ type: "text", text: "password=" }, { type: "text", text: "hunter2hunter2" }] },
      { content: [{ type: "text", text: `${"words ".repeat(2_000)}api_key:` }, { type: "text", text: "hunter2hunter2" }] },
      { content: [{ type: "resource", resource: { uri: "file:///x", text: "token:" } }, { type: "text", text: "hunter2hunter2" }] },
    ]) {
      const { body } = await answered(result);
      expect([JSON.stringify(result).slice(0, 60), body.includes("hunter2"), body.includes("[redacted")]).toEqual([JSON.stringify(result).slice(0, 60), false, true]);
    }
    // And no more than that: JSON around it is as it was.
    expect((await answered({ content: [], structuredContent: { password: "hunter2hunter2", more: "words after it", n: 1 } })).body).toContain('"more":"words after it","n":1}');
    const { body } = await answered({ content: [{ type: "text", text: `{"a":"${"x ".repeat(1_010)}","password":"hunter2hunter2","after":"${"y".repeat(400)}","last":"here"}` }] });
    expect([body.includes("hunter2"), body.includes('"last":"here"')]).toEqual([false, true]);
  });

  test("its own secret is never said in part where an answer is cut", async () => {
    const secret = ["fixture", "q7Zt".repeat(3)].join("_");
    const said = (text: string) => Array.from({ length: secret.length - 5 }, (_, i) => secret.slice(0, i + 6)).filter((part) => text.includes(part));
    for (let off = -30; off <= 30; off += 3) {
      for (const before of ["plain words ", "nospaces"]) {
        const lead = before.repeat(10_000).slice(0, 64 * 1024 + off);
        const { body } = await answered({ content: [{ type: "text", text: `${lead}${secret} and ${"more words ".repeat(3_000)}` }] }, [secret]);
        expect([off, before, said(body)]).toEqual([off, before, []]);
      }
      const lead = "plain words ".repeat(400).slice(0, 2_048 + off);
      const error = await new Promise<string>((resolve) => {
        void (async () => {
          const channel = new StdioMcpServer(failing(`${lead}${secret} and ${"more words ".repeat(300)}`), [secret]);
          await channel.open(5_000);
          resolve((await callMcpTool({ vault, redact: (text) => channel.redact(text), transport: () => channel.transport() }, manifest, CALL)).body);
        })();
      });
      expect([off, error.length > 100, said(error)]).toEqual([off, true, []]);
      expect([off, said(redactShort(`${lead}${secret} and more`, [secret]))]).toEqual([off, []]);
    }
    // Nor of one where what is redacted of it makes it so short that it isn't cut where it ends.
    const many = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"} `.repeat(3_000);
    for (let off = 0; off < 41; off += 4) {
      const { body } = await answered({ content: [{ type: "text", text: `${"a ".repeat(21).slice(0, off)}${many}` }] });
      expect([off, body.includes("ghp_"), body.includes("[redacted GitHub token]")]).toEqual([off, false, true]);
    }
    // Nor one that only looks like a key.
    const key = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`;
    for (let off = -40; off <= 0; off += 5) {
      const { body } = await answered({ content: [{ type: "text", text: `${"plain words ".repeat(10_000).slice(0, 64 * 1024 + off)}${key} and ${"more ".repeat(3_000)}` }] });
      expect([off, body.includes("ghp_")]).toEqual([off, false]);
    }
  }, 60_000);

  test("one of its secrets that another begins with is replaced whole, whichever is given first", async () => {
    const [short, longer] = [["fixture", "q7Zt".repeat(2)].join("_"), ["fixture", "q7Zt".repeat(2), "tail-of-it"].join("_")];
    for (const secrets of [[short, longer], [longer, short]]) {
      const { body } = await answered({ content: [{ type: "text", text: `a ${longer} b ${short} c ${Buffer.from(longer).toString("base64")} d ${Buffer.from(short).toString("base64")}` }] }, secrets);
      expect([secrets[0] === short, body]).toEqual([secrets[0] === short, "a [redacted] b [redacted] c [redacted] d [redacted]"]);
      expect(redactShort(`a ${longer} b`, secrets)).toBe("a [redacted] b");
    }
  });

  test("one of its secrets is replaced however it is spelled: with what hides between its characters, in an answer, in a name in it, and in an error", async () => {
    const secret = ["fixture", "q7Zt".repeat(2)].join("_");
    for (const hidden of ["\u200b", "\u{e0041}", "\u00ad", "\u0007", "\r"]) {
      const spelled = [...secret].join(hidden);
      const { body } = await answered({ content: [{ type: "text", text: `a ${spelled} b` }] }, [secret]);
      expect([hidden, body]).toEqual([hidden, "a [redacted] b"]);
      expect([hidden, redactShort(`a ${spelled} b`, [secret])]).toEqual([hidden, "a [redacted] b"]);
      const { value } = await redactValue({ [`x ${spelled}`]: spelled }, [secret], { most: 64 * 1024, cut: true });
      expect([hidden, value]).toEqual([hidden, { "x [redacted]": "[redacted]" }]);
    }
  });

  test("a key of several words that goes on over a cut is found whole, where an answer is cut and an error is", async () => {
    const phrase = ["plain", "horse", "fixture", "staple"].join(" ");
    const before = `db_password="`;
    for (let off = -(before.length + phrase.length); off <= 0; off += 4) {
      const tail = `${before}${phrase}" and ${"more words ".repeat(3_000)}`;
      const { body } = await answered({ content: [{ type: "text", text: `${"plain words ".repeat(10_000).slice(0, 64 * 1024 + off)}${tail}` }] });
      const short = redactShort(`${"plain words ".repeat(400).slice(0, 2_048 + off)}${tail}`);
      expect([off, ...["horse", "fixture", "staple"].filter((word) => body.includes(word) || short.includes(word))]).toEqual([off]);
    }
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

test("in all of that, nothing was left to nobody", async () => {
  await Bun.sleep(100);
  expect(unhandled).toEqual([]);
});
