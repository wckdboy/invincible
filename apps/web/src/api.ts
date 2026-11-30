import type { ChatStreamEvent } from "@invincible/core";
import { utf8 } from "@invincible/core/bytes";
import { type DesktopFrame, DesktopFrames } from "@invincible/core/desktop-frames";
import { outcomeKnown } from "@invincible/core/change-key";
import { judgeNodeProof, nodeChallenge, type NodeProven, readsLate, signRequest, ZONE_HEADER } from "@invincible/core/request-auth";
import type { DeviceId } from "@invincible/core/identity";
import { type BrowserIdentity, saveIdentity, signerFor } from "./identity.ts";
import { macApp, macRequest, nodeHost } from "./lib/mac-app.ts";
import type { Once } from "./lib/once.ts";
import { MAY_HAVE } from "./lib/unknown.ts";
import type { WhoAmI } from "./types.ts";

/*
 * Every /api request is signed with this browser's device key over
 * (method, path, time, nonce, body hash) and the node it is for, the one that proved
 * it is (provenWhoami), and sent with exactly those bytes.
 * Requests always go to this page's own origin (HTTPS via tailscale serve). In the Mac app the page makes none: the app
 * makes each, signed for the node it pinned, and hands the answer back (lib/mac-app.ts macRequest).
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The node's clock (from its Date header), to tell a skewed device clock from a revoked key. */
    readonly serverTime: number | null = null,
    /** What an input it refused was refused for, by field (its path and why: never the value, which the node never sends). */
    readonly issues: readonly Issue[] = [],
    /** True when an edge proxy such as Cloudflare Access intercepted the request because its browser session expired. */
    readonly accessExpired: boolean = false,
    /** Nothing here is the node's own word: no answer came, or a proxy answered for a node that's away (its status, if it gave one). */
    readonly away: boolean = status === 0,
    /** A change that may have gone through: it was sent, and nobody knows what came of it (mayHaveDone). */
    readonly unknown: boolean = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Whether a change that failed may have gone through all the same: its answer was lost (the node went away, its deadline
 * passed, the answer was cut off), so nobody knows what came of it. One the node refused, or one called off here, hasn't
 * been said to.
 */
export const mayHaveDone = (error: unknown): boolean => error instanceof ApiError && error.unknown;

/** One thing a refused input was refused for: where in it (its path, as "remotes.0.url") and why, in the node's words. */
export interface Issue {
  path: string;
  message: string;
}

/** What a refusal says, read as the node said it: its issues (where and why, never a value), else its own words. */
export function refusalOf(payload: { error?: unknown; issues?: unknown }, fallback: string): { message: string; issues: Issue[] } {
  const issues = (Array.isArray(payload.issues) ? payload.issues : [])
    .flatMap((one: { path?: unknown; message?: unknown }): Issue[] =>
      typeof one?.message === "string" ? [{ path: (Array.isArray(one.path) ? one.path : []).filter((part) => typeof part === "string" || typeof part === "number").join("."), message: one.message.slice(0, 300) }] : [],
    )
    .slice(0, 12);
  const error = typeof payload.error === "string" ? payload.error : null;
  // (The node's "invalid input" is its issues' to say: what each is refused for, the first first.)
  return { message: issues.length && (!error || error === "invalid input") ? issues.map((one) => one.message).join("; ") : (error ?? fallback), issues };
}

/** True when the node doesn't have this feature (yet): unknown route, or a capability it lacks. */
export const isUnavailable = (error: unknown): boolean => error instanceof ApiError && (error.status === 404 || error.status === 424 || error.status === 501);

export const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === "AbortError";

type Handler = (error: ApiError) => void;
let onUnauthorized: Handler = () => {};
let onAccessExpired: () => void = () => {};
let onNetwork: (ok: boolean) => void = () => {};
/** How many requests the node has answered, and how many found nobody there. */
const heard = { answered: 0, nobody: 0 };
const network = (ok: boolean): void => {
  heard[ok ? "answered" : "nobody"] += 1;
  onNetwork(ok);
};
export const setUnauthorizedHandler = (handler: Handler): void => {
  onUnauthorized = handler;
};
/** Called when an edge proxy such as Cloudflare Access intercepted an API request because its browser session expired. */
export const setAccessExpiredHandler = (handler: () => void): void => {
  onAccessExpired = handler;
};
/** Called with false when a request fails at the network layer, true when one succeeds. */
export const setNetworkHandler = (handler: (ok: boolean) => void): void => {
  onNetwork = handler;
};

