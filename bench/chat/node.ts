import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatFeelView, type ChatStreamEvent, nodeIdentity, type RouteName, routes } from "../../packages/core/src/index.ts";
import { foundFleet, LedgerStore } from "../../packages/ledger/src/index.ts";
import { SORT_GUIDE } from "../../packages/models/src/persona.ts";
import { type Daemon, startDaemon } from "../../packages/node/src/daemon.ts";
import { Home } from "../../packages/node/src/home.ts";
import { freePort } from "../../packages/node/test/ports.ts";
import { intBelow, pick, rng, subSeed } from "../lib.ts";

/*
 * A node to chat with, in the shape of the owner's own (counted there on 1 December 2026, never read: how many memories
 * of which length, agents, connectors, archived entries), every word of it drawn from a seed; with stand-in models of a
 * set speed on a server of this process's own. What is left of a turn's time, once the stand-ins' is taken off, is ours.
 */

/** How long the stand-ins take, in milliseconds: to a chat's first byte, between its chunks, to an embedding, to a quick model's first byte (a fold, or an answer it gives first). */
export const SPEED = { first: 150, chunk: 4, embed: 60, quick: 200, sort: 120 } as const;
export const CHUNKS = 40;

/** One request a stand-in was sent: when (performance.now()), and what. */
export interface Asked {
  what: "strong" | "quick" | "embed" | "sort";
  at: number;
  ended: number | null;
  body: any;
}

type Reply = { say: string } | { call: [name: string, input: object][] };

const WORDS = "the a of to in it is for on with that this was are be as at by from or an has not but what when which their will can more one all would there so about out up into than its over new other time work task agent build test node file page check run plan note change review code list date week report result data name line case point part group system number place hand right small large next early able".split(" ");

export class ChatNode {
  readonly asked: Asked[] = [];
  private script: Reply[] = [];
  /** What the quick model answers first with, one a turn (none: that it handed over). */
  private first: Reply[] = [];
  /** How long an embedding takes now. */
  embedMs: number = SPEED.embed;

  private constructor(
    readonly daemon: Daemon,
    private readonly home: Home,
    private readonly port: number,
    private readonly server: ReturnType<typeof Bun.serve>,
    private readonly root: string,
    /** Words of so many characters, the same each run. */
    readonly words: (chars: number) => string,
  ) {}

