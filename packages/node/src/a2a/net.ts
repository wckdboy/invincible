import { lookup } from "node:dns/promises";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { addressKind, type AddressKind, inNetwork, localName, loopbackHost } from "@invincible/core/a2a";
import { plainly, SENT_ONCE } from "@invincible/models";

/*
 * Where A2A's calls may go, and how they are read. Every address is judged by what its host resolves to, just before
 * the call: an outside agent's (its card, its keys, its service) on the internet unless you said it is on a network of
 * yours, and never at this machine's link-local addresses (a cloud's metadata service) whatever you said; a push
 * notification's on the internet alone, over https. No redirect is followed, no answer in a coding is read (a few hundred
 * bytes of one can be gigabytes), every answer is capped, and a call that takes too long is ended. A call that fails is
 * said in this node's own words, never in what the failure says (which can name a header's value).
 *
 * The call is made to the very address that was checked, TLS still held to the host's own name, so a name whose answer
 * changes between the check and the call (DNS rebinding) changes nothing.
 */

export type Resolve = (host: string) => Promise<string[]>;

export const systemResolve: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The networks this computer is on, as its interfaces write them (`203.0.113.5/24`). */
export type Links = () => readonly string[];
export const ownLinks: Links = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).flatMap((one) => (one.cidr ? [one.cidr] : [])));

/** Whether an address is on a network this computer is on, its own among them, whatever kind it is (a LAN's hosts have
 * global addresses in IPv6). A prefix that is everything, or nearly, is a tunnel's, not a network. */
const onLink = (address: string, links: Links): boolean => links().some((cidr) => Number(cidr.slice(cidr.lastIndexOf("/") + 1)) >= (cidr.includes(":") ? 16 : 8) && inNetwork(address, cidr));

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
 * Whether a call may go to `url` now, and the addresses it may be made to: every one its host resolves to is judged, and
 * one that may not be called refuses the call, whatever the others are. `yours`: you said the agent is on a network of
 * yours (its addresses may be private); without it plain http is never taken (it is this machine's alone).
 */
export async function mayCall(url: URL, opts: { yours: boolean; resolve: Resolve; links?: Links; signal?: AbortSignal }): Promise<string[]> {
  if (url.username || url.password) throw new A2ANetError("an address with a name or password in it is never called", 400);
  if (url.protocol !== "https:") {
    if (url.protocol !== "http:" || !loopbackHost(url.hostname)) throw new A2ANetError(`${url.origin} isn't https: refused`, 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const literal = addressKind(host) !== "invalid";
  if (!literal && localName(host) && !opts.yours) throw new A2ANetError(`${host} is a name of this machine or a network of yours: refused (an agent there is added as on your network)`, 400);
  let addresses: string[];
  try {
    addresses = literal ? [host] : await within(opts.resolve(host), opts.signal);
  } catch {
    // (Its time was up, or it was told to end: what the call says of that is said there.)
    opts.signal?.throwIfAborted();
    throw new A2ANetError(`${host} couldn't be resolved`);
  }
  if (!addresses.length) throw new A2ANetError(`${host} resolves to no address`);
  for (const address of addresses) {
    const said = addressKind(address);
    const near = said === "public" && onLink(address, opts.links ?? ownLinks);
    const kind: AddressKind = near ? "private" : said;
    if (kind === "public") continue;
    if (opts.yours && YOURS.has(kind)) continue;
    const why = kind === "link-local" ? "a link-local address (where a cloud's metadata service answers), never called" : near ? "an address on a network this computer is on" : `a ${kind} address`;
    throw new A2ANetError(`${host} resolves to ${address}, ${why}${opts.yours || kind === "link-local" ? "" : ": an agent on a network of yours is added as on your network"}`, 400);
  }
  return addresses;
}

/** Work that ends with the signal, where it has no end of its own (a name's lookup can't be told to stop). */
function within<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    // (Heard before anything else, so a lookup that fails after the signal is never a failure nobody hears.)
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * A call to `url` as it is made to one address that was checked: the address in its place, the host it named in `Host`
 * and as the name TLS must prove. `init` as it was otherwise; no redirect is followed. An address that can't be put there
 * as it is (with a zone, `%en0`: a URL leaves its host as it was, and the call would go to the name) refuses it.
 */
export function atAddress(url: URL, address: string, init: RequestInit): { url: string; init: RequestInit } {
  const at = new URL(url);
  at.hostname = addressKind(address) !== "invalid" && address.includes(":") ? `[${address.replace(/^\[|\]$/g, "")}]` : address;
  if (addressKind(at.hostname) !== addressKind(address)) throw new A2ANetError(`${url.hostname} resolves to an address that can't be called as it is`, 400);
  if (at.protocol === "http:" && proxied(at)) throw new A2ANetError(`${url.host} is called over plain http, which would go through a proxy (HTTP_PROXY or ALL_PROXY is set): refused, unless NO_PROXY names ${at.hostname}`, 400);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const named: RequestInit & { tls?: { serverName: string } } = {
    ...init,
    redirect: "manual",
    // (What asks or changes something goes on a connection of its own, as every such send of this node's does.)
    ...((init.method ?? "GET") === "GET" ? {} : SENT_ONCE),
    headers: { ...Object.fromEntries(new Headers(init.headers).entries()), host: url.host },
    ...(url.protocol === "https:" && addressKind(host) === "invalid" ? { tls: { serverName: host } } : {}),
  };
  return { url: at.href, init: named };
}

/** The variables that name a proxy for plain http, by the convention every client goes by. */
const HTTP_PROXIES = ["http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"] as const;

/** What an entry of NO_PROXY is written in (hosts, addresses, ranges, ports, `*`), and the blanks that may be at its ends. */
const NAMES = /^[ \t]*[A-Za-z0-9._:*/[\]-]*[ \t]*$/;

/**
 * Whether a proxy would take a plain http call, as this process's environment says, whatever its fetch does with it: any
 * variable that names one, unless NO_PROXY names the address exactly as it is called (or is `*`). In doubt one would: where
 * both spellings of NO_PROXY are set, each must name it, a range or a name is no address, and one with anything in it that
 * isn't hosts, ports, commas and blanks names nothing (what else is trimmed isn't the same for every reader). (Bun 1.4.2
 * reads no ALL_PROXY, and no range in NO_PROXY; 1.4.4 reads both, on macOS and Linux alike; either goes by `no_proxy` where
 * both are set. Measured 30 November 2026.)
 */
function proxied(at: URL): boolean {
  if (!HTTP_PROXIES.some((name) => process.env[name])) return false;
  const lists = [process.env.NO_PROXY, process.env.no_proxy].filter((list): list is string => list !== undefined);
  const named = (list: string) => {
    const each = list.split(",");
    return each.every((one) => NAMES.test(one)) && each.map((one) => one.replace(/[ \t]/g, "")).some((one) => one === "*" || one === at.hostname || one === at.host);
  };
  return !lists.length || !lists.every(named);
}

export interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

/** Reads at most `cap` bytes of a body, within `ms` where it is said; past either, the call failed (an answer that size, or
 * a body that never comes, isn't one). */
export async function readCapped(response: Response, cap: number, ms?: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let late = false;
  // (Let go of at its time: a read under way then ends, and says nothing more.)
  const timer = ms === undefined ? undefined : setTimeout(() => ((late = true), void reader.cancel().catch(() => {})), ms);
  for (;;) {
    const { done, value } = await reader.read();
    if (late) throw new A2ANetError("it didn't come in its time: not read");
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      clearTimeout(timer);
      await reader.cancel().catch(() => {});
      throw new A2ANetError(`its answer was larger than ${Math.round(cap / 1024)} KB: not read`);
    }
    chunks.push(value);
  }
  clearTimeout(timer);
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export interface CallOptions {
  fetch: typeof fetch;
  resolve: Resolve;
  /** You said it is on a network of yours: its addresses may be private (never link-local). */
  yours: boolean;
  /** The networks this computer is on (its interfaces', unless a test says). */
  links?: Links;
  /** Whether an address takes a connection (`connects`, unless a test says). */
  connects?: (address: string, port: number, signal: AbortSignal) => Promise<boolean>;
  /** Whether it is still to be made, asked once its host was looked up, with nothing waited on from there to its going. */
  still?: () => boolean;
  timeoutMs: number;
  cap: number;
  signal?: AbortSignal;
}

/** What kind of failure a call met, where it says in a word of its own (ConnectionRefused): never its message. */
function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Za-z0-9_]{1,48}$/.test(code) ? code : null;
}

/** A host's addresses in the order they are tried, IPv4 first (one on a network without IPv6 never waits on it), four at most. */
const inTurn = (addresses: readonly string[]): string[] => [...addresses.filter((a) => !a.includes(":")), ...addresses.filter((a) => a.includes(":"))].slice(0, 4);

/** How long an address may take to take a connection, where its host has others. */
const CONNECT_MS = 1500;

/** Whether an address takes a connection: one is made and let go of, and nothing is sent on it. */
export function connects(address: string, port: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || addressKind(address) === "invalid") return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection({ host: address, port });
    const over = (takes: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      socket.destroy();
      resolve(takes);
    };
    const stop = () => over(false);
    const timer = setTimeout(stop, CONNECT_MS);
    signal.addEventListener("abort", stop, { once: true });
    socket.once("connect", () => over(true));
    socket.on("error", stop);
  });
}

