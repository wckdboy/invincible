import { Client, computeScopeUnion, InsufficientScopeError, ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, type Transport, UrlElicitationRequiredError } from "@modelcontextprotocol/client";
import {
  ATTACHMENT_LIMITS,
  type BuiltMcpCall,
  canonical,
  ConnectorError,
  type ConnectorManifest,
  findSecrets,
  isMcpTool,
  type Json,
  localToolName,
  type McpTool,
  pictureType,
  plainText,
  randomId,
  proposedClass,
  redact,
  sha256B64u,
} from "@invincible/core";
import type { Vault } from "@invincible/ledger";
import { z } from "zod";
import { bounded, UnreadAnswer } from "./bounded.ts";
import { cleanLine, cleanText, cleanValue, keyForms, usable } from "./mcp-clean.ts";
import { scopeTokens, wantedScopes } from "./mcp-scopes.ts";
import { checkShape, type Shape } from "./mcp-shape.ts";
import { authFor, type ConnectorResult, keyState, MAX_RESPONSE_BYTES } from "./connectors.ts";
import { accessToken, type OAuthContext, readKeep, writeKeep } from "./oauth.ts";
import { StdioUnsent } from "./mcp-stdio.ts";
import { lostWords, neverLeft, OutcomeUnknown, outcomeOf, SENT_ONCE } from "./outcome.ts";
import { plainly } from "./plain-answers.ts";

/*
 * Remote MCP servers as connectors. The node is the MCP client: it connects for one
 * job (list the tools, or call one), injects the key the way every connector does
 * (only if it was pinned to this origin, for this connector), and closes again.
 *
 * Each server is met in the version it speaks: asked server/discover first (MCP
 * 2026-07-28, where every request carries its own version and nothing is begun), and
 * begun with initialize where that isn't understood (2025-11-25, 2025-06-18). A
 * package's server is begun with once, by its channel (mcp-stdio.ts), and met as that.
 *
 * Same fences as request templates: every request stays on the pinned origin,
 * redirects are refused, answers are size-capped and redacted. The client declares
 * no capabilities but one, so a server can't ask the primary to run a model or list
 * files: it can only answer, and, in a call made where you can be asked (`elicit`),
 * ask you a question (a form to fill in, or a page to open), which waits in your
 * Inbox and is answered by you, never a model: a few in a call, and none once it has
 * ended, whatever it asks.
 */

/** A job's own transport; `lost`: why nobody knows what came of what it sent, where that is so; `cut`: its call's answer was too long to read whole. */
export type McpTransport = Transport & { readonly lost?: string | null; readonly cut?: boolean };

export interface McpContext {
  vault: Vault;
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** For a server you sign in to (mcp-oauth.ts): how a rotated sign-in is kept. */
  oauth?: Omit<OAuthContext, "vault" | "fetch">;
  /**
   * Where a question its server asks in the middle of a call goes (the node's questions.ts): to you, and its answer
   * back. Absent: the client says it takes none, and a server asks nothing.
   */
  elicit?: (params: { message?: unknown; requestedSchema?: unknown; mode?: unknown; url?: unknown }, signal?: AbortSignal) => Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }>;
  /**
   * A transport of its own for this job instead of streamable HTTP at the manifest's origin: a package's server, over its
   * sandbox's stdio (mcp-stdio.ts). Everything else here holds as it does for HTTP, but that it is asked for nothing its
   * channel hasn't: no task, no question, and not how a call is going.
   */
  transport?: () => McpTransport;
  /** How a call's answer is checked for keys, in place of this client's own way: a package's, its own secret among them (mcp-stdio.ts). */
  redact?: (text: string) => Promise<string>;
  /** A transport's own secrets: what is taken out of all that is said over it. */
  secrets?: readonly string[];
  /**
   * How a long call is going, as its server says it (MCP's progress, or its task's status): a call that says it keeps
   * its time going. Its words are the server's, clipped.
   */
  progress?: (said: McpProgress) => void;
  /** How long a call is waited for at most, however it goes on saying how it's going (tests: shorter). */
  maxWaitMs?: number;
}

/** How a long call is going: how far of how much (each null where it doesn't say), and its words. */
export interface McpProgress {
  done: number | null;
  total: number | null;
  message: string | null;
}

/** A call is waited for this long at most, however it goes on saying how it's going; its task goes on at the server after. */
export const MCP_LONG_CALL_MS = 30 * 60_000;
/** The tasks extension (MCP 2026-07-28): a long call answered with a task, asked about until it ends. */
export const MCP_TASKS = "io.modelcontextprotocol/tasks";

/** How long a call that may ask you a question is held at most: the question's wait, and the call's own time beside it. */
export const MCP_ELICIT_TIMEOUT_MS = 8 * 60_000;

/** How many questions one call may ask you; what it asks past them is declined, and never reaches you. */
export const MCP_ASKS = 3;
/** How long beginning with a server may take in all: signing in to it, what it speaks, and the notice after it. */
const CONNECT_MS = 30_000;
/** How long a server is given to hear that its session has ended (or that a task was called off), before it is left. */
const GOODBYE_MS = 2_000;

/** `work`, or what ended it first: nothing of a server's is waited on past `signal`. */
async function endedBy<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  work.catch(() => {}); // (Ended first, what becomes of it is nobody's.)
  signal.throwIfAborted();
  let over!: () => void;
  const ended = new Promise<never>((_resolve, reject) => {
    over = () => reject(signal.reason);
    signal.addEventListener("abort", over, { once: true });
  });
  try {
    return await Promise.race([work, ended]);
  } finally {
    signal.removeEventListener("abort", over);
  }
}

/** A server you signed in to: a short-lived access token for this one job, never the sign-in itself. */
async function signedIn(ctx: McpContext, manifest: ConnectorManifest): Promise<{ headers: Record<string, string>; key: string }> {
  if (keyState(ctx.vault, manifest) === "wrong-origin") throw new ConnectorError(`the secret "${manifest.auth!.secret}" is pinned to another origin; it is never sent to ${manifest.origin}`);
  const key = await accessToken({ vault: ctx.vault, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...ctx.oauth }, manifest).catch((error: Error) => {
    throw new ConnectorError(error.message);
  });
  return { headers: { authorization: `Bearer ${key}` }, key };
}

/**
 * A server you signed in to wants more than you allowed it (MCP's step-up: 403, insufficient_scope). Never asked for
 * silently: what it wants is kept beside your sign-in for the next one you start, and the call is refused saying so.
 */
export class McpScopeError extends ConnectorError {
  constructor(
    readonly connector: string,
    readonly scopes: string[],
    message: string,
  ) {
    super(message);
  }
}

/** What a server asked for beyond your sign-in, kept with it (sealed, pinned as before) until you sign in again. */
function wantMore(ctx: McpContext, manifest: ConnectorManifest, scopes: string[]): void {
  const name = manifest.auth?.secret;
  if (!name || !scopes.length || !ctx.oauth?.save || !ctx.vault.has(name)) return;
  const keep = readKeep(ctx.vault.reveal(name));
  if (!keep) return;
  // (What it wants now first, then what it wanted before, within bounds: it may want something else each time it's asked.)
  const wants = wantedScopes(computeScopeUnion(scopes.join(" "), keep.wants));
  if (wants && wants !== keep.wants) ctx.oauth.save(name, writeKeep({ ...keep, wants }));
}

export interface DiscoveredTool {
  remote: string;
  description: string;
  params: Record<string, { type: string; description?: string; required?: boolean; enum?: string[] }>;
  hints: { readOnly?: boolean; destructive?: boolean };
  /** Digest of the server's definition: name, description and input schema. */
  schema: string;
}

/** A server's words on one line, nothing hidden in them (a tool's description is shown to people and models). */
const clip = (text: string, max: number, secrets: string[]) => cleanLine(text, secrets, max);

