import { createHash, randomUUID } from "node:crypto";
import {
  A2A_JSON_TYPE,
  A2A_LIMITS,
  A2A_VERSION,
  A2A_VERSION_HEADER,
  A2AAgentCard,
  A2ARpcAnswer,
  A2ASendResponse,
  A2AStreamResponse,
  A2ATask,
  nestsWithin,
  type A2AMethod,
  type A2ASendRequest,
  type A2ATask as Task,
  type OutsideSignature,
} from "@invincible/core/a2a";
import { b64u, canonical, plainText } from "@invincible/core";
import type { z } from "zod";
import { verifyCard } from "./jws.ts";
import { A2ANetError, call, events, open, readCapped, type Resolve } from "./net.ts";

/*
 * Invincible as an A2A client: an outside agent's card read and checked, and the protocol's calls to it over the binding
 * its card offers at its own origin (JSON-RPC or HTTP+JSON; never gRPC). Every call carries `A2A-Version: 1.0`, the key
 * you gave it where you gave one (and nothing else of yours), and is held to net.ts's rules. What comes back is checked
 * against core's schemas before anything reads it, the key taken out of it where it says it back.
 */

export interface Wire {
  fetch: typeof fetch;
  resolve: Resolve;
  /** Aborted when the node stops: every call under way ends. */
  signal?: AbortSignal;
}

export interface Target {
  origin: string;
  endpoint: string;
  binding: "JSONRPC" | "HTTP+JSON";
  tenant: string | null;
  network: boolean;
  /** The key's header and the key itself, read at the moment of each call (never kept here longer than one); null: none. */
  auth: () => { header: string; value: string; key: string } | null;
}

/** What an agent said of a call, the key it carried taken out wherever it is there word for word, as a value or a name (an
 * agent that says back the headers it was called with would else have it kept, listed and read by a model). Taken out of
 * what its JSON says, not of how it is written (`\\/` and `\\u002b` are a key's characters too), and where its characters
 * are there with others between them that are cleaned away before anything is shown (plain.ts's, every kind of space):
 * such words are kept without those. (A key has no space in it: outside.ts's `carried`.) */
export const without = (key: string | undefined) => {
  const text = (words: string): string => {
    if (key === undefined || key.length < 8) return words;
    const taken = words.replaceAll(key, "[your key]");
    const bare = plainText(taken).replace(/\s+/g, "");
    return bare.includes(key) ? bare.replaceAll(key, "[your key]") : taken;
  };
  const value = (v: unknown): unknown =>
    typeof v === "string" ? text(v) : Array.isArray(v) ? v.map(value) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([name, one]) => [text(name), value(one)])) : v;
  return { text, value: key !== undefined && key.length >= 8 ? value : (v: unknown) => v };
};
export type Hide = ReturnType<typeof without>;

export class A2ACallError extends Error {
  constructor(
    message: string,
    /** Its HTTP status, where the call got one. */
    readonly status: number | null = null,
    /** The protocol's error reason (TASK_NOT_FOUND …), where it said one. */
    readonly reason: string | null = null,
  ) {
    super(message);
  }
}

/** An answer that nests deeper than any of the protocol's needs to: never read further, and the task is let go of. */
export class A2ADepthError extends A2ACallError {}

/** JSON as an outside agent wrote it, read only where it nests no deeper than A2A_LIMITS.depth (and a little for its
 * envelope): a part 20,000 deep is 40 KB on the wire and costs nothing to refuse here. */
function readJson(text: string, what: string, hide?: Hide): unknown {
  // (Counted over the text, before anything is made of it: core's json-bounded.ts.)
  if (!nestsWithin(text, A2A_LIMITS.depth + 8)) throw new A2ADepthError(`${what} nests deeper than ${A2A_LIMITS.depth} levels: not read`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new A2ACallError(`${what} isn't JSON`);
  }
  return hide ? hide.value(value) : value;
}

const CALL_MS = 60_000;
/** What is read of a stream call's answer that isn't its events: an error's words, no more. */
const ERROR_BYTES = 64 * 1024;
/** A send may wait while the agent works where it ignores returnImmediately; a stream holds while the work goes on. */
const SEND_MS = 10 * 60_000;
const STREAM_MS = 60 * 60_000;
const STREAM_IDLE_MS = 5 * 60_000;
const STREAM_TOTAL = 16 * 1024 * 1024;

export interface ReadCard {
  raw: Record<string, unknown>;
  card: z.infer<typeof A2AAgentCard>;
  signature: OutsideSignature;
  /** SHA-256 of the card as read, canonical. */
  digest: string;
}

