import { b64u, fromB64u } from "@invincible/core/bytes";

/*
 * The Mac app around this page, when there is one (apps/apple's Mac/WebShell.swift; the lead's decision of 28 November
 * 2026: the Mac app is this web app in a thin native shell). There the page holds no key and makes no request of its own
 * (the Mac shell's fourth check of 28 November 2026, M1): the app serves its code, every byte of it as the node it pinned
 * signed it, and makes each request the page asks of its node as it makes its own (signed for that node, once it proved
 * itself), handing the answer back (`macRequest`). The app says who the device is before the page's first script runs
 * (`window.__invincibleMac`), and answers on its bridge (`window.webkit.messageHandlers.invincibleMac`, which only this
 * page's own main frame may use). In a browser there is neither, and nothing here changes anything.
 */

/** What the Mac app says of the device it is, before the page runs. */
export interface MacApp {
  v: 1;
  /** The device's id (its public key's), as the node enrolled it. */
  device: string;
  /** What the device is called in the fleet. */
  name: string;
  /** The node it paired with, as that node proved itself (its id): what each request names. Absent: none proved yet. */
  node?: string;
  /** The node's address as the app speaks to it (`http://127.0.0.1:7777`): the page's own address is the app's. */
  origin?: string;
  /** VoiceOver was on as the page started (the app says each change after: macVoiceOver). */
  voiceOver?: true;
  /** It says when each request leaves it for its node (macRequest's `left`): an app from before doesn't. */
  sends?: true;
}

interface Bridge {
  postMessage(body: unknown): Promise<unknown>;
}

/** A part of an answer, as the app hands it over: that its request left, bytes (base64url), its end, or why it ended. */
type Part = { sent?: unknown; chunk?: unknown; end?: unknown; error?: unknown };

type Host = {
  __invincibleMac?: unknown;
  webkit?: { messageHandlers?: { invincibleMac?: Bridge } };
  /** Where the app hands over each part of a streamed answer (WebShell.swift's request). */
  __invincibleMacStream?: (id: string, part: Part) => void;
  /** Where the app says VoiceOver went on or off (WebShell.swift). */
  __invincibleMacVoiceOver?: (on: unknown) => void;
};

const host = (): Host => globalThis as unknown as Host;