/** An answer that only points elsewhere, where nothing here goes. */
class Redirected extends ConnectorError {
  constructor(readonly status: number) {
    super(`the server redirected (${status}); redirects are never followed`);
  }
}

/** An error, and what it was made of: the SDK puts another's inside its own (a fence's, a transport's). */
function* causes(error: unknown): Generator<unknown> {
  for (let cause: unknown = error, depth = 0; cause && depth < 4; cause = (cause as Error).cause, depth++) yield cause;
}

/** The HTTP status a server answered with, where that is what went wrong: never read from words it gave with it. */
function statusOf(error: unknown): number | null {
  for (const cause of causes(error)) {
    if (cause instanceof Redirected) return cause.status;
    if (cause instanceof SdkHttpError && typeof cause.status === "number") return cause.status;
  }
  return null;
}

/**
 * Every request a server is sent, and every answer it gives, through here: the pinned origin alone, no redirects, its
 * bytes as they were sent (plain-answers.ts), and an answer refused as it comes once it's over the size cap or nests
 * deeper than MAX_JSON_DEPTH (core's JsonNesting, which neither parses nor recurses), before the SDK parses it and before
 * anything stringifies, digests, stores or shows it: its tools and their schemas, a call's answer, its resources and prompts, a task's result, a question it asks.
 * `once`: what it's sent changes something (SENT_ONCE). `refused` hears each refusal, so the job ends at once whatever the
 * SDK makes of a stream that errs. Nothing is left on its way past `wire`. `notices`: what is on its way that nothing
 * waits on (that a call was stopped), until it has left.
 */
function guardedFetch(manifest: ConnectorManifest, base: typeof fetch, how: { once: boolean; wire: AbortSignal; refused: (error: ConnectorError) => void; notices: Set<Promise<unknown>> }): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const origin = new URL(manifest.origin).origin;
  const asking = plainly(base, (why) => {
    const error = new UnreadAnswer(why);
    how.refused(error);
    return error;
  });
  return async (url, init) => {
    const target = new URL(String(url));
    // Belt and braces: whatever a server says (an endpoint event, a redirect), we only ever talk to the pinned origin.
    if (target.origin !== origin) throw new ConnectorError("refusing a request off the connector's origin");
    const headers = new Headers(init?.headers);
    // A task's requests name it (the tasks extension: Mcp-Name is its taskId), as a tool's call names the tool.
    const message = typeof init?.body === "string" ? (JSON.parse(init.body) as { id?: unknown; method?: unknown; params?: { taskId?: unknown } }) : null;
    const taskId = message?.params?.taskId;
    if (/^tasks\//.test(headers.get("mcp-method") ?? "") && !headers.has("mcp-name") && typeof taskId === "string") headers.set("mcp-name", taskId);
    const going = asking(target, { ...init, headers, redirect: "manual", ...(how.once ? SENT_ONCE : {}), signal: init?.signal ? AbortSignal.any([init.signal, how.wire]) : how.wire });
    if (message?.method !== undefined && message.id === undefined) {
      how.notices.add(going);
      void going.catch(() => {}).then(() => how.notices.delete(going));
    }
    const response = await going;
    if (response.status >= 300 && response.status < 400) throw new Redirected(response.status);
    return bounded(response, MAX_RESPONSE_BYTES, how.refused, true);
  };
}

/** Where a task the server answered a call with is carried to the client (the SDK takes no result but a complete one): a name of this process's own, which no server can give. */
const TASK_META = `invincible/task-${randomId(16)}`;

/**
 * The transport as the client sees it, but for one thing: a call answered with a task (resultType "task", the tasks
 * extension) comes to it as a complete result that carries the task, which callMcpTool then asks about. Everything else
 * passes as it came.
 */
function carryingTasks(transport: StreamableHTTPClientTransport): StreamableHTTPClientTransport {
  return new Proxy(transport, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    set(target, prop, value) {
      if (prop !== "onmessage" || typeof value !== "function") return Reflect.set(target, prop, value, target);
      const deliver = value as (message: unknown, ...rest: unknown[]) => void;
      target.onmessage = ((message: unknown, ...rest: unknown[]) => {
        const result = (message as { result?: Record<string, unknown> }).result;
        if (result?.resultType !== "task") return deliver(message, ...rest);
        return deliver({ ...(message as object), result: { resultType: "complete", content: [], _meta: { [TASK_META]: result } } }, ...rest);
      }) as typeof target.onmessage;
      return true;
    },
  });
}

/** A server that broke when asked what it speaks (server/discover answered 5xx), as one from before that may: not down for all that. */
const brokeOnDiscover = (error: unknown): boolean => (statusOf(error) ?? 0) >= 500;

/** One job at a server (withMcpIn; `once`: it changes something, SENT_ONCE; `failed`: told as it fails, before its goodbye), and once more as it was before 2026-07-28 where asking what it speaks broke it. */
async function withMcp<T>(ctx: McpContext, manifest: ConnectorManifest, work: (client: Client, timeout: number, job: Job) => Promise<T>, how: { tasks?: boolean; once?: boolean; failed?: () => void } = {}): Promise<{ value: T; key: string | null; protocol: string | null }> {
  const late = new AbortController();
  const limit = setTimeout(() => late.abort(new SdkError(SdkErrorCode.RequestTimeout, "Request timed out")), Math.min(ctx.timeoutMs ?? CONNECT_MS, CONNECT_MS));
  const begin = { by: ctx.signal ? AbortSignal.any([ctx.signal, late.signal]) : late.signal, begun: false };
  const once: typeof work = (client, timeout, job) => {
    begin.begun = true;
    clearTimeout(limit);
    return work(client, timeout, job);
  };
  try {
    return await withMcpIn(ctx, manifest, once, how, ctx.transport ? "legacy" : "auto", begin);
  } catch (error) {
    // (Only where nothing was asked of it yet but what it speaks.)
    if (begin.begun || !brokeOnDiscover(error)) throw error;
    return await withMcpIn(ctx, manifest, once, how, "legacy", begin);
  } finally {
    clearTimeout(limit);
  }
}

/** Whether what a server asks is a question: a form to fill in, or a page to open, with words of its own. */
const isQuestion = (asked: { message?: unknown; requestedSchema?: unknown; mode?: unknown; url?: unknown } | null): boolean =>
  typeof asked?.message === "string" && (asked.mode === "url" ? typeof asked.url === "string" : !!asked.requestedSchema && typeof asked.requestedSchema === "object" && !Array.isArray(asked.requestedSchema));

/** What ends beginning with a server (the caller's Stop, the time it has), and whether its work has begun since. */
interface Beginning {
  by: AbortSignal;
  begun: boolean;
}

/** What a job's work is given: its end (however it ends), what its server's words are cleaned of, and its questions, asked
 * of you through its own bounds (and how many have reached you). */
interface Job {
  signal: AbortSignal;
  secrets: string[];
  elicit?: McpContext["elicit"];
  reached(): number;
  /** Work of its own, which an answer refused while it goes on ends alone, and not the job. */
  apart<V>(work: () => Promise<V>): Promise<V>;
}

