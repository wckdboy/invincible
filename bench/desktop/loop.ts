import { type ChatMessage, type ClientCall, type ExecResult, newNodeIdentity, redact, type Usage } from "../../packages/core/src/index.ts";
import { foundFleet, LedgerStore, Vault } from "../../packages/ledger/src/index.ts";
import { chat, type ModelsContext } from "../../packages/models/src/index.ts";
import { desktopBriefing, LOOKING } from "../../packages/agents/src/desktop-command.ts";
import { COMPUTER_MEMBERS } from "../../packages/agents/src/engineer-tools.ts";
import { type RunDeps, type RunEvent, type RunOutcome, runLoop } from "../../packages/agents/src/run.ts";
import type { RunTimes } from "./timing.ts";

/*
 * The four tasks through an agent's own tool loop (C1 step 7): runLoop with its tools and Claude's computer toolset,
 * as team-runtime runs an agent's task on a VM with a desktop, its engineer a Claude model through Anthropic's API and
 * chat(), its actions the VM's desktop commands through the agent's path (BenchVm.agent). Two models:
 *  - the stand-in (no model, no cost): Anthropic's stream in the toolset's own shape (a thinking block, then tool_use
 *    blocks named by member with toolset_name "computer"), its turns written for each task, each place it clicks read
 *    from the truth (the oracle) as the scripted ways read theirs. What it measures is everything but the model: the
 *    adapters, the loop, deskd and the apps, a turn's several actions and its one look;
 *  - a real one (model), through the node's gateway on a token minted for the benchmark: the adapter speaks to the
 *    gateway as to Anthropic's own API, which it forwards to with the key it holds, so the loop runs as it does on the
 *    node (its cache marks and all). Never without the token, and never past the spend it is given.
 */

/** The model the loop's engineer is: the one the owner's agents run on, and one that takes the computer toolset. */
export const MODEL = "claude-opus-5-5";
/** Its list prices, in dollars per million tokens (Anthropic, November 2026): input, a 5-minute cache write, a cache read, output. */
export const PRICES = { input: 4, write: 5, read: 0.2, output: 20 } as const;

/** A turn of the stand-in's: the toolset's calls (and any other tool's), or its words (DONE, GIVE UP). */
export interface Turn {
  calls?: { name: string; input: Record<string, unknown> }[];
  text?: string;
}

/** Where something is, as the bench's oracle says (kit/oracle.py): the truth, never the screen. */
export type Where = (args: string) => Promise<Record<string, any>>;

/** What a task's run through the loop came to: its outcome, and what it took. */
export interface LoopRun {
  outcome: RunOutcome | null;
  error: string | null;
  /** The engineer's model calls (each a turn). */
  calls: number;
  /**
   * The desktop's actions that ran: each `desktop <verb>` a command gave, the toolset's (one a call) or inside a shell's
   * own command, so a run that worked the desktop through bash counts its actions too (C1 step 7). `commands`: those with none.
   */
  actions: number;
  commands: number;
  /** Each command it ran, as said (an action as its desktop command), redacted and cut short: what a run did. */
  said: string[];
  /** The calls' tokens, as the provider counted them (the stand-in's are none). */
  usage: Usage;
  ms: number;
}

/** A dollar figure for `usage` at PRICES, every input token not read from the cache priced as a cache write: an upper bound. */
export const dollarsOf = (usage: Usage): number => ((usage.input - (usage.cached ?? 0)) * PRICES.write + (usage.cached ?? 0) * PRICES.read + usage.output * PRICES.output) / 1e6;

/**
 * The stand-in's reply as Anthropic streams one: a thinking block (its signature obviously none), then its words, or its
 * calls as tool_use blocks, each of the toolset's carrying toolset_name "computer", as Claude's do.
 */
