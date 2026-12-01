import type { Database } from "bun:sqlite";
import { ChatFeel } from "@invincible/core";

/*
 * This node's last turns, in numbers (core/chat-feel.ts): what `invincible doctor --chat` and the scorecard read. In the
 * home's local database, never the mind's log, as its count of model calls is (usage.ts): times, sizes and the names of
 * models and of its own tools. No word of a chat, and no chat's name, reaches this table.
 */

/** Turns kept; the oldest are dropped as new ones are written. */
export const FEEL_KEEP = 500;

export class ChatFeelStore {
  constructor(private readonly db: Database) {
    db.exec("CREATE TABLE IF NOT EXISTS chat_feel (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, feel TEXT NOT NULL)");
  }

  keep(turn: ChatFeel): void {
    this.db.query("INSERT INTO chat_feel (at, feel) VALUES (?, ?)").run(turn.at, JSON.stringify(turn));
    this.db.query("DELETE FROM chat_feel WHERE id <= (SELECT MAX(id) FROM chat_feel) - ?").run(FEEL_KEEP);
  }

  /** The last turns, the newest first (one this version can't read is left out). */
  last(limit: number): ChatFeel[] {
    return this.db
      .query<{ feel: string }, [number]>("SELECT feel FROM chat_feel ORDER BY id DESC LIMIT ?")
      .all(limit)
      .flatMap((row) => {
        try {
          return [ChatFeel.parse(JSON.parse(row.feel))];
        } catch {
          return [];
        }
      });
  }
}
