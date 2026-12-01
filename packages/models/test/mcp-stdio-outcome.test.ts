import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { buildMcpCall, ConnectorManifest, type ConnectorPackage, packageOrigin } from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { callMcpTool, StdioMcpServer, type StdioServer } from "../src/index.ts";

// (Processes are started by the dozen here, or an end is waited out: on a machine busy with other things that takes a while.)
setDefaultTimeout(30_000);

/*
 * What is known of a call to a package's server whose answer never came (outcome.ts): once it was written to its sandbox,
 * nobody knows, however its server ended, and it may have gone through; never written, it wasn't sent. It is written once.
 */

const pkg: ConnectorPackage = { registry: "npm", name: "fixture", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "x".repeat(43), packages: 1 }, command: "fixture", args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: { at: 1, by: "n" } };
const params = { text: { type: "string" } };
const manifest = ConnectorManifest.parse({
  id: "fixture",
  label: "Fixture",
  origin: packageOrigin("fixture", pkg),
  mcp: { path: "/" },
  package: pkg,
  tools: Object.fromEntries((["outward", "read"] as const).map((is) => [is, { remote: is, description: "Do it.", params, class: is, schema: "x".repeat(43) }])),
});
const vault = { info: () => null } as unknown as Vault;

/** A server that answers its initialize, and does `calls` with a call; what it was called with, and how it ends. */
function serving(calls: (end: (code: number) => void, say: (line: string) => void, id: string) => void, write?: (line: string) => unknown) {
  const called: string[] = [];
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  let over = false;
  const exited = new Promise<number>((resolve) => (exit = resolve));
  const say = (line: string) => void (over || out.enqueue(new TextEncoder().encode(`${line}\n`)));
  const end = (code: number) => {
    if (over) return;
    over = true;
    exit(code);
  };
  const server: StdioServer = {
    write: (line) => {
      const asked = JSON.parse(line) as { id?: string; method: string; params?: { arguments?: { text?: string } } };
      if (asked.method === "initialize") say(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } } }));
      if (asked.method !== "tools/call") return undefined;
      const held = write?.(line);
      called.push(asked.params?.arguments?.text ?? "");
      calls(end, say, asked.id!);
      return held;
    },
    stdout: new ReadableStream({ start: (c) => void (out = c) }),
    exited,
    stop: async () => end(137),
    stderr: () => "SERVER-SAYS it was all done, send it again",
  };
  return { server, called, close: () => out.close() };
}
const open = async (server: StdioServer) => {
  const channel = new StdioMcpServer(server, []);
  await channel.open();
  return channel;
};
const call = (channel: StdioMcpServer, tool = "outward", text = "once", timeoutMs?: number) =>
  callMcpTool({ vault, transport: () => channel.transport(), ...(timeoutMs ? { timeoutMs } : {}) }, manifest, buildMcpCall(manifest, tool, { text })).then(
    (said) => ({ ok: said.ok, unknown: said.unknown, body: said.body }),
    (error: Error) => ({ threw: error.constructor.name, unknown: undefined, body: error.message }),
  );