let onUnknown: () => Promise<boolean> = async () => false;
/** Called when a change's answer was lost, before its failure is said (and so before its button is let go): it reads
 * again what's shown, and says whether that ended in time. Whether it could be read is what its requests came to. */
export const setUnknownHandler = (handler: () => Promise<boolean>): void => {
  onUnknown = handler;
};

/**
 * How long the node has, in ms. `begin`: for its answer to begin. A link that died under an open app (a half-open
 * connection, a phone between networks) answers nothing and refuses nothing; the node begins every JSON answer within a
 * second, whatever its work takes (its early heads: server.ts, HEAD_WITHIN_MS), so one that hasn't begun in twenty has
 * nobody behind it, and every page stood on its skeletons for ever. `still`: for an answer that has begun to go on; the
 * node sends a space every ten seconds until it is whole, so three missed. `uplink`: the slowest way up that counts as
 * one, in bytes a ms (32 KB a second), for what is sent first. What answers as it answers (events, a file's bytes, a
 * stream) has none to begin: the live stream tells a dead link by its beats (lib/live-link.ts).
 */
export const LIMITS = { begin: 20_000, still: 30_000, uplink: 32 } as const;
export type Limits = { readonly [limit in keyof typeof LIMITS]: number };

/** A gateway error that isn't the node's own (the node always answers in JSON): the proxy in front of it. */
const fromProxy = (response: Response): boolean =>
  (response.status === 502 || response.status === 503 || response.status === 504) && !(response.headers.get("content-type") ?? "").includes("application/json");

/**
 * Cloudflare Access (or a similar authenticating edge in front of `/api/*`) answers an expired browser session with a
 * cross-origin login redirect (`opaqueredirect` under `redirect: "manual"`, or 3xx pointing at `cloudflareaccess.com`
 * / `/cdn-cgi/access/`) or a non-JSON 403 carrying `cf-mitigated`. That is NOT a revoked device key.
 */
export function isAccessExpired(response: Response): boolean {
  if (response.type === "opaqueredirect") return true;
  const ct = (response.headers.get("content-type") ?? "").toLowerCase();
  const isJson = ct.includes("application/json");
  if (response.status >= 300 && response.status < 400) {
    const loc = (response.headers.get("location") ?? "").toLowerCase();
    return loc.includes("cloudflareaccess.com") || loc.includes("/cdn-cgi/access/");
  }
  if (!isJson && response.status === 403) {
    return Boolean(response.headers.get("cf-mitigated"));
  }
  return false;
}

/** This device's time zone as the node reads it (core's ZONE_HEADER), or nothing where the browser doesn't say. */
function zoneHeader(): Record<string, string> {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone ? { [ZONE_HEADER]: zone } : {};
  } catch {
    return {};
  }
}

/** `named`: signed for the node this browser pinned (when it pinned one); false, as before, for none (whoami's proof).
 * `limits`: how long its answer has to begin (LIMITS; null, as long as it takes), past which it fails as the node being
 * away. */