/** An outside agent's card, read from where it is, checked against the schema and its signatures. */
export async function readCard(url: string, origin: string, network: boolean, wire: Wire): Promise<ReadCard> {
  const answer = await call(url, { method: "GET", headers: { accept: "application/json" } }, { ...wire, yours: network, timeoutMs: 15_000, cap: A2A_LIMITS.cardBytes });
  if (answer.status !== 200) throw new A2ACallError(`its card's address answered ${answer.status}`, answer.status);
  const raw = readJson(answer.text, "its card");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new A2ACallError("its card isn't a JSON object");
  const parsed = A2AAgentCard.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new A2ACallError(`its card isn't an A2A ${A2A_VERSION} Agent Card: ${issue ? `${issue.path.join(".") || "the card"}: ${issue.message}` : "it doesn't fit"}`);
  }
  const signature = await verifyCard(raw as Record<string, unknown>, origin, async (jku) => {
    const keys = await call(jku, { method: "GET", headers: { accept: "application/json" } }, { ...wire, yours: network, timeoutMs: 15_000, cap: A2A_LIMITS.cardBytes });
    if (keys.status !== 200) throw new A2ANetError(`its keys' address answered ${keys.status}`);
    return readJson(keys.text, "its keys");
  });
  const digest = b64u(createHash("sha256").update(canonical(raw)).digest());
  return { raw: raw as Record<string, unknown>, card: parsed.data, signature, digest };
}

/** What the protocol's error said, in a line. */
function refusal(status: number, text: string, hide: Hide): A2ACallError {
  let message = "";
  let reason: string | null = null;
  try {
    const body = readJson(text, "its error", hide) as { error?: { message?: unknown; details?: { reason?: unknown }[] } };
    if (typeof body.error?.message === "string") message = body.error.message;
    const r = body.error?.details?.find((d) => typeof d?.reason === "string")?.reason;
    if (typeof r === "string") reason = r;
  } catch {
    // not the protocol's error body
  }
  const words = status === 401 ? "it refused the call: it needs a key (or a new one)" : status === 403 ? "it refused the call: this key may not do that" : `it answered ${status}`;
  return new A2ACallError(`${words}${message ? `: ${message.replace(/\s+/g, " ").slice(0, 300)}` : ""}`, status, reason);
}

function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new A2ACallError(`its ${what} isn't one A2A ${A2A_VERSION} allows${issue ? ` (${issue.path.join(".") || what}: ${issue.message})` : ""}`);
  }
  return parsed.data;
}

export class A2AClient {
  constructor(
    private readonly target: Target,
    private readonly wire: Wire,
  ) {}

  /** What the key its last call carried is taken out of: what is made of an answer once it was read (an address as it is
   * written out). */
  hide: Hide = without(undefined);

  /** A call's headers, and how what comes back of it is read. */
  private carried(accept: string, json: boolean): { headers: Record<string, string>; hide: Hide } {
    const auth = this.target.auth();
    this.hide = without(auth?.key);
    return {
      headers: {
        accept,
        ...(json ? { "content-type": this.target.binding === "HTTP+JSON" ? A2A_JSON_TYPE : "application/json" } : {}),
        [A2A_VERSION_HEADER]: A2A_VERSION,
        ...(auth ? { [auth.header]: auth.value } : {}),
      },
      hide: this.hide,
    };
  }

  private withTenant<T extends object>(params: T): T & { tenant?: string } {
    return this.target.tenant ? { ...params, tenant: this.target.tenant } : params;
  }

