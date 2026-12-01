import { type ActionView, type LiveEvent, redact, routes } from "@invincible/core";
import { acpLines } from "../acp-wire.ts";
import type { NodeClient, PassedOn } from "./client.ts";
import { CliError, EXIT, usageError } from "./exit.ts";
import type { Command } from "./io.ts";
import { waiting } from "./view.ts";

/*
 * inv relay (docs/CLI.md): for an app's server that stands between your devices and your node. Your phone and your Mac
 * reach that server, and it reaches the node; what they ask of the node they sign themselves, each with its own key, and
 * this passes it on as it was signed and hands the answer back. It can make none of those requests: the node takes an
 * answer of yours from the device that signed it, which the server isn't, and what it could change on the way (a word of
 * the request, which ask a yes is for, the same request twice) the node refuses.
 *
 * It passes on the few requests below and nothing else. It also says what waits for you, by its ids alone, as this
 * device may read it: an app knows to look, and to tell you. What waits is read by your own device, signed, as you.
 *
 * A line of JSON each way. In: {"id", "to", "search"?, "headers"?, "body"?}. Out: {"id", "status", "body"} or
 * {"id", "error"}, and, by itself, {"waiting": [ids]} as what waits changes ({"waiting": null} where the node doesn't tell
 * this device) and {"reached": false} while the node isn't.
 */

interface Passes {
  method: "GET" | "POST";
  path: string;
  /** What may follow the path (a question mark and what it asks). */
  search?: RegExp;
  signed: boolean;
}

/** What is passed on: which node this is, what waits, your answer to it, and the two steps of a device's pairing. */
export const RELAYED: Readonly<Record<string, Passes>> = {
  whoami: { method: routes.whoami.method, path: routes.whoami.path, search: /^\?challenge=[A-Za-z0-9_-]{1,128}$/, signed: true },
  actions: { method: routes.actions.method, path: routes.actions.path, signed: true },
  decideAction: { method: routes.decideAction.method, path: routes.decideAction.path, signed: true },
  pairRequest: { method: "POST", path: "/link/pair/request", signed: false },
  pairStatus: { method: "POST", path: "/link/pair/status", signed: false },
};

/** A request is never near this: what a device signs is an answer, or asks for a list. */
const LINE_LIMIT = 200_000;
/** The stream of what changes is opened again this often, so one whose link died without a word is found out. */
const RENEW_MS = 5 * 60_000;
const AGAIN_MS = [1000, 3000, 10_000, 30_000];

type Json = Record<string, unknown>;

/** One line in, as what is to be passed on; or why it isn't. */
export function passedOn(message: Json): PassedOn {
  const to = typeof message.to === "string" && Object.hasOwn(RELAYED, message.to) ? RELAYED[message.to]! : null;
  if (!to) throw new CliError("that isn't passed on");
  const search = message.search ?? "";
  if (typeof search !== "string" || (search !== "" && !to.search?.test(search))) throw new CliError("that isn't passed on");
  const body = message.body ?? "";
  if (typeof body !== "string") throw new CliError("a body is text");
  const headers = message.headers;
  if (!to.signed) return { method: to.method, path: to.path, body };
  if (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.values(headers).some((value) => typeof value !== "string")) throw new CliError("that request isn't signed");
  return { method: to.method, path: `${to.path}${search}`, headers: headers as Record<string, string>, ...(to.method === "POST" ? { body } : {}) };
}

export interface RelayOptions {
  client: NodeClient;
  write(line: string): void;
  signal: AbortSignal;
  renewMs?: number;
  againMs?: readonly number[];
}

export function relay(o: RelayOptions) {
  const { client, signal } = o;
  const send = (message: Json): void => o.write(JSON.stringify(message));
  const why = (error: unknown): string => redact(String((error as Error)?.message ?? error)).split("\n", 1)[0]!.slice(0, 400);
  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });

  /** One line in. Its answer goes out by its id, when it comes. */
  async function receive(line: string): Promise<void> {
    if (!line.trim()) return;
    let message: Json;
    try {
      message = JSON.parse(line) as Json;
      if (!message || typeof message !== "object") throw new Error("not a message");
    } catch {
      return send({ id: null, error: "that line isn't JSON" });
    }
    const id = typeof message.id === "number" || typeof message.id === "string" ? message.id : null;
    try {
      const { status, body } = await client.passed!(passedOn(message), signal);
      send({ id, status, body });
    } catch (error) {
      if (!signal.aborted) send({ id, error: why(error) });
    }
  }

  let told: string | null = null;
  function tell(ids: string[] | null): void {
    const now = JSON.stringify(ids);
    if (now !== told) send({ waiting: ids });
    told = now;
  }
  const look = async (): Promise<void> => tell(waiting((await client.call<{ actions: ActionView[] }>("actions", undefined, signal)).actions).map((action) => action.id).sort());

  /** What waits, as it changes, until the app goes away. */
  async function watch(): Promise<void> {
    const againMs = o.againMs ?? AGAIN_MS;
    let tries = 0;
    let reached: boolean | null = null;
    while (!signal.aborted) {
      const renew = AbortSignal.timeout(o.renewMs ?? RENEW_MS);
      const until = AbortSignal.any([signal, renew]);
      const heard = (): void => {
        if (reached === false) send({ reached: true });
        reached = true;
        tries = 0;
      };
      try {
        try {
          for await (const data of client.events("waits", undefined, until)) {
            tell((JSON.parse(data) as { waiting: string[] }).waiting);
            heard();
          }
        } catch (error) {
          // A device that isn't told so (it has no `team`), or a node from before it is: as the list it may read says.
          if (!(error instanceof CliError) || (error.exit !== EXIT.refused && !error.message.includes("no such route"))) throw error;
          for await (const data of client.events("live", undefined, until)) {
            const event = JSON.parse(data) as LiveEvent;
            if (event.type === "bye") break;
            if (event.type !== "hello" && !event.topics.includes("actions")) continue;
            await look();
            heard();
          }
        }
        if (renew.aborted) continue;
      } catch (error) {
        if (signal.aborted) return;
        if (renew.aborted) continue;
        // The node is there, and this device isn't one it tells (until it is given team, or mind:read).
        if (error instanceof CliError && error.exit === EXIT.refused) {
          if (reached === false) {
            send({ reached: true });
            told = null;
          }
          reached = true;
          tries = 0;
          tell(null);
          await pause(againMs.at(-1)!);
          continue;
        }
      }
      if (reached !== false && tries > 0) send({ reached: (reached = false) });
      await pause(againMs[Math.min(tries++, againMs.length - 1)]!);
    }
  }

  return { receive, watch };
}

/** `inv relay`: until the app closes stdin. */
export const relayCommand: Command = async (conn, args, _flags, io) => {
  if (args.length || !io.input) throw usageError("usage: inv relay (an app's server runs it: its stdin and stdout are the app's)");
  const { client } = await conn();
  if (!client.passed) throw new CliError("inv isn't paired here: an app's server relays as a device of its own (inv pair <invite>)");
  const gone = new AbortController();
  const { receive, watch } = relay({ client, write: (line) => io.out(`${line}\n`), signal: AbortSignal.any([gone.signal, io.signal]) });
  const watching = watch();
  await acpLines(io.input(), (line) => void receive(line), LINE_LIMIT);
  gone.abort();
  await watching;
  return EXIT.ok;
};