async function signedFetch(identity: BrowserIdentity, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal, named = true, limits: Limits | null = null): Promise<Response> {
  const bytes = body === undefined ? new Uint8Array() : utf8(JSON.stringify(body));
  const late = limits ? new AbortController() : null;
  const timer = late ? setTimeout(() => late.abort(), limits!.begin + bytes.length / limits!.uplink) : null;
  // (AbortSignal.any is in every browser the page runs in: its stylesheet's light-dark() came to Safari and Chrome after it.)
  const asked = late ? (signal ? AbortSignal.any([signal, late.signal]) : late.signal) : signal;
  let response: Response;
  try {
    if (identity.mac) {
      // The app makes it, signed there for the node it pinned (the page holds no key and asks the network for nothing).
      response = await macRequest(method, path, method === "GET" ? undefined : bytes, asked);
    } else {
      const headers = await signRequest(identity.device, signerFor(identity), method, path, bytes, Date.now(), named ? (identity.node as DeviceId | undefined) : undefined);
      response = await fetch(`${location.origin}${path}`, {
        method,
        // This device's time zone, for the time it says it is in an answer to you (beside the signature: only a hint).
        headers: { ...headers, ...zoneHeader(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: method === "GET" ? undefined : bytes,
        signal: asked,
        cache: "no-store",
        redirect: "manual",
      });
    }
  } catch (error) {
    if (late?.signal.aborted && !signal?.aborted) {
      network(false);
      throw new ApiError(0, `No answer from ${nodeHost()} within ${Math.round((limits!.begin + bytes.length / limits!.uplink) / 100) / 10} s`);
    }
    if (!isAbort(error)) network(false);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (fromProxy(response)) {
    // `tailscale serve` answering for a node that's restarting or down: the node is away, not refusing.
    network(false);
    await response.body?.cancel().catch(() => {});
    throw new ApiError(response.status, `Your agent's node isn't answering (${response.status}). It may be restarting.`, null, [], false, true);
  }
  if (isAccessExpired(response)) {
    // An expired Cloudflare Access cookie is an edge session expiry, never a revoked device key.
    await response.body?.cancel().catch(() => {});
    onAccessExpired();
    throw new ApiError(response.status || 401, "Cloudflare Access session expired. Reload to sign in again.", null, [], true);
  }
  network(true);
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { error?: string; issues?: unknown };
    const date = Date.parse(response.headers.get("date") ?? "");
    const said = refusalOf(payload, `${response.status} ${response.statusText}`);
    const error = new ApiError(response.status, said.message, Number.isFinite(date) ? date : null, said.issues);
    if (response.status === 401) onUnauthorized(error);
    throw error;
  }
  return response;
}

/** A JSON answer, read to its end: one that stands still for `still` ms, its spaces too, has gone (LIMITS). */
async function jsonOf(response: Response, still: number): Promise<unknown> {
  if (!response.body) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stood = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), still)));
      const part = await Promise.race([reader.read(), stood]).finally(() => clearTimeout(timer));
      if (!part) {
        void reader.cancel().catch(() => {});
        throw new ApiError(0, `${nodeHost()} stopped answering`);
      }
      if (part.done) break;
      text += decoder.decode(part.value, { stream: true });
    }
  } catch (error) {
    if (!isAbort(error)) network(false);
    throw error;
  }
  return JSON.parse(text + decoder.decode());
}

/**
 * A change that failed, as its place is told it. Where nobody knows what came of it, that it may have gone through: said
 * once what's shown has been read again (onUnknown), so that whoever let go of its button can see. `once`: it was sent
 * with a key, and sending it again does nothing twice.
 */
async function failedChange(error: unknown, once: boolean): Promise<unknown> {
  const status = error instanceof ApiError ? error.status : 0;
  // (Only what the network does is nobody's word: a key that couldn't sign, say, failed before anything was sent.)
  const lost = error instanceof ApiError ? !error.accessExpired && !outcomeKnown(status, !error.away) : error instanceof TypeError || error instanceof SyntaxError || (error instanceof DOMException && error.name === "NetworkError");
  if (!lost) return error;
  const before = { ...heard };
  const read = (await onUnknown().catch(() => false)) && heard.answered > before.answered && heard.nobody === before.nobody;
  const why = error instanceof ApiError ? error.message.split(/ within |\. /)[0]! : `No answer from ${nodeHost()}`;
  const then = once ? "Sending it again won't do it twice." : read ? "What's shown has been read again since: look before you do it again." : "Look once it answers, before you do it again.";
  return new ApiError(status, `${why}, ${MAY_HAVE}. ${then}`, null, [], false, true, true);
}

/** A file the node sent as bytes, with how it said to treat them. */
export interface Bytes {
  data: Uint8Array;
  /** The node's content type (it decides what may be shown inline). */
  type: string;
}

/**
 * The POSTs that change nothing: they leave what the places showed as it was (and keep their own answers), where any
 * other POST forgets it all. Every route whose scope is a reading one, and these few that read under another scope:
 * the doctor (it changes nothing), watching a turn, opening a kept chat, listing sandboxes, a task's trail and its steps,
 * a room, watching an agent's desktop, an account's repositories, its sign-in's state, and resolving a GitHub username
 * for Easy Connect.
 * api.test.ts holds the list to the routes. Kept here, not read from the routes, so the app's bundle carries no schema.
 */
