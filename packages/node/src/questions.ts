import { checkAnswer, findSecrets, plainLine, QUESTION_LIMITS, type QuestionAnswer, questionFields, type QuestionField, questionPage, type QuestionView, randomId } from "@invincible/core";

/*
 * MCP servers' questions to you, mid-call (PLAN #49; core's questions.ts): the call waits while its question waits in
 * your Inbox, and goes on with your answer, your no, or, past its time, without one. They live as long as their calls
 * do, in this node's memory: a call doesn't outlive a restart, and neither does its question. Nothing answers one but
 * you (answerQuestion, fleet:admin): never a model, never an agent.
 */

/** How long a question waits for you before its call goes on without an answer. */
export const QUESTION_WAIT_MS = 5 * 60_000;
/** At most this many wait at once, and one a server: a server can't fill your Inbox with them. */
export const MAX_QUESTIONS = 5;

/** Your answer, as it goes back: a form's with what you filled in; a page's (URL mode) with nothing but your yes. */
export type QuestionResult = { action: "accept"; content?: QuestionAnswer } | { action: "decline" | "cancel" };

export class QuestionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Waiting {
  view: QuestionView;
  done: (result: QuestionResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Questions {
  private readonly waiting = new Map<string, Waiting>();
  /** Who is told as a question begins to wait and as it ends (the live stream's `questions`). */
  private readonly changes = new Set<() => void>();

  /** `own`: the addresses the node is reached at, which a server's page is never one of. */
  constructor(private readonly o: { now?: () => number; waitMs?: number; log?: (line: string) => void; changed?: () => void; own?: () => readonly string[] } = {}) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** Told as a question begins to wait and as it ends, until what this returns is called. */
  onChange(fn: () => void): () => void {
    this.changes.add(fn);
    return () => void this.changes.delete(fn);
  }

  private changed(): void {
    this.o.changed?.();
    for (const fn of [...this.changes]) {
      try {
        fn();
      } catch {
        /* one watcher's trouble is its own */
      }
    }
  }

  /** What waits for you, oldest first. */
  list(): QuestionView[] {
    return [...this.waiting.values()].map((w) => w.view);
  }

  /**
   * A server's question, in the middle of a call of one of its tools: shown in your Inbox, and its call held until you
   * answer, say no, or its time runs out. One that can't be shown (a form too big, a field of another kind) is declined
   * at once; so is one asked while that server's last waits, or while too many do.
   */
  ask(connector: { id: string; label: string; origin?: string }, params: { message?: unknown; requestedSchema?: unknown; mode?: unknown; url?: unknown }, signal?: AbortSignal): Promise<QuestionResult> {
    // (Its call has ended, or been stopped, already: there is nothing left to answer.)
    if (signal?.aborted) return Promise.resolve({ action: "cancel" });
    // A form to fill in, or (URL mode) a page to open: one or the other, read as core says each may be.
    const asPage = params.mode === "url";
    const read = asPage ? null : questionFields(params.requestedSchema);
    const page = asPage ? questionPage(params.url, { ...(connector.origin ? { of: connector.origin } : {}), own: this.o.own?.() ?? [] }) : null;
    const message = typeof params.message === "string" ? plainLine(params.message).slice(0, QUESTION_LIMITS.message) : "";
    const refused = !message ? "it asked nothing in words" : read && !read.ok ? read.why : page && !page.ok ? page.why : null;
    if (refused) {
      this.o.log?.(`questions: ${connector.id}'s declined: ${refused}`);
      return Promise.resolve({ action: "decline" });
    }
    if (this.list().some((q) => q.connector === connector.id) || this.waiting.size >= MAX_QUESTIONS) return Promise.resolve({ action: "decline" });
    const id = `qn_${randomId(12)}`;
    const askedAt = this.now();
    const view: QuestionView = {
      id,
      connector: connector.id,
      label: plainLine(connector.label).slice(0, 80) || connector.id,
      message,
      fields: read?.ok ? read.fields : [],
      ...(page?.ok ? { page: page.page } : {}),
      askedAt,
      expires: askedAt + (this.o.waitMs ?? QUESTION_WAIT_MS),
    };
    return new Promise<QuestionResult>((resolve) => {
      const finish = (result: QuestionResult) => {
        const was = this.waiting.get(id);
        if (!was) return;
        clearTimeout(was.timer);
        this.waiting.delete(id);
        signal?.removeEventListener("abort", stopped);
        this.changed();
        resolve(result);
      };
      // (The call stopped first: its question goes with it.)
      const stopped = () => finish({ action: "cancel" });
      signal?.addEventListener("abort", stopped, { once: true });
      const timer = setTimeout(() => finish({ action: "cancel" }), this.o.waitMs ?? QUESTION_WAIT_MS);
      this.waiting.set(id, { view, done: finish, timer });
      this.changed();
    });
  }

  /**
   * Your answer: checked against what was asked, then sent back to the call that waits. A page's yes is taken only from
   * an app that showed you the page and that you opened it from (`opened`); one that can't show it may only say no.
   */
  answer(id: string, accept: boolean, content: Record<string, unknown> = {}, opened = false): QuestionView {
    const waiting = this.waiting.get(id);
    if (!waiting) throw new QuestionError(404, "no such question waits (it was answered, its time ran out, or its call ended)");
    if (!accept) {
      waiting.done({ action: "decline" });
      return waiting.view;
    }
    if (waiting.view.page) {
      if (!opened) throw new QuestionError(409, `${waiting.view.label} asks you to open a page: answer it where Invincible shows you the page (the web app), or say no`);
      waiting.done({ action: "accept" });
      return waiting.view;
    }
    const checked = checkAnswer(waiting.view.fields, content);
    if (!checked.ok) throw new QuestionError(400, `${fieldTitle(waiting.view.fields, checked.field)}: ${checked.why}`);
    // A key never goes to a server's form, whatever it asked: it belongs in the vault.
    const secret = Object.values(checked.content).flat().find((v) => typeof v === "string" && findSecrets(v).length);
    if (secret !== undefined) throw new QuestionError(422, "That looks like a key or a password: it never goes to a server's form. Keys belong in the vault.");
    waiting.done({ action: "accept", content: checked.content });
    return waiting.view;
  }

  /** The node is stopping: every call that waits goes on without an answer. */
  drain(): void {
    for (const w of [...this.waiting.values()]) w.done({ action: "cancel" });
  }
}

const fieldTitle = (fields: readonly QuestionField[], name: string): string => fields.find((f) => f.name === name)?.title ?? name;
