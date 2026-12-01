import { type ChatFeel, ChatFeel as ChatFeelSchema, type FeelHow, type FeelPart, type FeelWait, type ModelCallFeel, type ToolFeel, type Usage } from "@invincible/core";
import type { ToolSpec } from "./adapters.ts";

/*
 * A turn's times and sizes as it runs (core/chat-feel.ts): whoever runs the turn makes one as its message comes, says
 * what it waits for, hands it to chat() (ChatRequest.meter), and keeps what it comes to. Counts alone reach it: lengths
 * of what a model is given, never the text.
 */

/** A tool's name as it is kept: one of this node's own, or that it was none of them (a model's own words are never kept). */
const NOT_OFFERED = "not_offered";
const KEPT_CALLS = 64;
const KEPT_TOOLS = 256;

/** What a set of tools comes to as a provider is sent it. */
const specChars = new WeakMap<readonly ToolSpec[], number>();
export function toolChars(specs: readonly ToolSpec[]): number {
  let chars = specChars.get(specs);
  if (chars === undefined) specChars.set(specs, (chars = specs.reduce((sum, s) => sum + JSON.stringify({ name: s.name, description: s.description, parameters: s.inputSchema }).length, 0)));
  return chars;
}

/** One model call under way. */
export interface CallMeter {
  /** It streamed something (told of everything; the first counts). */
  heard(): void;
  /** It said a word you see. */
  said(): void;
  ended(how: ModelCallFeel["ended"], usage: Usage | null | undefined): void;
}

export class TurnMeter {
  private readonly from: number;
  private readonly role: string;
  private readonly calls: ModelCallFeel[] = [];
  private readonly tools: ToolFeel[] = [];
  private readonly waits: Partial<Record<FeelWait, number>> = {};
  private readonly given = new Map<FeelPart, number>();
  private word: number | null = null;

  constructor(
    private readonly how: FeelHow,
    role: string,
    private readonly clock: () => number = () => performance.now(),
    private readonly at: number = Date.now(),
  ) {
    this.from = clock();
    // (A role is a name of yours: one that isn't written as a name is kept as another.)
    this.role = /^[a-z][a-z0-9-]{0,39}$/.test(role) ? role : "other";
  }

  private ms(): number {
    return Math.max(0, Math.round(this.clock() - this.from));
  }

  /** Something a turn waits for before its model is asked. */
  async waited<T>(what: FeelWait, work: () => Promise<T>): Promise<T> {
    const began = this.ms();
    try {
      return await work();
    } finally {
      this.waits[what] = (this.waits[what] ?? 0) + (this.ms() - began);
    }
  }

  /** How many characters of a part its caller adds to what chat() itself counts (the context's recalled memories, a chat's story). */
  part(part: FeelPart, chars: number): void {
    this.given.set(part, (this.given.get(part) ?? 0) + chars);
  }

  /** What of a context of so many characters is of each part: what the caller said is memory or history, the rest context. */
  contextParts(chars: number): Record<"memory" | "context" | "history", number> {
    const memory = this.given.get("memory") ?? 0;
    const history = this.given.get("history") ?? 0;
    return { memory, history, context: Math.max(0, chars - memory - history) };
  }

  call(model: string, chars: ModelCallFeel["chars"]): CallMeter {
    const call: ModelCallFeel = { model: model.slice(0, 256), sent: this.ms(), byte: null, word: null, end: this.ms(), chars, usage: null, ended: "failed" };
    if (this.calls.length < KEPT_CALLS) this.calls.push(call);
    return {
      heard: () => void (call.byte ??= this.ms()),
      said: () => {
        call.byte ??= this.ms();
        call.word ??= this.ms();
        this.word ??= call.word;
      },
      ended: (how, usage) => {
        call.end = this.ms();
        call.ended = how;
        if (usage) call.usage = { input: usage.input, output: usage.output, ...(usage.cached !== undefined ? { cached: usage.cached } : {}), ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}) };
      },
    };
  }

  /** A tool begins (`known`: one of this node's own tools, whose name may be kept): what it returns is told how it ended. */
  tool(name: string, known: boolean): (ok: boolean, chars: number) => void {
    const at = this.ms();
    const call = Math.max(0, this.calls.length - 1);
    const named = known && /^[a-z][a-z0-9_]{0,63}$/.test(name) ? name : NOT_OFFERED;
    return (ok, chars) => {
      if (this.tools.length < KEPT_TOOLS) this.tools.push({ name: named, call, at, ms: this.ms() - at, ok, chars });
    };
  }

  /** The turn is over: what it came to. */
  done(state: ChatFeel["state"]): ChatFeel {
    return ChatFeelSchema.parse({ at: this.at, how: this.how, role: this.role, calls: this.calls, tools: this.tools, waits: this.waits, word: this.word, end: this.ms(), state });
  }
}