/** An address the app speaks to its node at: http(s), a host, a port, nothing after. */
const ORIGIN = /^https?:\/\/[^\s/?#@]+$/;

/** The Mac app this page runs in, or null: a browser, or anything that only looks like the app. */
export function macApp(from: Host = host()): MacApp | null {
  const said = from.__invincibleMac as Partial<MacApp> | undefined;
  const bridge = from.webkit?.messageHandlers?.invincibleMac;
  if (!said || typeof said !== "object" || said.v !== 1 || !bridge || typeof bridge.postMessage !== "function") return null;
  if (typeof said.device !== "string" || !said.device || typeof said.name !== "string") return null;
  // (Where the app says VoiceOver went on or off, from now on.)
  from.__invincibleMacVoiceOver ??= (on: unknown) => void (voiceOverNow = on === true);
  return {
    v: 1,
    device: said.device,
    name: said.name,
    ...(typeof said.node === "string" && said.node ? { node: said.node } : {}),
    ...(typeof said.origin === "string" && ORIGIN.test(said.origin) ? { origin: said.origin } : {}),
    ...(said.voiceOver === true ? { voiceOver: true as const } : {}),
    ...(said.sends === true ? { sends: true as const } : {}),
  };
}

/** VoiceOver as the app last said it (nil: as the page started). */
let voiceOverNow: boolean | null = null;

/** Whether VoiceOver is on, as the Mac app says it (as the page started, then each change): false anywhere else, where
 * nothing says. What moves the keys by itself (ui/rest.ts) doesn't while it is on: VoiceOver's place would move with
 * them. */
export function macVoiceOver(from: Host = host()): boolean {
  const app = macApp(from);
  return app !== null && (voiceOverNow ?? app.voiceOver === true);
}

/** The node's address: the app's word for it in the Mac app, where the page's own is the app's; else the page's. */
export function nodeOrigin(from: Host = host()): string {
  return macApp(from)?.origin ?? location.origin;
}

/** The node's address as a host and port, as a sentence names it. */
export function nodeHost(from: Host = host()): string {
  try {
    return new URL(nodeOrigin(from)).host;
  } catch {
    return location.host;
  }
}

function bridgeOf(from: Host): Bridge {
  const bridge = from.webkit?.messageHandlers?.invincibleMac;
  if (!bridge) throw new Error("This page isn't in the Invincible app for Mac");
  return bridge;
}

/** Asks the app to forget this device (its key and its pairing): the app asks you first, then starts over. */
export async function macForget(from: Host = host()): Promise<void> {
  await bridgeOf(from).postMessage({ kind: "forget" });
}

/** The answers the app is handing over, by the id the page gave each request: where each goes, and what is let go of once
 * it has ended. */
const streams = new Map<string, { into: ReadableStreamDefaultController<Uint8Array>; done(): void; left(): void }>();
let asked = 0;

/** Each part of an answer's body as the app hands it over: its bytes, then its end, or why it ended. */
function receive(id: string, part: Part): void {
  const one = streams.get(id);
  if (!one || !part || typeof part !== "object") return;
  if (part.sent === true) return one.left();
  if (typeof part.chunk === "string") {
    try {
      one.into.enqueue(fromB64u(part.chunk));
    } catch {
      /* (A part that isn't base64url is no part.) */
    }
    return;
  }
  streams.delete(id);
  one.done();
  if (typeof part.error === "string") one.into.error(new TypeError(part.error));
  else one.into.close();
}

const aborted = () => new DOMException("The request was aborted.", "AbortError");

/**
 * The request the page would have made of its node, made by the app (Mac/WebShell.swift's request, NodeClient.relay):
 * answered as `fetch` answers, a Response with the node's status and the headers the page reads as soon as the app has
 * its head, and its body as it comes. So what begins within a second there begins within one here (api.ts' LIMITS). A
 * request nothing answered fails as `fetch` fails (a TypeError); one called off by `signal`, as `fetch` does (an
 * AbortError), at once, whatever the app has come to: it is asked to stop the request it makes. `left`: told as the
 * request leaves the app for its node (once its node has proved itself to it), by an app that says so (`sends`).
 */
export async function macRequest(method: "GET" | "POST", path: string, body: Uint8Array | undefined, signal: AbortSignal | undefined, from: Host = host(), left: () => void = () => {}): Promise<Response> {
  const bridge = bridgeOf(from);
  from.__invincibleMacStream ??= receive;
  if (signal?.aborted) throw aborted();
  const id = `${Date.now().toString(36)}-${(asked++).toString(36)}`;
  const stop = () => void bridge.postMessage({ kind: "cancel", id }).catch(() => {});
  let off: (error: unknown) => void = () => {};
  const calledOff = new Promise<never>((_, reject) => (off = reject));
  calledOff.catch(() => {});
  const abort = () => {
    stop();
    const one = streams.get(id);
    streams.delete(id);
    one?.into.error(aborted());
    off(aborted());
  };
  const done = () => signal?.removeEventListener("abort", abort);
  const end = () => {
    streams.delete(id);
    done();
  };
  const readable = new ReadableStream<Uint8Array>({
    start: (into) => void streams.set(id, { into, done, left }),
    cancel: () => {
      end();
      stop();
    },
  });
  signal?.addEventListener("abort", abort, { once: true });
  let head: { status?: unknown; headers?: unknown; network?: unknown; aborted?: unknown };
  try {
    head = ((await Promise.race([bridge.postMessage({ kind: "request", id, method, path, body: body?.length ? b64u(body) : null, stream: true, sent: true }), calledOff])) ?? {}) as typeof head;
  } catch (error) {
    end();
    if (signal?.aborted) throw aborted();
    throw new TypeError(error instanceof Error ? error.message : String(error));
  }
  if (signal?.aborted || head.aborted) {
    end();
    throw aborted();
  }
  if (typeof head.network === "string") {
    end();
    throw new TypeError(head.network);
  }
  const status = typeof head.status === "number" && head.status >= 200 && head.status <= 599 ? head.status : 502;
  const headers = new Headers(head.headers && typeof head.headers === "object" ? (head.headers as Record<string, string>) : {});
  return new Response(status === 204 || status === 304 ? null : readable, { status, headers });
}

/**
 * Whether the page registers its service worker: in a browser, yes; in the Mac app, never (the re-review of 28 November
 * 2026, R2). There the app serves each of the page's files itself, held to what the node signed, and a worker would serve
 * them from what it kept instead.
 */
export function registersServiceWorker(from: Host = host()): boolean {
  return macApp(from) === null;
}
