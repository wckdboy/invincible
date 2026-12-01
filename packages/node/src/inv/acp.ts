import {
  type ActionView,
  ATTACHMENT_LIMITS,
  ATTACHMENT_TYPES,
  type AttachmentRef,
  type ChatMessage,
  type ChatStreamEvent,
  type ConversationSummary,
  type ConversationView,
  holdsScope,
  newChangeKey,
  plainLine,
  randomId,
  redact,
  TEAM_SCOPE,
  type TeamReplyEvent,
  type TeamSnapshot,
  type TurnView,
} from "@invincible/core";
import { ACP_VERSION, acpLines } from "../acp-wire.ts";
import { askView } from "./asks.ts";
import type { NodeClient } from "./client.ts";
import { CliError, EXIT, usageError } from "./exit.ts";
import type { Command } from "./io.ts";
import { askBody, PLAIN } from "./render.ts";
import { UNNAMED, type Whoami } from "./view.ts";

/*
 * inv acp (docs/CLI.md): your agent as an ACP agent (the Agent Client Protocol, JSON-RPC a line on stdin and stdout), for
 * an app of your own that talks to agents so. It is a client of your node, as inv and the apps are: a session IS a
 * conversation kept there, by its id. Its words are your words, its memory is your agent's, and the same chat goes on in
 * any of your apps. (`invincible acp` is another thing: the same protocol for a client others may read, which may only
 * chat, keeps nothing, and is told nothing of yours.)
 *
 *  - A turn is the node's. Closing the app, or losing the way there, stops nothing: what was missed is read again from
 *    the turn itself, and nothing is shown twice. Stop (session/cancel) stops it.
 *  - An agent of yours is picked as who answers, before a thread's first words (its `who`), by a device that may talk to
 *    your agents. Its thread is its conversation through this device, apart from yours: its answer is told as it writes it,
 *    and a prompt while it answers is your next message to it.
 *  - A second prompt while one is answered steers: the first ends (end_turn) and the turn goes on under the second.
 *  - Nothing here answers an approval, and nothing is asked of the app: what waits is shown whole, and it waits in Needs
 *    you. An app may answer its own questions by itself (its mode says so), which is no word of yours.
 */

/** A prompt may carry pictures: as many and as large as a message of yours takes, in base64. */
const LINE_LIMIT = Math.ceil((ATTACHMENT_LIMITS.perMessage * ATTACHMENT_LIMITS.imageBytes * 4) / 3) + 2_000_000;
/** How long a prompt's end waits for what it asked to be read and shown. */
const SHOWN_MS = 5_000;
/** How often a lost way to the node is tried again before the prompt says so, and how long between. */
const AGAIN_MS = [250, 1000, 3000, 8000];
/** The chats session/list gives, the latest first. */
const LISTED = 200;

