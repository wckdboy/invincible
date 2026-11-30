import { isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse, type JSONRPCMessage, LATEST_PROTOCOL_VERSION, parseJSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import { nestsWithin, OUTSIDE_JSON_DEPTH, randomId } from "@invincible/core";
import { ANSWER_TEXT, CALL_TEXT, ERROR_TEXT, redactValue, Share, TooLong } from "./bounded-redact.ts";
import { MAX_RESPONSE_BYTES } from "./connectors.ts";

/*
 * An MCP server spoken to over its stdio, as a package's server is from its sandbox (packages/sandbox mcp-host.ts): one
 * JSON-RPC message a line each way. The node is its one client:
 *
 * - What it writes is read a line at a time, each line at most MAX_RESPONSE_BYTES (as an HTTP server's whole answer is):
 *   a longer one, or one that isn't JSON-RPC, breaks the channel and the server is ended. Every line counts, a blank one
 *   too, against how much it may write that answers nothing; and however much there is to read, the event loop has its
 *   turn, so this node's other work and its own times go on (the re-review of 30 November 2026, N1).
 * - Every string in each answer is redacted (its own secrets' values among what is redacted) before anything else reads it:
 *   a tool's list, a tool's answer and an error alike. No more of one answer is checked than CALL_TEXT for a call, which is
 *   cut there, and ANSWER_TEXT for anything else, which is refused past it; nor of all the answers of one job (a list's
 *   pages) than JOB_TEXT (N3).
 * - It is initialized once, by this, declaring no capability of the client's (no sampling, no roots, no elicitation): so
 *   it can only answer. A request of its own is answered here: a ping, at a rate of their own, and anything else refused;
 *   ASKED_MAX of them between two answers of its own, each by an id of at most ID_MAX characters. What a job would send it
 *   past the UNREAD_BYTES it hasn't read yet isn't sent, and that is that job's trouble alone; what it is answered and
 *   doesn't read is UNREAD_ANSWERS at most: past it, it is ended.
 * - Each job (mcp-connectors.ts withMcp: list the tools, describe one, call one) is a Transport of its own over it: its
 *   initialize answered from the one the server gave, its requests sent with ids of the channel's own (each made up, so
 *   what answers one has read it), and only its own answers back to it. So the remote MCP client's code, and every fence it holds, runs unchanged over a sandbox's stdio.
 */

/** Where the server's stdio is: lines to it, bytes from it, and how it ends. */
export interface StdioServer {
  /** A promise while it isn't read: until it is, or never could be. */
  write(line: string): unknown;
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  stop(): Promise<unknown>;
  /** The last of what it wrote on stderr (redacted), for why it stopped. */
  stderr?(): string;
}

/** The channel ended, and why, in this node's words; `said`: the last its server wrote on stderr. */
export class StdioBroken extends Error {
  constructor(
    readonly why: string,
    said = "",
  ) {
    super(said ? `${why}: ${said}` : why);
  }
}

/** A request that was never written: what it asked wasn't done. */
export class StdioUnsent extends StdioBroken {}

/** A job's Transport, and what is known of what it sent. */
export interface StdioTransport extends Transport {
  /** Its server was gone after a request of its was written and before that was answered: what came of it nobody knows. Why, in words of this node's own. */
  readonly lost: string | null;
  /** An answer of its call was too long to read whole, and was cut. */
  readonly cut: boolean;
}

/** How many messages it may write that answer nothing in flight (its notifications, its own asks), between two answers. */
export const UNASKED_MAX = 2000;
/** And how many bytes: each is read whole by this node, so their size is bounded as their count is. */
export const UNASKED_BYTES = 8 * 1024 * 1024;
/** How many of its own requests but pings are answered between two answers of its. */
const ASKED_MAX = 500;
/** How many of its pings are answered at once, and how many a second from then on: past it, one is a message nobody asked for. */
const PINGS_AT_ONCE = 60;
const PINGS_A_SECOND = 2;
/** The longest an id of its is, said back to it: longer, the channel ends. */
const ID_MAX = 256;
/** The most that its jobs send it and it hasn't read, and the most that it was answered and hasn't. */
const UNREAD_BYTES = 1024 * 1024;
const UNREAD_ANSWERS = 128 * 1024;
/** How long what it wrote is still read once it ended, where its output doesn't end with it; and how long its end is waited for once its output did. */
const READ_AFTER_MS = 500;
const END_AFTER_MS = 50;
/** And the most that one job's answers come to as they are written (a list's pages), whatever they are made of. */
const JOB_BYTES = 2 * 1024 * 1024;

/**
 * Whether a text a server answered is JSON nested past the bound. What shows a text answer reads it as JSON where it is
 * (and indents it), and a text is the server's parts joined, so this is asked of the whole: brackets left open in prose
 * or code are no JSON, and as they came.
 */
export function deepJson(text: string): boolean {
  const body = text.trim();
  return /^[[{]/.test(body) && /[\]}]$/.test(body) && !nestsWithin(body, OUTSIDE_JSON_DEPTH);
}

/**
 * A call's answer with only its words in it: a picture, a sound or a file is said by its kind and size, as the client says
 * one (mcp-connectors.ts), and its bytes go no further; and its content comes first, so what else it says never takes the
 * place of it where it is cut.
 */
function worded(said: Record<string, unknown>): Record<string, unknown> {
  const result = said.result as { content?: unknown } | undefined;
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) return said;
  const { content, ...more } = result as { content: unknown[] };
  const parts = content.map((part) => {
    if (!part || typeof part !== "object") return part;
    const { type, mimeType, data, resource } = part as { type?: unknown; mimeType?: unknown; data?: unknown; resource?: { blob?: unknown } };
    if (typeof data === "string") return { type: "text", text: `[${String(type).slice(0, 40)}${typeof mimeType === "string" && mimeType ? ` ${mimeType.slice(0, 100)}` : ""}${data ? `, ${Math.round((data.length * 3) / 4)} bytes` : ""}]` };
    if (resource && typeof resource === "object" && typeof resource.blob === "string") return { ...part, resource: { ...resource, blob: "" } };
    return part;
  });
  return { ...said, result: { content: parts, ...more } };
}

