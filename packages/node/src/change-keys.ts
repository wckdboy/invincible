import type { Database } from "bun:sqlite";
import { canonical, CHANGE_KEPT_MS, sha256B64u, utf8 } from "@invincible/core";

/*
 * What this node remembers of the changes it was asked for with a key (core's change-key.ts): by (who asked, the key),
 * what came of the first, for a day. A repeat is answered with it and nothing is done again: while the first still runs
 * the repeat waits for it; once it ended, the repeat has its answer, or its refusal, as it was. Kept in local.db, which
 * is this node's alone and never leaves it, as your chats are: the answers, and of what was asked only a digest, so that
 * a key used for another change is refused rather than answered with this one's.
 *
 * A change under way as the node stopped may have gone through and left nothing to answer with: its repeat is told so,
 * and isn't done again.
 */

/** What a caller who sent a key is refused with: a key used for another change, a change the node stopped in the middle
 * of, or (again) what the first was refused with. */
export class ChangeKeyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface KeyedChange {
  /** Who asks: a device, an agent's token, this node's own terminal. A key is its maker's alone. */
  who: string;
  key: string;
  /** The route it is sent to, and what is asked there (without the key). */
  route: string;
  input: unknown;
}

type Row = { what: string; state: "begun" | "done" | "failed"; result: string | null };

export class ChangeKeys {
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(
    private readonly db: Database,
    o: { now?: () => number; log?: (message: string) => void } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    db.exec("CREATE TABLE IF NOT EXISTS change_keys (who TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, what TEXT NOT NULL, state TEXT NOT NULL, result TEXT, PRIMARY KEY (who, key)) WITHOUT ROWID");
    db.exec("CREATE INDEX IF NOT EXISTS change_keys_at ON change_keys (at)");
  }

  /** `work` done once for this change, and what came of it. `said`: a failure as whoever asks is told it, which is what is
   * kept of one (an unexpected one's inside stays in the node's log). */
  once(change: KeyedChange, work: () => unknown, said: (error: unknown) => { status: number; error: string }): Promise<unknown> {
    const { who, key } = change;
    const at = `${who} ${key}`;
    const what = sha256B64u(utf8(canonical([change.route, change.input ?? null])));
    const now = this.now();
    this.db.query("DELETE FROM change_keys WHERE at <= ?").run(now - CHANGE_KEPT_MS);
    const row = this.db.query<Row, [string, string]>("SELECT what, state, result FROM change_keys WHERE who = ? AND key = ?").get(who, key);
    if (row && row.what !== what) return Promise.reject(new ChangeKeyError(409, "That key was used for another change. A new change needs a new key."));
    const running = this.running.get(at);
    if (running) return running;
    if (row?.state === "begun") return Promise.reject(new ChangeKeyError(409, "This node stopped while it did this, so it may have gone through. Look before you send it again."));
    if (row?.state === "failed") {
      const kept = JSON.parse(row.result!) as { status: number; error: string };
      return Promise.reject(new ChangeKeyError(kept.status, kept.error));
    }
    if (row) return Promise.resolve(row.result === null ? undefined : JSON.parse(row.result));
    // (Written before anything is done: what can't be remembered isn't begun.)
    this.db.query("INSERT INTO change_keys (who, key, at, what, state, result) VALUES (?, ?, ?, ?, 'begun', NULL)").run(who, key, now, what);
    const doing = this.keep(change, work, said).finally(() => this.running.delete(at));
    this.running.set(at, doing);
    return doing;
  }

  private async keep({ who, key, route }: KeyedChange, work: () => unknown, said: (error: unknown) => { status: number; error: string }): Promise<unknown> {
    const end = (state: "done" | "failed", result: string | null) => {
      try {
        this.db.query("UPDATE change_keys SET state = ?, result = ? WHERE who = ? AND key = ?").run(state, result, who, key);
      } catch (error) {
        // (It stays begun: a repeat is told it may have gone through, and isn't done again.)
        this.log(`what came of a ${route} couldn't be kept: ${(error as Error).message}`);
      }
    };
    let value: unknown;
    try {
      value = await work();
    } catch (error) {
      const { status, error: words } = said(error);
      end("failed", JSON.stringify({ status, error: words }));
      throw error;
    }
    end("done", JSON.stringify(value) ?? null);
    return value;
  }
}