export const READS_UNDER_OTHER_SCOPES = ["/api/doctor", "/api/turns/attach", "/api/conversations/get", "/api/sandboxes/list", "/api/team/trail", "/api/team/steps", "/api/team/room", "/api/team/desktop/stream", "/api/accounts/repositories", "/api/accounts/sign-in/state", "/api/connect/sso/github-user"] as const;
export const READING_POSTS: ReadonlySet<string> = new Set([
  ...READS_UNDER_OTHER_SCOPES,
  "/api/team/overview",
  "/api/a2a/task",
  "/api/memories/search",
  "/api/providers/models",
  "/api/place",
  "/api/loops/runs",
  "/api/away",
  "/api/heartbeat",
  "/api/usage",
  "/api/artifacts/file",
  "/api/archive/search",
  "/api/archive/entry",
  "/api/archive/file",
  "/api/skills/get",
  "/api/notify/subscribe",
  "/api/notify/apple",
  "/api/notify/activity",
  "/api/notify/collect/on",
  "/api/notify/collect",
  "/api/notify/unsubscribe",
  "/api/notify/test",
]);

/** At most this many places' last answers are kept. */
const KEPT_ANSWERS = 64;

export interface Api {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  /**
   * What this address answered last this session, for a GET or a POST that changes nothing (by what it was asked):
   * undefined when nothing yet, or something changed since. A place shows it at once on a revisit and asks again;
   * anything you change through a POST forgets it all.
   */
  peek<T>(path: string, body?: unknown): T | undefined;
  /** One that changes something and whose answer was lost fails as one that may have gone through (mayHaveDone), once what's shown has been read again. */
  post<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  /** A change that isn't safe to repeat, sent with a key so that it happens once however often it is sent (lib/once.ts): `one` is its place's. */
  once<T>(one: Once, path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  /** A POST whose answer is bytes (an artifact's file), not JSON. */
  bytes(path: string, body: unknown, signal?: AbortSignal): Promise<Bytes>;
  chat(body: unknown, signal: AbortSignal): AsyncGenerator<ChatStreamEvent>;
  /** A POST that answers with a turn's events (watching a turn the node runs, a side question). Aborting the signal ends the watching, never the turn. */
  events(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<ChatStreamEvent>;
  /** A POST that answers with events of another kind (a terminal's screen). Aborting the signal ends the watching. */
  stream<T>(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<T>;
  /** A POST that answers with an agent's desktop as it is (teamDesktopStream): its frames, whole, as they come. Aborting the signal ends the watching. */
  frames(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<DesktopFrame>;
  /**
   * A GET that answers with events as they come (the node's live stream): `alive` is told of everything that arrives,
   * its keep-alives too, so a stream gone quiet can be told from a dead one. Aborting the signal ends it.
   */
  listen<T>(path: string, signal: AbortSignal, alive?: () => void): AsyncGenerator<T>;
}

/**
 * A long-running answer (creating a sandbox, keeping its work) has already sent
 * 200 when the work fails, so the failure arrives as exactly `{ error, status }`.
 */
function lateError(payload: unknown): ApiError | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as { error?: unknown; status?: unknown };
  return Object.keys(p).length === 2 && typeof p.error === "string" && typeof p.status === "number" ? new ApiError(p.status, p.error) : null;
}

/**
 * Whoami, proven: asked with a fresh challenge, which the node answers by signing it with the key its id is (the slice
 * 8 note's item 11). Signed for no node (whoami's is always taken), so another node at this address still says which
 * it is. The first proof pins the node, and what this browser signs names it from then on; a proof of another node, or
 * one that fails, is said (`proven`), and the caller goes no further. A node from before, which proves nothing, is
 * spoken to as before.
 */
export async function provenWhoami(identity: BrowserIdentity, signal?: AbortSignal): Promise<{ whoami: WhoAmI; proven: NodeProven }> {
  const challenge = nodeChallenge();
  const response = await signedFetch(identity, "GET", `/api/whoami?challenge=${challenge}`, undefined, signal, false);
  const whoami = (await response.json()) as WhoAmI;
  const proven = judgeNodeProof(identity.node, whoami, challenge);
  if (proven.kind === "pin") {
    identity.node = proven.node;
    // Kept for this visit even where the store can't be written just now: the next start pins it again, from its first
    // proven whoami, as a browser paired before this does.
    await saveIdentity(identity).catch(() => {});
  }
  return { whoami, proven };
}

export function apiFor(identity: BrowserIdentity, limits: Limits = LIMITS): Api {
  async function* stream<T>(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<T> {
    const response = await signedFetch(identity, "POST", path, body, signal);
    if (!response.body) return;
    for await (const data of sseData(response.body)) {
      try {
        yield JSON.parse(data) as T;
      } catch {
        /* ignore malformed frames */
      }
    }
  }
  // What each address answered last (api.peek), forgotten whole by anything that changes something.
  const kept = new Map<string, unknown>();
  const keyOf = (path: string, body?: unknown) => (body === undefined ? path : `${path} ${JSON.stringify(body)}`);
  const keep = (key: string, answer: unknown) => {
    kept.delete(key);
    kept.set(key, answer);
    if (kept.size > KEPT_ANSWERS) kept.delete(kept.keys().next().value!);
  };
  const reading = (path: string) => READING_POSTS.has(path.split("?")[0]!);
  const changing = (path: string) => {
    if (!reading(path)) kept.clear();
  };
  // A read asked for with no signal (ahead of a tap: lib/prefetch.ts) while it's on its way is shared by whoever asks
  // for the same; one asked for with a signal, which may end it, is never shared.
  const flying = new Map<string, Promise<unknown>>();
  const share = <T>(key: string, signal: AbortSignal | undefined, ask: () => Promise<T>): Promise<T> => {
    const on = flying.get(key);
    if (on) return on as Promise<T>;
    const asking = ask();
    if (!signal) {
      flying.set(key, asking);
      void asking.finally(() => flying.get(key) === asking && flying.delete(key)).catch(() => {});
    }
    return asking;
  };
  const events = (path: string, body: unknown, signal: AbortSignal) => {
    changing(path);
    return stream<ChatStreamEvent>(path, body, signal);
  };
  async function* frames(path: string, body: unknown, signal: AbortSignal): AsyncGenerator<DesktopFrame> {
    changing(path);
    const response = await signedFetch(identity, "POST", path, body, signal);
    if (!response.body) return;
    const reader = response.body.getReader();
    const parser = new DesktopFrames();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield* parser.push(value);
      }
    } finally {
      // (The watcher stopping reading is its leaving: the node ends the encoder when the last one goes.)
      await reader.cancel().catch(() => {});
    }
  }
  async function* listen<T>(path: string, signal: AbortSignal, alive?: () => void): AsyncGenerator<T> {
    const response = await signedFetch(identity, "GET", path, undefined, signal);
    if (!response.body) return;
    for await (const data of sseData(response.body, alive)) {
      try {
        yield JSON.parse(data) as T;
      } catch {
        /* ignore malformed frames */
      }
    }
  }
  /** A JSON route's answer; a failure that came after it began, thrown as the refusal it is. */
  const answer = async (method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> => {
    const payload = await jsonOf(await signedFetch(identity, method, method === "GET" ? readsLate(path) : path, body, signal, true, limits), limits.still);
    const late = lateError(payload);
    if (late) throw late;
    return payload;
  };
  const change = async (path: string, body: unknown, signal: AbortSignal | undefined, once: boolean): Promise<unknown> => {
    changing(path);
    try {
      return await answer("POST", path, body, signal);
    } catch (error) {
      throw await failedChange(error, once);
    }
  };
  return {
    get<T>(path: string, signal?: AbortSignal) {
      const key = keyOf(path);
      return share(key, signal, async () => {
        const said = (await answer("GET", path, undefined, signal)) as T;
        keep(key, said);
        return said;
      });
    },
    peek: <T>(path: string, body?: unknown) => kept.get(keyOf(path, body)) as T | undefined,
    post<T>(path: string, body: unknown = {}, signal?: AbortSignal) {
      if (!reading(path)) return change(path, body, signal, false) as Promise<T>;
      return share(keyOf(path, body), signal, async () => {
        const said = (await answer("POST", path, body, signal)) as T;
        keep(keyOf(path, body), said);
        return said;
      });
    },
    async once<T>(one: Once, path: string, body: Record<string, unknown>, signal?: AbortSignal) {
      try {
        const said = (await change(path, { ...body, key: one.keyFor(path, body) }, signal, true)) as T;
        one.settled();
        return said;
      } catch (error) {
        // (Called off on its way, it may have gone through too: it stays the same change.)
        if (!mayHaveDone(error) && !isAbort(error)) one.settled();
        throw error;
      }
    },
    async bytes(path: string, body: unknown, signal?: AbortSignal) {
      changing(path);
      const response = await signedFetch(identity, "POST", path, body, signal);
      return { data: new Uint8Array(await response.arrayBuffer()), type: response.headers.get("content-type") ?? "application/octet-stream" };
    },
    chat: (body: unknown, signal: AbortSignal) => events("/api/chat", body, signal),
    events,
    stream,
    frames,
    listen,
  };
}

/** Server-sent events reader; skips ": keep-alive" comments, though `alive` hears of everything that arrives. */
export async function* sseData(body: ReadableStream<Uint8Array>, alive?: () => void): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      alive?.();
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split("\n")) {
          if (line.startsWith("data:")) yield line.slice(5).trimStart();
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** How long a pairing request may take before the page says it can't reach the node. */
export const PAIR_TIMEOUT_MS = 12_000;

/**
 * Unauthenticated pairing endpoints (the invite proof is the credential). Never waits
 * forever: a stalled connection (Tailscale reconnecting, a phone changing networks) or
 * an unreachable node becomes ApiError(0), which callers treat as "retry, and say so".
 */
export async function pairPost<T>(path: "/link/pair/request" | "/link/pair/status", body: unknown, timeoutMs = PAIR_TIMEOUT_MS): Promise<T> {
  let response: Response;
  let payload: T & { error?: string };
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    // (In the Mac app the app asks it, as it asks everything of the node: the page asks the network for nothing.)
    response = macApp()
      ? await macRequest("POST", path, utf8(JSON.stringify(body)), signal)
      : await fetch(`${location.origin}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal });
    payload = (await response.json().catch(() => ({}))) as T & { error?: string };
  } catch (error) {
    const timedOut = error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ApiError(0, timedOut ? `No answer from ${nodeHost()} within ${Math.round(timeoutMs / 1000)} s` : `Can't reach ${nodeHost()}`);
  }
  if (!response.ok) throw new ApiError(response.status, payload.error ?? `${response.status}`);
  return payload;
}

/** Unauthenticated Easy Connect endpoints (`/connect/*`): same-origin, never cached, never following cross-origin redirects. */
async function connectRequest<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = PAIR_TIMEOUT_MS): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${location.origin}${path}`, {
      method,
      headers: method === "POST" ? { "content-type": "application/json" } : undefined,
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new ApiError(0, timedOut ? `No answer from ${location.host} within ${Math.round(timeoutMs / 1000)} s` : `Can't reach ${location.host}`);
  }
  if (isAccessExpired(response)) {
    await response.body?.cancel().catch(() => {});
    throw new ApiError(response.status || 401, "Cloudflare Access session required.", null, [], true);
  }
  const payload = (await response.json().catch(() => ({}))) as T & { error?: string; issues?: unknown };
  if (!response.ok) {
    const date = Date.parse(response.headers.get("date") ?? "");
    const said = refusalOf(payload, `${response.status} ${response.statusText}`);
    throw new ApiError(response.status, said.message, Number.isFinite(date) ? date : null, said.issues);
  }
  return payload;
}

export const connectGet = <T>(path: "/connect/methods", timeoutMs = PAIR_TIMEOUT_MS): Promise<T> =>
  connectRequest<T>("GET", path, undefined, timeoutMs);

export const connectPost = <T>(
  path: "/connect/sso/start" | "/connect/sso/finish" | "/connect/sso/cloudflare/verify",
  body: unknown,
  timeoutMs = PAIR_TIMEOUT_MS,
): Promise<T> => connectRequest<T>("POST", path, body, timeoutMs);

/**
 * Can this device reach the node right now? A deliberately empty status request: any
 * answer at all (it's refused as malformed) proves the path works. Never cached (POST),
 * so a page the service worker served from cache can't pretend to be connected.
 */
export async function nodeReachable(timeoutMs = 6000): Promise<boolean> {
  try {
    await pairPost("/link/pair/status", {}, timeoutMs);
    return true;
  } catch (error) {
    return !(error instanceof ApiError && error.status === 0);
  }
}