/** As much text as is checked of all one job's answers (a list is many: its pages). */
export const JOB_TEXT = 1024 * 1024;

type Job = { onmessage?: (message: JSONRPCMessage) => void; seen?: (result: unknown) => void; pending: Map<string, string | number>; checked: number; size: number; lost: string | null; cut: boolean };

export class StdioMcpServer {
  private readonly jobs = new Set<Job>();
  /** The channel's own id of each request in flight, to the job and the id it asked with. */
  private readonly routes = new Map<string, { job: Job; id: string | number; method: string }>();
  private readonly waiting = new Map<string, (message: JSONRPCMessage) => void>();
  private initialized: Record<string, unknown> | null = null;
  private broken: Error | null = null;
  /** Its server has ended: nothing more is sent to it, and what it wrote is read to its end, until which it isn't broken. Resolves then. */
  private over: Promise<void> | null = null;
  private readonly known: string[];
  /** What it wrote that is being read now, all that came at once. */
  private reading: Promise<void> = Promise.resolve();
  /** Its share of this thread, as its output is read and checked. */
  private readonly share = new Share();
  /** What it wrote since its last answer that answered nothing (UNASKED_MAX). */
  private unasked = 0;
  private unaskedBytes = 0;
  /** How many requests of its own but pings came since its last answer (ASKED_MAX). */
  private asked = 0;
  /** How many of its pings are answered now, as of when (ms). */
  private pings = { left: PINGS_AT_ONCE, at: 0 };
  /** What its jobs sent it, and what it was answered, that it hasn't read. */
  private readonly unread = { jobs: 0, answers: 0 };
  /** Its own secrets: what is taken out of all it says. */
  readonly secrets: readonly string[];
  /** When it last had nothing in flight (ms), or null while it has. */
  private quietSince: number | null;
  /** Told when the server says its tools changed (it is held to its pins again: the node's mcp-packages.ts). */
  onToolsChanged?: () => void;
  /** Told once when the channel ends, however it ends. */
  onEnd?: (why: Error) => void;

  constructor(
    private readonly server: StdioServer,
    secrets: readonly string[],
    private readonly now: () => number = Date.now,
  ) {
    this.secrets = [...secrets];
    // Each secret as it is and as base64, as a key is redacted from an HTTP server's answer.
    this.known = secrets.flatMap((s) => [s, Buffer.from(s).toString("base64")]);
    this.quietSince = this.pings.at = now();
    const read = this.read();
    // (What it answered before it ended is what came of it, whichever of the two is heard first.)
    void server.exited.then((code) => {
      this.over = Promise.race([read, Bun.sleep(READ_AFTER_MS)])
        .then(() => this.end(new StdioBroken(`the server ended (exit ${code})`, server.stderr?.().trim().slice(-300))))
        .catch(() => {});
    });
  }

