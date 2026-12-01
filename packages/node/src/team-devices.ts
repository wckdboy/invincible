import type { Database } from "bun:sqlite";

/*
 * The devices that may talk to your agents and give them work through this node without fleet:admin (core's TEAM_SCOPE):
 * your word about each, kept here and not in the log. A device that was revoked is nobody's, whatever this holds. One that
 * was given it stays one others speak through when it is taken back (spoken.ts): taking a right away widens nothing. So does
 * an agent you connected (`arm:<label>`), until it is minted anew. And
 * which of them, or which agent you connected, gave each task: whose it is to read back.
 */
export class TeamDevices {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec("CREATE TABLE IF NOT EXISTS team_devices (device TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(team_devices)").all().map((c) => c.name));
    if (!columns.has("allowed")) db.exec("ALTER TABLE team_devices ADD COLUMN allowed INTEGER NOT NULL DEFAULT 1");
    if (!columns.has("answers")) db.exec("ALTER TABLE team_devices ADD COLUMN answers INTEGER NOT NULL DEFAULT 0");
    db.exec("CREATE TABLE IF NOT EXISTS team_restored (day TEXT PRIMARY KEY)");
    this.fromBackup();
    db.exec("CREATE TABLE IF NOT EXISTS team_given (task TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  /**
   * The node's own database is a restored backup's (backups.ts marks its copies): it brings back a word you may have taken
   * back since, so each ends, as the connected apps' grants do (AuthServer.fromBackup); given again, it stands. Once a backup.
   */
  private fromBackup(): void {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_of'").get()) return;
    const day = this.db.query<{ day: string }, []>("SELECT day FROM backup_of").get()?.day ?? "";
    if (this.db.query("INSERT OR IGNORE INTO team_restored (day) VALUES (?)").run(day).changes) this.db.exec("UPDATE team_devices SET allowed = 0, answers = 0");
  }

  /** Whether it may, now. */
  has(device: string): boolean {
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM team_devices WHERE device = ? AND allowed = 1").get(device) !== null;
  }

  /** Whether others speak through it: it may, or it once might. */
  spoken(device: string): boolean {
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM team_devices WHERE device = ?").get(device) !== null;
  }

  /** Every device others speak through, or once might. */
  all(): string[] {
    return this.db.query<{ device: string }, []>("SELECT device FROM team_devices").all().map((row) => row.device);
  }

  /** Others speak through it, and it may no more: so it stays, whatever it is given since (an agent you connected, whose `team` you took). */
  was(device: string): void {
    this.db.query("INSERT INTO team_devices (device, at, allowed) VALUES (?, ?, 0) ON CONFLICT(device) DO UPDATE SET allowed = 0, answers = 0").run(device, this.now());
  }

  /** It is made anew, and nothing that was said through it before is its own. */
  anew(device: string): void {
    this.db.query("DELETE FROM team_devices WHERE device = ?").run(device);
  }

  set(device: string, allow: boolean): void {
    if (allow) this.db.query("INSERT INTO team_devices (device, at, allowed) VALUES (?, ?, 1) ON CONFLICT(device) DO UPDATE SET allowed = 1").run(device, this.now());
    else this.db.query("UPDATE team_devices SET allowed = 0, answers = 0 WHERE device = ?").run(device);
  }

  /** Whether what your agents answer there uses what is theirs (core's ANSWER_SCOPES). */
  answers(device: string): boolean {
    return this.db.query<{ n: number }, [string]>("SELECT 1 AS n FROM team_devices WHERE device = ? AND allowed = 1 AND answers = 1").get(device) !== null;
  }

  setAnswers(device: string, on: boolean): void {
    this.db.query("UPDATE team_devices SET answers = ? WHERE device = ?").run(on ? 1 : 0, device);
  }

  gave(by: string, task: string): void {
    this.db.query("INSERT OR IGNORE INTO team_given (task, by, at) VALUES (?, ?, ?)").run(task, by, this.now());
  }

  /** The tasks it gave, the latest first. */
  given(by: string, limit = 50): { task: string; at: number }[] {
    return this.db.query<{ task: string; at: number }, [string, number]>("SELECT task, at FROM team_given WHERE by = ? ORDER BY at DESC, rowid DESC LIMIT ?").all(by, limit);
  }
}