async function withMcpIn<T>(ctx: McpContext, manifest: ConnectorManifest, work: (client: Client, timeout: number, job: Job) => Promise<T>, how: { tasks?: boolean; once?: boolean; failed?: () => void }, mode: "auto" | "legacy", begin: Beginning): Promise<{ value: T; key: string | null; protocol: string | null }> {
  if (!manifest.mcp) throw new ConnectorError(`${manifest.id} is not an MCP server`);
  // A fence that refused an answer ends the job at once: what the SDK makes of an answer stream that errs (it may wait on
  // it until the time runs out) isn't waited for.
  let refuse: (error: ConnectorError) => void = () => {};
  const refusal = new Promise<never>((_, reject) => (refuse = reject));
  refusal.catch(() => {});
  const fenced = <V>(going: Promise<V>): Promise<V> => {
    going.catch(() => {});
    return Promise.race([going, refusal]);
  };
  const apart = async <V>(alone: () => Promise<V>): Promise<V> => {
    const job = refuse;
    const ended = new Promise<never>((_, reject) => (refuse = reject));
    ended.catch(() => {});
    try {
      return await Promise.race([alone(), ended]);
    } finally {
      refuse = job;
    }
  };
  const { headers, key } = manifest.auth?.scheme === "oauth" ? await endedBy(begin.by, signedIn(ctx, manifest)) : authFor(ctx.vault, manifest);
  const secrets = ctx.transport ? (ctx.secrets ?? []).flatMap(keyForms) : keyForms(key);
  const wire = new AbortController();
  const notices = new Set<Promise<unknown>>();
  const http = ctx.transport?.() ?? new StreamableHTTPClientTransport(new URL(`${manifest.origin}${manifest.mcp.path}`), {
    // (Not the caller's signal, once it has begun: the SDK stops a stopped request's own fetch, and what tells the server
    // it was stopped, notifications/cancelled or a task's tasks/cancel, must still go out after it. It ends with the job.)
    fetch: guardedFetch(manifest, ctx.fetch ?? fetch, { once: how.once ?? false, wire: wire.signal, refused: (error) => refuse(error), notices }),
    requestInit: { headers: { "user-agent": "invincible/0.1 (+https://invincible.sh)", ...(manifest.headers ?? {}), ...headers } },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const transport = how.tasks && http instanceof StreamableHTTPClientTransport ? carryingTasks(http) : http;
  // Its questions end with it, however it ends; it may ask a few, one at a time, in the order asked (a 2026 server may ask
  // several in one round, and the node takes one question a server at a time). What it asks past them, or once the job has
  // ended or been stopped, is declined and never reaches you.
  const over = new AbortController();
  const end = ctx.signal ? AbortSignal.any([over.signal, ctx.signal]) : over.signal;
  const you = ctx.elicit;
  let asks = 0;
  let reached = 0;
  let before: Promise<unknown> = Promise.resolve();
  const elicit: McpContext["elicit"] = you
    ? (params, signal) => {
        if (end.aborted || signal?.aborted) return Promise.resolve({ action: "cancel" });
        if (++asks > MCP_ASKS) return Promise.resolve({ action: "decline" });
        // (Its words cleaned as any of its words are; a page whose address holds the key isn't asked of you at all.)
        // (One that says more than is cleaned of any answer isn't either.)
        const shown = isQuestion(params) ? (cleanValue(params, secrets)?.value as typeof params | undefined) : undefined;
        if (!shown || shown.url !== params.url) return Promise.resolve({ action: "decline" });
        const until = signal ? AbortSignal.any([end, signal]) : end;
        const answer = before.then(() => {
          if (until.aborted) return { action: "cancel" as const };
          reached++;
          return you(shown, until);
        });
        before = answer.catch(() => {});
        return answer;
      }
    : undefined;
  // What it takes: a question, where you can be asked (a form to fill in, or a page to open: URL mode); and, for a call,
  // a task it can ask about until it ends.
  const capabilities = { ...(elicit ? { elicitation: { form: {}, url: {} } } : {}), ...(how.tasks ? { extensions: { [MCP_TASKS]: {} } } : {}) };
  const client = new Client({ name: "invincible", version: "0.1.0" }, { capabilities, versionNegotiation: { mode }, inputRequired: { autoFulfill: false } });
  // A question mid-call: a form, or a page of the server's to open (URL mode), each asked of you in Needs you. A 2025
  // server sends it as a request of its own; a 2026 one returns it with its answer (input_required), which the call goes on
  // with (callMcpTool) and nothing else does: the SDK would make any request again by itself, with nothing new in it.
  if (elicit) client.setRequestHandler("elicitation/create", async (request, asked) => await elicit(request.params, asked.mcpReq.signal));
  // MCP tools are often model-backed and slow: two minutes for the call (beginning with it gets 30 s: withMcp).
  const timeout = ctx.timeoutMs ?? 120_000;
  try {
    await endedBy(begin.by, fenced(client.connect(transport, { timeout: Math.min(timeout, CONNECT_MS), signal: begin.by })));
    return { value: await fenced(work(client, timeout, { signal: end, secrets, ...(elicit ? { elicit } : {}), reached: () => reached, apart })), key, protocol: client.getNegotiatedProtocolVersion() ?? null };
  } catch (error) {
    how.failed?.();
    // One of our fences said no (a redirect, another origin, an answer too big), perhaps inside the SDK's own error.
    for (const cause of causes(error)) {
      if (cause instanceof ConnectorError) throw cause;
      if (cause instanceof InsufficientScopeError) {
        const scopes = scopeTokens(cause.requiredScope).filter((scope) => usable(scope, secrets) && !findSecrets(scope).length);
        const signsIn = manifest.auth?.scheme === "oauth";
        if (signsIn) wantMore(ctx, manifest, scopes);
        const what = scopes.length ? ` (${scopes.join(" ")})` : "";
        throw new McpScopeError(
          manifest.id,
          scopes,
          signsIn
            ? `${manifest.label} needs more than you allowed it${what}: nothing was sent past that, and it waits for you to allow it by signing in again from its card in Connectors`
            : `${manifest.label} refused: the key isn't allowed to do that${what} (403)`,
        );
      }
    }
    const status = statusOf(error);
    if (status === 401) throw new ConnectorError(`${manifest.label} refused the request without a valid key (401)`);
    if (status === 403) throw new ConnectorError(`${manifest.label} refused: the key isn't allowed to do that (403)`);
    if (error instanceof Error) error.message = cleanText(String(error.message), secrets);
    throw error;
  } finally {
    over.abort(new Error("its job has ended"));
    // (A moment to hear that its session has ended, and no more: what it answers changes nothing. One it never began with
    // has none to hear, nor has a transport of the job's own.)
    if (begin.begun && transport instanceof StreamableHTTPClientTransport) {
      const goodbye = async () => {
        // (That a call was stopped is on its way once the SDK has had its turn; closed before it left, it never would.)
        await new Promise((resolve) => setImmediate(resolve));
        await Promise.allSettled([transport.terminateSession(), ...notices]);
        await client.close();
      };
      await endedBy(AbortSignal.timeout(GOODBYE_MS), goodbye()).catch(() => {});
    }
    wire.abort(new Error("its job has ended"));
    await endedBy(AbortSignal.timeout(GOODBYE_MS), client.close()).catch(() => {});
  }
}

/** A tool's arguments in short, as its schema says them: what can't be named or chosen as it is isn't offered. */
function summarizeSchema(schema: unknown, secrets: string[]): { params: DiscoveredTool["params"] } {
  const params: DiscoveredTool["params"] = {};
  const s = (schema && typeof schema === "object" ? schema : {}) as { properties?: Record<string, unknown>; required?: unknown };
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === "string") : []);
  for (const [name, raw] of Object.entries(s.properties ?? {}).slice(0, 64)) {
    if (!/^.{1,64}$/u.test(name) || !usable(name, secrets)) continue;
    const p = (raw && typeof raw === "object" ? raw : {}) as { type?: unknown; anyOf?: unknown; oneOf?: unknown; description?: unknown; enum?: unknown };
    const types = new Set<string>();
    const add = (t: unknown) => {
      if (typeof t === "string") types.add(clip(t.slice(0, 200), 40, secrets));
      else if (Array.isArray(t)) for (const x of t) add(x);
    };
    add(p.type);
    for (const alt of [p.anyOf, p.oneOf]) if (Array.isArray(alt)) for (const a of alt) add((a as { type?: unknown })?.type);
    types.delete("null");
    const enumValues = Array.isArray(p.enum) ? p.enum.filter((v): v is string => typeof v === "string" && v.length <= 100 && usable(v, secrets)).slice(0, 64) : [];
    params[name] = {
      type: types.size ? [...types].sort().join("|").slice(0, 40) : "any",
      ...(typeof p.description === "string" && p.description.trim() ? { description: clip(p.description, 300, secrets) } : {}),
      ...(required.has(name) ? { required: true } : {}),
      ...(enumValues.length ? { enum: enumValues } : {}),
    };
  }
  return { params };
}

