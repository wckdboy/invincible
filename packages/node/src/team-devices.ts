import type { Database } from "bun:sqlite";

/*
 * The devices that may talk to your agents and give them work through this node without fleet:admin (core's TEAM_SCOPE):
 * your word about each, kept here and not in the log. A device that was revoked is nobody's, whatever this holds. And
 * which of them, or which agent you connected, gave each task: whose it is to read back.
 */
export class TeamDevices {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec("CREATE TABLE IF NOT EXISTS team_devices (device TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS team_given (task TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  has(device: string): boolean {
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM team_devices WHERE device = ?").get(device) !== null;
  }

  set(device: string, allow: boolean): void {
    if (allow) this.db.query("INSERT OR IGNORE INTO team_devices (device, at) VALUES (?, ?)").run(device, this.now());
    else this.db.query("DELETE FROM team_devices WHERE device = ?").run(device);
  }

  gave(by: string, task: string): void {
    this.db.query("INSERT OR IGNORE INTO team_given (task, by, at) VALUES (?, ?, ?)").run(task, by, this.now());
  }

  /** The tasks it gave, the latest first. */
  given(by: string, limit = 50): { task: string; at: number }[] {
    return this.db.query<{ task: string; at: number }, [string, number]>("SELECT task, at FROM team_given WHERE by = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(by, limit);
  }
}