export function anthropicReply(turn: Turn, n: number): Response {
  const blocks: [object, object[]][] = [[{ type: "thinking", thinking: "", signature: "" }, [{ type: "thinking_delta", thinking: "The next step, from what is on the screen." }, { type: "signature_delta", signature: `bench-stand-in-${n}` }]]];
  if (turn.text) blocks.push([{ type: "text", text: "" }, [{ type: "text_delta", text: turn.text }]]);
  for (const [i, c] of (turn.calls ?? []).entries()) {
    blocks.push([{ type: "tool_use", id: `toolu_bench_${n}_${i}`, name: c.name, input: {}, ...(COMPUTER_MEMBERS.has(c.name) ? { toolset_name: "computer" } : {}) }, [{ type: "input_json_delta", partial_json: JSON.stringify(c.input) }]]);
  }
  const events: [string, object][] = [["message_start", { type: "message_start", message: { id: `msg_bench_${n}`, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }]];
  blocks.forEach(([block, deltas], index) => {
    events.push(["content_block_start", { type: "content_block_start", index, content_block: block }]);
    for (const delta of deltas) events.push(["content_block_delta", { type: "content_block_delta", index, delta }]);
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
  });
  events.push(["message_delta", { type: "message_delta", delta: { stop_reason: turn.calls?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }]);
  events.push(["message_stop", { type: "message_stop" }]);
  return new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

/** What the stand-in was asked, request by request: whether each offered the toolset, and how the turn before came back. */
export interface Asked {
  toolset: boolean;
  /** The last turn's toolset calls given back as the toolset's, and their results with them. */
  echoed: { calls: number; asToolset: number; results: number; resultsAsToolset: number; pictures: number };
}

/** A request to Anthropic's API as Asked: whether it offered the toolset, and how its last turn and what came of it came back. */
export function askedOf(raw: unknown): Asked {
  const body = JSON.parse(String(raw)) as { tools?: { type?: string }[]; messages: { role: string; content: unknown }[] };
  // (Its last turn, and what came of it: a change of effort may stand between them, as a system message.)
  const last = body.messages.findLast((m) => m.role === "assistant");
  const results = body.messages.findLast((m) => m.role === "user");
  const blocks = (m: { content: unknown } | undefined) => (Array.isArray(m?.content) ? (m!.content as Record<string, unknown>[]) : []);
  const calls = blocks(last).filter((b) => b.type === "tool_use");
  const given = blocks(results).filter((b) => b.type === "tool_result");
  return {
    toolset: (body.tools ?? []).some((t) => t.type === "computer_toolset_20260801"),
    echoed: {
      calls: calls.filter((c) => COMPUTER_MEMBERS.has(String(c.name))).length,
      asToolset: calls.filter((c) => c.toolset_name === "computer").length,
      results: given.length,
      resultsAsToolset: given.filter((r) => r.toolset_name === "computer").length,
      pictures: given.flatMap((r) => (Array.isArray(r.content) ? (r.content as { type: string }[]) : [])).filter((p) => p.type === "image").length,
    },
  };
}

/** A fetch whose every request is kept as Asked first. */
export const recording = (via: typeof fetch, asked: Asked[]): typeof fetch =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(askedOf(init?.body));
    return via(url, init);
  }) as typeof fetch;

/**
 * The stand-in Anthropic endpoint: each request for the engineer answered with the task's next turn (`turns`, pulled as
 * it is asked), every request kept as Asked. A turn it has none left for is GIVE UP, never a hang.
 */
export function standIn(turns: AsyncGenerator<Turn, void>, asked: Asked[]): typeof fetch {
  let n = 0;
  const reply = async (): Promise<Response> => {
    const next = await turns.next();
    return anthropicReply(next.done ? { text: "GIVE UP\nThe stand-in has no turn left for this task." } : next.value, ++n);
  };
  return recording(reply as unknown as typeof fetch, asked);
}

/**
 * The gateway as Anthropic's own API: each request the adapter sends to api.anthropic.com goes to the node's gateway
 * for its provider instead, with the benchmark's token (which the adapter sends as its key), and nowhere else. A route
 * whose provider's address ends in its API's version already (orcarouter's) takes the path without Anthropic's /v1.
 */
export function throughGateway(gateway: string, route: { versioned?: boolean } = {}): typeof fetch {
  const base = gateway.replace(/\/+$/, "");
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const asked = new URL(url instanceof Request ? url.url : String(url));
    if (asked.origin !== "https://api.anthropic.com") throw new Error(`the bench's model calls go to Anthropic's API alone, not ${asked.origin}`);
    const path = route.versioned ? asked.pathname.replace(/^\/v1\//, "/") : asked.pathname;
    return fetch(`${base}${path}${asked.search}`, { ...init, redirect: "manual" });
  }) as typeof fetch;
}

/**
 * An OpenAI-compatible provider's calls, through the node's gateway: the adapter's base address is the gateway's for
 * that provider, so each request goes there with the benchmark's token, and a request for anywhere else is refused
 * before it is sent.
 */
export function gatewayAlone(base: string): typeof fetch {
  const at = base.replace(/\/+$/, "");
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const asked = url instanceof Request ? url.url : String(url);
    if (!asked.startsWith(`${at}/`)) throw new Error(`the bench's model calls go to the gateway alone, not ${new URL(asked).origin}`);
    return fetch(asked, { ...init, redirect: "manual" });
  }) as typeof fetch;
}

/**
 * A node's mind for the loop's model: one provider, its key the one given (the stand-in's is obviously none), on the
 * roster as `model`. Anthropic's (a router's name for its model where the route is a router's), or `openai`: an
 * OpenAI-compatible provider of the gateway's, by its own id (a coding plan's, so the plan's terms are the node's own
 * reading of them), at the gateway's address for it.
 */