/** What a tool is pinned by: the digest of its server's definition (its name, description and input schema). */
const pinOf = (tool: { name: string; description?: string; inputSchema?: unknown }): string => sha256B64u(canonical({ name: tool.name, description: tool.description ?? null, inputSchema: (tool.inputSchema ?? null) as Json }));

/** One page of the server's tools as it sent them (asked for none, the SDK would walk every page itself, uncapped by us). */
const toolsPage = (client: Client, cursor: string | undefined, timeout: number, signal?: AbortSignal) => client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, { timeout, ...(signal ? { signal } : {}) });

/** List the server's tools (all pages, at most 500), and the version of MCP it speaks. */
export async function discoverMcpTools(ctx: McpContext, manifest: ConnectorManifest): Promise<{ server: string | null; protocol: string | null; tools: DiscoveredTool[] }> {
  const { value, protocol } = await withMcp(ctx, manifest, async (client, timeout, { secrets }) => {
    const tools: DiscoveredTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20 && tools.length < 500; page++) {
      const listed = await toolsPage(client, cursor, timeout);
      for (const tool of listed.tools) {
        // (One that can't be named as it is isn't offered: a call of it would name something else.)
        if (tool.name.length > 128 || !usable(tool.name, secrets)) continue;
        const annotations = (tool.annotations ?? {}) as { readOnlyHint?: unknown; destructiveHint?: unknown };
        tools.push({
          remote: tool.name,
          description: clip(tool.description ?? tool.title ?? tool.name, 1000, secrets),
          ...summarizeSchema(tool.inputSchema, secrets),
          hints: {
            ...(typeof annotations.readOnlyHint === "boolean" ? { readOnly: annotations.readOnlyHint } : {}),
            ...(typeof annotations.destructiveHint === "boolean" ? { destructive: annotations.destructiveHint } : {}),
          },
          schema: pinOf(tool),
        });
      }
      cursor = listed.nextCursor;
      if (!cursor) break;
    }
    const info = client.getServerVersion();
    return { server: info ? clip(`${info.name} ${info.version}`, 128, secrets) || null : null, tools };
  });
  return { ...value, protocol };
}

/** One tool as its server defines it now: its whole description, its input schema and its pin; null if it has none by that name. */
export async function describeMcpTool(ctx: McpContext, manifest: ConnectorManifest, remote: string): Promise<{ description: string; inputSchema: unknown; schema: string } | null> {
  const { value } = await withMcp(ctx, manifest, async (client, timeout, { secrets }) => {
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const listed = await toolsPage(client, cursor, timeout);
      const tool = listed.tools.find((t) => t.name === remote);
      if (tool) return { description: cleanText(tool.description ?? tool.title ?? tool.name, secrets), inputSchema: cleanValue(tool.inputSchema ?? null, secrets)?.value ?? { note: "its schema says too much to be shown" }, schema: pinOf(tool) };
      cursor = listed.nextCursor;
      if (!cursor) break;
    }
    return null;
  });
  return value;
}

/** What the SDK says of a call the server took up but gave no usable answer to (its time ran out, a malformed result). */
const ANSWERED = new Set<SdkErrorCode>([SdkErrorCode.RequestTimeout, SdkErrorCode.InvalidResult, SdkErrorCode.UnsupportedResultType]);

type Content = { type: string; text?: string; mimeType?: string; data?: string; uri?: string; resource?: { uri?: string; text?: string } };

const TIMED_OUT = "no answer came in time";
const FAILED_INSIDE = "it answered that it failed inside";

/**
 * How a call whose request left was lost (its answer may have been, not what it asked), or null where its server said what
 * came of it: its tool's error, its refusal, the key refused. What it said is never read for it: only the kind of answer.
 */
function lostCall(error: unknown): string | null {
  const status = statusOf(error);
  if (status !== null) return outcomeOf(status) === "not done" ? null : `it answered ${status} and no result`;
  for (const cause of causes(error)) {
    if (cause instanceof UnreadAnswer) return `its answer couldn't be read (${cause.message})`;
    if (cause instanceof ConnectorError || cause instanceof StdioUnsent || neverLeft(cause)) return null;
  }
  // (The SDK's own words for no answer in time, and for a connection that went; a protocol's error is the server's.)
  if (error instanceof ProtocolError) return error.code === ProtocolErrorCode.InternalError ? FAILED_INSIDE : null;
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.RequestTimeout) return TIMED_OUT;
    return error.code === SdkErrorCode.ConnectionClosed ? "the connection was lost before an answer came" : "its answer was no result";
  }
  if (error instanceof SyntaxError || (error as Error | null)?.name === "ZodError") return "its answer was no result";
  return lostWords(error);
}

/** A task as the tasks extension says one: its id, where it stands, how often to ask, and, once it ends, how. */
const TaskSchema = z.looseObject({
  taskId: z.string().min(1).max(512),
  status: z.enum(["working", "input_required", "completed", "failed", "cancelled"]),
  statusMessage: z.string().optional(),
  pollIntervalMs: z.number().optional(),
  ttlMs: z.number().nullable().optional(),
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number().optional(), message: z.string().optional() }).optional(),
});
type Task = z.infer<typeof TaskSchema>;
/** What a task ends with, as a tool's call would have answered: checked, since nothing but this has read it. */
const TaskResult = z.looseObject({
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional(), mimeType: z.string().optional(), data: z.string().optional(), uri: z.string().optional(), resource: z.looseObject({ uri: z.string().optional(), text: z.string().optional() }).optional() })).optional(),
  isError: z.boolean().optional(),
});
const Acknowledged = z.looseObject({});

/** How long a call was waited for, in words ("30 minutes", "3 seconds"). */
const waited = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} minute${Math.round(ms / 60_000) === 1 ? "" : "s"}` : `${Math.round(ms / 1000)} seconds`);

/** How long to wait before asking about a task again: what its server says, else half as long again as last time; 1 to 30 s. */
export const taskPace = (said: number | undefined, last: number): number => Math.min(30_000, Math.max(1_000, Number.isFinite(said) ? (said as number) : Math.round(last * 1.5)));

/** A task's standing in words, where its server gives none. */
const STANDING: Record<Task["status"], string> = { working: "Working on it", input_required: "Waiting for your answer", completed: "Done", failed: "Failed", cancelled: "Cancelled" };

const said = (value: unknown, secrets: string[]): string | null => (typeof value === "string" && value.trim() ? clip(value, 200, secrets) || null : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

const waitFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

/** What a 2026 server answers a call with that needs more before it goes on: questions, and a state it is to be given back. */
interface NeedsMore {
  resultType: "input_required";
  inputRequests?: Record<string, unknown>;
  requestState?: string;
}
const needsMore = (answer: CallResult | NeedsMore): answer is NeedsMore => (answer as NeedsMore).resultType === "input_required";
/** More questions at once than these, and none is asked. */
const MOST_AT_ONCE = 100;

/**
 * A call's answer, however many times its server needs more of you first (MCP 2026-07-28's input_required): what it asks is
 * asked of you, and the call made again with your answers and the state it gave. Only for a question that reached you: a
 * state alone, what isn't a question (a model to run, files to list) or one past those a call may ask makes it no second time.
 */
async function answeredBy(made: (more?: object) => Promise<CallResult | NeedsMore>, job: Job, stop: AbortSignal, label: string): Promise<CallResult> {
  let answer = await made();
  while (needsMore(answer)) {
    const before = job.reached();
    const asked = Object.entries(answer.inputRequests ?? {});
    const inputResponses: Record<string, unknown> = {};
    for (const [key, one] of asked.length > MOST_AT_ONCE ? [] : asked) {
      const { method, params } = (one ?? {}) as { method?: unknown; params?: Record<string, unknown> };
      inputResponses[key] = method === "elicitation/create" && job.elicit ? await job.elicit(params ?? {}, stop) : { action: "decline" };
    }
    stop.throwIfAborted();
    if (job.reached() === before) return answerOf(`${label} wanted more before it would go on, and none of it was a question you could be asked: the call wasn't made again.`);
    answer = await made({ inputResponses, ...(answer.requestState === undefined ? {} : { requestState: answer.requestState }) });
  }
  return answer;
}