/** Why an answer ended, as the node says it of one you stopped. */
const STOPPED = "Stopped by you.";
const CONVERSATION = /^cv_[A-Za-z0-9_-]{22}$/;
/** An action filed for your answer, as a tool's own line says it (tools.ts). */
const FILED = /(?:Filed for the user's approval as action|It waits for the user in Needs you \(action) (a_[A-Za-z0-9_-]{22})/;
type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A prompt's content: its words, and the files it carries. What can't be taken is named in the words, never dropped. */
export function promptParts(blocks: unknown): { words: string; files: { name: string; type: (typeof ATTACHMENT_TYPES)[number]; data: string }[] } {
  const words: string[] = [];
  const files: { name: string; type: (typeof ATTACHMENT_TYPES)[number]; data: string }[] = [];
  const named = (uri: unknown, fallback: string): string => {
    const last = text(uri).split(/[?#]/, 1)[0]!.split("/").at(-1) ?? "";
    let name = last;
    try {
      name = decodeURIComponent(last);
    } catch {
      // As it came.
    }
    // biome-ignore lint: control characters are no part of a file's name
    return name.replace(/[/\\\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || fallback;
  };
  const file = (type: unknown, data: unknown, name: string): boolean => {
    const known = ATTACHMENT_TYPES.find((one) => one === type);
    if (!known || typeof data !== "string" || !data || files.length >= ATTACHMENT_LIMITS.perMessage) return false;
    files.push({ name, type: known, data });
    return true;
  };
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const b = object(block);
    const resource = object(b.resource);
    if (b.type === "text") words.push(text(b.text));
    else if (b.type === "image") {
      if (!file(b.mimeType, b.data, named(b.uri, "picture"))) words.push(`(a picture was attached, which can't be taken: ${text(b.mimeType) || "of no known type"})`);
    } else if (b.type === "resource" && typeof resource.blob === "string") {
      const name = named(resource.uri, "file");
      if (!file(resource.mimeType, resource.blob, name)) words.push(`(a file was attached, which can't be taken: ${name}, ${text(resource.mimeType) || "of no known type"})`);
    } else if (b.type === "resource" && typeof resource.text === "string") words.push(`${resource.uri ? `${text(resource.uri)}:\n` : ""}${resource.text}`);
    else if (b.type === "resource_link") words.push(`(linked: ${text(b.uri)})`);
    else if (typeof b.type === "string") words.push(`(a ${b.type} was attached, which your agent can't read here)`);
  }
  return { words: words.join("\n\n").trim(), files };
}

/** A prompt being answered. */
interface Active {
  /** The request its end answers: the prompt's, or the latest that steered it. */
  request: unknown;
  /** The node's turn, once it has said which. */
  turn: string | null;
  turnKnown: Promise<void>;
  said(): void;
  cancelled: boolean;
  /** Its turn goes on (it can be steered); else it waits for what it asked. */
  answering: boolean;
  /** Superseded: another prompt took its place while it waited for what it asked. */
  left: AbortController;
  /** Characters of the turn's words already told, and the tools and results: what a turn read again doesn't tell twice. */
  told: number;
  tools: Set<string>;
  results: Set<string>;
  /** In a conversation with an agent of yours: your messages this prompt waits on, each until its answers have ended. */
  messages: string[];
  /** What this prompt asked, each once it has been shown. */
  asks: Map<string, Promise<void>>;
  ended: Promise<void>;
}

interface Session {
  id: string;
  /** The node keeps it (its first message began it, or it was there). */
  begun: boolean;
  /** Who answers: your agent ("primary"), or an agent of yours, and the conversation you have with it. */
  who: string;
  room: string | null;
  /** Taken up, and no chat of yours is called that: it is an agent's, or gone. */
  unknown: boolean;
  active: Active | null;
  closed: AbortController;
}

export interface AcpFrontOptions {
  client: NodeClient;
  /** Each protocol line out. */
  write(line: string): void;
  /** What happened, for whoever runs it: never the conversation's words. */
  log?(message: string): void;
  againMs?: readonly number[];
}

/** The front: feed it each line from the app; it answers through `write`. */
export function acpFront(o: AcpFrontOptions) {
  const { client } = o;
  const againMs = o.againMs ?? AGAIN_MS;
  const sessions = new Map<string, Session>();
  let whoami: Promise<Whoami> | null = null;

  const send = (message: Json): void => o.write(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const reply = (id: unknown, result: Json) => send({ id, result });
  const failed = (id: unknown, code: number, message: string) => send({ id, error: { code, message } });
  const update = (session: Session, body: Json) => send({ method: "session/update", params: { sessionId: session.id, update: body } });
  const sayer = (session: Session, words: string, messageId: string) => update(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words }, messageId });
  const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
    });

  /** Why, for the app: a line, with nothing in it that looks like a key. */
  const why = (error: unknown): string => redact(String((error as Error)?.message ?? error)).split("\n", 1)[0]!.slice(0, 400);
  /** The protocol's code for what went wrong: -32000 is "sign in", here a device the node refuses. */
  const codeOf = (error: unknown): number => (error instanceof CliError && error.exit === EXIT.refused ? -32000 : -32603);
  const who = (): Promise<Whoami> => (whoami ??= client.call<Whoami>("whoami").catch((error) => ((whoami = null), Promise.reject(error))));

  /** Who answers a session: your agent, or an agent of yours. (A thread is one conversation, so it is chosen once.) */
  async function configOptions(session: Session | null): Promise<Json[]> {
    return [{ id: "who", name: "Who answers", category: "model", type: "select", currentValue: session?.who ?? "primary", options: (await whom(client, await who())).map(({ id, name, about }) => ({ value: id, name, description: about })) }];
  }

  const made = (id: string, begun: boolean): Session => {
    const session: Session = { id, begun, who: "primary", room: null, unknown: false, active: null, closed: new AbortController() };
    sessions.set(id, session);
    return session;
  };

  // ---- a turn, told as it goes --------------------------------------------------------------------------------------

  /** A tool of its, as the app draws one: a command as a command, anything else by its title. */
  function toolCall(event: Extract<ChatStreamEvent, { type: "tool" }>): Json {
    let input: Json = {};
    try {
      input = object(JSON.parse(event.input));
    } catch {
      input = event.input ? { summary: event.input } : {};
    }
    const command = event.name.startsWith("sandbox_") && typeof input.command === "string";
    return { sessionUpdate: "tool_call", toolCallId: event.id, title: event.title || event.name, kind: command ? "execute" : "other", status: "in_progress", rawInput: input };
  }

  /**
   * One event of the turn. `at`: how far into the turn's words this reading of it is, and where the message being said
   * began (what it says after a tool, or after you steered it, is another message). Returns how it ended, if it did.
   */
  function tell(session: Session, active: Active, event: ChatStreamEvent, at: { words: number; message: number }): { over: boolean; stopped?: boolean; error?: string; queued?: boolean } {
    if (event.type === "tool" || event.type === "steer") at.message = at.words;
    switch (event.type) {
      case "turn":
        active.turn = event.id;
        active.said();
        session.begun = true;
        if (active.cancelled) void stop(session, active);
        return { over: false };
      case "conversation":
        session.begun = true;
        update(session, { sessionUpdate: "session_info_update", title: event.title });
        return { over: false };
      case "text": {
        const from = at.words;
        at.words += event.text.length;
        if (at.words <= active.told) return { over: false };
        sayer(session, event.text.slice(Math.max(0, active.told - from)), `${active.turn ?? session.id}-${at.message}`);
        active.told = at.words;
        return { over: false };
      }
      case "tool":
        if (active.tools.has(event.id)) return { over: false };
        active.tools.add(event.id);
        update(session, toolCall(event));
        return { over: false };
      case "tool_result": {
        if (active.results.has(event.id)) return { over: false };
        active.results.add(event.id);
        update(session, { sessionUpdate: "tool_call_update", toolCallId: event.id, status: event.ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: event.summary } }] });
        const filed = FILED.exec(event.summary)?.[1];
        if (filed && !active.asks.has(filed)) active.asks.set(filed, asked(session, filed));
        return { over: false };
      }
      case "archive": {
        const id = `archive-${active.turn ?? ""}-${event.entries.length}`;
        if (!event.entries.length || active.tools.has(id)) return { over: false };
        active.tools.add(id);
        const read = event.entries.length === 1 ? "Read an archived entry" : `Read ${event.entries.length} archived entries`;
        update(session, { sessionUpdate: "tool_call", toolCallId: id, title: read, kind: "other", status: "completed", content: event.entries.map((entry) => ({ type: "content", content: { type: "text", text: plainLine(entry.title) } })) });
        return { over: false };
      }
      case "undelivered":
        // (In a kept chat the node sends them by itself, as the next turn: this prompt goes on with it.)
        return { over: false, queued: event.queued };
      case "stopped":
        return { over: true, stopped: true };
      case "error":
        return { over: true, error: event.error };
      case "done":
        return { over: true };
      default:
        return { over: false };
    }
  }

  const conversation = async (id: string): Promise<ConversationView> => (await client.call<{ conversation: ConversationView }>("conversation", { id })).conversation;
  const stop = (session: Session, active: Active): Promise<unknown> => (session.room ? Promise.all(active.messages.map((message) => client.call("stopTeamReplies", { room: session.room, message }).catch(() => {}))) : active.turn ? client.call("stopTurn", { turn: active.turn }).catch(() => {}) : Promise.resolve());
  const runningIn = async (session: Session): Promise<string | null> => (await client.call<{ turns: TurnView[] }>("turns")).turns.find((turn) => turn.conversation === session.id && turn.state === "running")?.id ?? null;

  /**
   * The prompt sent, and its turn told to its end: by the request that started it, and, when the way there is lost, by
   * watching the turn itself from its start (what was told isn't told again). The message carries a change's key, so
   * sent again it is the same turn.
   */
  async function follow(session: Session, active: Active, message: ChatMessage): Promise<{ stopped: boolean; error: string | null }> {
    const key = newChangeKey();
    const begin = () => client.events("chat", { messages: [message], key, ...(session.begun ? { conversation: session.id } : { save: true, begin: session.id }) }, session.closed.signal);
    let tries = 0;
    /** This message is still to be given to a turn that was under way already (another of your apps', or one left behind). */
    let owed = false;
    let next = begin();
    for (;;) {
      const at = { words: 0, message: 0 };
      let queued = false;
      try {
        for await (const data of next) {
          const event = JSON.parse(data) as ChatStreamEvent;
          tries = 0;
          if (event.type === "turn" && owed) {
            owed = false;
            await client.call("steerTurn", { turn: event.id, text: message.content, key: newChangeKey() });
          }
          const now = tell(session, active, event, at);
          queued ||= now.queued === true;
          if (!now.over) continue;
          if (now.stopped) return { stopped: true, error: null };
          if (now.error !== undefined) return { stopped: false, error: now.error };
          if (!queued) return { stopped: false, error: null };
          break;
        }
      } catch (error) {
        if (session.closed.signal.aborted) return { stopped: true, error: null };
        // One turn a chat: a turn of it is under way already. This message steers it, and it is told from its start.
        const other = active.turn === null && error instanceof CliError && error.exit === EXIT.error && session.begun ? await runningIn(session).catch(() => null) : null;
        if (other) {
          owed = !message.attachments;
          if (!owed) return { stopped: false, error: "It is still answering in this chat: send files once it has finished" };
          next = client.events("attachTurn", { turn: other }, session.closed.signal);
          continue;
        }
        if (!(error instanceof CliError) || error.exit !== EXIT.unreachable || tries >= againMs.length) return { stopped: false, error: why(error) };
        await pause(againMs[tries++]!, session.closed.signal);
        next = active.turn ? client.events("attachTurn", { turn: active.turn }, session.closed.signal) : begin();
        continue;
      }
      // Its stream ended with no word of how (the node restarted): what its chat keeps says it. What was queued behind it
      // is the next turn, which the node starts by itself.
      const view = await conversation(session.id).catch(() => null);
      if (view?.turn && view.turn.state === "running") {
        if (view.turn.id !== active.turn) Object.assign(active, { told: 0 });
        next = client.events("attachTurn", { turn: view.turn.id }, session.closed.signal);
        continue;
      }
      if (queued && view?.queue.length && !view.held && tries < againMs.length) {
        await pause(againMs[tries++]!, session.closed.signal);
        next = (async function* () {})();
        continue;
      }
      const last = view?.messages.findLast((one) => one.role === "assistant");
      return { stopped: last?.status === "stopped", error: last?.status === "error" ? (last.error ?? "it ended before it had finished") : null };
    }
  }

  const uploaded = async (files: ReturnType<typeof promptParts>["files"]): Promise<AttachmentRef[]> => {
    const kept: AttachmentRef[] = [];
    for (const file of files) kept.push((await client.call<{ attachment: AttachmentRef }>("uploadAttachment", file)).attachment);
    return kept;
  };

  /** Your words to an agent of yours, posted once however often the way there is lost. Its room is the one you have with it. */
  async function tellAgent(session: Session, words: string, attachments: AttachmentRef[]): Promise<string> {
    session.room ??= (await client.call<{ room: { id: string } }>("directAgent", { id: session.who })).room.id;
    const key = newChangeKey();
    for (let tries = 0; ; tries++) {
      try {
        const { message } = await client.call<{ message: { id: string } }>("postTeamMessage", { room: session.room, text: words, key, ...(attachments.length ? { attachments } : {}) });
        session.begun = true;
        return message.id;
      } catch (error) {
        if (!(error instanceof CliError) || error.exit !== EXIT.unreachable || tries >= againMs.length || session.closed.signal.aborted) throw error;
        await pause(againMs[tries]!, session.closed.signal);
      }
    }
  }

  /** What an agent answers to a message, told to its end: watched again from its start when the way there is lost, and told once. */
  async function followAgent(session: Session, message: string): Promise<{ stopped: boolean; error: string | null }> {
    /** Of each reply, as it began: what was told of it. */
    const replies = new Map<string, { said: string; at: number; n: number }>();
    let stopped = false;
    let error: string | null = null;
    for (let tries = 0; ; ) {
      const reading = new Map<string, { key: string; n: number }>();
      try {
        for await (const data of client.events("teamReplies", { room: session.room, message }, session.closed.signal)) {
          const event = JSON.parse(data) as TeamReplyEvent;
          tries = 0;
          if (event.type === "done") return { stopped, error };
          if (event.type === "begins") {
            const key = `${event.reply}@${event.at}`;
            reading.set(event.reply, { key, n: 0 });
            if (!replies.has(key)) replies.set(key, { said: "", at: 0, n: 0 });
            continue;
          }
          const read = reading.get(event.reply) ?? { key: event.reply, n: 0 };
          reading.set(event.reply, read);
          const reply = replies.get(read.key) ?? { said: "", at: 0, n: 0 };
          replies.set(read.key, reply);
          // (Told already, before the way was lost.)
          if (++read.n <= reply.n) continue;
          reply.n = read.n;
          switch (event.type) {
            case "text":
              sayer(session, event.text, `${read.key}-${reply.at}`);
              reply.said += event.text;
              break;
            case "tool":
              reply.at = reply.said.length;
              update(session, toolCall({ type: "tool", id: `${event.reply}-${event.id}`, name: event.name, title: event.title, input: event.input }));
              break;
            case "tool_result":
              update(session, { sessionUpdate: "tool_call_update", toolCallId: `${event.reply}-${event.id}`, status: event.ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: event.summary } }] });
              break;
            case "said":
              // The message itself: what is left of it, or, where what came by was another telling, all of it.
              if (event.text.startsWith(reply.said)) {
                if (event.text.length > reply.said.length) sayer(session, event.text.slice(reply.said.length), `${read.key}-${reply.at}`);
              } else if (event.text !== reply.said.trim()) sayer(session, event.text, event.message);
              break;
            case "ended":
              if (event.why === STOPPED) stopped = true;
              else error = `${plainLine(event.name)} ${event.why}`;
              break;
          }
        }
      } catch (failed) {
        if (session.closed.signal.aborted) return { stopped: true, error: null };
        if (!(failed instanceof CliError) || failed.exit !== EXIT.unreachable) return { stopped, error: why(failed) };
      }
      if (session.closed.signal.aborted) return { stopped: true, error: null };
      if (tries >= againMs.length) return { stopped, error: "the way to your node was lost" };
      await pause(againMs[tries++]!, session.closed.signal);
    }
  }

  async function prompt(id: unknown, params: Json): Promise<void> {
    const session = sessions.get(text(params.sessionId));
    if (!session) return failed(id, -32602, "no such session");
    const { words, files } = promptParts(params.prompt);
    if (!words && !files.length) return failed(id, -32602, "the prompt has no words");
    if (session.unknown && session.who === "primary") return failed(id, -32002, "that chat is gone: open a new one");

    const under = session.active;
    if (session.who !== "primary" && under && !under.cancelled && under.answering) {
      // Your next message to an agent that is answering: the first prompt ends, and both answers are told under this.
      await Promise.race([under.turnKnown, under.ended]);
      if (session.active === under && under.answering) {
        try {
          const attachments = await uploaded(files);
          under.messages.push(await tellAgent(session, words, attachments));
          const first = under.request;
          under.request = id;
          return reply(first, { stopReason: "end_turn" });
        } catch (error) {
          return failed(id, codeOf(error), why(error));
        }
      }
      await under.ended;
    } else if (under && !under.cancelled && !under.answering) under.left.abort();
    else if (under && !under.cancelled) {
      // It steers what is being answered, as Steer does in the apps. The first prompt ends, and the turn goes on under this.
      await Promise.race([under.turnKnown, under.ended]);
      if (session.active === under && under.answering && under.turn && !files.length) {
        try {
          await client.call("steerTurn", { turn: under.turn, text: words, key: newChangeKey() });
          const first = under.request;
          under.request = id;
          return reply(first, { stopReason: "end_turn" });
        } catch {
          // It had finished that turn: this is the next message.
        }
      } else if (session.active === under && under.answering && files.length) return failed(id, -32602, "files go with a message of their own: send it once this answer has ended");
      under.left.abort();
    }
    await session.active?.ended;

    let said = () => {};
    let over = () => {};
    const active: Active = { request: id, turn: null, turnKnown: new Promise((resolve) => (said = resolve)), said: () => said(), cancelled: false, answering: true, left: new AbortController(), told: 0, tools: new Set(), results: new Set(), messages: [], asks: new Map(), ended: new Promise((resolve) => (over = resolve)) };
    session.active = active;
    let result: { stopped: boolean; error: string | null } = { stopped: false, error: null };
    let code = -32603;
    try {
      const attachments = await uploaded(files);
      if (session.who !== "primary" && !active.cancelled) {
        active.messages.push(await tellAgent(session, words, attachments));
        active.said();
        for (let i = 0; i < active.messages.length; i++) {
          const ended = await followAgent(session, active.messages[i]!);
          result = { stopped: result.stopped || ended.stopped, error: ended.error ?? result.error };
        }
      } else if (!active.cancelled) result = await follow(session, active, { role: "user", content: words, ...(attachments.length ? { attachments } : {}) });
      active.answering = false;
      // (What it asked is told under this prompt, whole: an app takes nothing for one that has ended.)
      await Promise.race([Promise.all(active.asks.values()), pause(SHOWN_MS, AbortSignal.any([active.left.signal, session.closed.signal]))]);
    } catch (error) {
      result = { stopped: false, error: why(error) };
      code = codeOf(error);
    } finally {
      if (session.active === active) session.active = null;
      over();
    }
    if (active.cancelled || result.stopped) return reply(active.request, { stopReason: "cancelled" });
    if (result.error !== null) return failed(active.request, code, `${session.who === "primary" ? "Your agent couldn't answer: " : ""}${why(result.error)}`);
    reply(active.request, { stopReason: "end_turn" });
  }

  // ---- what it asked ------------------------------------------------------------------------------------------------

  /** Something it wants to do waits for your answer, in Needs you: shown whole. */
  async function asked(session: Session, id: string): Promise<void> {
    try {
      const action = (await client.call<{ actions: ActionView[] }>("actions")).actions.find((one) => one.id === id);
      if (!action || action.state !== "waiting") return;
      const [snapshot, me] = await Promise.all([client.call<TeamSnapshot>("team").catch(() => ({ tasks: [] })), who()]);
      const view = askView(action, snapshot, me);
      const words = `${askBody(view, PLAIN).join("\n")}\n\nIt waits for your answer in Needs you. Nothing leaves until you approve it.`;
      update(session, { sessionUpdate: "tool_call", toolCallId: `ask-${id}`, title: `${plainLine(view.by)} asks: ${plainLine(view.op)}`, kind: "other", status: "completed", rawInput: action.args, content: [{ type: "content", content: { type: "text", text: words } }] });
    } catch (error) {
      o.log?.(`an ask couldn't be read: ${why(error)}`);
    }
  }

  // ---- the protocol -------------------------------------------------------------------------------------------------

  /** What a chat kept says so far, told again (session/load). */
  function replay(session: Session, view: ConversationView): void {
    for (const message of view.messages) {
      if (!message.content) continue;
      update(session, { sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: message.content }, messageId: `${session.id}-${message.id}` });
    }
  }

  /** A chat of yours taken up by its id: there, or it is refused (a chat you deleted stays deleted). */
  async function takenUp(id: unknown, params: Json, tell: boolean): Promise<void> {
    const sessionId = text(params.sessionId);
    if (!CONVERSATION.test(sessionId)) return failed(id, -32002, "no such session");
    const known = sessions.get(sessionId);
    if (known && (!known.begun || known.room)) return reply(id, { configOptions: await configOptions(known) });
    const [view, options] = await Promise.all([
      conversation(sessionId).catch(async (error) => {
        // (No chat is called that. Resumed by a device that may talk to your agents, it may be an agent's thread, whose the app
        // says it is next; it is one you deleted, else, and stays so: its next prompt says it is gone.)
        if (!tell && error instanceof CliError && error.exit === EXIT.error && holdsScope((await who()).scopes, TEAM_SCOPE)) return null;
        throw error;
      }),
      configOptions(known ?? null),
    ]);
    const session = known ?? made(sessionId, view !== null);
    session.unknown = view === null;
    if (tell && view) replay(session, view);
    reply(id, { configOptions: options });
  }

  async function request(id: unknown, method: string, params: Json): Promise<void> {
    switch (method) {
      case "initialize":
        // (Asked for now, so the first session opens on a way that is warm.)
        void who().catch(() => {});
        return reply(id, {
          protocolVersion: ACP_VERSION,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            mcpCapabilities: { http: false, sse: false },
            sessionCapabilities: { list: {}, resume: {}, close: {} },
          },
          authMethods: [],
          agentInfo: { name: "invincible", title: "Invincible", version: "1" },
        });
      case "authenticate":
        return reply(id, {});
      case "session/new": {
        const options = await configOptions(null);
        const session = made(`cv_${randomId(16)}`, false);
        return reply(id, { sessionId: session.id, configOptions: options });
      }
      case "session/load":
        return takenUp(id, params, true);
      case "session/resume":
        return takenUp(id, params, false);
      case "session/list": {
        const { conversations } = await client.call<{ conversations: ConversationSummary[] }>("conversations");
        const cwd = text(params.cwd) || "/";
        return reply(id, { sessions: [...conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LISTED).map((c) => ({ sessionId: c.id, cwd, title: plainLine(c.title), updatedAt: new Date(c.updatedAt).toISOString() })) });
      }
      case "session/close": {
        const session = sessions.get(text(params.sessionId));
        session?.closed.abort();
        sessions.delete(text(params.sessionId));
        return reply(id, {});
      }
      case "session/set_config_option": {
        const session = sessions.get(text(params.sessionId));
        if (!session) return failed(id, -32602, "no such session");
        const chosen = text(params.value);
        if (params.configId !== "who") return failed(id, -32602, "only who answers can be chosen");
        if (chosen !== session.who) {
          if (session.begun || session.active) return failed(id, -32602, "a thread is one conversation, with whoever it began with: open a new one for another");
          if (!(await whom(client, await who())).some((one) => one.id === chosen)) return failed(id, -32602, "nobody of that name answers here");
          session.who = chosen;
        }
        return reply(id, { configOptions: await configOptions(session) });
      }
      case "session/prompt":
        return prompt(id, params);
      default:
        return failed(id, -32601, `Invincible doesn't offer ${method}`);
    }
  }

  function cancel(sessionId: string): void {
    const session = sessions.get(sessionId);
    const active = session?.active;
    if (!active) return;
    active.cancelled = true;
    active.left.abort();
    void stop(session, active);
  }

  /** One line from the app. */
  function receive(line: string): Promise<void> | void {
    if (!line.trim()) return;
    if (line.length > LINE_LIMIT) return failed(null, -32600, "message too long");
    let message: Json;
    try {
      const read = JSON.parse(line) as unknown;
      if (!read || typeof read !== "object" || Array.isArray(read)) return failed(null, -32600, "not a JSON-RPC message");
      message = read as Json;
    } catch {
      return failed(null, -32700, "not JSON");
    }
    const { id, method } = message;
    const params = object(message.params);
    // (An answer: nothing is asked of the app.)
    if (typeof method !== "string") return;
    if (id === undefined) return method === "session/cancel" ? cancel(text(params.sessionId)) : undefined;
    return request(id, method, params).catch((error) => failed(id, codeOf(error), why(error)));
  }

  /** The app went away: nothing is stopped (a turn is the node's), and nothing more is told. */
  const close = () => {
    for (const session of sessions.values()) session.closed.abort();
  };

  return { receive, close, sessions: () => sessions.size };
}