  /** In flight now: how many requests of its jobs wait for an answer. */
  get inFlight(): number {
    return this.routes.size;
  }
  /** Since when nothing has been in flight (ms), or null while something is. */
  get idleSince(): number | null {
    return this.quietSince;
  }
  get ended(): boolean {
    return this.broken !== null || this.over !== null;
  }
  /** What it said it is, as it answered initialize. */
  get serverInfo(): { name: string; version: string } | null {
    const info = (this.initialized as { serverInfo?: { name?: unknown; version?: unknown } } | null)?.serverInfo;
    return info && typeof info.name === "string" ? { name: info.name.slice(0, 64), version: String(info.version ?? "").slice(0, 64) } : null;
  }

  private send(message: JSONRPCMessage, as: "jobs" | "answers" = "jobs"): void {
    const line = `${JSON.stringify(message)}\n`;
    if (this.broken || this.over) throw new StdioUnsent(this.broken?.message ?? "the server ended");
    const past = this.unread[as] + line.length > (as === "jobs" ? UNREAD_BYTES : UNREAD_ANSWERS);
    if (past && as === "jobs") throw new StdioUnsent(`it hasn't read what it was sent before (${Math.round(this.unread.jobs / 1024)} KB of it), and this doesn't fit beside it`);
    if (past) {
      this.end(new StdioBroken(`it reads nothing of what it is answered (${Math.round(this.unread.answers / 1024)} KB of it)`));
      return;
    }
    const held = this.server.write(line);
    if (!(held instanceof Promise)) return;
    this.unread[as] += line.length;
    held.then(
      () => void (this.unread[as] -= line.length),
      () => this.end(new StdioBroken("it closed its input")),
    );
  }

  /** Whether a ping of its is answered now (its rate: as many as have come since, up to PINGS_AT_ONCE). */
  private mayPing(): boolean {
    const now = this.now();
    this.pings = { left: Math.min(PINGS_AT_ONCE, this.pings.left + (Math.max(now - this.pings.at, 0) / 1000) * PINGS_A_SECOND), at: now };
    if (this.pings.left < 1) return false;
    this.pings.left--;
    return true;
  }