type CallResult = { content?: Content[]; structuredContent?: unknown; isError?: boolean; toolResult?: unknown; _meta?: Record<string, unknown> };

/*
 * A tool's structured answer, held to the shape its tool declares (outputSchema; MCP since 2025-06-18: a client SHOULD
 * check it). The shape is read from the server when an answer has one, and kept five minutes per tool: one more request
 * now and then, and only for tools that answer so. JSON Schema 2020-12 by default; nothing it names is fetched (a
 * network $ref is never followed), and it's checked in a process of its own (mcp-shape.ts).
 */
const shapes = new Map<string, { until: number; schema: unknown }>();
const SHAPE_KEPT_MS = 5 * 60_000;

/** A server's declared shapes are read afresh (it was refreshed, or installed again). */
export function forgetShapes(connector: string): void {
  for (const key of shapes.keys()) if (key.startsWith(`${connector}\n`)) shapes.delete(key);
}

/** How long a tool's declared shape is read for, all its pages: its answer is here already, and is waiting on this. */
const SHAPE_READ_MS = 10_000;

async function declaredShape(client: Client, manifest: ConnectorManifest, remote: string, withinMs: number, stop: AbortSignal): Promise<unknown> {
  // (As you reviewed it: a package's pin is of its whole definition, its shape too.)
  const pin = Object.values(manifest.tools).find((tool) => isMcpTool(tool) && tool.remote === remote) as McpTool | undefined;
  const key = `${manifest.id}\n${manifest.origin}${manifest.mcp?.path ?? ""}\n${remote}\n${pin?.schema ?? ""}`;
  const kept = shapes.get(key);
  if (kept && kept.until > Date.now()) return kept.schema;
  let schema: unknown = null;
  let cursor: string | undefined;
  const signal = AbortSignal.any([stop, AbortSignal.timeout(withinMs)]);
  for (let page = 0; page < 20; page++) {
    const listed = await toolsPage(client, cursor, withinMs, signal);
    const tool = listed.tools.find((t) => t.name === remote);
    if (tool) {
      schema = (tool as { outputSchema?: unknown }).outputSchema ?? null;
      break;
    }
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  shapes.set(key, { until: Date.now() + SHAPE_KEPT_MS, schema });
  return schema;
}

const UNREAD_SHAPE: Shape = { shape: "unchecked", problem: "its tool's declared shape couldn't be read from the server" };

/** Whether a structured answer has its declared shape, and if not, how not (in words, clipped). */
async function shapeOf(schema: unknown, value: unknown, secrets: string[], stop: AbortSignal): Promise<Shape> {
  if (!schema || typeof schema !== "object") return { shape: "unchecked", problem: "its tool declares no shape for it" };
  // (No process of its own to be had, no check.)
  const { shape, problem } = await checkShape(schema, value, undefined, stop).catch((): Shape => ({ shape: "unchecked", problem: "it couldn't be checked here" }));
  return { shape, ...(shape === "valid" ? {} : { problem: clip(problem || "it doesn't have that shape", 300, secrets) }) };
}
const answerOf = (text: string): CallResult => ({ isError: true, content: [{ type: "text", text }] });

/**
 * A call its server answered with a task (the tasks extension): asked about at the pace it sets until it ends, what it
 * asks you on the way asked of you, and its result taken as the call's. Stopped by you, its server is asked to stop it;
 * past the longest a call is waited for, it is left to go on at the server, and the answer says so. `unknown`: why nobody
 * knows what came of what it asked, where its server doesn't say (`ours`: nor are the answer's words its own).
 */
async function followTask(
  client: Client,
  first: Task,
  o: { label: string; secrets: string[]; stop: AbortSignal; own: number; longest: number; until: number; said(p: McpProgress): void; pause(): void; resume(): void; elicit?: McpContext["elicit"]; caller?: AbortSignal },
): Promise<{ result: CallResult; unknown?: string; ours?: true }> {
  let task = first;
  let pace = taskPace(first.pollIntervalMs, 2_000 / 1.5);
  const answered = new Set<string>();
  try {
    for (;;) {
      o.said({ done: null, total: null, message: said(task.statusMessage, o.secrets) ?? STANDING[task.status] });
      if (task.status === "completed") {
        const result = TaskResult.safeParse(task.result);
        return result.success ? { result: result.data as CallResult } : { result: answerOf(`${o.label}'s task ended with no result a tool gives`), unknown: "its task ended with no result a tool gives", ours: true };
      }
      if (task.status === "failed") {
        const why = said(task.error?.message, o.secrets) ?? said(task.statusMessage, o.secrets) ?? "it didn't say why";
        return { result: answerOf(`${o.label}'s task failed: ${why}`), ...(task.error?.code === ProtocolErrorCode.InternalError ? { unknown: FAILED_INSIDE } : {}) };
      }
      if (task.status === "cancelled") return { result: answerOf(`${o.label} cancelled its task${said(task.statusMessage, o.secrets) ? `: ${said(task.statusMessage, o.secrets)}` : ""}`) };
      if (task.status === "input_required" && task.inputRequests) {
        // Each question once, however often it's listed while it waits: a form's or a page's to you, nothing else.
        const responses: Record<string, unknown> = {};
        for (const [key, asked] of Object.entries(task.inputRequests).slice(0, 8)) {
          if (answered.has(key)) continue;
          answered.add(key);
          const request = asked as { method?: unknown; params?: Record<string, unknown> };
          if (request.method === "elicitation/create") responses[key] = o.elicit ? await o.elicit(request.params ?? {}, o.stop) : { action: "decline" };
        }
        if (Object.keys(responses).length) await client.request({ method: "tasks/update", params: { taskId: task.taskId, inputResponses: responses } }, Acknowledged, { timeout: o.own, signal: o.stop });
      }
      if (Date.now() + pace > o.until) {
        const named = `its task ${clip(task.taskId, 80, o.secrets)}`;
        return { result: answerOf(`${o.label} is still working on it (${named}): Invincible stopped waiting after ${waited(o.longest)}, and the task goes on at the server.`), unknown: `it was still working on it (${named}) when Invincible stopped waiting, after ${waited(o.longest)}`, ours: true };
      }
      // (The wait between asks is ours, not the server's silence: its clock stops meanwhile.)
      o.pause();
      await waitFor(pace, o.stop);
      o.resume();
      task = await client.request({ method: "tasks/get", params: { taskId: task.taskId } }, TaskSchema, { timeout: o.own, signal: o.stop });
      pace = taskPace(task.pollIntervalMs, pace);
    }
  } catch (error) {
    // You stopped it: its server is asked to stop the task too (cooperative; a moment at most, whatever it says).
    if (o.caller?.aborted) await client.request({ method: "tasks/cancel", params: { taskId: task.taskId } }, Acknowledged, { timeout: GOODBYE_MS }).catch(() => {});
    throw error;
  }
}

/**
 * One tools/call. A tool that reports an error comes back as a result that isn't ok, not as a failure to reach it. A long
 * one says how it's going (MCP's progress) and keeps its time going while it does; one its server answers with a task
 * (MCP 2026-07-28's tasks extension) is followed until it ends. You may stop it (ctx.signal): its server is told.
 */
export async function callMcpTool(ctx: McpContext, manifest: ConnectorManifest, call: BuiltMcpCall): Promise<ConnectorResult> {
  const started = performance.now();
  let ok: boolean;
  let text: string;
  let asked = false;
  let taken = false;
  // (Whether you had stopped it as it failed: its goodbye goes on a moment after that, and a Stop in it stops nothing.)
  let stopped: boolean | null = null;
  let unknown: string | null = null;
  let over: McpTransport | undefined;
  let structured: ConnectorResult["structured"];
  // A call is held to its own time while it works: that time starts again whenever it says how it's going, and stops
  // while its question waits on you (and between asks about its task). A server that hangs is cut off as soon as ever;
  // one that works, or asks you, isn't, up to the longest a call is waited for, which nothing stops or starts again.
  const own = ctx.timeoutMs ?? 120_000;
  const longest = ctx.maxWaitMs ?? MCP_LONG_CALL_MS;
  const held = new AbortController();
  let clock: ReturnType<typeof setTimeout> | undefined;
  const run = () => void (clock = setTimeout(() => held.abort(new SdkError(SdkErrorCode.RequestTimeout, "Request timed out")), own));
  // (However often it is stopped, and whatever the server says meanwhile, it goes on only once nothing holds it.)
  let paused = 0;
  const again = () => void (held.signal.aborted || paused || (clearTimeout(clock), run()));
  const pause = () => void (paused++, clearTimeout(clock));
  const resume = () => void (paused--, again());
  // (A package's server is offered none of it, and raises none of it for itself.)
  const asks = ctx.transport ? undefined : ctx.elicit;
  const elicit: McpContext["elicit"] = asks
    ? async (params, signal) => {
        pause();
        try {
          return await asks(params, signal);
        } finally {
          resume();
        }
      }
    : undefined;
  let secrets: string[] = [];
  const going = (p: McpProgress) => {
    again();
    ctx.progress?.({ ...p, message: said(p.message, secrets) });
  };
  const stop = ctx.signal ? AbortSignal.any([held.signal, ctx.signal]) : held.signal;
  const until = Date.now() + longest;
  const limit = setTimeout(() => held.abort(new SdkError(SdkErrorCode.RequestTimeout, "Request timed out")), longest);
  try {
    run();
    const given = ctx.transport;
    const done = await withMcp(
      { ...ctx, signal: stop, ...(given ? { transport: () => (over = given()) } : {}), elicit },
      manifest,
      async (client, _timeout, job) => {
        secrets = job.secrets;
        asked = true;
        // As a request, never the SDK's callTool: that one sends the call again where the server says its headers don't
        // match (having read the tools in between), and checks its answer against the server's schema on this thread.
        const made = (more: object = {}) =>
          client.request(
            { method: "tools/call", params: { name: call.remote, arguments: call.args as Record<string, unknown>, ...more } },
            { timeout: longest, maxTotalTimeout: longest, resetTimeoutOnProgress: true, signal: stop, allowInputRequired: true, ...(given ? {} : { onprogress: (p: { progress: number; total?: number; message?: string }) => going({ done: amount(p.progress), total: amount(p.total), message: said(p.message, secrets) }) }) },
          ) as unknown as Promise<CallResult | NeedsMore>;
        const answer = await answeredBy(made, job, stop, manifest.label).catch(async (error: unknown): Promise<CallResult> => {
          // A 2025-11-25 server that can't go on until you finish something on a page of its own (-32042): asked of you as
          // any page is, and the call is to be made again once you have (the server says when it's done, not the page).
          if (!(error instanceof UrlElicitationRequiredError) || !job.elicit) throw error;
          const page = error.elicitations[0];
          const said = page ? await job.elicit({ mode: "url", url: page.url, message: page.message }, stop) : { action: "decline" as const };
          return answerOf(
            said.action === "accept"
              ? `${manifest.label} needed you to finish something on a page of its own first: you opened it. Make the call again once you've finished there.`
              : `${manifest.label} needs you to finish something on a page of its own first, and it wasn't opened.`,
          );
        });
        const task = answer._meta?.[TASK_META];
        taken = task !== undefined;
        const { result, ...came }: Awaited<ReturnType<typeof followTask>> =
          task === undefined
            ? { result: answer }
            : await followTask(client, TaskSchema.parse(task), { label: manifest.label, secrets, stop, own, longest, until, said: going, pause, resume, ...(job.elicit ? { elicit: job.elicit } : {}), ...(ctx.signal ? { caller: ctx.signal } : {}) });
        // A structured answer, held to its tool's declared shape (read from the server now, or as kept).
        // (The answer is here: however that goes, it is the call's.)
        if (result.structuredContent === undefined || result.isError) return { result, came, shape: null };
        // (What was left out of it is no word of its shape.)
        if (over?.cut) return { result, came, shape: { shape: "unchecked", problem: "its answer was too long to read whole" } satisfies Shape };
        const shape = await job.apart(async () => {
          const schema = await declaredShape(client, manifest, call.remote, Math.min(own, SHAPE_READ_MS), stop).catch(() => undefined);
          return schema === undefined ? UNREAD_SHAPE : await shapeOf(schema, result.structuredContent, secrets, stop);
        }).catch(() => UNREAD_SHAPE);
        return { result, came, shape };
      },
      { tasks: !given, once: call.class !== "read", failed: () => void (stopped = ctx.signal?.aborted === true) },
    );
    const { result, came, shape } = done.value;
    if (came.unknown && call.class !== "read") unknown = came.unknown;
    // (A read is no use in another shape. What changes something was done, whatever its answer looks like: saying it failed
    // would have it done again.)
    ok = !result.isError && (call.class !== "read" || shape?.shape !== "invalid");
    if (shape) {
      // (Its value as the answer carries it, each of its strings cleaned; too big to carry beside the body, it's in the body
      // alone. What is wrong with it may be in the server's own words: its schema's.)
      const value = over?.cut ? null : (cleanValue(result.structuredContent ?? null, secrets)?.value ?? null);
      structured = { ...shape, ...(shape.problem === undefined ? {} : { problem: clip(shape.problem, 300, secrets) }), value: JSON.stringify(value).length <= 32_000 ? value : null };
    }
    const parts = (result.content ?? []).map((c) => {
      if (c.type === "text") return c.text ?? "";
      if (c.type === "resource") return c.resource?.text ?? `[resource ${c.resource?.uri ?? ""}]`;
      if (c.type === "resource_link") return `[link ${c.uri ?? ""}]`;
      return `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ""}${c.data ? `, ${Math.round((c.data.length * 3) / 4)} bytes` : ""}]`;
    });
    text = unknown && came.ours ? "" : parts.join("\n").trim();
    if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
    if (!text && result.toolResult !== undefined) text = JSON.stringify(result.toolResult);
    if (shape?.shape === "invalid") text = `[${manifest.label}'s structured answer doesn't have the shape its tool declares (${shape.problem}): don't rely on it]\n${text}`;
  } catch (error) {
    // (You stopped it: what it asked may have been done all the same, where it changes something. Taken up as a task, only
    // what its server says came of the task is what came of it: that it won't be asked about it any more isn't.)
    stopped ??= ctx.signal?.aborted === true;
    if (asked && call.class !== "read") unknown = over?.lost ?? (stopped ? "you stopped it before an answer came" : lostCall(error) ?? (taken ? "it took it up as a task, and couldn't be asked what came of that" : null));
    // The server answered, but refused the call (unknown tool, bad arguments), or took too long, or answered what isn't
    // an answer: that is its answer. Not reaching it at all is a failure to call it.
    const answered = error instanceof ProtocolError || (error instanceof SdkError && ANSWERED.has(error.code));
    if (unknown && !answered && !stopped) throw new OutcomeUnknown(unknown);
    if (!unknown && error instanceof ConnectorError) throw error;
    if (stopped) {
      // You stopped it: that is how it ended (its server was told, and asked to stop its task where it had one).
      ok = false;
      text = unknown ? "" : `Stopped by you before ${manifest.label} answered.`;
    } else if (answered) {
      ok = false;
      // (Unknown, what is told of it beside that is its server's own words, or nothing.)
      text = unknown && (over?.lost || !(error instanceof ProtocolError)) ? "" : String((error as Error).message);
    } else throw error;
  } finally {
    clearTimeout(clock);
    clearTimeout(limit);
  }
  // (A package's answer is checked for its own secrets, over its whole text, before it is cut: mcp-stdio.ts.)
  const clean = ctx.redact && ctx.transport ? await ctx.redact(plainText(text)) : cleanText(text, secrets);
  const clipped = clean.length > 60_000;
  return {
    ok,
    status: 200,
    contentType: "text/plain",
    body: clipped ? clean.slice(0, 60_000) : clean,
    truncated: clipped,
    durationMs: Math.round(performance.now() - started),
    mcp: true,
    ...(unknown ? { unknown } : {}),
    ...(structured ? { structured } : {}),
  };
}

/** As much of one connector as the mind keeps (an event is at most 64 KB): its manifest's JSON, in characters. */
export const MCP_TOOLS_BUDGET = 48 * 1024;

/**
 * A big server's tools as the mind can keep them: their descriptions shortened, step by step, until the whole fits in
 * `budget` (as `size` measures it). Names, classes, pins and arguments stay as they are, and connector_tool reads any
 * tool in full from its server. Null when even the shortest won't fit.
 */
export function fitMcpTools(tools: Record<string, McpTool>, size: (tools: Record<string, McpTool>) => number, budget = MCP_TOOLS_BUDGET): Record<string, McpTool> | null {
  if (size(tools) <= budget) return tools;
  for (const [about, each] of [[400, 160], [240, 80], [160, 0], [100, 0]] as const) {
    const fitted: Record<string, McpTool> = {};
    for (const [name, tool] of Object.entries(tools)) {
      const params = tool.params && Object.fromEntries(Object.entries(tool.params).map(([k, { description, ...param }]) => [k, each && description ? { ...param, description: clip(description, each, []) } : param]));
      fitted[name] = { ...tool, description: clip(tool.description, about, []), ...(params ? { params } : {}) };
    }
    if (size(fitted) <= budget) return fitted;
  }
  return null;
}

export interface MergeOptions {
  /** Install only these (server names). */
  only?: string[];
  /** Your class for a tool (by server or local name); "*" for every tool you don't name, including ones classified before. */
  classes?: Record<string, ConnectorManifest["tools"][string]["class"]>;
}

export interface MergeReport {
  added: string[];
  changed: string[];
  removed: string[];
  skipped: number;
}

/**
 * Discovered tools → manifest tools. What you decided before stays: a tool keeps
 * its local name and the class you gave it. New tools start from the server's hints
 * (read-only → read, destructive → delete, otherwise outward, which asks you).
 */
export function mergeMcpTools(
  discovered: DiscoveredTool[],
  previous: ConnectorManifest["tools"],
  opts: MergeOptions = {},
): { tools: Record<string, McpTool>; report: MergeReport } {
  const before = new Map(Object.entries(previous).flatMap(([local, tool]) => (isMcpTool(tool) ? [[tool.remote, { local, tool }] as const] : [])));
  const only = opts.only?.length ? new Set(opts.only) : null;
  const wanted = discovered.filter((tool) => !only || only.has(tool.remote));
  const taken = new Set<string>();
  const tools: Record<string, McpTool> = {};
  const report: MergeReport = { added: [], changed: [], removed: [], skipped: discovered.length - wanted.length };
  // Names we already gave stay put, so standing orders and loops keep pointing at the same tool.
  for (const tool of wanted) {
    const old = before.get(tool.remote);
    if (old) taken.add(old.local);
  }
  for (const tool of wanted) {
    const old = before.get(tool.remote);
    const local = old?.local ?? localToolName(tool.remote, taken);
    taken.add(local);
    // Yours, in order: this tool by name, "*" given now, what you chose before; else the reviewed library's, else the hints'.
    const chosen = opts.classes?.[tool.remote] ?? opts.classes?.[local] ?? opts.classes?.["*"] ?? old?.tool.class ?? proposedClass(tool.hints);
    const description = findSecrets(tool.description).length ? "(the server's description was withheld: it looked like a key)" : tool.description;
    const hints = Object.keys(tool.hints).length ? { hints: tool.hints } : {};
    tools[local] = {
      remote: tool.remote,
      description,
      ...(Object.keys(tool.params).length ? { params: tool.params } : {}),
      class: chosen,
      schema: tool.schema,
      ...hints,
    };
    if (!old) report.added.push(local);
    else if (old.tool.schema !== tool.schema) report.changed.push(local);
  }
  for (const [remote, { local }] of before) if (!wanted.some((t) => t.remote === remote)) report.removed.push(local);
  return { tools, report };
}

// ---- resources and prompts --------------------------------------------------------------------------------------------

/*
 * What an MCP server offers besides tools: its resources (data it names by a URI, and templates for more) and its prompts
 * (messages it has ready for a task, by name). Each is listed and read through the same client and the same fences as a
 * tool: the pinned origin, no redirects, the size cap, its answer redacted. Their words are the server's (untrusted),
 * shown clipped; a resource read or a prompt taken goes into your chat as what it is, a file or your own words to send,
 * never acted on by itself.
 */

/** A resource as the node shows it: its address whole, its words clipped. */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}
/** A template for resources (RFC 6570): what you fill in to name one. */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}
export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments: { name: string; description?: string; required?: boolean }[];
}