/**
 * One call's response, its body not yet read: checked where it goes, no redirect followed, ended at its time (a
 * stream's too: `timeoutMs` is then the whole stream's).
 */
export async function open(url: string, init: RequestInit, opts: Omit<CallOptions, "cap">): Promise<Response> {
  const target = new URL(url);
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const late = () => new A2ANetError(`${target.host} didn't answer within ${Math.round(opts.timeoutMs / 1000)} s`);
  let response: Response;
  try {
    const addresses = inTurn(await mayCall(target, { ...opts, signal }));
    // (Each can be called as it is, or none is.)
    const made = addresses.map((address) => atAddress(target, address, { ...init, signal }));
    // Of several, the first that takes a connection: found before anything is sent, so a call is made once and a failure of
    // it is never tried again, which may have come after the words went. (What a failure is called says nothing of that:
    // Bun 1.4.2's ConnectionRefused is 1.4.4's ECONNREFUSED.) Where none does, the first, as where a proxy is the way out.
    let nth = 0;
    if (made.length > 1) {
      const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
      for (const [i, address] of addresses.entries()) {
        if (!(await (opts.connects ?? connects)(address, port, signal))) continue;
        nth = i;
        break;
      }
      signal.throwIfAborted();
    }
    if (opts.still && !opts.still()) throw new A2ANetError(`${target.host} isn't called any more`);
    // (Taken plain, as every server's answer that isn't yours is: Bun, 1.4.2 and 1.4.4, opens a coded one as it comes,
    // before anything here could count it, unless it is told not to.)
    response = await plainly(opts.fetch, () => new A2ANetError(`${target.host} answered in a coding that wasn't asked for: not read`))(made[nth]!.url, made[nth]!.init);
  } catch (error) {
    if (timeout.aborted) throw late();
    if (error instanceof A2ANetError) throw error;
    const code = codeOf(error);
    throw new A2ANetError(`${target.host} couldn't be reached${code ? ` (${code})` : ""}`);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new A2ANetError(`${target.host} answered with a redirect (${response.status}), which is never followed`);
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