  static async start(seed: number): Promise<ChatNode> {
    const random = rng(subSeed(seed, "chat-words"));
    const words = (chars: number): string => {
      let text = "";
      while (text.length < chars) text += (text ? " " : "") + pick(random, WORDS);
      return text.slice(0, chars).trim();
    };
    const root = mkdtempSync(join(tmpdir(), "invincible-chat-bench-"));
    const home = new Home(join(root, "node"));
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "bench", nodeName: "bench" });
    store.close();
    const port = freePort();
    home.writeConfig({ v: 1, name: "bench", fleet, port, keystore, advertise: "127.0.0.1" });
    const caps = { os: "linux", arch: "x64", hostname: "bench", cores: 4, cpu: "bench", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
    const daemon = await startDaemon(home, { capabilities: caps as never, proxyPort: freePort(), log: () => {}, sandboxNetworks: false, backups: false });
    const held: { node: ChatNode | null } = { node: null };
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: (req) => held.node!.standIn(req) });
    const node = new ChatNode(daemon, home, port, server, root, words);
    held.node = node;
    const at = `http://127.0.0.1:${server.port}`;
    await node.call("setProvider", { id: "stand-in", kind: "openai", baseUrl: `${at}/v1` });
    // (The planner's own model hired to answer first: it answers everything itself, until quickFirst.)
    for (const [role, model] of [["planner", "strong"], ["swift", "quick"], ["embedder", "embed"], ["chat", "strong"]] as const) await node.call("setRoster", { role, models: [`stand-in/${model}`] });
    // The mind's shape: 34 memories (3 of the owner's, 15 its own, 16 untrusted), their sums and longest as counted.
    for (const n of [131, 100, 79]) daemon.store.remember(daemon.identity, words(n), { tags: [], prov: { trust: "owner" } });
    for (const n of [1483, 1400, 1300, 1200, 1100, 950, 850, 750, 650, 550, 450, 350, 250, 200, 117]) daemon.store.remember(daemon.identity, words(n), { tags: [], prov: { trust: "agent" } });
    for (const n of [5722, 4600, 4000, 3600, 3200, 2900, 2700, 2500, 2300, 2000, 1800, 1600, 1300, 1000, 700, 292]) daemon.store.remember(daemon.identity, words(n), { tags: [], prov: { trust: "untrusted" } });
    for (const name of ["ada", "bo", "cy", "di", "eli"]) await node.call("saveAgent", { id: name, name, role: "engineer", instructions: words(600) });
    // 11 connectors of some 8 KB each (89 KB in all).
    for (let i = 0; i < 11; i++) {
      const tools = Object.fromEntries(
        Array.from({ length: 14 }, (_, k) => [`tool_${k}`, { remote: `tool-${k}`, description: words(260), params: { id: { type: "string", description: words(60), required: true }, query: { type: "string", description: words(60) } }, class: k % 3 ? "read" : "outward", schema: "x".repeat(43) }]),
      );
      daemon.store.emit(daemon.identity, "connector.set", { id: `svc${i}`, manifest: { id: `svc${i}`, label: `Service ${i}`, origin: `https://svc${i}.example.test`, mcp: { path: "/mcp" }, tools } });
    }
    // 44 archived entries of some 2 KB each.
    for (let i = 0; i < 44; i++) await daemon.archive.store.ingest({ kind: "idea", source: "ideas", sourceId: `bench-${i}`, title: words(40), description: words(2100), trust: i % 3 ? "agent" : "owner", createdAt: 1_790_000_000_000 + i });
    await daemon.archive.tick({ force: true });
    return node;
  }

  /** The stand-ins: a chat's next reply of the script, at the set speed; a fold's few words; a vector a text. */
  private async standIn(req: Request): Promise<Response> {
    const body: any = await req.json().catch(() => ({}));
    const path = new URL(req.url).pathname;
    if (path.endsWith("/embeddings")) {
      const asked: Asked = { what: "embed", at: performance.now(), ended: null, body };
      this.asked.push(asked);
      await Bun.sleep(this.embedMs);
      const inputs: string[] = Array.isArray(body.input) ? body.input : [body.input];
      const r = rng(subSeed(1, inputs.join("\u0000")));
      asked.ended = performance.now();
      return Response.json({ data: inputs.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, () => intBelow(r, 2000) / 1000 - 1) })) });
    }
    // (What a message asks for, sorted beside a quick model's answer: a question.)
    if (body.messages?.[0]?.content === SORT_GUIDE) {
      const asked: Asked = { what: "sort", at: performance.now(), ended: null, body };
      this.asked.push(asked);
      await Bun.sleep(SPEED.sort);
      asked.ended = performance.now();
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ASK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (!path.endsWith("/chat/completions")) return Response.json({ data: [{ id: "strong" }, { id: "quick" }, { id: "embed" }] });
    const what = body.model === "quick" ? "quick" : "strong";
    const asked: Asked = { what, at: performance.now(), ended: null, body };
    this.asked.push(asked);
    const answersFirst = what === "quick" && (body.tools ?? []).some((t: any) => t.function.name === "hand_over");
    const reply: Reply = answersFirst ? (this.first.shift() ?? { call: [["hand_over", {}]] }) : what === "quick" ? { say: "What was said before, in short." } : (this.script.shift() ?? { say: "Nothing more." });
    const encoder = new TextEncoder();
    const frame = (c: object): Uint8Array => encoder.encode(`data: ${JSON.stringify(c)}\n\n`);
    // (Its tokens are its characters by the rate the real prompt was counted at: PER_TOKEN.)
    const usage = { choices: [], usage: { prompt_tokens: Math.round(promptText(body).length / PER_TOKEN), completion_tokens: CHUNKS } };
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await Bun.sleep(what === "quick" ? SPEED.quick : SPEED.first);
        if ("call" in reply) {
          controller.enqueue(frame({ choices: [{ delta: { tool_calls: reply.call.map(([name, input], index) => ({ index, id: `c${index}${name}`, function: { name, arguments: JSON.stringify(input) } })) }, finish_reason: "tool_calls" }] }));
        } else {
          const size = Math.max(1, Math.ceil(reply.say.length / CHUNKS));
          for (let i = 0; i < reply.say.length; i += size) {
            if (i) await Bun.sleep(SPEED.chunk);
            controller.enqueue(frame({ choices: [{ delta: { content: reply.say.slice(i, i + size) } }] }));
          }
          controller.enqueue(frame({ choices: [{ delta: {}, finish_reason: "stop" }] }));
        }
        controller.enqueue(frame(usage));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        asked.ended = performance.now();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }

  async call(name: RouteName, input?: unknown): Promise<string> {
    const route = routes[name];
    const response = await fetch(`http://127.0.0.1:${this.port}${route.path}`, {
      method: route.method,
      headers: { authorization: `Bearer ${this.home.adminToken()}`, "content-type": "application/json" },
      ...(route.method === "POST" ? { body: JSON.stringify(input ?? {}) } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${name}: ${response.status} ${text.slice(0, 200)}`);
    return text;
  }

  /** A quick model answers first from here on, as a node's does until the owner says otherwise. */
  async quickFirst(): Promise<void> {
    await this.call("setRoster", { role: "chat", models: ["stand-in/quick"] });
  }

  /** Asks it, the stand-in answering by `replies` (the quick model first, by `first`); what it was sent, and what came back as it came. */
  async ask(text: string, replies: Reply[], conversation?: string, first: Reply[] = []): Promise<{ asked: Asked[]; events: ChatStreamEvent[]; wire: string; conversation: string; feel: ChatFeelView["turns"][number] }> {
    this.asked.length = 0;
    this.script = [...replies];
    this.first = [...first];
    const wire = await this.call("chat", { messages: [{ role: "user", content: text }], ...(conversation ? { conversation } : { save: true }) });
    const events = wire.split("\n").flatMap((line): ChatStreamEvent[] => (line.startsWith("data: ") ? [JSON.parse(line.slice(6)) as ChatStreamEvent] : []));
    const failed = events.find((e) => e.type === "error");
    if (failed?.type === "error") throw new Error(`the chat failed: ${failed.error}`);
    const id = events.find((e) => e.type === "conversation");
    const { turns } = JSON.parse(await this.call("chatFeel", { limit: 1 })) as ChatFeelView;
    return { asked: [...this.asked], events, wire, conversation: conversation ?? (id?.type === "conversation" ? id.id : ""), feel: turns[0]! };
  }

  async stop(): Promise<void> {
    await this.daemon.stop();
    this.server.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** Characters a token, as DeepSeek counted the real prompt this node's was (64,000 characters, 17,393 tokens, 1 December 2026). */
export const PER_TOKEN = 3.68;

/**
 * A request as one text, in the order DeepSeek reads it: its system message, its tools, then the rest. (Measured, 1
 * December 2026: a call whose system message differed at its end from one just made was served 2,304 of its 17,771
 * tokens from the cache, the persona and the guides alone: the 13,852 of its tools, which were the same, come after it.)
 */
export function promptText(body: any): string {
  const [system, ...rest] = body.messages ?? [];
  return [JSON.stringify(system ?? null), JSON.stringify(body.tools ?? []), ...rest.map((m: any) => JSON.stringify(m))].join("\n");
}

/** How much of `earlier` `later` begins with, in characters: what a provider's cache of the one can serve the other. */
export function samePrefix(earlier: string, later: string): number {
  let n = 0;
  while (n < earlier.length && earlier.charCodeAt(n) === later.charCodeAt(n)) n++;
  return n;
}