/** A resource's address: at most 2048 characters, no spaces or control characters. */
export const MCP_URI = /^[^\s\u0000-\u001f\u007f]{1,2048}$/u;
/** At most so many of each, from at most ten pages. */
const MCP_LISTED = 200;

const text = (value: unknown, max: number, secrets: string[]): string | undefined => (typeof value === "string" && value.trim() ? clip(value, max, secrets) || undefined : undefined);
/** A listing, a resource or a prompt asks you nothing: only a call of a tool may. */
const unasking = ({ elicit: _, ...ctx }: McpContext): McpContext => ctx;

/** Every page of a list (at most ten, at most 200 items), and how long the server says the first stays fresh (ttlMs). */
async function listed(client: Client, method: "resources/list" | "resources/templates/list" | "prompts/list", key: string, timeout: number): Promise<{ items: Record<string, unknown>[]; ttlMs: number | null }> {
  const items: Record<string, unknown>[] = [];
  let ttlMs: number | null = null;
  let cursor: string | undefined;
  for (let page = 0; page < 10 && items.length < MCP_LISTED; page++) {
    const answer = (await client.request({ method, params: cursor ? { cursor } : {} }, { timeout })) as Record<string, unknown>;
    if (page === 0 && typeof answer.ttlMs === "number" && Number.isFinite(answer.ttlMs)) ttlMs = Math.max(0, answer.ttlMs);
    for (const item of Array.isArray(answer[key]) ? (answer[key] as unknown[]) : []) if (item && typeof item === "object") items.push(item as Record<string, unknown>);
    cursor = typeof answer.nextCursor === "string" ? answer.nextCursor : undefined;
    if (!cursor) break;
  }
  return { items: items.slice(0, MCP_LISTED), ttlMs };
}