  /** A JSON-RPC call, its result. */
  private async rpc(method: A2AMethod, params: object, timeoutMs = CALL_MS): Promise<unknown> {
    const { headers, hide } = this.carried("application/json", true);
    const answer = await call(
      this.target.endpoint,
      { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params: this.withTenant(params) }) },
      { ...this.wire, yours: this.target.network, timeoutMs, cap: A2A_LIMITS.answerBytes },
    );
    if (answer.status !== 200) throw refusal(answer.status, answer.text, hide);
    const rpc = checked(A2ARpcAnswer, readJson(answer.text, "its answer", hide), "answer");
    if (rpc.error) {
      const reason = Array.isArray(rpc.error.data) ? (rpc.error.data as { reason?: unknown }[]).find((d) => typeof d?.reason === "string")?.reason : undefined;
      throw new A2ACallError(`it answered with an error (${rpc.error.code}): ${rpc.error.message.replace(/\s+/g, " ").slice(0, 300)}`, null, typeof reason === "string" ? reason : null);
    }
    return rpc.result;
  }

  /** An HTTP+JSON call, its body. */
  private async rest(method: "GET" | "POST", path: string, body: object | null, timeoutMs = CALL_MS): Promise<unknown> {
    const { headers, hide } = this.carried(`${A2A_JSON_TYPE}, application/json`, body !== null);
    const answer = await call(
      `${this.target.endpoint}${path}`,
      { method, headers, ...(body !== null ? { body: JSON.stringify(this.withTenant(body)) } : {}) },
      { ...this.wire, yours: this.target.network, timeoutMs, cap: A2A_LIMITS.answerBytes },
    );
    if (answer.status < 200 || answer.status > 299) throw refusal(answer.status, answer.text, hide);
    return readJson(answer.text, "its answer", hide);
  }

  private query(params: Record<string, string | number | undefined>): string {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...params, tenant: this.target.tenant ?? undefined })) if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return s ? `?${s}` : "";
  }

  async send(request: A2ASendRequest): Promise<z.infer<typeof A2ASendResponse>> {
    const body = this.target.binding === "JSONRPC" ? await this.rpc("SendMessage", request, SEND_MS) : await this.rest("POST", "/message:send", request, SEND_MS);
    return checked(A2ASendResponse, body, "answer to the message");
  }

  async get(id: string, historyLength = 0): Promise<Task> {
    const body = this.target.binding === "JSONRPC" ? await this.rpc("GetTask", { id, historyLength }) : await this.rest("GET", `/tasks/${encodeURIComponent(id)}${this.query({ historyLength })}`, null);
    return checked(A2ATask, body, "task");
  }

  async cancel(id: string): Promise<Task> {
    const body = this.target.binding === "JSONRPC" ? await this.rpc("CancelTask", { id }) : await this.rest("POST", `/tasks/${encodeURIComponent(id)}:cancel`, { id });
    return checked(A2ATask, body, "task");
  }

  /** SendStreamingMessage: the task's events as they come. */
  stream(request: A2ASendRequest): AsyncGenerator<z.infer<typeof A2AStreamResponse>> {
    return this.events(this.target.binding === "JSONRPC" ? { method: "SendStreamingMessage", params: request } : { path: "/message:stream", body: request });
  }

  /** SubscribeToTask: its events from now, the first its task as it stands. */
  subscribe(id: string): AsyncGenerator<z.infer<typeof A2AStreamResponse>> {
    return this.events(this.target.binding === "JSONRPC" ? { method: "SubscribeToTask", params: { id } } : { path: `/tasks/${encodeURIComponent(id)}:subscribe`, body: {} });
  }

  private async *events(how: { method: A2AMethod; params: object } | { path: string; body: object }): AsyncGenerator<z.infer<typeof A2AStreamResponse>> {
    const rpc = "method" in how;
    const rpcId = randomUUID();
    const { headers, hide } = this.carried("text/event-stream", true);
    const response = await open(
      rpc ? this.target.endpoint : `${this.target.endpoint}${how.path}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(rpc ? { jsonrpc: "2.0", id: rpcId, method: how.method, params: this.withTenant(how.params) } : this.withTenant(how.body)),
      },
      { ...this.wire, yours: this.target.network, timeoutMs: STREAM_MS },
    );
    const type = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !type.startsWith("text/event-stream")) {
      // (Read no further than an error's worth, however much it sends: a stream's answer that isn't events is one.)
      const text = await readCapped(response, ERROR_BYTES).catch(() => "");
      if (response.status === 200) {
        // (A JSON-RPC error comes back as JSON, not as a stream.)
        let said: unknown = null;
        try {
          said = readJson(text, "its answer", hide);
        } catch {
          // (Nothing the protocol says: its type alone is said.)
        }
        const body = A2ARpcAnswer.safeParse(said);
        if (body.success && body.data.error) throw new A2ACallError(`it answered with an error (${body.data.error.code}): ${body.data.error.message.slice(0, 300)}`);
        throw new A2ACallError(`it answered a stream with ${hide.text(type.split(";")[0]!).slice(0, 100) || "no type"}, not events`);
      }
      throw refusal(response.status, text, hide);
    }
    for await (const data of events(response, { eventCap: A2A_LIMITS.answerBytes, totalCap: STREAM_TOTAL, idleMs: STREAM_IDLE_MS })) {
      let body = readJson(data, "an event of its stream", hide);
      if (rpc) {
        const answer = checked(A2ARpcAnswer, body, "event");
        if (answer.error) throw new A2ACallError(`its stream ended with an error (${answer.error.code}): ${answer.error.message.slice(0, 300)}`);
        body = answer.result;
      }
      yield checked(A2AStreamResponse, body, "event");
    }
  }
}
