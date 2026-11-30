import type { Database } from "bun:sqlite";
import { canonical, CHANGE_KEPT_MS, sha256B64u, utf8 } from "@invincible/core";

/*
 * What this node remembers of the changes it was asked for with a key (core's change-key.ts): by (who asked, the key),
 * what came of the first, for a day. A repeat is answered with it, marked as one (when the first ended), and nothing is
 * done again: while the first still runs the repeat waits for it; once it ended, the repeat has its answer, or its
 * refusal, as it was. Kept in local.db, which is this node's alone and never leaves it: of what was asked only a digest,
 * so that a key used for another change is refused rather than answered with this one's; of what was answered, what its
 * route keeps (server.ts: the names of what was made, never a private connector's words), gone a day later by itself.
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
    /** Nobody knows what came of the first (it was passed on, and lost there). */
    readonly unknown = false,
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

/** A failure as whoever asked is told it, and as it is kept. */
export interface SaidFailure {
  status: number;
  error: string;
  unknown?: true;
}

/** What came of a change: its answer, or (a repeat's) what was kept of it and when it ended. */
export interface ChangeOutcome {
  value: unknown;
  at: number | null;
}

type Row = { what: string; state: "begun" | "done" | "failed"; result: string | null; ended: number | null };

/** How often what is a day old goes, with no change asked meanwhile. */
const SWEEP_MS = 10 * 60_000;
/** How many of one device's are remembered, the latest: far more than it may be holding to send again. */
export const CHANGES_KEPT = 200;

export class ChangeKeys {
  private readonly running = new Map<string, Promise<ChangeOutcome>>();
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly sweeping: ReturnType<typeof setInterval>;

  constructor(
    private readonly db: Database,
    o: { now?: () => number; log?: (message: string) => void; everyMs?: number } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    db.exec("CREATE TABLE IF NOT EXISTS change_keys (who TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, what TEXT NOT NULL, state TEXT NOT NULL, result TEXT, ended INTEGER, PRIMARY KEY (who, key)) WITHOUT ROWID");
    db.exec("CREATE INDEX IF NOT EXISTS change_keys_at ON change_keys (at)");
    this.sweep();
    this.sweeping = setInterval(() => this.sweep(), o.everyMs ?? SWEEP_MS);
    this.sweeping.unref?.();
  }

  /** What is a day old goes. */
  sweep(): void {
    try {
      this.db.query("DELETE FROM change_keys WHERE at <= ?").run(this.now() - CHANGE_KEPT_MS);
    } catch (error) {
      this.log(`what came of older changes couldn't be let go of: ${(error as Error).message}`);
    }
  }

  size(): number {
    return (this.db.query("SELECT count(*) AS n FROM change_keys").get() as { n: number }).n;
  }

  stop(): void {
    clearInterval(this.sweeping);
  }

  /**
   * `work` done once for this change, and what came of it. `said`: a failure as whoever asks is told it, which is what is
   * kept of one (an unexpected one's inside stays in the node's log). `keep`: what of its answer is kept, when not all.
   */
  once(change: KeyedChange, work: () => unknown, said: (error: unknown) => SaidFailure, keep: (value: unknown) => unknown = (value) => value): Promise<ChangeOutcome> {
    const { who, key } = change;
    const at = `${who} ${key}`;
    const what = sha256B64u(utf8(canonical([change.route, change.input ?? null])));
    this.sweep();
    const row = this.db.query<Row, [string, string]>("SELECT what, state, result, ended FROM change_keys WHERE who = ? AND key = ?").get(who, key);
    if (row && row.what !== what) return Promise.reject(new ChangeKeyError(409, "That key was used for another change. A new change needs a new key."));
    const running = this.running.get(at);
    if (running) return running;
    if (row?.state === "begun") return Promise.reject(new ChangeKeyError(409, "This node stopped while it did this, so it may have gone through. Look before you send it again.", true));
    if (row?.state === "failed") {
      const kept = JSON.parse(row.result!) as SaidFailure;
      return Promise.reject(new ChangeKeyError(kept.status, kept.error, kept.unknown === true));
    }
    if (row) return Promise.resolve({ value: row.result === null ? undefined : JSON.parse(row.result), at: row.ended });
    this.db.query("DELETE FROM change_keys WHERE who = ?1 AND state != 'begun' AND key NOT IN (SELECT key FROM change_keys WHERE who = ?1 ORDER BY at DESC LIMIT ?2)").run(who, CHANGES_KEPT);
    // (Written before anything is done: what can't be remembered isn't begun.)
    this.db.query("INSERT INTO change_keys (who, key, at, what, state) VALUES (?, ?, ?, ?, 'begun')").run(who, key, this.now(), what);
    const doing = this.doing(change, work, said, keep).finally(() => this.running.delete(at));
    this.running.set(at, doing);
    return doing;
  }

  private async doing({ who, key, route }: KeyedChange, work: () => unknown, said: (error: unknown) => SaidFailure, keep: (value: unknown) => unknown): Promise<ChangeOutcome> {
    const end = (state: "done" | "failed", result: () => string | null) => {
      try {
        this.db.query("UPDATE change_keys SET state = ?, result = ?, ended = ? WHERE who = ? AND key = ?").run(state, result(), this.now(), who, key);
      } catch (error) {
        // (It stays begun: a repeat is told it may have gone through, and isn't done again.)
        this.log(`what came of a ${route} couldn't be kept: ${(error as Error).message}`);
      }
    };
    let value: unknown;
    try {
      value = await work();
    } catch (error) {
      end("failed", () => JSON.stringify(said(error)));
      throw error;
    }
    end("done", () => JSON.stringify(keep(value)) ?? null);
    return { value, at: null };
  }
}