/** A server's resources and resource templates, listed now (none where it says it has none). */
export async function listMcpResources(ctx: McpContext, manifest: ConnectorManifest): Promise<{ resources: McpResource[]; templates: McpResourceTemplate[]; ttlMs: number | null }> {
  const { value } = await withMcp(unasking(ctx), manifest, async (client, timeout, { secrets }) => {
    if (!client.getServerCapabilities()?.resources) return { resources: [], templates: [], ttlMs: null };
    const found = await listed(client, "resources/list", "resources", timeout);
    // (Templates are optional in a server: one that lists none, or doesn't know the method, has none.)
    const shapes = await listed(client, "resources/templates/list", "resourceTemplates", timeout).catch(() => ({ items: [], ttlMs: null }));
    const resources = found.items.flatMap((r): McpResource[] => {
      if (typeof r.uri !== "string" || !MCP_URI.test(r.uri) || !usable(r.uri, secrets)) return [];
      return [{ uri: r.uri, name: text(r.name, 128, secrets) ?? r.uri.slice(0, 128), ...optional({ title: text(r.title, 128, secrets), description: text(r.description, 300, secrets), mimeType: text(r.mimeType, 100, secrets) }), ...(typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0 ? { size: Math.round(r.size) } : {}) }];
    });
    const templates = shapes.items.flatMap((t): McpResourceTemplate[] => {
      if (typeof t.uriTemplate !== "string" || !MCP_URI.test(t.uriTemplate) || !usable(t.uriTemplate, secrets)) return [];
      return [{ uriTemplate: t.uriTemplate, name: text(t.name, 128, secrets) ?? t.uriTemplate.slice(0, 128), ...optional({ title: text(t.title, 128, secrets), description: text(t.description, 300, secrets), mimeType: text(t.mimeType, 100, secrets) }) }];
    });
    return { resources, templates, ttlMs: found.ttlMs };
  });
  return value;
}

