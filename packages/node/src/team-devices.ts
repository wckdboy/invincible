import type { Database } from "bun:sqlite";

/*
 * The devices that may talk to your agents and give them work through this node without fleet:admin (core's TEAM_SCOPE):
 * your word about each, kept here and not in the log. A device that was revoked is nobody's, whatever this holds.
 */
export class TeamDevices {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec("CREATE TABLE IF NOT EXISTS team_devices (device TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }

  has(device: string): boolean {
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM team_devices WHERE device = ?").get(device) !== null;
  }

  set(device: string, allow: boolean): void {
    if (allow) this.db.query("INSERT OR IGNORE INTO team_devices (device, at) VALUES (?, ?)").run(device, this.now());
    else this.db.query("DELETE FROM team_devices WHERE device = ?").run(device);
  }
}