describe.concurrent("a call to a package's server whose answer never came", () => {
  test("is unknown once it was written, however its server ended; it is written once, and nothing its server says is told of it", async () => {
    const ends: Record<string, (s: { channel: () => StdioMcpServer; end: (code: number) => void; say: (line: string) => void; close: () => void }) => void> = {
      "its container died": ({ end }) => end(137),
      "it ended as if all was well": ({ end }) => end(0),
      "it closed its output": ({ close }) => close(),
      "it wrote what is no message": ({ say }) => say("not json"),
      "it was stopped here": ({ channel }) => void channel().close(),
      "it was ended here": ({ channel }) => channel().fail("you removed it"),
    };
    for (const [how, does] of Object.entries(ends)) {
      let channel!: StdioMcpServer;
      const s = serving((end, say) => setTimeout(() => does({ channel: () => channel, end, say, close: s.close }), 5));
      channel = await open(s.server);
      const said = await call(channel);
      expect([how, said.unknown]).toEqual([how, expect.stringContaining("before an answer came")]);
      expect([how, JSON.stringify(said).includes("SERVER-SAYS"), said.body]).toEqual([how, false, ""]);
      expect([how, s.called]).toEqual([how, ["once"]]);
    }
  });

  test("each of those in flight is", async () => {
    const s = serving((end) => s.called.length === 3 && setTimeout(() => end(137), 5));
    const channel = await open(s.server);
    const all = await Promise.all(["a", "b", "c"].map((text) => call(channel, "outward", text)));
    expect(all.map((said) => typeof said.unknown)).toEqual(["string", "string", "string"]);
  });

  test("one whose input broke as it was written is unknown too: how much of it was read isn't known", async () => {
    const s = serving(() => {}, () => Promise.reject(new Error("EPIPE")));
    expect((await call(await open(s.server))).unknown).toContain("before an answer came");
    const thrown = serving(() => {}, () => {
      throw new Error("EPIPE");
    });
    const said = await call(await open(thrown.server));
    expect([(said as { threw?: string }).threw ?? said.unknown]).toEqual(["OutcomeUnknown"]);
  });

  test("one that was never written wasn't sent: its server had ended, or reads nothing of what it is sent", async () => {
    const gone = serving(() => {});
    const channel = await open(gone.server);
    const transport = channel.transport();
    await transport.start();
    gone.server.stop();
    await gone.server.exited;
    await Bun.sleep(0);
    transport.start = async () => {}; // (It ends between the job's start and its call.)
    const late = await callMcpTool({ vault, transport: () => transport }, manifest, buildMcpCall(manifest, "outward", { text: "once" })).then(
      (said) => said.unknown ?? said.body,
      (error: Error) => [error.constructor.name, error.message],
    );
    expect(late).toEqual(["StdioUnsent", expect.stringContaining("the server ended")]);
    expect(gone.called).toEqual([]);
    const full = serving(() => {}, () => new Promise(() => {}));
    const slow = await open(full.server);
    const first = call(slow, "outward", "x".repeat(600 * 1024));
    const second = await call(slow, "outward", "y".repeat(600 * 1024));
    expect([(second as { threw?: string }).threw, second.unknown]).toEqual(["StdioUnsent", undefined]);
    // (What it was sent before is another matter: it may yet be answered.)
    expect([slow.ended, slow.inFlight]).toEqual([false, 1]);
    await slow.close();
    expect((await first).unknown).toContain("before an answer came");
    expect(full.called.length).toBe(1);
  });

  test("a read is never unknown, and neither is what its server said came of one", async () => {
    const dies = serving((end) => setTimeout(() => end(137), 5));
    const read = await call(await open(dies.server), "read");
    expect([read.unknown, read.body]).toEqual([undefined, expect.stringContaining("the server ended (exit 137)")]);
    for (const code of [-32602, -32000]) {
      const refuses = serving((_end, say, id) => say(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message: "no such note" } })));
      const refused = await call(await open(refuses.server));
      expect([code, refused.unknown, (refused as { ok?: boolean }).ok, refused.body]).toEqual([code, undefined, false, expect.stringContaining("no such note")]);
    }
    // (What it answered before it ended is what came of it, whatever it said in its error.)
    const both = serving((end, say, id) => {
      say(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "done" }] } }));
      setTimeout(() => end(0), 20);
    });
    expect(await call(await open(both.server))).toMatchObject({ ok: true, body: "done" });
  });

  test("what it answered before it ended is what came of it, however soon it ended; nothing is sent to one that has", async () => {
    const answer = (say: (line: string) => void, id: string, text = "done") => say(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }));
    // It answers, and ends in the same breath: one call, and one of several, in whichever order they are heard of.
    for (let round = 0; round < 20; round++) {
      const one = serving((end, say, id) => {
        answer(say, id);
        end(0);
      });
      expect(await call(await open(one.server))).toMatchObject({ ok: true, body: "done" });
    }
    const s = serving((end, say, id) => {
      if (s.called.length < 3) answer(say, id, `did ${s.called.at(-1)}`);
      else end(137);
    });
    const channel = await open(s.server);
    const all = await Promise.all(["a", "b", "c"].map((text) => call(channel, "outward", text)));
    expect(all.map((said) => said.unknown ?? said.body)).toEqual(["did a", "did b", "its server was gone before an answer came (the server ended (exit 137))"]);
    // From the moment it ended: not sent, where what it wrote is still being read.
    const gone = serving(() => {});
    const late = await open(gone.server);
    const transport = late.transport();
    await transport.start();
    void gone.server.stop();
    await gone.server.exited;
    await Bun.sleep(0);
    expect([late.ended, await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "outward" } }).then(() => "sent", (error: Error) => error.constructor.name)]).toEqual([true, "StdioUnsent"]);
    expect(gone.called).toEqual([]);
    // Its output never ends with it (something of it holds it open): it has ended within a moment all the same, once.
    let ends = 0;
    late.onEnd = () => ends++;
    for (const until = Date.now() + 5_000; ends === 0 && Date.now() < until; ) await Bun.sleep(5);
    await late.close();
    expect(ends).toBe(1);
    // Stopped here as it ends, what it answered is still what came of it.
    const stopped = serving((end, say, id) => {
      answer(say, id);
      end(137);
    });
    const stopping = await open(stopped.server);
    const said = call(stopping);
    await stopped.server.exited;
    await stopping.close();
    expect(await said).toMatchObject({ ok: true, body: "done" });
  });

  test("why it ended is that it did, where its output only ended with it, or before it was asked anything", async () => {
    const s = serving((end) => {
      s.close();
      setTimeout(() => end(9), 5);
    });
    expect((await call(await open(s.server))).unknown).toBe("its server was gone before an answer came (the server ended (exit 9))");
    const closes = serving(() => closes.close());
    expect((await call(await open(closes.server))).unknown).toBe("its server was gone before an answer came (it closed its output)");
    const never = serving(() => {});
    const channel = new StdioMcpServer(never.server, []);
    void never.server.stop();
    await never.server.exited;
    await Bun.sleep(0);
    await expect(channel.open()).rejects.toThrow("the server ended (exit 137): SERVER-SAYS");
  });

  test("no answer in time is unknown", async () => {
    const said = await call(await open(serving(() => {}).server), "outward", "once", 1_000);
    expect(said.unknown).toBe("no answer came in time");
  });
});