export function modelsContext(key: string, fetchVia: typeof fetch, model: string = MODEL, openai?: { id: string; baseUrl: string }): ModelsContext {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "bench", nodeName: "bench" });
  const vault = new Vault(store, identity);
  const id = openai?.id ?? "claude";
  const baseUrl = openai?.baseUrl ?? "https://api.anthropic.com";
  vault.set("bench", key, { provider: id, origin: new URL(baseUrl).origin });
  store.emit(identity, "provider.set", { id, kind: openai ? "openai" : "anthropic", baseUrl, secret: "bench" });
  for (const role of ["planner", "engineer", "reviewer"]) store.emit(identity, "roster.set", { role, models: [`${id}/${model}`] });
  return { store, vault, fetch: fetchVia };
}

/**
 * The loop's ask, as team-runtime's: the engineer's turn through chat(), its calls and what its provider needs back.
 * The reviewer isn't asked a model: the bench's own gate, which reads what the task was for, decides.
 */
export function loopAsk(ctx: ModelsContext, counted: { calls: number; usage: Usage; unknown?: number }): RunDeps["ask"] {
  return async (role, messages: ChatMessage[], turn) => {
    if (role === "reviewer") return { text: "PASS\nThe bench's own gate decides.", model: "bench/gate" };
    counted.calls++;
    let text = "";
    let model = "";
    let called: { calls: ClientCall[]; carry?: string } | null = null;
    for await (const event of chat(ctx, { role, messages, coding: true, ...(turn?.loop ? { loop: true } : {}), ...(turn?.tools ? { clientTools: [...turn.tools] } : {}) })) {
      if (event.type === "text") text += event.text;
      else if (event.type === "model") model = event.ref;
      else if (event.type === "usage") {
        // (A call its provider said nothing of is counted as one it didn't count: never as no spend.)
        if (!event.usage) counted.unknown = (counted.unknown ?? 0) + 1;
        else counted.usage = { input: counted.usage.input + event.usage.input, output: counted.usage.output + event.usage.output, cached: (counted.usage.cached ?? 0) + (event.usage.cached ?? 0) };
      }
      else if (event.type === "calls") called = { calls: event.calls, ...(event.carry ? { carry: event.carry } : {}) };
      else if (event.type === "error") throw new Error(event.error);
    }
    return { text, model, ...(called ?? {}) };
  };
}

/** The environment an agent's task is told it works in, as team-runtime tells it, for a VM with a desktop: with eyes, told how to ask them. */
export const environmentFor = (eyes = false): string => `Your persistent Linux VM; your workspace is /work.${desktopBriefing(eyes ? LOOKING : "")}`;
export const ENVIRONMENT = environmentFor();

/** One task through the loop: its goal, the model's way (ask), the VM's commands (exec). Never throws: an error is said. */
/** How many of the desktop's commands a command gives: each `desktop <verb>` where a command begins in it (as actsOnDesktop reads it). */
export const desktopActions = (command: string): number => command.match(/(^|[;&|(\n]\s*|\$\(\s*|`\s*)desktop\s+[a-z_]+/g)?.length ?? 0;

export async function viaLoop(goal: string, ask: RunDeps["ask"], exec: (command: string, timeoutSec: number) => Promise<ExecResult>, counted: { calls: number; usage: Usage; unknown?: number }, maxSteps = 40, signal?: AbortSignal, environment = ENVIRONMENT, times?: RunTimes): Promise<LoopRun> {
  const events: RunEvent[] = [];
  const t0 = performance.now();
  let outcome: RunOutcome | null = null;
  let error: string | null = null;
  // (With `times`: each model call it asks and each command it runs. A command is the model's while the loop has said it
  // and not yet seen it through: from its "command" event to its "observation"; the loop's own picture or tree is
  // outside every one.)
  let pending = 0;
  const emit = (event: RunEvent) => {
    events.push(event);
    if (event.type === "command") pending++;
    else if (event.type === "observation") pending = Math.max(0, pending - 1);
  };
  const timedAsk: RunDeps["ask"] = times
    ? async (...args) => {
        const ended = times.asked();
        try {
          return await ask(...args);
        } finally {
          ended();
        }
      }
    : ask;
  const timedExec = times
    ? async (command: string, timeoutSec: number) => {
        const done = times.command(pending > 0 ? desktopActions(command) : 0, pending > 0 && /^\s*desktop\s+look\b/.test(command));
        try {
          return await exec(command, timeoutSec);
        } finally {
          done();
        }
      }
    : exec;
  try {
    outcome = await runLoop(
      { goal, environment, plan: "", tools: true, computer: true, maxSteps, maxRevisions: 0, commandTimeoutSec: 120 },
      { ask: timedAsk, exec: timedExec, emit, sleep: async () => {}, ...(signal ? { signal } : {}) },
    );
  } catch (e) {
    error = String((e as Error).message ?? e).slice(0, 300);
  }
  const commands = events.filter((e): e is Extract<RunEvent, { type: "command" }> => e.type === "command").map((e) => e.command);
  const each = commands.map(desktopActions);
  return { outcome, error, calls: counted.calls, actions: each.reduce((sum, n) => sum + n, 0), commands: each.filter((n) => n === 0).length, said: commands.map((c) => redact(c).slice(0, 200)), usage: counted.usage, ms: performance.now() - t0 };
}