  private async read(): Promise<void> {
    const reader = this.server.stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let settle!: () => void;
        this.reading = new Promise((resolve) => (settle = resolve));
        try {
          // (What is there to be read already is read without a turn of the event loop: it is given one here.)
          await this.share.turn();
          let at = 0;
          while (at < value.length) {
            const end = value.indexOf(10, at);
            const piece = value.subarray(at, end < 0 ? value.length : end);
            size += piece.length;
            if (size > MAX_RESPONSE_BYTES) throw new StdioBroken(`it wrote a message over ${MAX_RESPONSE_BYTES / 1024} KB`);
            line += decoder.decode(piece, { stream: end >= 0 ? false : true });
            if (end < 0) break;
            await this.take(line);
            line = "";
            size = 0;
            at = end + 1;
            if (this.broken) return;
            await this.share.turn();
          }
        } finally {
          settle();
        }
      }
      // (Its output ends as it does: where it does, that it ended is why.)
      const ended = await Promise.race([this.server.exited.then(() => true), Bun.sleep(END_AFTER_MS).then(() => false)]);
      if (!ended) this.end(new StdioBroken("it closed its output"));
    } catch (error) {
      this.end(error instanceof Error ? error : new StdioBroken(String(error)));
    } finally {
      reader.releaseLock();
    }
  }

  /** One line it wrote: a JSON-RPC message, or the channel is broken. A blank one is nothing, and counts as any does. */
  private async take(text: string): Promise<void> {
    // (Counted as one that answers nothing until it is known to answer something, or to be a ping it may send.)
    this.unasked++;
    this.unaskedBytes += text.length + 1;
    const over = () => this.unasked > UNASKED_MAX || this.unaskedBytes > UNASKED_BYTES;
    const asked = () => this.end(new StdioBroken(this.unasked > UNASKED_MAX ? `it wrote over ${UNASKED_MAX} messages nobody asked for` : `it wrote over ${UNASKED_BYTES / 1024 / 1024} MB nobody asked for`));
    if (!text.trim()) {
      if (over()) asked();
      return;
    }
    // Counted over the text, before JSON.parse makes anything of it: nothing below ever meets a deeper value.
    if (!nestsWithin(text, OUTSIDE_JSON_DEPTH)) {
      this.end(new StdioBroken(`it wrote JSON nested deeper than ${OUTSIDE_JSON_DEPTH} levels`));
      return;
    }
    let parsed: unknown;
    try {
      parsed = parseJSONRPCMessage(JSON.parse(text));
    } catch {
      this.end(new StdioBroken("it wrote something that isn't an MCP message"));
      return;
    }
    const said = parsed as JSONRPCMessage;
    if ("id" in said && typeof said.id === "string" && said.id.length > ID_MAX) {
      this.end(new StdioBroken(`it wrote a message by an id of over ${ID_MAX} characters`));
      return;
    }
    const answers = (isJSONRPCResultResponse(said) || isJSONRPCErrorResponse(said)) && (this.routes.has(String(said.id)) || this.waiting.has(String(said.id)));
    const pinged = isJSONRPCRequest(said) && said.method === "ping" && this.mayPing();
    if (pinged) this.unasked--;
    if (answers) this.unasked = this.unaskedBytes = this.asked = 0;
    else if (over()) return asked();
    // (What answers nothing is never read past its method and id: only an answer is redacted, and goes on.)
    const message = answers ? await this.checked(said, text.length) : said;
    if (isJSONRPCRequest(message)) {
      // Its own requests: a ping is answered; nothing else is (it was offered no capability that would ask one).
      if (message.method === "ping" ? !pinged : ++this.asked > ASKED_MAX) return;
      const answer: JSONRPCMessage = pinged ? { jsonrpc: "2.0", id: message.id, result: {} } : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "this client offers nothing to ask" } };
      try {
        this.send(answer, "answers");
      } catch {
        // (Ended meanwhile.)
      }
      return;
    }
    if (isJSONRPCNotification(message)) {
      if (message.method === "notifications/tools/list_changed") this.onToolsChanged?.();
      return; // progress, logging and the rest are nobody's here
    }
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) {
      const key = String(message.id);
      const own = this.waiting.get(key);
      if (own) {
        this.waiting.delete(key);
        own(message);
        return;
      }
      const route = this.routes.get(key); // (asked again: its job may have gone while it was checked)
      if (!route) return; // an answer to nothing in flight (cancelled, or made up) is dropped
      this.routes.delete(key);
      route.job.pending.delete(key);
      if (this.routes.size === 0) this.quietSince = this.now();
      if (isJSONRPCResultResponse(message)) route.job.seen?.(message.result);
      route.job.onmessage?.({ ...message, id: route.id } as JSONRPCMessage);
    }
  }

  /** Once all that came with what was last answered is read: what it said in one breath with an answer is known with it. */
  async settled(): Promise<void> {
    await this.reading;
  }

  /** A text of its, put together from what it answered, checked again as one: a key in two parts of an answer is one there. */
  async redact(text: string): Promise<string> {
    return (await redactValue({ text }, this.known, { most: CALL_TEXT, cut: true })).value.text;
  }

  /** An answer, every string of it redacted, as much as is checked of one; past it, a call's is cut and any other is an error. */
  private async checked(said: JSONRPCMessage, size: number): Promise<JSONRPCMessage> {
    const id = (said as { id: string | number }).id;
    const route = this.routes.get(String(id));
    const call = route?.method === "tools/call";
    const error = isJSONRPCErrorResponse(said);
    if (route && (route.job.size += size) > JOB_BYTES && !call) return { jsonrpc: "2.0", id, error: { code: -32001, message: `its answers came to over ${JOB_BYTES / 1024 / 1024} MB, too long to read` } } as JSONRPCMessage;
    const left = error ? ERROR_TEXT : call || !route ? CALL_TEXT : Math.min(ANSWER_TEXT, JOB_TEXT - route.job.checked);
    try {
      const { id: _, jsonrpc: __, ...rest } = said as { id: unknown; jsonrpc: unknown } & Record<string, unknown>;
      const { value, checked, cut } = await redactValue(call ? worded(rest) : rest, this.known, { share: this.share, most: Math.max(left, 0), cut: error || call || !route });
      if (route && !call) route.job.checked += checked;
      if (route && call && cut) route.job.cut = true;
      return { jsonrpc: "2.0", id, ...value } as JSONRPCMessage;
    } catch (error) {
      // (A call was answered, and by what nobody knows.)
      if (route && call) route.job.lost = "its answer couldn't be checked for keys";
      return { jsonrpc: "2.0", id, error: { code: -32001, message: error instanceof TooLong ? error.message : "it couldn't be checked for keys" } } as JSONRPCMessage;
    }
  }

  private end(why: Error): void {
    if (this.broken) return;
    this.broken = why;
    for (const route of this.routes.values()) {
      route.job.lost = `its server was gone before an answer came (${why instanceof StdioBroken ? why.why : "its channel broke"})`;
      route.job.onmessage?.({ jsonrpc: "2.0", id: route.id, error: { code: -32000, message: why.message } } as JSONRPCMessage);
    }
    this.routes.clear();
    for (const resolve of this.waiting.values()) resolve({ jsonrpc: "2.0", id: "", error: { code: -32000, message: why.message } } as JSONRPCMessage);
    this.waiting.clear();
    // (An end that goes wrong is told to whoever waits for its stop, and is never nobody's: that would be the node's.)
    void (async () => await this.server.stop())().catch(() => {});
    this.onEnd?.(why);
  }

  /** Its initialize, once, before any job: the client declares no capability. */
  async open(timeoutMs = 60_000): Promise<void> {
    if (this.initialized) return;
    await this.over; // (One that ended before it was asked says how.)
    const id = `init-${randomId(16)}`;
    const answer = await new Promise<JSONRPCMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve({ jsonrpc: "2.0", id, error: { code: -32001, message: `it didn't answer in ${Math.round(timeoutMs / 1000)} s` } } as JSONRPCMessage);
      }, timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      try {
        this.send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "invincible", version: "0.1.0" } } });
      } catch (error) {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve({ jsonrpc: "2.0", id, error: { code: -32000, message: (error as Error).message } } as JSONRPCMessage);
      }
    });
    if (!isJSONRPCResultResponse(answer)) {
      const why = new StdioBroken(`it didn't start: ${(answer as { error?: { message?: string } }).error?.message ?? "no answer"}`);
      this.end(why);
      throw why;
    }
    this.initialized = answer.result as Record<string, unknown>;
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }

  /**
   * A job's own Transport over it (open() first): its initialize answered from the server's, its answers its own. `seen` is
   * shown each result of the job's as the job is given it, before the MCP client makes anything of it (a review shows a
   * tool's whole definition, which the client's own listing shortens).
   */
  transport(seen?: (result: unknown) => void): StdioTransport {
    if (!this.initialized) throw new StdioBroken("it isn't open yet");
    const job: Job = { pending: new Map(), checked: 0, size: 0, lost: null, cut: false, ...(seen ? { seen } : {}) };
    const server = this;
    const transport: StdioTransport = {
      get lost() {
        return job.lost;
      },
      get cut() {
        return job.cut;
      },
      async start() {
        if (server.broken || server.over) throw server.broken ?? new StdioBroken("the server ended");
        server.jobs.add(job);
      },
      async send(message) {
        if (isJSONRPCRequest(message)) {
          if (message.method === "initialize") {
            const result = server.initialized!;
            queueMicrotask(() => job.onmessage?.({ jsonrpc: "2.0", id: message.id, result } as JSONRPCMessage));
            return;
          }
          // (No number in turn: an answer to it is from what read it.)
          const key = `j${randomId(16)}`;
          server.send({ ...message, id: key });
          // (In flight once it is written: nothing is read of its answer before this.)
          server.routes.set(key, { job, id: message.id, method: message.method });
          job.pending.set(key, message.id);
          server.quietSince = null;
          return;
        }
        if (isJSONRPCNotification(message)) {
          if (message.method === "notifications/initialized") return;
          if (message.method === "notifications/cancelled") {
            // Its cancel names its own id: said to the server by the channel's.
            const asked = (message.params as { requestId?: string | number } | undefined)?.requestId;
            const key = [...job.pending].find(([, id]) => id === asked)?.[0];
            if (key) server.send({ ...message, params: { ...message.params, requestId: key } });
            return;
          }
          return;
        }
        // (Answers to the server's requests are the channel's to give: a job has none.)
      },
      async close() {
        for (const key of job.pending.keys()) server.routes.delete(key);
        job.pending.clear();
        if (server.routes.size === 0 && server.quietSince === null) server.quietSince = server.now();
        server.jobs.delete(job);
        transport.onclose?.();
      },
    };
    Object.defineProperty(job, "onmessage", { get: () => transport.onmessage });
    return transport;
  }

  /** Ends it, and its server, with why: what is in flight fails with that. */
  fail(why: string): void {
    this.end(new StdioBroken(why));
  }

  /** Ends it, and its server: where that has ended, once what it wrote is read. */
  async close(): Promise<void> {
    await this.over;
    this.end(new StdioBroken("stopped"));
  }
}