/** `inv acp`: the protocol on stdin and stdout, until the app closes stdin. */
export const acpCommand: Command = async (conn, args, _flags, io) => {
  if (args.length || !io.input) throw usageError("usage: inv acp (an app that speaks the Agent Client Protocol runs it: its stdin and stdout are the protocol's)");
  const { client } = await conn();
  const front = acpFront({ client, write: (line) => io.out(`${line}\n`), log: (message) => io.err(`inv acp: ${message}\n`) });
  const running = new Set<Promise<void>>();
  io.signal.addEventListener("abort", () => front.close());
  await acpLines(
    io.input(),
    (line) => {
      const handled = front.receive(line);
      if (!(handled instanceof Promise)) return;
      running.add(handled);
      void handled.finally(() => running.delete(handled));
    },
    LINE_LIMIT,
  );
  front.close();
  await Promise.allSettled(running);
  return EXIT.ok;
};

/** Whom this device can talk to: your agent, and the agents of yours if it may talk to them, by the names you gave them. */
async function whom(client: NodeClient, me: Whoami): Promise<{ id: string; name: string; about: string }[]> {
  const mine = [{ id: "primary", name: plainLine(me.primaryName ?? "") || UNNAMED, about: "Your agent" }];
  if (!holdsScope(me.scopes, TEAM_SCOPE)) return mine;
  const { agents } = await client.call<Pick<TeamSnapshot, "agents">>("team");
  return [...mine, ...agents.filter((agent) => agent.enabled).map((agent) => ({ id: agent.id, name: plainLine(agent.name), about: plainLine(agent.instructions).slice(0, 120) || "An agent of yours" }))];
}

/** `inv who`: whom you can talk to here (an app that runs inv acp offers them), by the names you gave them. */
export const whoCommand: Command = async (conn, args, flags, io) => {
  if (args.length) throw usageError("usage: inv who [--json]");
  const { client } = await conn();
  const me = await client.call<Whoami>("whoami");
  const who = await whom(client, me);
  // (What this device may there: an app's server is one others speak through, with `team` alone, and an app shows it wrong.)
  if (flags.json) io.out(`${JSON.stringify({ node: me.nodeName, scopes: me.scopes, who })}\n`);
  else for (const one of who) io.out(`${one.name}: ${one.about}, on ${plainLine(me.nodeName)}\n`);
  return EXIT.ok;
};
