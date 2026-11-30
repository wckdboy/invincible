import { lookup } from "node:dns/promises";
import { addressKind, type AddressKind, localName, loopbackHost } from "@invincible/core/a2a";

/*
 * Where A2A's calls may go, and how they are read. Every address is judged by what its host resolves to, just before
 * the call: an outside agent's (its card, its keys, its service) on the internet unless you said it is on a network of
 * yours, and never at this machine's link-local addresses (a cloud's metadata service) whatever you said; a push
 * notification's on the internet alone, over https. No redirect is followed, no answer in a coding is read (a few hundred
 * bytes of one can be gigabytes), every answer is capped, and a call that takes too long is ended. A call that fails is
 * said in this node's own words, never in what the failure says (which can name a header's value).
 *
 * Residual: the host is resolved here and again by the call itself, so a name whose answer changes between the two (DNS
 * rebinding, with a zero TTL) could pass the check and be called at another address. The window is one call's.
 */

export type Resolve = (host: string) => Promise<string[]>;

export const systemResolve: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** What a network of yours may be: your LAN, your tailnet, this machine. Never link-local, never nothing. */
const YOURS: ReadonlySet<AddressKind> = new Set(["loopback", "private", "shared"]);

export class A2ANetError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

/**
 * Whether a call may go to `url` now. `yours`: you said the agent is on a network of yours (its addresses may be
 * private); `httpsOnly`: plain http isn't taken even on this machine (a push notification's address).
 */
export async function mayCall(url: URL, opts: { yours: boolean; resolve: Resolve; httpsOnly?: boolean }): Promise<void> {
  if (url.username || url.password) throw new A2ANetError("an address with a name or password in it is never called", 400);
  if (url.protocol !== "https:") {
    if (opts.httpsOnly || url.protocol !== "http:" || !loopbackHost(url.hostname)) throw new A2ANetError(`${url.origin} isn't https: refused`, 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = addressKind(host) !== "invalid";
  if (!literal && localName(host) && !opts.yours) throw new A2ANetError(`${host} is a name of this machine or a network of yours: refused (an agent there is added as on your network)`, 400);
  let addresses: string[];
  try {
    addresses = literal ? [host] : await opts.resolve(host);
  } catch {
    throw new A2ANetError(`${host} couldn't be resolved`);
  }
  if (!addresses.length) throw new A2ANetError(`${host} resolves to no address`);
  for (const address of addresses) {
    const kind = addressKind(address);
    if (kind === "public") continue;
    if (opts.yours && YOURS.has(kind)) continue;
    const why = kind === "link-local" ? "a link-local address (where a cloud's metadata service answers), never called" : `a ${kind} address`;
    throw new A2ANetError(`${host} resolves to ${address}, ${why}${opts.yours || kind === "link-local" ? "" : ": an agent on a network of yours is added as on your network"}`, 400);
  }
}

export interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

/** Reads at most `cap` bytes of a body; past it, the call failed (an answer that size isn't one). */
export async function readCapped(response: Response, cap: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      throw new A2ANetError(`its answer was larger than ${Math.round(cap / 1024)} KB: not read`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export interface CallOptions {
  fetch: typeof fetch;
  resolve: Resolve;
  /** You said it is on a network of yours: its addresses may be private (never link-local). */
  yours: boolean;
  httpsOnly?: boolean;
  timeoutMs: number;
  cap: number;
  signal?: AbortSignal;
}

/** What kind of failure a call met, where it says in a word of its own (ConnectionRefused): never its message. */
function kindOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Za-z0-9_]{1,48}$/.test(code) ? ` (${code})` : "";
}

/**
 * One call's response, its body not yet read: checked where it goes, no redirect followed, ended at its time (a
 * stream's too: `timeoutMs` is then the whole stream's).
 */
export async function open(url: string, init: RequestInit, opts: Omit<CallOptions, "cap">): Promise<Response> {
  const target = new URL(url);
  await mayCall(target, opts);
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let response: Response;
  try {
    // (Bun opens a coded answer as it comes, before anything here could count it, unless it is told not to.)
    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    response = await opts.fetch(target.href, { ...init, headers, redirect: "manual", decompress: false, signal } as RequestInit);
  } catch (error) {
    if (timeout.aborted) throw new A2ANetError(`${target.host} didn't answer within ${Math.round(opts.timeoutMs / 1000)} s`);
    throw new A2ANetError(`${target.host} couldn't be reached${kindOf(error)}`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new A2ANetError(`${target.host} answered with a redirect (${response.status}), which is never followed`);
  }
  if (response.headers.has("content-encoding")) {
    await response.body?.cancel().catch(() => {});
    throw new A2ANetError(`${target.host} answered in a coding that wasn't asked for: not read`);
  }
  return response;
}

/** One call, its answer read whole, capped. */
export async function call(url: string, init: RequestInit, opts: CallOptions): Promise<Answer> {
  const response = await open(url, init, opts);
  return { status: response.status, headers: response.headers, text: await readCapped(response, opts.cap) };
}

/**
 * A stream of server-sent events (A2A's streaming): each event's data, joined across its lines, as it comes. Every
 * event is capped, and so is the whole stream; a stream that says nothing for `idleMs` is ended.
 */
export async function* events(response: Response, opts: { eventCap: number; totalCap: number; idleMs: number }): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  /** How far the buffer has been looked through for a line's end: a line that comes a byte at a time is read once. */
  let looked = 0;
  let total = 0;
  let data: string[] = [];
  let size = 0;
  const tooLarge = () => new A2ANetError("an event of its stream was larger than one may be");
  try {
    for (;;) {
      let idle: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([
        reader.read(),
        new Promise<"idle">((resolve) => {
          idle = setTimeout(() => resolve("idle"), opts.idleMs);
        }),
      ]);
      clearTimeout(idle);
      if (next === "idle") throw new A2ANetError(`its stream said nothing for ${Math.round(opts.idleMs / 1000)} s`);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > opts.totalCap) throw new A2ANetError("its stream went past what one task's stream may hold");
      buffer += decoder.decode(next.value, { stream: true });
      let from = 0;
      for (let cut = buffer.indexOf("\n", looked); cut >= 0; cut = buffer.indexOf("\n", from)) {
        const line = buffer.slice(from, buffer[cut - 1] === "\r" && cut > from ? cut - 1 : cut);
        from = cut + 1;
        if (line === "") {
          if (data.length) yield data.join("\n");
          data = [];
          size = 0;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field !== "data") continue;
        size += value.length + 1;
        if (size > opts.eventCap) throw tooLarge();
        data.push(value);
      }
      buffer = buffer.slice(from);
      looked = buffer.length;
      if (buffer.length > opts.eventCap) throw tooLarge();
    }
    if (data.length) yield data.join("\n");
  } finally {
    await reader.cancel().catch(() => {});
  }
}