/** A server's prompts, listed now (none where it says it has none). */
export async function listMcpPrompts(ctx: McpContext, manifest: ConnectorManifest): Promise<{ prompts: McpPrompt[]; ttlMs: number | null }> {
  const { value } = await withMcp(unasking(ctx), manifest, async (client, timeout, { secrets }) => {
    if (!client.getServerCapabilities()?.prompts) return { prompts: [], ttlMs: null };
    const found = await listed(client, "prompts/list", "prompts", timeout);
    const prompts = found.items.flatMap((p): McpPrompt[] => {
      if (typeof p.name !== "string" || !/^.{1,128}$/u.test(p.name) || !usable(p.name, secrets)) return [];
      const args = (Array.isArray(p.arguments) ? p.arguments : []).slice(0, 16).flatMap((a: { name?: unknown; description?: unknown; required?: unknown }) =>
        typeof a?.name === "string" && /^.{1,64}$/u.test(a.name) && usable(a.name, secrets) ? [{ name: a.name, ...optional({ description: text(a.description, 200, secrets) }), ...(a.required === true ? { required: true } : {}) }] : [],
      );
      return [{ name: p.name, ...optional({ title: text(p.title, 128, secrets), description: text(p.description, 300, secrets) }), arguments: args }];
    });
    return { prompts, ttlMs: found.ttlMs };
  });
  return value;
}

const optional = <T extends Record<string, unknown>>(fields: T): Partial<T> => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<T>;

/** What goes into your chat from a server: a text (UTF-8) or a picture, as an attachment would carry it. */
export type McpFile = { name: string; type: "text/plain"; text: string; truncated: boolean } | { name: string; type: "image/png" | "image/jpeg" | "image/webp" | "image/gif"; data: string };

type Part = { uri?: unknown; mimeType?: unknown; text?: unknown; blob?: unknown };

/** Text clipped to what a text attachment carries (256 KB of UTF-8), and whether it was. */
function sized(words: string): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(words);
  if (bytes.length <= ATTACHMENT_LIMITS.textBytes) return { text: words, truncated: false };
  const cut = new TextDecoder().decode(bytes.slice(0, ATTACHMENT_LIMITS.textBytes - 64)).replace(/\uFFFD$/u, "");
  return { text: `${cut}\n[… clipped: the whole was ${Math.round(bytes.length / 1024)} KB]`, truncated: true };
}

/** A resource's contents as one file: a picture when it is one picture alone, else its texts (and what isn't text, said). */
function fileOf(named: string, parts: Part[], secrets: string[]): McpFile {
  const name = clip(named, 128, secrets) || "file";
  const blobs = parts.filter((p) => typeof p.blob === "string");
  if (parts.length === 1 && blobs.length === 1) {
    const bytes = Buffer.from(String(blobs[0]!.blob), "base64");
    const picture = pictureType(bytes);
    if (picture && bytes.length <= ATTACHMENT_LIMITS.imageBytes) return { name, type: picture, data: bytes.toString("base64") };
  }
  const words = parts
    .map((p) => {
      const what = typeof p.mimeType === "string" ? clip(p.mimeType, 100, secrets) : "";
      const head = parts.length > 1 ? `--- ${typeof p.uri === "string" ? clip(p.uri, 300, secrets) : name}${what ? ` (${what})` : ""} ---\n` : "";
      if (typeof p.text === "string") return `${head}${p.text}`;
      if (typeof p.blob === "string") return `${head}[${what || "binary"}, ${Math.round((p.blob.length * 3) / 4)} bytes: not text, so not shown]`;
      return head;
    })
    .join("\n\n");
  return { name, type: "text/plain", ...sized(cleanText(words, secrets)) };
}

/** One resource, read now: what goes into your chat (a text or a picture), cleaned of keys and clipped to an attachment's size. */
export async function readMcpResource(ctx: McpContext, manifest: ConnectorManifest, uri: string): Promise<{ file: McpFile; parts: number }> {
  if (!MCP_URI.test(uri)) throw new ConnectorError("a resource's address is at most 2048 characters, with no spaces or control characters");
  const { value, key } = await withMcp(unasking(ctx), manifest, async (client, timeout) => (await client.readResource({ uri }, { timeout, cacheMode: "bypass" })) as { contents?: Part[] });
  const parts = (value.contents ?? []).slice(0, 64);
  if (!parts.length) throw new ConnectorError(`${manifest.label} has nothing at ${uri.slice(0, 200)}`);
  return { file: fileOf(uri, parts, keyForms(key)), parts: parts.length };
}

/**
 * One prompt, taken now with your arguments: its messages as words for your message box (the server's, untrusted: you
 * read and send them, or not), and what it embeds (a resource, a picture) as files to go with them.
 */
export async function getMcpPrompt(ctx: McpContext, manifest: ConnectorManifest, name: string, args: Record<string, string>): Promise<{ description?: string; text: string; files: McpFile[] }> {
  const { value, key } = await withMcp(unasking(ctx), manifest, async (client, timeout) =>
    (await client.getPrompt({ name, arguments: args }, { timeout })) as { description?: unknown; messages?: { role?: unknown; content?: Part & { type?: unknown; data?: unknown; resource?: Part; name?: unknown } }[] },
  );
  const secrets = keyForms(key);
  const said: string[] = [];
  const files: McpFile[] = [];
  for (const message of (value.messages ?? []).slice(0, 32)) {
    const c = message.content ?? {};
    const who = message.role === "assistant" ? "(as the assistant) " : "";
    if (c.type === "text" && typeof c.text === "string") said.push(`${who}${c.text}`);
    else if (c.type === "resource" && c.resource) files.push(fileOf(typeof c.resource.uri === "string" ? c.resource.uri : `${name} resource`, [c.resource], secrets));
    else if (c.type === "image" && typeof c.data === "string") files.push(fileOf(`${name} picture`, [{ blob: c.data, mimeType: c.mimeType }], secrets));
    else if (c.type === "resource_link" && typeof c.uri === "string") said.push(`${who}[${(typeof c.name === "string" && clip(c.name, 128, secrets)) || "link"}: ${clip(c.uri, 300, secrets)}]`);
  }
  const words = sized(cleanText(said.join("\n\n"), secrets));
  return { ...optional({ description: text(value.description, 300, secrets) }), text: words.text, files: files.slice(0, ATTACHMENT_LIMITS.perMessage) };
}
