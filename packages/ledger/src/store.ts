import { Database } from "bun:sqlite";
import {
  type BodyOf,
  bodyOf,
  canonical,
  compareEvents,
  type ConnectorManifest,
  type ConnectorTool,
  decodeHlc,
  type DeviceId,
  type EventKind,
  type GEvent,
  HlcClock,
  HOMED_KINDS,
  isKnownKind,
  isMcpTool,
  isNodeId,
  isStrictNodeId,
  type Json,
  orderCovers,
  ownApprovalInLog,
  type OrderTerms,
  parseEvent,
  type Prov,
  readForgeKind,
  readSeatKind,
  readSignInMethod,
  type Scope,
  type SeatAgent,
  type SeatFacts,
  type SeatSignInBody,
  type SeatWindowBody,
  type UnknownSeat,
  type AccountFacts,
  type UnknownAccount,
  SetHash,
  sha256B64u,
  signEvent,
  SIGNATURES_STRICT_FROM,
  type SsoProvider,
  ssoSecretName,
  toolDigest,
  evalProblem,
  type NodeIdentity,
  isWord,
  verifyWordSignature,
  WORD_SCOPES,
  WORD_SKEW_MS,
  wordDigest,
  WORDS_SIGNED_FROM,
} from "@invincible/core";

/*
 * The Mind's local replica.
 *
 *  events      the signed, append-only log (the only source of truth)
 *  v_*         views materialized from the log (always rebuildable)
 *
 * Materialized state is a pure function of the *set* of events: events are
 * applied in (hlc, id) order, and if an event arrives out of order we replay
 * the log. So any two replicas holding the same events hold identical state,
 * regardless of delivery order or duplication.
 */

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, hlc TEXT NOT NULL, device TEXT NOT NULL, kind TEXT NOT NULL, raw TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_order ON events (hlc, id);
CREATE INDEX IF NOT EXISTS events_device_order ON events (device, hlc, id);
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, hlc, id);
CREATE INDEX IF NOT EXISTS events_loop ON events (json_extract(raw, '$.body.loop'), hlc, id) WHERE kind = 'loop.ran';
-- The device each enrollment in the log names, applied or refused: what makes a signer known (knownSigner).
CREATE INDEX IF NOT EXISTS events_enrolled ON events (json_extract(raw, '$.body.device')) WHERE kind = 'device.enrolled';
-- Per device: how many events the log holds, the newest one's hlc and the set hash of their ids.
-- Kept with every insert, in the same transaction, so sync never re-reads the log to compare it.
CREATE TABLE IF NOT EXISTS log_devices (device TEXT PRIMARY KEY, n INTEGER NOT NULL, top TEXT NOT NULL, ids BLOB NOT NULL);
-- Signed events whose signer is not (yet) enrolled: capped, never relayed, promoted on enrollment.
CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, device TEXT NOT NULL, hlc TEXT NOT NULL, raw TEXT NOT NULL, received INTEGER NOT NULL);
`;

/**
 * PRAGMA user_version. 0: a replica from before versions (events, views, pending).
 * 1: log_devices, v_slots and the kind, loop and (device, hlc, id) indexes.
 * 2: two kinds since retired; the tables are the same, and nothing applies them now.
 * 3: skills (skill.written and the rest; v_skills, v_skill_versions, v_skill_uses), applied the same way
 *    by a replica that held such events before it knew them.
 * 4: your rules (rule.set, rule.removed; in v_lww as rule:<name>), applied the same way by a replica that held
 *    them before it knew them.
 * 5: sessions on a Mac's own screen (screen.asked, screen.decided, screen.ended; in v_lww as screen:<id>,
 *    screen-decision:<id>, screen-ended:<id>), applied the same way by a replica that held them before it knew them.
 * 6: key requests you dismissed (secret.request.dismissed; clears v_lww's secret-request:<name>), applied the same
 *    way by a replica that held them before it knew them.
 * 7: seats (seat.added and the rest; in v_lww as seat:<id>, seat-policy:<id>, seat-signin:<id>, seat-account:<id>,
 *    seat-window:<id>:<window>, seat-rest:<id>), applied the same way by a replica that held them before it knew them.
 * 8: the agents a seat serves (seat.serves; in v_lww as seat-serves:<id>), applied the same way by a replica that held
 *    them before it knew them.
 * 9: your grants for hand-offs (handoff.granted, handoff.revoked; in v_lww as handoff:<from>:<to>), applied the same
 *    way by a replica that held them before it knew them.
 * 10: projects as T3 Code structures them, and your accounts on the forges (project.defined, project.checkout,
 *    account.set, account.removed; in v_lww as project-def:<id>, project-checkout:<id>:<environment>, account:<id>),
 *    applied the same way by a replica that held them before it knew them.
 * 11: Easy Connect SSO provider configuration (sso.set, sso.removed; in v_lww as sso:<provider>),
 *    applied the same way by a replica that held them before it knew them.
 */
const SCHEMA_VERSION = 11;

const MAX_PENDING = 2000;

/**
 * From when a decision must say whose it is (action.decided: yours, `owner`, or your agent's own, `agent`): 28 November
 * 2026, 00:00 UTC, read off the event's own HLC. No version of the code ever wrote one that said neither, only test
 * fixtures did; one stamped before this replays as it always did, so an old log comes out the same on every replica.
 */
export const DECISIONS_SAY_WHOSE_FROM = Date.UTC(2026, 10, 28);

/** Why an event's place in its device's chain is refused (prescan, chainReason). */
const CHAIN = {
  unchained: "unchained event in a chained fleet",
  afterAdoption: "unchained event after the fleet adopted chains",
  gap: "its predecessor is missing (chain gap)",
  early: "dated before its own predecessor",
  fork: "the device forked its own chain (equivocation)",
  revoked: "written after the device was revoked",
  afterInvalid: "follows an invalid event",
} as const;

/** Chain verdicts computed over the whole log before a replay (deterministic). */
interface Validity {
  bad: Map<string, string>;
  /** Devices that forked their own chain, and the first conflicting event. */
  forks: Map<string, { hlc: string; id: string }>;
}

function samePins(a: Map<string, Set<string>>, b: Map<string, Set<string>>): boolean {
  if (a.size !== b.size) return false;
  for (const [device, set] of a) {
    const other = b.get(device);
    if (!other || other.size !== set.size) return false;
    for (const id of set) if (!other.has(id)) return false;
  }
  return true;
}

const VIEWS = `
CREATE TABLE IF NOT EXISTS v_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS v_devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, role TEXT NOT NULL, box TEXT,
  scopes TEXT NOT NULL, enrolled_by TEXT NOT NULL, enrolled_hlc TEXT NOT NULL, revoked_hlc TEXT,
  profile TEXT, profile_hlc TEXT
);
CREATE TABLE IF NOT EXISTS v_memories (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, tags TEXT NOT NULL, device TEXT NOT NULL, via TEXT,
  trust TEXT NOT NULL, hlc TEXT NOT NULL, forgotten INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS v_memories_fts USING fts5 (id UNINDEXED, text, tags);
CREATE TABLE IF NOT EXISTS v_lww (k TEXT PRIMARY KEY, hlc TEXT NOT NULL, eid TEXT NOT NULL, device TEXT NOT NULL, v TEXT);
CREATE TABLE IF NOT EXISTS v_grants (kid TEXT NOT NULL, device TEXT NOT NULL, box TEXT NOT NULL, PRIMARY KEY (kid, device));
CREATE TABLE IF NOT EXISTS v_rejected (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
-- The latest scheduled slot each node has recorded for each loop (accepted runs only).
CREATE TABLE IF NOT EXISTS v_slots (loop TEXT NOT NULL, device TEXT NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY (loop, device));
-- Devices with an event refused for its place in their chain (a gap, a fork, a pin): their next
-- events are judged by a replay, never incrementally.
CREATE TABLE IF NOT EXISTS v_chainbad (device TEXT PRIMARY KEY);
-- Skills (core's skills.ts): each skill with its head and its track record, every version ever written
-- (never deleted), and the runs and answers each was given to. Their marks (locked, retired, stale) are
-- in v_lww as skill-mark:<skill>:<mark>.
CREATE TABLE IF NOT EXISTS v_skills (
  id TEXT PRIMARY KEY, head TEXT NOT NULL, created_hlc TEXT NOT NULL, touched_hlc TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0, passed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
  chats INTEGER NOT NULL DEFAULT 0, used_hlc TEXT
);
CREATE TABLE IF NOT EXISTS v_skill_versions (
  id TEXT PRIMARY KEY, skill TEXT NOT NULL, n INTEGER NOT NULL, prev TEXT, doc TEXT NOT NULL, trust TEXT NOT NULL,
  author TEXT NOT NULL, run TEXT, via TEXT, source TEXT, hlc TEXT NOT NULL, approved_hlc TEXT
);
CREATE INDEX IF NOT EXISTS v_skill_versions_skill ON v_skill_versions (skill, n);
CREATE TABLE IF NOT EXISTS v_skill_uses (
  skill TEXT NOT NULL, run TEXT NOT NULL, version TEXT NOT NULL, hlc TEXT NOT NULL, status TEXT, PRIMARY KEY (skill, run)
);
-- The nonce of each word of yours that applied, by the device that signed it, from WORDS_SIGNED_FROM (core's words.ts):
-- no other word of that device's may use it. Empty until then, so it is in no digest, and no replica rebuilds for it.
CREATE TABLE IF NOT EXISTS v_word_nonces (device TEXT NOT NULL, nonce TEXT NOT NULL, word TEXT NOT NULL, PRIMARY KEY (device, nonce));
`;

const VIEW_TABLES = ["v_state", "v_devices", "v_memories", "v_memories_fts", "v_lww", "v_grants", "v_rejected", "v_slots", "v_chainbad", "v_skills", "v_skill_versions", "v_skill_uses", "v_word_nonces"];

/** Who wrote a skill's version, as its event says (core's skills.ts). */
const SKILL_OWNER = "owner";
const SKILL_PRIMARY = "primary";
/** A use that is a chat answer's, not a run's: it has no review to pass. */
const SKILL_CHAT = "chat:";

/** What one ingest adds to log_devices, written once at its end. */
interface LogDelta {
  n: number;
  top: string;
  ids: SetHash;
}

export interface Device {
  id: DeviceId;
  name: string;
  kind: "node" | "client";
  role: "full" | "limited" | "client";
  box: string | null;
  scopes: Scope[];
  enrolledBy: DeviceId;
  enrolledHlc: string;
  revokedHlc: string | null;
  profile: { endpoint?: string; caps: Record<string, unknown> } | null;
}

export interface Memory {
  id: string;
  text: string;
  tags: string[];
  device: DeviceId;
  via: string | null;
  trust: string;
  hlc: string;
}

export interface DeviceDigest {
  n: number;
  h: string;
}

export interface IngestResult {
  added: number;
  invalid: { id?: string; error: string }[];
  rebuilt: boolean;
}

export interface LwwEntry<T = Json> {
  key: string;
  hlc: string;
  eid: string;
  device: DeviceId;
  value: T | null;
}

export interface SsoProviderRecord {
  provider: SsoProvider;
  enabled: boolean;
  scopes: Scope[];
  policyDigest: string;
  secret: string;
  hlc: string;
  device: DeviceId;
}

export class LedgerStore {
  readonly db: Database;
  readonly clock: HlcClock;
  private readonly listeners = new Set<(event: GEvent) => void>();
  private readonly appliedListeners = new Set<(events: readonly GEvent[], rebuilt: boolean) => void>();
  /** Set only during a replay: chain verdicts for every event in the log. */
  private validity: Validity | null = null;
  /**
   * digest(), until the views next change: here (apply and replay are the only writers, and
   * clear it) or on another connection (the CLI's `invincible rebuild` beside the daemon, say),
   * which moves the database's data_version.
   */
  private stateDigest: { version: number; digest: string } | null = null;

  /** Called after each event this node writes (e.g. to push it to peers). */
  onEmit(listener: (event: GEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Called once events have entered the log and the views, and are committed: this node's own and any a peer sent
   * (what shows them, the live stream, looks again). `rebuilt`: the log was replayed, so any view may have changed.
   * A hint, never a record: an event the views refused is among them, and it changes nothing.
   */
  onApplied(listener: (events: readonly GEvent[], rebuilt: boolean) => void): () => void {
    this.appliedListeners.add(listener);
    return () => this.appliedListeners.delete(listener);
  }

  private announce(events: readonly GEvent[], rebuilt: boolean): void {
    for (const listener of this.appliedListeners) {
      try {
        listener(events, rebuilt);
      } catch {
        /* listeners must not break writes */
      }
    }
  }

  constructor(path: string, clock = new HlcClock()) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(SCHEMA);
    this.db.exec(VIEWS);
    this.migrate();
    this.clock = clock;
    // Only accepted events move the clock (a rejected or junk timestamp must not).
    const latest = this.db
      .query<{ hlc: string }, []>(
        "SELECT e.hlc FROM events e LEFT JOIN v_rejected r ON r.id = e.id WHERE r.id IS NULL ORDER BY e.hlc DESC, e.id DESC LIMIT 1",
      )
      .get();
    if (latest) this.safeObserve(latest.hlc);
  }

  close(): void {
    this.db.close();
  }

  /** The schema version this replica is at (see SCHEMA_VERSION). */
  schemaVersion(): number {
    return this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  }

  /**
   * Upgrade a replica in place, in one transaction, on its first start with this code. The log
   * doesn't change. The views are replayed from it, so they are what a rebuild (and a replica
   * that joins today) holds: the older code could leave verdicts a replay gives differently (a
   * revoked node's in-order event refused as "signer is not an active device", see SECURITY.md),
   * and every later in-order event would have kept the difference. All in the transaction that
   * sets the version, so a start cut short leaves the replica as the older code left it, at its
   * old version, and the next start migrates it whole.
   */
  private migrate(): void {
    const from = this.schemaVersion();
    this.db.transaction(() => {
      if (from < 1) {
        // (device, hlc, id) serves every query (device, hlc) did, without a sort.
        this.db.exec("DROP INDEX IF EXISTS events_device");
        this.recountLog();
        this.replay();
      } else if (this.loggedCount() !== this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events").get()!.n) {
        // Opened by an older version in between, which wrote events without keeping these, and
        // applied them its own way.
        this.recountLog();
        this.replay();
      } else if (from < 3 && this.db.query("SELECT 1 FROM events WHERE kind LIKE 'skill.%' LIMIT 1").get()) {
        // Skills a newer node wrote while this replica didn't know them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 4 && this.db.query("SELECT 1 FROM events WHERE kind IN ('rule.set', 'rule.removed') LIMIT 1").get()) {
        // Rules a newer node wrote while this replica didn't know them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 5 && this.db.query("SELECT 1 FROM events WHERE kind IN ('screen.asked', 'screen.decided', 'screen.ended') LIMIT 1").get()) {
        // Screen sessions a newer node wrote while this replica didn't know them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 6 && this.db.query("SELECT 1 FROM events WHERE kind = 'secret.request.dismissed' LIMIT 1").get()) {
        // Key requests dismissed on a newer node while this replica didn't know the kind: applied now, as a rebuild would.
        this.replay();
      } else if (from < 7 && this.db.query("SELECT 1 FROM events WHERE kind LIKE 'seat.%' LIMIT 1").get()) {
        // Seats a newer node wrote while this replica didn't know them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 8 && this.db.query("SELECT 1 FROM events WHERE kind = 'seat.serves' LIMIT 1").get()) {
        // The agents a seat serves, chosen on a newer node while this replica didn't know the kind: applied now, as a rebuild would.
        this.replay();
      } else if (from < 9 && this.db.query("SELECT 1 FROM events WHERE kind IN ('handoff.granted', 'handoff.revoked') LIMIT 1").get()) {
        // Grants for hand-offs a newer node wrote while this replica didn't know them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 10 && this.db.query("SELECT 1 FROM events WHERE kind IN ('project.defined', 'project.checkout', 'account.set', 'account.removed') LIMIT 1").get()) {
        // Projects' definitions and checkouts, and your accounts, that a newer node wrote while this replica didn't know
        // them: applied now, as a rebuild would.
        this.replay();
      } else if (from < 11 && this.db.query("SELECT 1 FROM events WHERE kind IN ('sso.set', 'sso.removed') LIMIT 1").get()) {
        // Easy Connect SSO provider configuration written on a newer node while this replica didn't know them: applied
        // now, as a rebuild would.
        this.replay();
      }
      if (from < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  }

  /** log_devices from the log itself (on migration and rebuild). */
  private recountLog(): void {
    this.db.exec("DELETE FROM log_devices");
    const deltas = new Map<string, LogDelta>();
    for (const row of this.db.query<{ id: string; hlc: string; device: string }, []>("SELECT id, hlc, device FROM events").iterate()) {
      this.count(deltas, row);
    }
    this.writeCounts(deltas);
  }

  private count(deltas: Map<string, LogDelta>, event: { id: string; hlc: string; device: string }): void {
    const delta = deltas.get(event.device);
    if (!delta) deltas.set(event.device, { n: 1, top: event.hlc, ids: SetHash.empty().add(event.id) });
    else {
      delta.n += 1;
      if (event.hlc > delta.top) delta.top = event.hlc;
      delta.ids.add(event.id);
    }
  }

  /** Fold one ingest's (or a recount's) additions into log_devices. */
  private writeCounts(deltas: Map<string, LogDelta>): void {
    const read = this.db.query<{ n: number; top: string; ids: Uint8Array }, [string]>("SELECT n, top, ids FROM log_devices WHERE device = ?");
    const write = this.db.query(
      `INSERT INTO log_devices (device, n, top, ids) VALUES (?, ?, ?, ?)
       ON CONFLICT (device) DO UPDATE SET n = excluded.n, top = excluded.top, ids = excluded.ids`,
    );
    for (const [device, delta] of deltas) {
      const row = read.get(device);
      if (!row) {
        write.run(device, delta.n, delta.top, delta.ids.bytes());
        continue;
      }
      const ids = SetHash.from(row.ids);
      ids.merge(delta.ids);
      write.run(device, row.n + delta.n, delta.top > row.top ? delta.top : row.top, ids.bytes());
    }
  }

  private loggedCount(): number {
    return this.db.query<{ n: number | null }, []>("SELECT SUM(n) AS n FROM log_devices").get()!.n ?? 0;
  }

  // ---- fleet identity ------------------------------------------------------

  /** The fleet this replica belongs to (= genesis event id). Set once. */
  get fleet(): string | null {
    return this.meta("fleet");
  }

  expectFleet(fleet: string): void {
    const current = this.fleet;
    if (current && current !== fleet) throw new Error(`replica already belongs to fleet ${current}`);
    this.setMeta("fleet", fleet);
  }

  meta(key: string): string | null {
    return this.db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(key)?.v ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(key, value);
  }

  // ---- writing -------------------------------------------------------------

  /** Create, sign and apply a new event authored by this node. */
  emit<K extends EventKind>(signer: NodeIdentity, kind: K, body: BodyOf<K>, prov?: Prov): GEvent {
    const fleet = kind === "fleet.genesis" ? "" : this.fleet;
    if (fleet === null) throw new Error("replica has no fleet yet");
    const event = signEvent(
      {
        v: 2,
        fleet,
        hlc: this.clock.tick(),
        device: signer.id,
        prev: this.head(signer.id),
        kind,
        body: body as Json,
        ...(prov ? { prov } : {}),
      },
      signer,
    );
    // Atomic: an event this node is not authorized to write never enters the log.
    let rebuilt = false;
    this.db.transaction(() => {
      if (kind === "fleet.genesis") this.expectFleet(event.id);
      const result = this.admit([event], event.id);
      if (result.invalid.length) throw new Error(`emit rejected: ${result.invalid[0]!.error}`);
      const rejected = this.rejection(event.id);
      if (rejected) throw new Error(`emit not authorized: ${rejected}`);
      rebuilt = result.rebuilt;
    })();
    // (Its ingest, inside that transaction, left this to be said once it was committed.)
    this.announce([event], rebuilt);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* listeners must not break writes */
      }
    }
    return event;
  }

  // ---- ingesting -----------------------------------------------------------

  /**
   * Verify and store events from anywhere (sync, push, local emit). Idempotent:
   * duplicates are ignored, out-of-order arrivals trigger a deterministic replay.
   */
  ingest(raws: unknown[]): IngestResult {
    return this.admit(raws, null);
  }

  /**
   * Ingest's own work. `stampedHere`: the event this node has just stamped (emit), whose time is this node's own clock's
   * (strictly after everything it issued or took in), so never held to the bound against that same clock. A clock that
   * went back (set wrong, then right; a restored snapshot) would otherwise refuse every write of the node's own until it
   * caught up with its last stamp. Every other event, another device's above all, is held to it as ever.
   */
  private admit(raws: unknown[], stampedHere: string | null): IngestResult {
    const fleet = this.fleet;
    const invalid: IngestResult["invalid"] = [];
    const fresh: GEvent[] = [];
    // An id is the hash of its event's content: one we already hold (stored or parked) was
    // verified when it arrived, and a copy is never read, so skip its signature check.
    const held = this.db.query<{ one: number }, [string, string]>(
      "SELECT 1 AS one FROM events WHERE id = ? UNION ALL SELECT 1 FROM pending WHERE id = ? LIMIT 1",
    );
    for (const raw of raws) {
      const id = (raw as { id?: unknown } | null)?.id;
      if (typeof id === "string" && held.get(id, id)) continue;
      let event: GEvent;
      try {
        event = parseEvent(raw);
      } catch (error) {
        invalid.push({ id: (raw as { id?: string })?.id, error: String((error as Error).message ?? error) });
        continue;
      }
      const isGenesis = event.kind === "fleet.genesis";
      if (!fleet) {
        invalid.push({ id: event.id, error: "replica has no fleet; set expectFleet first" });
        continue;
      }
      if (isGenesis ? event.id !== fleet || event.fleet !== "" : event.fleet !== fleet) {
        invalid.push({ id: event.id, error: "event belongs to another fleet" });
        continue;
      }
      if (event.id !== stampedHere && !this.clock.acceptable(event.hlc)) {
        invalid.push({ id: event.id, error: "timestamp too far in the future" });
        continue;
      }
      fresh.push(event);
    }
    if (!fresh.length) return { added: 0, invalid, rebuilt: false };

    let added = 0;
    let rebuilt = false;
    const applied: GEvent[] = [];
    this.db.transaction(() => {
      // Candidates: what just arrived, plus anything still waiting for its signer to be enrolled.
      const seen = new Set<string>();
      let candidates: GEvent[] = [];
      const consider = (event: GEvent) => {
        if (seen.has(event.id)) return;
        seen.add(event.id);
        candidates.push(event);
      };
      for (const event of fresh) consider(event);
      for (const row of this.db.query<{ raw: string }, []>("SELECT raw FROM pending").all()) consider(JSON.parse(row.raw) as GEvent);

      const insert = this.db.query("INSERT OR IGNORE INTO events (id, hlc, device, kind, raw) VALUES (?, ?, ?, ?, ?)");
      const unpend = this.db.query("DELETE FROM pending WHERE id = ?");
      const counts = new Map<string, LogDelta>();
      // Enrollments inside a batch make more signers known, so admit in rounds.
      for (let round = 0; round < 64 && candidates.length; round++) {
        const ready = candidates.filter((event) => this.knownSigner(event));
        if (!ready.length) break;
        const readyIds = new Set(ready.map((event) => event.id));
        candidates = candidates.filter((event) => !readyIds.has(event.id));
        const inserted: GEvent[] = [];
        for (const event of ready) {
          unpend.run(event.id);
          if (insert.run(event.id, event.hlc, event.device, event.kind, JSON.stringify(event)).changes) {
            inserted.push(event);
            this.count(counts, event);
          }
        }
        if (!inserted.length) continue;
        added += inserted.length;
        applied.push(...inserted);
        inserted.sort(compareEvents);
        let tail = this.appliedTail();
        for (let i = 0; i < inserted.length; i++) {
          const event = inserted[i]!;
          const how = this.placement(event, tail, inserted, i);
          if (how === "replay") {
            this.replay();
            rebuilt = true;
            break;
          }
          this.apply(event, how === "late");
          if (how === "next") tail = event;
        }
      }
      this.writeCounts(counts);

      // Signed but from nobody we know: park it (capped, never relayed) instead of
      // letting arbitrary keys grow every replica's log forever.
      const freshIds = new Set(fresh.map((event) => event.id));
      const park = this.db.query("INSERT OR IGNORE INTO pending (id, device, hlc, raw, received) VALUES (?, ?, ?, ?, ?)");
      for (const event of candidates) if (freshIds.has(event.id)) park.run(event.id, event.device, event.hlc, JSON.stringify(event), Date.now());
      this.db.exec(`DELETE FROM pending WHERE id IN (SELECT id FROM pending ORDER BY received DESC, id LIMIT -1 OFFSET ${MAX_PENDING})`);
    })();
    // Only events that entered the mind and were accepted may move the clock.
    for (const event of applied) if (!this.rejection(event.id)) this.safeObserve(event.hlc);
    // Said once committed: inside another's transaction (emit's), that one says it when it commits.
    if (applied.length && !this.db.inTransaction) this.announce(applied, rebuilt);
    return { added, invalid, rebuilt };
  }

  /**
   * Whether an event's signer is known here, so the event enters the log (to be applied or refused there), not parked:
   * the founder, as the genesis in this log names it, or a device an enrollment in this log names, whether apply took
   * the one or the other or refused it. So an enrollment refused only after the fact (its enroller revoked late, or
   * forked below it), or the genesis itself (the founder's chain forked at its root), leaves every other device's events
   * in every replica's log alike, refused alike: which events a replica logs turns only on which it has, never on the
   * order they came in (the review of log-strict, F1; the final re-check of the v2 stack, RC-2). Known is never undone,
   * as nothing leaves the log.
   */
  private knownSigner(event: GEvent): boolean {
    if (event.kind === "fleet.genesis") return true;
    const fleet = this.fleet;
    const founder = fleet ? this.db.query<{ device: string }, [string]>("SELECT device FROM events WHERE id = ? AND kind = 'fleet.genesis'").get(fleet)?.device : undefined;
    if (!founder) return false;
    if (founder === event.device || this.device(event.device)) return true;
    return !!this.db
      .query<{ one: number }, [string]>("SELECT 1 AS one FROM events WHERE kind = 'device.enrolled' AND json_extract(raw, '$.body.device') = ? LIMIT 1")
      .get(event.device);
  }

  /**
   * How an event that just entered the log is applied. Cheap incremental apply is only
   * sound when nothing can change earlier verdicts: "next" extends the log in order, "late"
   * arrived after newer events but a replay would apply it exactly as we can now (see
   * lateButHarmless), and anything else is replayed.
   */
  private placement(event: GEvent, tail: { hlc: string; id: string } | null, batch: GEvent[], index: number): "next" | "late" | "replay" {
    if (event.kind === "device.revoked" || event.kind === "fleet.chained") return "replay"; // may invalidate history
    if (event.v === 2 && (event.prev ?? null) !== this.head(event.device)) return "replay"; // gap or fork
    // A refused sibling, a waiting gap or a pinned head: only the whole log can tell what this one is.
    if (this.db.query("SELECT 1 FROM v_chainbad WHERE device = ? UNION ALL SELECT 1 FROM v_devices WHERE id = ? AND revoked_hlc IS NOT NULL LIMIT 1").get(event.device, event.device)) {
      return "replay";
    }
    if (!tail || compareEvents(event, tail) > 0) return "next";
    return this.lateButHarmless(event, batch, index) ? "late" : "replay";
  }

  /**
   * Out of order, yet nothing a replay would decide differently. Most late arrivals are a
   * busy node's ledger entries, and replaying the whole log for each is what stalled sync.
   * It holds only when every one of these does:
   *  - a ledger entry or a loop run: no other event's verdict reads them (a loop run only
   *    raises its loop's latest slot, a maximum);
   *  - chained, after its parent (the device's head), and after every event of its device we
   *    hold, apart from this batch's later ones, which are checked in their turn (a fork, gap
   *    or pinned head among them replays everything anyway);
   *  - from a device whose chain has no refused event, so no fork, gap or pin (placement);
   *  - signed by a node enrolled strictly before it and never revoked, so it was allowed to
   *    write at that moment whatever the order.
   */
  private lateButHarmless(event: GEvent, batch: GEvent[], index: number): boolean {
    if (event.v !== 2 || (event.kind !== "ledger.recorded" && event.kind !== "loop.ran")) return false;
    const signer = this.device(event.device);
    if (!signer || signer.kind !== "node" || signer.revokedHlc || !(signer.enrolledHlc < event.hlc)) return false;
    if (event.prev) {
      const parent = this.db.query<{ hlc: string }, [string]>("SELECT hlc FROM events WHERE id = ?").get(event.prev);
      if (!parent || compareEvents(event, { hlc: parent.hlc, id: event.prev }) <= 0) return false;
    }
    const newer = this.db
      // A row value, so the (device, hlc, id) index serves it: an OR here reads the device's whole log.
      .query<{ n: number }, [string, string, string]>("SELECT COUNT(*) AS n FROM events WHERE device = ? AND (hlc, id) > (?, ?)")
      .get(event.device, event.hlc, event.id)!.n;
    let coming = 0;
    for (let i = index + 1; i < batch.length; i++) if (batch[i]!.device === event.device) coming++;
    return newer === coming;
  }

  pendingCount(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM pending").get()!.n;
  }

  /** The newest event of this device's chain (what its next event must point at). */
  head(device: string): string | null {
    return this.state<string>(`head:${device}`);
  }

  /** Drop every view and re-materialize from the log, and recount it. Same events ⇒ same state. */
  rebuild(): void {
    this.db.transaction(() => {
      this.recountLog();
      this.replay();
    })();
  }

  /**
   * Replay to a fixpoint: chain verdicts depend on which revocations are valid, and
   * revocation validity depends on the replayed state. In practice: one pass without
   * revocations, two with.
   */
  private replay(): void {
    this.stateDigest = null;
    const events = this.db
      .query<{ raw: string }, []>("SELECT raw FROM events ORDER BY hlc, id")
      .all()
      .map((row) => JSON.parse(row.raw) as GEvent);
    let pins = new Map<string, Set<string>>();
    for (let pass = 0; pass < 5; pass++) {
      for (const table of VIEW_TABLES) this.db.exec(`DELETE FROM ${table}`);
      this.validity = this.prescan(events, pins);
      // Persist fork verdicts so the incremental path refuses a compromised device too.
      for (const [device, at] of this.validity.forks) this.setState(`fork:${device}`, at);
      try {
        for (const event of events) this.apply(event);
      } finally {
        this.validity = null;
      }
      const next = this.revocationPins(events);
      if (samePins(pins, next)) return;
      pins = next;
    }
  }

  /** Chain verdicts over the whole log: legacy allowlist, gaps, equivocation, revocation pins. */
  private prescan(events: GEvent[], pins: Map<string, Set<string>>): Validity {
    const bad = new Map<string, string>();
    const genesis = events.find((event) => event.kind === "fleet.genesis");
    const chained = genesis?.v === 2;
    let legacy: Set<string> | null = null;
    if (genesis && !chained) {
      const adoption = events.find((event) => event.kind === "fleet.chained" && event.device === genesis.device);
      if (adoption) legacy = new Set((adoption.body as { legacy: string[] }).legacy);
    }
    for (const event of events) {
      if (event.v !== 1) continue;
      if (chained) bad.set(event.id, CHAIN.unchained);
      else if (legacy && !legacy.has(event.id)) bad.set(event.id, CHAIN.afterAdoption);
    }

    const forks = new Map<string, { hlc: string; id: string }>();
    const byDevice = new Map<string, GEvent[]>();
    for (const event of events) {
      if (event.v !== 2) continue;
      const list = byDevice.get(event.device) ?? [];
      list.push(event);
      byDevice.set(event.device, list);
    }
    for (const [device, list] of byDevice) {
      const byId = new Map(list.map((event) => [event.id, event]));
      const ids = new Set(byId.keys());
      const children = new Map<string, GEvent[]>();
      for (const event of list) {
        const key = event.prev ?? "∅";
        children.set(key, [...(children.get(key) ?? []), event]);
      }
      // Equivocation: two events claiming the same predecessor (or two "first" events).
      let forkAt: GEvent | null = null;
      for (const siblings of children.values()) {
        if (siblings.length < 2) continue;
        const first = [...siblings].sort(compareEvents)[0]!;
        if (!forkAt || compareEvents(first, forkAt) < 0) forkAt = first;
      }
      if (forkAt) forks.set(device, { hlc: forkAt.hlc, id: forkAt.id });
      const allowed = pins.get(device);
      for (const event of list) {
        const parent = event.prev ? byId.get(event.prev) : undefined;
        if (event.prev && !ids.has(event.prev)) bad.set(event.id, CHAIN.gap);
        else if (parent && compareEvents(event, parent) <= 0) bad.set(event.id, CHAIN.early);
        else if (forkAt && compareEvents(event, forkAt) >= 0) bad.set(event.id, CHAIN.fork);
        else if (allowed && !allowed.has(event.id)) bad.set(event.id, CHAIN.revoked);
        else if (event.prev && bad.has(event.prev)) bad.set(event.id, CHAIN.afterInvalid);
      }
    }
    return { bad, forks };
  }

  /** From the replayed state: each validly revoked device may keep only the ancestors of its pinned head. */
  private revocationPins(events: GEvent[]): Map<string, Set<string>> {
    const pins = new Map<string, Set<string>>();
    if (!events.some((event) => event.kind === "device.revoked")) return pins;
    const byId = new Map(events.map((event) => [event.id, event]));
    for (const event of events) {
      if (event.kind !== "device.revoked" || this.rejection(event.id)) continue;
      const body = event.body as { device: string; head?: string | null };
      if (body.head === undefined || pins.has(body.device)) continue;
      const allowed = new Set<string>();
      let cursor = body.head ? byId.get(body.head) : undefined;
      while (cursor && cursor.device === body.device && cursor.v === 2 && !allowed.has(cursor.id)) {
        allowed.add(cursor.id);
        cursor = cursor.prev ? byId.get(cursor.prev) : undefined;
      }
      pins.set(body.device, allowed);
    }
    return pins;
  }

  private appliedTail(): { hlc: string; id: string } | null {
    const raw = this.db.query<{ v: string }, []>("SELECT v FROM v_state WHERE k = 'tail'").get()?.v;
    return raw ? (JSON.parse(raw) as { hlc: string; id: string }) : null;
  }

  private setState(key: string, value: Json): void {
    this.db
      .query("INSERT INTO v_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v")
      .run(key, JSON.stringify(value));
  }

  private state<T>(key: string): T | null {
    const raw = this.db.query<{ v: string }, [string]>("SELECT v FROM v_state WHERE k = ?").get(key)?.v;
    return raw ? (JSON.parse(raw) as T) : null;
  }

  private safeObserve(hlc: string): void {
    try {
      this.clock.observe(hlc);
    } catch {
      /* far-future timestamps were already rejected at ingest */
    }
  }

  // ---- materialization (pure, deterministic) -------------------------------

  /** `late`: applied after newer events (see lateButHarmless), so the tail stays the newest. */
  private apply(event: GEvent, late = false): void {
    this.stateDigest = null;
    if (!late) this.setState("tail", { hlc: event.hlc, id: event.id });
    let reason = this.chainReason(event);
    // Only a v2 event's chain verdict marks its device. A refused unchained (v1) event is in no
    // chain: a v2 event naming it as its predecessor is a gap, so it changes nothing a replay
    // would decide about the device's later events.
    if (reason && event.v === 2) this.db.query("INSERT OR IGNORE INTO v_chainbad (device) VALUES (?)").run(event.device);
    // A chain-valid event advances its device's head even if it is later refused as unauthorized:
    // the chain records what the device *signed*, authorization what it was *allowed* to do.
    if (!reason && event.v === 2) this.setState(`head:${event.device}`, event.id);
    if (!reason) reason = this.applyKind(event);
    if (reason) this.db.query("INSERT OR REPLACE INTO v_rejected (id, reason) VALUES (?, ?)").run(event.id, reason);
    // A word of yours that applied, from the cutoff, uses its companion's nonce: no other word of that device may. Only a
    // word that applied: a companion copied with no word, or with one refused, takes none (signedWord).
    else if (this.signedFrom(event)) {
      const said = bodyOf(this.event(event.prev!)!, "word.signed");
      this.db.query("INSERT OR IGNORE INTO v_word_nonces (device, nonce, word) VALUES (?, ?, ?)").run(said.device, said.nonce, event.id);
    }
  }

  /** Whether an event is a word of yours held to its companion: one stamped (its own HLC) from WORDS_SIGNED_FROM. */
  private signedFrom(event: GEvent): boolean {
    return isWord(event) && decodeHlc(event.hlc).ms >= WORDS_SIGNED_FROM;
  }

  /**
   * Why a word of yours, from WORDS_SIGNED_FROM, isn't applied, or null: its prev is its companion (word.signed, written
   * by the same node just before it), whose statement names this word's kind, its body's digest and this fleet, is signed
   * by a device of yours active at the companion's HLC and holding the word's scope (WORD_SCOPES), was made within
   * WORD_SKEW_MS of that HLC, and has a nonce no applied word of that device used. It reads only what the log holds, in
   * the log's order, so every replica decides it alike (slice 8; core's words.ts). A full node can still delay or withhold
   * your word, never forge one, change it or say it twice.
   */
  private signedWord(event: GEvent): string | null {
    const companion = event.prev ? this.event(event.prev) : null;
    if (!companion || companion.kind !== "word.signed" || companion.device !== event.device) return "your word goes with its companion, signed by a device of yours";
    const said = bodyOf(companion, "word.signed");
    if (said.kind !== event.kind || said.digest !== wordDigest(event.body)) return "its companion signs another word";
    if (Math.abs(said.at - decodeHlc(companion.hlc).ms) > WORD_SKEW_MS) return "its companion's time is more than five minutes from when it was written";
    const device = this.deviceAt(said.device, companion.hlc);
    const scope = WORD_SCOPES[event.kind as keyof typeof WORD_SCOPES];
    if (!device || device.kind !== "client" || !device.scopes.includes(scope)) return "its companion isn't signed by a device of yours that may say it";
    if (!verifyWordSignature(said.device, said.sig, { v: 1, fleet: this.fleet ?? "", kind: said.kind, digest: said.digest, nonce: said.nonce, at: said.at })) return "its companion's signature doesn't hold";
    if (this.db.query("SELECT 1 FROM v_word_nonces WHERE device = ? AND nonce = ?").get(said.device, said.nonce)) return "its companion's nonce was used by another word of that device";
    return null;
  }

  private chainReason(event: GEvent): string | null {
    if (this.validity) return this.validity.bad.get(event.id) ?? null;
    // Incremental path (placement guarantees v2 events extend their device's head).
    if (event.v === 2) {
      const fork = this.state<{ hlc: string; id: string }>(`fork:${event.device}`);
      return fork && compareEvents(event, fork) >= 0 ? CHAIN.fork : null;
    }
    const genesis = this.genesis;
    if (genesis?.v === 2) return CHAIN.unchained;
    const legacy = this.state<string[]>("legacy");
    if (legacy && !legacy.includes(event.id)) return CHAIN.afterAdoption;
    return null;
  }

  /** Returns a rejection reason, or null when applied. */
  private applyKind(event: GEvent): string | null {
    if (!isKnownKind(event.kind)) return null; // stored for forward compatibility; newer nodes understand it
    const signer = this.deviceAt(event.device, event.hlc);
    const genesis = this.state<{ id: string; device: string; name: string; v?: number }>("genesis");

    if (event.kind === "fleet.genesis") {
      if (genesis) return "fleet already has a genesis";
      const body = bodyOf(event, "fleet.genesis");
      this.setState("genesis", { id: event.id, device: event.device, name: body.name, v: event.v });
      return null;
    }
    if (!genesis) return "no genesis yet";

    // From WORDS_SIGNED_FROM, by its own HLC, a word of yours applies only with its companion (signedWord; slice 8).
    if (this.signedFrom(event)) {
      const unsigned = this.signedWord(event);
      if (unsigned) return unsigned;
    }

    if (event.kind === "device.enrolled") {
      const body = bodyOf(event, "device.enrolled");
      const bootstrap = event.device === genesis.device && body.device === event.device && !this.anyDevices();
      if (!bootstrap && !isFullNode(signer)) return "only an active full node may enroll devices";
      if (this.device(body.device)) return "device already enrolled";
      if (body.kind === "node" && (!isNodeId(body.device) || !body.box)) return "nodes need an ed25519 id and a box key";
      // From the cutoff, by the enrollment's own HLC, no node key that fails Ed25519's strict rule is enrolled through the
      // log either, as enrollDevice enrolls none: an older node's enrollment of one is refused here alike on every replica
      // (the review of apps-name-node, M1). One stamped before is applied as it always was.
      if (isNodeId(body.device) && !isStrictNodeId(body.device) && decodeHlc(event.hlc).ms >= SIGNATURES_STRICT_FROM) {
        // Refused, it is still known from here, and never active (revoked as it is enrolled): its events are then logged,
        // and refused, alike on every replica, whatever else of it comes late (the review of log-strict, F2).
        this.db
          .query(`INSERT INTO v_devices (id, name, kind, role, box, scopes, enrolled_by, enrolled_hlc, revoked_hlc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(body.device, body.name, body.kind, body.role, body.box ?? null, JSON.stringify(body.scopes), event.device, event.hlc, event.hlc);
        return "its key fails Ed25519's strict rule";
      }
      if (body.kind === "client" && body.role !== "client") return "clients must have the client role";
      this.db
        .query(
          `INSERT INTO v_devices (id, name, kind, role, box, scopes, enrolled_by, enrolled_hlc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(body.device, body.name, body.kind, body.role, body.box ?? null, JSON.stringify(body.scopes), event.device, event.hlc);
      return null;
    }

    // Everything below requires an enrolled, not-revoked signer.
    if (!signer) return "signer is not an active device";

    switch (event.kind) {
      case "fleet.chained": {
        if (event.device !== genesis.device) return "only the founding node adopts chains";
        if (genesis.v === 2) return "this fleet has been chained since its founding";
        if (this.state("legacy")) return "chains were already adopted";
        this.setState("legacy", bodyOf(event, "fleet.chained").legacy);
        return null;
      }
      case "device.revoked": {
        if (!isFullNode(signer)) return "only full nodes may revoke";
        const body = bodyOf(event, "device.revoked");
        const target = this.device(body.device);
        if (!target || target.revokedHlc) return "unknown or already revoked device";
        const remainingFull = this.devices().filter((d) => isFullNode(d) && d.id !== target.id).length;
        if (isFullNode(target) && remainingFull === 0) return "refusing to revoke the last full node";
        this.db.query("UPDATE v_devices SET revoked_hlc = ? WHERE id = ?").run(event.hlc, body.device);
        return null;
      }
      case "device.scoped": {
        if (!isFullNode(signer)) return "only full nodes may change a device's scopes";
        const body = bodyOf(event, "device.scoped");
        const target = this.device(body.device);
        if (!target || target.revokedHlc) return "unknown or revoked device";
        if (target.kind !== "client") return "nodes are always owner-equivalent";
        this.db.query("UPDATE v_devices SET scopes = ? WHERE id = ?").run(JSON.stringify([...new Set(body.scopes)]), body.device);
        return null;
      }
      case "node.profile": {
        const body = bodyOf(event, "node.profile");
        const previous = this.profileHlc(event.device);
        if (previous && previous >= event.hlc) return null;
        this.db
          .query("UPDATE v_devices SET profile = ?, profile_hlc = ? WHERE id = ?")
          .run(canonical(body), event.hlc, event.device);
        return null;
      }
      case "vault.key": {
        if (!isFullNode(signer)) return "only full nodes may create vault keys";
        const body = bodyOf(event, "vault.key");
        for (const [device, box] of Object.entries(body.grants)) {
          if (isFullNode(this.deviceAt(device, event.hlc))) this.putGrant(body.kid, device, box);
        }
        this.putLww("vault:current", event, { kid: body.kid });
        return null;
      }
      case "vault.grant": {
        if (!isFullNode(signer)) return "only full nodes may grant vault keys";
        const body = bodyOf(event, "vault.grant");
        if (!isFullNode(this.deviceAt(body.device, event.hlc))) return "grants go to active full nodes only";
        this.putGrant(body.kid, body.device, body.box);
        return null;
      }
      case "secret.set": {
        if (!isFullNode(signer)) return "only full nodes may write secrets";
        const body = bodyOf(event, "secret.set");
        this.putLww(`secret:${body.name}`, event, body as Json);
        return null;
      }
      case "secret.deleted": {
        if (!isFullNode(signer)) return "only full nodes may delete secrets";
        this.putLww(`secret:${bodyOf(event, "secret.deleted").name}`, event, null);
        return null;
      }
      case "secret.requested": {
        const body = bodyOf(event, "secret.requested");
        this.putLww(`secret-request:${body.name}`, event, body as Json);
        return null;
      }
      case "secret.request.dismissed": {
        // Yours (its route needs vault:write, which agents never hold). The newer of an ask and a dismissal stands, in
        // any order: asked again after, it's open again.
        this.putLww(`secret-request:${bodyOf(event, "secret.request.dismissed").name}`, event, null);
        return null;
      }
      case "provider.set": {
        if (!isFullNode(signer)) return "only full nodes may configure providers";
        const body = bodyOf(event, "provider.set");
        this.putLww(`provider:${body.id}`, event, body as Json);
        return null;
      }
      case "provider.removed": {
        if (!isFullNode(signer)) return "only full nodes may configure providers";
        this.putLww(`provider:${bodyOf(event, "provider.removed").id}`, event, null);
        return null;
      }
      case "roster.set": {
        if (!isFullNode(signer)) return "only full nodes may change the roster";
        const body = bodyOf(event, "roster.set");
        this.putLww(`roster:${body.role}`, event, body.models);
        return null;
      }
      case "roster.effort": {
        if (!isFullNode(signer)) return "only full nodes may change the roster";
        const body = bodyOf(event, "roster.effort");
        this.putLww(`effort:${body.role}`, event, body.effort);
        return null;
      }
      case "memory.added": {
        const body = bodyOf(event, "memory.added");
        const tags = body.tags ?? [];
        const trust = event.prov?.trust ?? "agent";
        this.db
          .query(
            "INSERT OR IGNORE INTO v_memories (id, text, tags, device, via, trust, hlc) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(event.id, body.text, JSON.stringify(tags), event.device, event.prov?.via ?? null, trust, event.hlc);
        this.db.query("INSERT INTO v_memories_fts (id, text, tags) VALUES (?, ?, ?)").run(event.id, body.text, tags.join(" "));
        return null;
      }
      case "memory.forgotten": {
        const { memory } = bodyOf(event, "memory.forgotten");
        this.db.query("UPDATE v_memories SET forgotten = 1 WHERE id = ?").run(memory);
        this.db.query("DELETE FROM v_memories_fts WHERE id = ?").run(memory);
        return null;
      }
      case "loop.set": {
        if (!isFullNode(signer)) return "only full nodes may define loops";
        const body = bodyOf(event, "loop.set");
        if (!isFullNode(this.deviceAt(body.on, event.hlc))) return "a loop runs on an active full node";
        this.putLww(`loop:${body.name}`, event, body as Json);
        return null;
      }
      case "loop.removed": {
        if (!isFullNode(signer)) return "only full nodes may remove loops";
        this.putLww(`loop:${bodyOf(event, "loop.removed").name}`, event, null);
        return null;
      }
      case "loop.wakes": {
        // Its own key, written only by this kind: a mind that never woke a loop keeps the digest it had.
        if (!isFullNode(signer)) return "only full nodes may set what wakes a loop";
        const body = bodyOf(event, "loop.wakes");
        this.putLww(`loopwake:${body.name}`, event, body.wakes.length ? (body as Json) : null);
        return null;
      }
      case "loop.ran": {
        // A record of what that node did, read straight from the log (see loopRuns); only its latest slot is kept here.
        if (signer.kind !== "node") return "only nodes run loops";
        const { loop, slot } = bodyOf(event, "loop.ran");
        if (slot !== null) {
          this.db
            .query("INSERT INTO v_slots (loop, device, slot) VALUES (?, ?, ?) ON CONFLICT (loop, device) DO UPDATE SET slot = MAX(slot, excluded.slot)")
            .run(loop, event.device, slot);
        }
        return null;
      }
      case "notice.raised": {
        const body = bodyOf(event, "notice.raised");
        this.putLww(`notice:${body.key}`, event, { ...body, dismissed: false } as Json);
        return null;
      }
      case "notice.cleared": {
        this.putLww(`notice:${bodyOf(event, "notice.cleared").key}`, event, null);
        return null;
      }
      case "notice.dismissed": {
        const { key } = bodyOf(event, "notice.dismissed");
        const current = this.lww<Record<string, Json>>(`notice:${key}`);
        if (!current?.value) return "no such notice";
        this.putLww(`notice:${key}`, event, { ...current.value, dismissed: true });
        return null;
      }
      case "connector.set": {
        if (!isFullNode(signer)) return "only full nodes may install connectors";
        const body = bodyOf(event, "connector.set");
        this.putLww(`connector:${body.id}`, event, body.manifest as Json);
        return null;
      }
      case "connector.removed": {
        if (!isFullNode(signer)) return "only full nodes may remove connectors";
        this.putLww(`connector:${bodyOf(event, "connector.removed").id}`, event, null);
        return null;
      }
      case "project.set": {
        if (!isFullNode(signer)) return "only full nodes may set projects";
        const body = bodyOf(event, "project.set");
        this.putLww(`project:${body.id}`, event, body as Json);
        return null;
      }
      case "project.removed": {
        if (!isFullNode(signer)) return "only full nodes may remove projects";
        this.putLww(`project:${bodyOf(event, "project.removed").id}`, event, null);
        return null;
      }
      case "project.defined": {
        // (Beside project.set, as project.set is: a full node's, the route yours alone.)
        if (!isFullNode(signer)) return "only full nodes may set projects";
        const body = bodyOf(event, "project.defined");
        this.putLww(`project-def:${body.id}`, event, body as Json);
        return null;
      }
      case "project.checkout": {
        // (The node that made the clone says where it is; a null path says it's gone.)
        if (!isFullNode(signer)) return "only full nodes may set projects";
        const body = bodyOf(event, "project.checkout");
        this.putLww(`project-checkout:${body.id}:${body.environment}`, event, body.path === null ? null : (body as Json));
        return null;
      }
      case "account.set":
      case "account.removed": {
        // Your word alone, as a grant is: never a node's own, never an agent's, never a stranger's, never unsaid.
        if (!isFullNode(signer)) return "only full nodes record your word";
        if (event.prov?.trust !== "owner") return "an account is your word alone";
        if (event.kind === "account.removed") {
          this.putLww(`account:${bodyOf(event, "account.removed").id}`, event, null);
          return null;
        }
        const body = bodyOf(event, "account.set");
        this.putLww(`account:${body.id}`, event, body as Json);
        return null;
      }
      case "sso.set":
      case "sso.removed": {
        if (!isFullNode(signer)) return "only full nodes may record SSO config";
        if (event.prov?.trust !== "owner") return "SSO config is your word alone";
        if (event.kind === "sso.removed") {
          this.putLww(`sso:${bodyOf(event, "sso.removed").provider}`, event, null);
          return null;
        }
        const body = bodyOf(event, "sso.set");
        if (body.scopes.includes("gateway:mint")) return "SSO cannot grant gateway:mint";
        if (body.secret !== ssoSecretName(body.provider)) return "SSO secret name must match its provider";
        this.putLww(`sso:${body.provider}`, event, body as Json);
        return null;
      }
      case "action.requested": {
        if (!isFullNode(signer)) return "only full nodes may file actions";
        const body = bodyOf(event, "action.requested");
        if (this.lww(`action:${body.id}`)) return "action already filed";
        this.putLww(`action:${body.id}`, event, body as Json);
        return null;
      }
      case "action.decided": {
        if (!isFullNode(signer)) return "only full nodes may record decisions";
        const body = bodyOf(event, "action.decided");
        const asked = this.lww<{ connector: string; tool: string; args: Record<string, unknown>; class: string; by: string }>(`action:${body.id}`)?.value;
        if (!asked) return "no such action";
        // The first decision stands: an approval can't be flipped after the fact, nor a refusal.
        if (this.lww(`action-decision:${body.id}`)) return "action already decided";
        // It says whose it is: yours or your agent's own. One that says neither, stamped from the day that became the rule,
        // is refused from any writer; one stamped before replays as it always did (DECISIONS_SAY_WHOSE_FROM).
        const trust = event.prov?.trust;
        if (trust !== "owner" && trust !== "agent" && decodeHlc(event.hlc).ms >= DECISIONS_SAY_WHOSE_FROM) return "a decision says whose it is: yours, or your agent's own";
        // An approval recorded as an agent's is the primary's own, and every replica holds it to that rule (policy.ts
        // ownApprovalInLog) as the connector stood, as an order applied is held to what it covers: a caller of its own,
        // a call the rule allows. (Its refusal is never refused.)
        if (event.prov?.trust === "agent" && body.verdict === "approved") {
          const manifest = this.lww<Pick<ConnectorManifest, "origin" | "tools">>(`connector:${asked.connector}`)?.value;
          const tool = manifest?.tools?.[asked.tool];
          const plain = tool && !isMcpTool(tool) ? (tool as ConnectorTool) : null;
          if (!manifest || !plain || !ownApprovalInLog({ class: asked.class as never, origin: manifest.origin, ...(plain.native ? { native: plain.native } : {}), method: plain.method, path: plain.path, args: asked.args ?? {}, by: asked.by })) {
            return "not one your agent may approve itself";
          }
        }
        // One recorded as an agent's, not yours, is the primary's own approval (policy.ts ownApproval): it says so where it shows.
        this.putLww(`action-decision:${body.id}`, event, { ...body, ...(event.prov?.via ? { via: event.prov.via } : {}), ...(event.prov?.trust === "agent" ? { self: true } : {}) } as Json);
        return null;
      }
      case "action.done": {
        const body = bodyOf(event, "action.done");
        const request = this.lww(`action:${body.id}`);
        if (!request) return "no such action";
        if (request.device !== event.device) return "only the node that filed an action completes it";
        if (this.lww<{ verdict: string }>(`action-decision:${body.id}`)?.value?.verdict !== "approved") return "action was not approved";
        if (this.lww(`action-done:${body.id}`)) return "action already done";
        this.putLww(`action-done:${body.id}`, event, body as Json);
        return null;
      }
      case "investigation.registered": {
        if (!isFullNode(signer)) return "only full nodes run investigations";
        const body = bodyOf(event, "investigation.registered");
        if (this.lww(`investigation:${body.id}`)) return "already registered";
        // What was promised before anything ran must be what's stored.
        if (sha256B64u(canonical(body.registration as Json)) !== body.digest) return "the registration doesn't match its digest";
        this.putLww(`investigation:${body.id}`, event, body as Json);
        return null;
      }
      case "investigation.concluded": {
        const body = bodyOf(event, "investigation.concluded");
        const registered = this.lww(`investigation:${body.id}`);
        if (!registered?.value) return "no such investigation";
        if (registered.device !== event.device) return "only the node that ran an investigation concludes it";
        if (this.lww(`investigation-result:${body.id}`)) return "already concluded";
        this.putLww(`investigation-result:${body.id}`, event, body as Json);
        return null;
      }
      case "eval.scored": {
        if (!isFullNode(signer)) return "only full nodes run evals";
        const body = bodyOf(event, "eval.scored");
        if (this.lww(`eval:${body.id}`)) return "eval already recorded";
        // The verdicts and the score must follow from the numbers: nobody inflates a mark.
        const problem = evalProblem(body);
        if (problem) return problem;
        this.putLww(`eval:${body.id}`, event, body as Json);
        return null;
      }
      case "eval.run": {
        if (!isFullNode(signer)) return "only full nodes run evals";
        const body = bodyOf(event, "eval.run");
        if (this.lww(`eval-run:${body.run}`)) return "run already recorded";
        this.putLww(`eval-run:${body.run}`, event, body as Json);
        return null;
      }
      case "eval.spent": {
        // What an eval's model calls came to: once, by the node that recorded the eval (which is in the log before this).
        const body = bodyOf(event, "eval.spent");
        const evalCase = this.lww(`eval:${body.evalCase}`);
        if (!evalCase?.value) return "no such eval";
        if (evalCase.device !== event.device) return "only the node that ran an eval records what it spent";
        if (this.lww(`eval-spent:${body.evalCase}`)) return "already recorded";
        this.putLww(`eval-spent:${body.evalCase}`, event, body.spent as Json);
        return null;
      }
      case "price.set": {
        if (!isFullNode(signer)) return "only full nodes may state prices";
        const body = bodyOf(event, "price.set");
        this.putLww(`price:${body.model}`, event, body.price as Json);
        return null;
      }
      case "price.removed": {
        if (!isFullNode(signer)) return "only full nodes may state prices";
        this.putLww(`price:${bodyOf(event, "price.removed").model}`, event, null);
        return null;
      }
      case "model.checked": {
        // A model is checked by a full node, which holds the keys to ask it; the latest check stands everywhere.
        if (!isFullNode(signer)) return "only full nodes check models";
        const body = bodyOf(event, "model.checked");
        this.putLww(`modelcheck:${body.model}`, event, body.check as Json);
        return null;
      }
      case "compute.calibrated": {
        // A node measures itself: whose calibration it is, is who signed it. Its latest stands.
        if (signer.kind !== "node") return "only nodes calibrate";
        this.putLww(`calibration:${event.device}`, event, bodyOf(event, "compute.calibrated").measured as Json);
        return null;
      }
      case "compute.limit": {
        if (!isFullNode(signer)) return "only full nodes may set a ceiling";
        const body = bodyOf(event, "compute.limit");
        if (this.deviceAt(body.node, event.hlc)?.kind !== "node") return "a ceiling is for an active node";
        this.putLww(`compute-limit:${body.node}`, event, body.limit as Json);
        return null;
      }
      case "compute.policy": {
        if (!isFullNode(signer)) return "only full nodes may set the compute policy";
        this.putLww("compute-policy", event, bodyOf(event, "compute.policy").policy as Json);
        return null;
      }
      case "compute.adapted": {
        if (!isFullNode(signer)) return "only full nodes record a compute plan";
        this.putLww("compute-plan", event, bodyOf(event, "compute.adapted") as Json);
        return null;
      }
      case "artifact.saved": {
        if (!isFullNode(signer)) return "only full nodes keep artifacts";
        const body = bodyOf(event, "artifact.saved");
        if (this.lww(`artifact:${body.id}`)) return "artifact already recorded";
        this.putLww(`artifact:${body.id}`, event, body as Json);
        return null;
      }
      case "artifact.removed": {
        const { id } = bodyOf(event, "artifact.removed");
        const current = this.lww(`artifact:${id}`);
        if (!current?.value) return "no such artifact";
        // The node holding the files says when they're gone; nobody else can declare them gone.
        if (current.device !== event.device) return "only the node holding an artifact removes it";
        this.putLww(`artifact:${id}`, event, null);
        return null;
      }
      case "order.set": {
        if (!isFullNode(signer)) return "only full nodes may record standing orders";
        const body = bodyOf(event, "order.set");
        // Orders never change: what you signed is what applies. Revoke and sign a new one instead.
        if (this.lww(`order:${body.id}`)) return "order already exists";
        this.putLww(`order:${body.id}`, event, { ...body, revoked: false, signedHlc: event.hlc, ...(event.prov?.via ? { via: event.prov.via } : {}) } as Json);
        return null;
      }
      case "order.revoked": {
        if (!isFullNode(signer)) return "only full nodes may revoke standing orders";
        const { id } = bodyOf(event, "order.revoked");
        const current = this.lww<Record<string, Json>>(`order:${id}`);
        if (!current?.value) return "no such order";
        if (current.value.revoked) return "order already revoked";
        this.putLww(`order:${id}`, event, { ...current.value, revoked: true });
        return null;
      }
      case "order.applied": {
        const body = bodyOf(event, "order.applied");
        const request = this.lww<BodyOf<"action.requested">>(`action:${body.action}`);
        if (!request?.value) return "no such action";
        if (request.device !== event.device) return "only the node that filed an action applies an order to it";
        if (this.lww(`action-decision:${body.action}`)) return "action already decided";
        const order = this.lww<OrderTerms & { id: string; revoked: boolean }>(`order:${body.order}`)?.value;
        if (!order) return "no such order";
        if (order.revoked) return "order was revoked";
        // Replayed in log order, the connector view here is the manifest as it stood when the order was applied.
        const manifest = this.lww<Pick<ConnectorManifest, "origin" | "basePath" | "tools">>(`connector:${request.value.connector}`)?.value;
        const digest = manifest && typeof manifest === "object" && manifest.tools ? toolDigest(manifest, request.value.tool) : null;
        // (Its native, as the manifest stood: a send of mail is held to the recipients its order names, from orders.ts's date.)
        const defined = manifest && typeof manifest === "object" && manifest.tools && Object.hasOwn(manifest.tools, request.value.tool) ? (manifest.tools[request.value.tool] as { native?: unknown }) : undefined;
        const native = typeof defined?.native === "string" ? defined.native : undefined;
        const covered = orderCovers(order, { ...request.value, digest, ...(native ? { native } : {}) }, decodeHlc(event.hlc).ms);
        if (!covered) return "the order doesn't cover this action";
        this.putLww(`action-decision:${body.action}`, event, { id: body.action, verdict: "approved", order: body.order, note: `standing order: ${order.label}` });
        return null;
      }
      // Sessions on a Mac's own screen (docs/MAC.md, M4): asked for it by a full node, allowed or not by you alone (the
      // first answer stands), and ended once, by you or by it; how long one lasts is counted from your answer.
      case "screen.asked": {
        if (!isFullNode(signer)) return "only full nodes may ask for a screen session";
        const body = bodyOf(event, "screen.asked");
        if (this.lww(`screen:${body.id}`)) return "screen session already asked";
        this.putLww(`screen:${body.id}`, event, body as Json);
        return null;
      }
      case "screen.decided": {
        if (!isFullNode(signer)) return "only full nodes may record decisions";
        if (event.prov?.trust !== "owner") return "a screen session is yours alone to allow";
        const body = bodyOf(event, "screen.decided");
        if (!this.lww(`screen:${body.id}`)) return "no such screen session";
        if (this.lww(`screen-decision:${body.id}`)) return "screen session already decided";
        this.putLww(`screen-decision:${body.id}`, event, { ...body, ...(event.prov.via ? { via: event.prov.via } : {}) } as Json);
        return null;
      }
      case "screen.ended": {
        if (!isFullNode(signer)) return "only full nodes may end a screen session";
        const body = bodyOf(event, "screen.ended");
        if (!this.lww(`screen:${body.id}`)) return "no such screen session";
        if (this.lww(`screen-ended:${body.id}`)) return "screen session already ended";
        this.putLww(`screen-ended:${body.id}`, event, body as Json);
        return null;
      }
      case "rule.set":
      case "rule.removed": {
        // Your rules (core's rules.ts) are your word alone: never an agent's, never a stranger's, never unsaid.
        if (!isFullNode(signer)) return "only full nodes may record rules";
        if (event.prov?.trust !== "owner") return "a rule is your word alone";
        if (event.kind === "rule.removed") {
          this.putLww(`rule:${bodyOf(event, "rule.removed").name}`, event, null);
          return null;
        }
        const body = bodyOf(event, "rule.set");
        this.putLww(`rule:${body.name}`, event, { name: body.name, rule: body.rule as Json, ...(event.prov.via ? { via: event.prov.via } : {}) });
        return null;
      }
      // Seats (core's seats.ts): yours alone to add, set and remove, on a full node, and to choose the agents each serves
      // (only a seat with a home of its own serves agents). How one stands is said by the node that holds its home and by
      // no other. The last writer wins; the account its first sign-in was to is kept, and a later sign-in to another
      // account is refused on every replica.
      case "seat.added": {
        if (!isFullNode(signer)) return "only full nodes may record seats";
        if (event.prov?.trust !== "owner") return "a seat is yours alone to add";
        const body = bodyOf(event, "seat.added");
        if (this.lww(`seat:${body.id}`)) return "seat already added";
        if (this.deviceAt(body.node, event.hlc)?.kind !== "node") return "a seat's home is on an active node";
        this.putLww(`seat:${body.id}`, event, body as Json);
        return null;
      }
      case "seat.policy":
      case "seat.serves":
      case "seat.removed": {
        if (!isFullNode(signer)) return "only full nodes may record seats";
        if (event.prov?.trust !== "owner") return "a seat is yours alone to set";
        const id = bodyOf(event, event.kind).id;
        const seat = this.lww<{ kind: string }>(`seat:${id}`)?.value;
        if (!seat) return "no such seat";
        if (event.kind === "seat.removed") this.putLww(`seat:${id}`, event, null);
        else if (event.kind === "seat.serves") {
          // (A kind this release doesn't know, a later release's, serves none here: a release that knows it replays the
          // seats it kept, as SCHEMA_VERSION's steps do, and so decides this anew.)
          const kind = readSeatKind(seat.kind);
          if (!kind) return "a seat of a kind this version doesn't know serves no agents here";
          if (!HOMED_KINDS.includes(kind)) return "only a seat with a home of its own serves agents";
          this.putLww(`seat-serves:${id}`, event, bodyOf(event, "seat.serves").agents as Json);
        } else this.putLww(`seat-policy:${id}`, event, bodyOf(event, "seat.policy").runs);
        return null;
      }
      case "seat.signin":
      case "seat.window":
      case "seat.rested":
      case "seat.back": {
        const body = bodyOf(event, event.kind);
        const seat = this.lww<{ node: string }>(`seat:${body.id}`)?.value;
        if (!seat) return "no such seat";
        if (event.device !== seat.node) return "only the node that holds a seat's home says how it stands";
        if (event.kind === "seat.signin") {
          const sign = bodyOf(event, "seat.signin");
          if (sign.phase === "ended" && sign.outcome === "ready" && sign.fingerprint) {
            const account = this.lww<string>(`seat-account:${sign.id}`)?.value;
            if (account && account !== sign.fingerprint) return "signed in to another account than the seat's";
            if (!account) this.putLww(`seat-account:${sign.id}`, event, sign.fingerprint);
          }
          this.putLww(`seat-signin:${sign.id}`, event, sign as Json);
        } else if (event.kind === "seat.window") {
          const window = bodyOf(event, "seat.window");
          this.putLww(`seat-window:${window.id}:${window.window}`, event, window as Json);
        } else if (event.kind === "seat.rested") {
          this.putLww(`seat-rest:${body.id}`, event, bodyOf(event, "seat.rested") as Json);
        } else {
          this.putLww(`seat-rest:${body.id}`, event, null);
        }
        return null;
      }
      case "handoff.granted":
      case "handoff.revoked": {
        // Your word alone (core's fabric.ts): never a node's own, never an agent's, never a stranger's, never unsaid.
        if (!isFullNode(signer)) return "only full nodes record your word";
        if (event.prov?.trust !== "owner") return "a hand-off grant is your word alone";
        const pair = event.kind === "handoff.granted" ? bodyOf(event, "handoff.granted") : bodyOf(event, "handoff.revoked");
        if (!isNodeId(pair.from) || !isNodeId(pair.to) || pair.from === pair.to) return "a hand-off grant is from one node to another";
        const key = `handoff:${pair.from}:${pair.to}`;
        if (event.kind === "handoff.revoked") {
          this.putLww(key, event, null);
          return null;
        }
        const body = bodyOf(event, "handoff.granted");
        this.putLww(key, event, { from: body.from, to: body.to, terms: body.terms as Json, ...(event.prov.via ? { via: event.prov.via } : {}) });
        return null;
      }
      case "skill.written": {
        if (!isFullNode(signer)) return "only full nodes write skills";
        const body = bodyOf(event, "skill.written");
        // Without a word on its trust, it's a stranger's.
        const trust = event.prov?.trust ?? "untrusted";
        if ((trust === "owner") !== (body.by === SKILL_OWNER)) return "only your own words are yours";
        if (trust === "agent" && body.by !== SKILL_PRIMARY) return "only its own reviewed work is trusted as its";
        const skill = this.db.query<{ head: string }, [string]>("SELECT head FROM v_skills WHERE id = ?").get(body.skill);
        const insert = this.db.query("INSERT INTO v_skill_versions (id, skill, n, prev, doc, trust, author, run, via, source, hlc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        if (!skill) {
          insert.run(event.id, body.skill, 1, null, canonical(body.doc as Json), trust, body.by, body.run ?? null, event.prov?.via ?? null, event.prov?.source ?? null, event.hlc);
          this.db.query("INSERT INTO v_skills (id, head, created_hlc, touched_hlc) VALUES (?, ?, ?, ?)").run(body.skill, event.id, event.hlc, event.hlc);
          return null;
        }
        if (trust !== "owner") {
          // You change any skill. It changes only what it wrote, and nothing you locked; another agent proposes, never revises.
          if (body.by !== SKILL_PRIMARY) return "only you and your agent revise a skill";
          if (this.skillMarked(body.skill, "locked")) return "the skill is locked";
          const head = this.db.query<{ author: string }, [string]>("SELECT author FROM v_skill_versions WHERE id = ?").get(skill.head);
          if (head?.author !== SKILL_PRIMARY) return "it revises only skills it wrote";
        }
        const n = this.db.query<{ n: number }, [string]>("SELECT MAX(n) AS n FROM v_skill_versions WHERE skill = ?").get(body.skill)!.n + 1;
        insert.run(event.id, body.skill, n, skill.head, canonical(body.doc as Json), trust, body.by, body.run ?? null, event.prov?.via ?? null, event.prov?.source ?? null, event.hlc);
        this.db.query("UPDATE v_skills SET head = ?, touched_hlc = ? WHERE id = ?").run(event.id, event.hlc, body.skill);
        return null;
      }
      case "skill.approved": {
        if (!isFullNode(signer)) return "only full nodes record your approval";
        const body = bodyOf(event, "skill.approved");
        const version = this.db.query<{ skill: string; approved_hlc: string | null }, [string]>("SELECT skill, approved_hlc FROM v_skill_versions WHERE id = ?").get(body.version);
        if (!version || version.skill !== body.skill) return "no such version of that skill";
        // The first approval stands: it names what you read then.
        if (version.approved_hlc) return "already approved";
        this.db.query("UPDATE v_skill_versions SET approved_hlc = ? WHERE id = ?").run(event.hlc, body.version);
        this.db.query("UPDATE v_skills SET touched_hlc = ? WHERE id = ?").run(event.hlc, body.skill);
        return null;
      }
      case "skill.marked": {
        if (!isFullNode(signer)) return "only full nodes mark skills";
        const body = bodyOf(event, "skill.marked");
        if (!this.db.query("SELECT 1 FROM v_skills WHERE id = ?").get(body.skill)) return "no such skill";
        this.putLww(`skill-mark:${body.skill}:${body.mark}`, event, { on: body.on });
        return null;
      }
      case "skill.reverted": {
        if (!isFullNode(signer)) return "only full nodes roll a skill back";
        const body = bodyOf(event, "skill.reverted");
        const skill = this.db.query<{ head: string }, [string]>("SELECT head FROM v_skills WHERE id = ?").get(body.skill);
        if (!skill) return "no such skill";
        // One step, from the version you saw: a version that arrived meanwhile isn't undone unseen.
        if (skill.head !== body.from) return "the skill changed since";
        const prev = this.db.query<{ prev: string | null }, [string]>("SELECT prev FROM v_skill_versions WHERE id = ?").get(skill.head)?.prev;
        if (!prev) return "nothing to go back to";
        this.db.query("UPDATE v_skills SET head = ?, touched_hlc = ? WHERE id = ?").run(prev, event.hlc, body.skill);
        return null;
      }
      case "skill.used": {
        // A full node: the one that gave it to a model (a limited node holds no keys, and asks no model).
        if (!isFullNode(signer)) return "only full nodes record a skill's use";
        const body = bodyOf(event, "skill.used");
        const version = this.db.query<{ skill: string; trust: string; approved_hlc: string | null }, [string]>("SELECT skill, trust, approved_hlc FROM v_skill_versions WHERE id = ?").get(body.version);
        if (!version || version.skill !== body.skill) return "no such version of that skill";
        // What was given to a model must have been its to be given: every replica checks it again.
        if (version.trust === "untrusted" && !version.approved_hlc) return "that version was not approved";
        if (this.skillMarked(body.skill, "retired")) return "the skill is retired";
        if (this.db.query("SELECT 1 FROM v_skill_uses WHERE skill = ? AND run = ?").get(body.skill, body.run)) return "already counted";
        this.db.query("INSERT INTO v_skill_uses (skill, run, version, hlc) VALUES (?, ?, ?, ?)").run(body.skill, body.run, body.version, event.hlc);
        const chat = body.run.startsWith(SKILL_CHAT);
        this.db.query(`UPDATE v_skills SET ${chat ? "chats = chats + 1" : "uses = uses + 1"}, used_hlc = ?, touched_hlc = ? WHERE id = ?`).run(event.hlc, event.hlc, body.skill);
        return null;
      }
      case "skill.outcome": {
        if (!isFullNode(signer)) return "only full nodes record a run's outcome";
        const body = bodyOf(event, "skill.outcome");
        if (body.run.startsWith(SKILL_CHAT)) return "a chat answer has no review";
        const use = this.db.query<{ status: string | null }, [string, string]>("SELECT status FROM v_skill_uses WHERE skill = ? AND run = ?").get(body.skill, body.run);
        if (!use) return "that run didn't use the skill";
        if (use.status) return "already recorded";
        this.db.query("UPDATE v_skill_uses SET status = ? WHERE skill = ? AND run = ?").run(body.status, body.skill, body.run);
        // Its review passed, or it didn't. A run you stopped (or an ending this node doesn't know) says nothing about the skill.
        const counted = body.status === "done" ? "passed" : body.status === "unverified" || body.status === "gave-up" ? "failed" : null;
        if (counted) this.db.query(`UPDATE v_skills SET ${counted} = ${counted} + 1 WHERE id = ?`).run(body.skill);
        return null;
      }
      default:
        return null;
    }
  }

  /** A skill's mark as it stands (at this point of a replay): locked, retired. */
  private skillMarked(skill: string, mark: string): boolean {
    return this.lww<{ on?: unknown }>(`skill-mark:${skill}:${mark}`)?.value?.on === true;
  }

  private putGrant(kid: string, device: string, box: Json): void {
    this.db.query("INSERT OR REPLACE INTO v_grants (kid, device, box) VALUES (?, ?, ?)").run(kid, device, canonical(box));
  }

  /** Last-writer-wins by (hlc, id). Order-independent by construction. */
  private putLww(key: string, event: GEvent, value: Json): void {
    const current = this.db.query<{ hlc: string; eid: string }, [string]>("SELECT hlc, eid FROM v_lww WHERE k = ?").get(key);
    if (current && compareEvents({ hlc: current.hlc, id: current.eid }, event) >= 0) return;
    this.db
      .query(
        `INSERT INTO v_lww (k, hlc, eid, device, v) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (k) DO UPDATE SET hlc = excluded.hlc, eid = excluded.eid, device = excluded.device, v = excluded.v`,
      )
      .run(key, event.hlc, event.id, event.device, value === null ? null : canonical(value));
  }

  private profileHlc(device: string): string | null {
    return this.db.query<{ profile_hlc: string | null }, [string]>("SELECT profile_hlc FROM v_devices WHERE id = ?").get(device)
      ?.profile_hlc ?? null;
  }

  private anyDevices(): boolean {
    return !!this.db.query("SELECT 1 FROM v_devices LIMIT 1").get();
  }

  // ---- reading -------------------------------------------------------------

  get genesis(): { id: string; device: string; name: string; v?: number } | null {
    return this.state("genesis");
  }

  device(id: string): Device | null {
    const row = this.db.query<DeviceRow, [string]>("SELECT * FROM v_devices WHERE id = ?").get(id);
    return row ? toDevice(row) : null;
  }

  /** The device as it stood at `hlc` (enrolled before, not yet revoked). */
  deviceAt(id: string, hlc: string): Device | null {
    const device = this.device(id);
    if (!device || device.enrolledHlc > hlc) return null;
    if (device.revokedHlc && device.revokedHlc <= hlc) return null;
    return device;
  }

  /** Currently active (non-revoked) device. */
  activeDevice(id: string): Device | null {
    const device = this.device(id);
    return device && !device.revokedHlc ? device : null;
  }

  devices(includeRevoked = false): Device[] {
    const rows = this.db.query<DeviceRow, []>("SELECT * FROM v_devices ORDER BY enrolled_hlc").all();
    return rows.map(toDevice).filter((d) => includeRevoked || !d.revokedHlc);
  }

  /**
   * The capabilities of every profile a device ever signed, oldest first, not only its latest: the fabric refuses any
   * transport key a revoked node ever held, whoever names it after (core's qampEndpointOf says which it held).
   */
  profilesOf(device: string): unknown[] {
    return this.db
      .query<{ raw: string }, [string]>("SELECT raw FROM events WHERE kind = 'node.profile' AND device = ? ORDER BY hlc, id")
      .all(device)
      .map((row) => (JSON.parse(row.raw) as { body?: { caps?: unknown } }).body?.caps ?? null);
  }

  lww<T = Json>(key: string): LwwEntry<T> | null {
    const row = this.db.query<LwwRow, [string]>("SELECT * FROM v_lww WHERE k = ?").get(key);
    return row ? toLww<T>(row) : null;
  }

  lwwPrefix<T = Json>(prefix: string): LwwEntry<T>[] {
    return this.db
      .query<LwwRow, [string]>("SELECT * FROM v_lww WHERE k LIKE ? ORDER BY k")
      .all(`${prefix.replace(/[%_]/g, "")}%`)
      .map((row) => toLww<T>(row))
      .filter((entry) => entry.value !== null);
  }

  grant(kid: string, device: string): string | null {
    return this.db.query<{ box: string }, [string, string]>("SELECT box FROM v_grants WHERE kid = ? AND device = ?").get(kid, device)
      ?.box ?? null;
  }

  rejection(id: string): string | null {
    return this.db.query<{ reason: string }, [string]>("SELECT reason FROM v_rejected WHERE id = ?").get(id)?.reason ?? null;
  }

  remember(signer: NodeIdentity, text: string, opts: { tags?: string[]; prov?: Prov } = {}): GEvent {
    return this.emit(signer, "memory.added", { text, ...(opts.tags?.length ? { tags: opts.tags } : {}) }, opts.prov ?? { trust: "owner" });
  }

  /**
   * The most recent memories carrying one tag (a project's, say), newest first. `owner`: only yours (true) or only
   * others' (false), chosen before the limit, so many of one kind never crowd out the other.
   */
  memoriesTagged(tag: string, limit = 10, owner?: boolean): Memory[] {
    const whose = owner === undefined ? "" : owner ? " AND m.trust = 'owner'" : " AND m.trust != 'owner'";
    return this.db
      .query<MemoryRow, [string, number]>(`SELECT m.* FROM v_memories m, json_each(m.tags) t WHERE t.value = ? AND m.forgotten = 0${whose} ORDER BY m.hlc DESC LIMIT ?`)
      .all(tag, limit)
      .map((row) => ({ ...row, tags: JSON.parse(row.tags) as string[] }));
  }

  /** Full-text recall (BM25). An empty query returns the most recent memories. */
  recall(query: string | undefined, limit = 20): Memory[] {
    const terms = (query ?? "").match(/[\p{L}\p{N}_]+/gu) ?? [];
    const rows = terms.length
      ? this.db
          .query<MemoryRow, [string, number]>(
            `SELECT m.* FROM v_memories_fts f JOIN v_memories m ON m.id = f.id
             WHERE v_memories_fts MATCH ? AND m.forgotten = 0 ORDER BY bm25(v_memories_fts) LIMIT ?`,
          )
          .all(terms.map((t) => `"${t}"*`).join(" OR "), limit)
      : this.db
          .query<MemoryRow, [number]>("SELECT * FROM v_memories WHERE forgotten = 0 ORDER BY hlc DESC LIMIT ?")
          .all(limit);
    return rows.map((row) => ({ ...row, tags: JSON.parse(row.tags) as string[] }));
  }

  // ---- rules -----------------------------------------------------------------

  /** Your rules in force, by name, each as it was written (open in the log: core's readRule reads it). */
  /**
   * Your grants for hand-offs in force, by pair (core's readHandoffTerms reads each one's terms), each with the full node
   * that recorded it. One a node since revoked recorded is in force no more: it ends with that node.
   */
  handoffGrants(): HandoffGrantRecord[] {
    return this.lwwPrefix<HandoffGrantValue>("handoff:").flatMap((entry) => this.grantInForce(entry) ?? []);
  }

  /** Your grant for `from` to hand tasks to `to`'s agents (null: none, revoked, or recorded by a node since revoked). */
  handoffGrant(from: string, to: string): HandoffGrantRecord | null {
    const entry = this.lww<HandoffGrantValue>(`handoff:${from}:${to}`);
    return entry ? this.grantInForce(entry) : null;
  }

  private grantInForce(entry: LwwEntry<HandoffGrantValue>): HandoffGrantRecord | null {
    const value = entry.value;
    if (!value || !this.activeDevice(entry.device)) return null;
    return { from: value.from, to: value.to, terms: value.terms, hlc: entry.hlc, via: value.via ?? null, by: entry.device };
  }

  rules(): RuleRecord[] {
    return this.lwwPrefix<{ name: string; rule: Json; via?: string }>("rule:").map((entry) => ({ name: entry.value!.name, rule: entry.value!.rule, hlc: entry.hlc, via: entry.value!.via ?? null }));
  }

  // ---- seats --------------------------------------------------------------------

  /** Every seat you have added and not removed, the oldest first, as the log holds it (core's seatState says where each stands). */
  seats(): SeatFacts[] {
    const windows = new Map<string, SeatFacts["windows"]>();
    for (const entry of this.lwwPrefix<SeatWindowBody>("seat-window:")) {
      const window = entry.value!;
      const list = windows.get(window.id) ?? [];
      list.push({ window: window.window, status: window.status, usedPercent: window.usedPercent ?? null, resetsAt: window.resetsAt ?? null, at: decodeHlc(entry.hlc).ms });
      windows.set(window.id, list);
    }
    // (Of the kinds this release knows: one it doesn't is kept, and listed by unknownSeats alone, so nothing here uses it.)
    return this.lwwPrefix<{ id: string; kind: string; label: string; node: string; provider?: string; runs: number }>("seat:")
      .flatMap((entry): SeatFacts[] => {
        const added = entry.value!;
        const kind = readSeatKind(added.kind);
        if (!kind) return [];
        const sign = this.lww<SeatSignInBody>(`seat-signin:${added.id}`);
        const rest = this.lww<{ until: number; window?: string }>(`seat-rest:${added.id}`);
        const signedAt = sign ? decodeHlc(sign.hlc).ms : 0;
        const said = sign?.value ?? null;
        return [{
          id: added.id,
          kind,
          label: added.label,
          node: added.node,
          provider: added.provider ?? null,
          runs: this.lww<number>(`seat-policy:${added.id}`)?.value ?? added.runs,
          addedAt: decodeHlc(entry.hlc).ms,
          signIn: !said
            ? null
            : said.phase === "started"
              ? { phase: "started", attempt: said.attempt, at: signedAt }
              : { phase: "ended", attempt: said.attempt ?? null, outcome: said.outcome, method: readSignInMethod(said.method), plan: said.plan ?? null, renewBy: said.renewBy ?? null, at: signedAt },
          account: this.lww<string>(`seat-account:${added.id}`)?.value ?? null,
          // (The newest few: a seat's node names its windows, and a list of them stays short.)
          windows: (windows.get(added.id) ?? []).sort((a, b) => b.at - a.at || a.window.localeCompare(b.window)).slice(0, 8),
          rest: rest?.value ? { until: rest.value.until, window: rest.value.window ?? null, at: decodeHlc(rest.hlc).ms } : null,
          serves: this.lww<SeatAgent[]>(`seat-serves:${added.id}`)?.value ?? [],
        }];
      })
      .sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
  }

  /** The seats of a kind this release doesn't know (core's UnknownSeat): a later release's, kept as they were said, to be shown. */
  unknownSeats(): UnknownSeat[] {
    return this.lwwPrefix<{ id: string; kind: string; label: string; node: string }>("seat:")
      .filter((entry) => readSeatKind(entry.value!.kind) === null)
      .map((entry) => ({ id: entry.value!.id, kind: entry.value!.kind, label: entry.value!.label, node: entry.value!.node, addedAt: decodeHlc(entry.hlc).ms }))
      .sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
  }

  // ---- projects and accounts (T3 Code's structure) ----------------------------------

  /** A project's definition as the log holds it (core's readProjectDefinition reads it), and when; null: a project from before. */
  projectDefinition(id: string): { definition: Json; at: number } | null {
    const entry = this.lww<{ id: string; definition: Json }>(`project-def:${id}`);
    return entry?.value ? { definition: entry.value.definition, at: decodeHlc(entry.hlc).ms } : null;
  }

  /** Where clones of a project live, by environment. */
  projectCheckouts(id: string): { environment: string; path: string; at: number }[] {
    return this.lwwPrefix<{ id: string; environment: string; path: string }>(`project-checkout:${id}:`).map((entry) => ({ environment: entry.value!.environment, path: entry.value!.path, at: decodeHlc(entry.hlc).ms }));
  }

  /**
   * Every address a project.set in the log said, whatever became of it (a later word, a removal, a refusal): the doctor's
   * look for a password or token kept there (the lead's ruling of 29 November 2026). The log can't forget one.
   */
  projectAddressesSaid(): { id: string; repo: string }[] {
    return this.db
      .query<{ raw: string }, []>("SELECT raw FROM events WHERE kind = 'project.set' ORDER BY hlc, id")
      .all()
      .flatMap((row) => {
        const body = (JSON.parse(row.raw) as { body?: { id?: unknown; repo?: unknown } }).body;
        return typeof body?.id === "string" && typeof body.repo === "string" ? [{ id: body.id, repo: body.repo }] : [];
      });
  }

  /** Your accounts on the forges this release knows, the earliest added first: metadata alone (the token is the vault's). */
  accounts(): AccountFacts[] {
    return this.lwwPrefix<{ id: string; kind: string; url: string; login: string; scopes: string[]; via: string }>("account:")
      .flatMap((entry): AccountFacts[] => {
        const kind = readForgeKind(entry.value!.kind);
        if (!kind) return [];
        const { id, url, login, scopes, via } = entry.value!;
        return [{ id, kind, url, host: new URL(url).hostname, login, scopes, via, addedAt: decodeHlc(entry.hlc).ms }];
      })
      .sort((a, b) => a.addedAt - b.addedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** Your accounts of a kind this release doesn't know (core's UnknownAccount): a later release's, kept as said, to be shown. */
  unknownAccounts(): UnknownAccount[] {
    return this.lwwPrefix<{ id: string; kind: string; url: string; login: string }>("account:")
      .filter((entry) => readForgeKind(entry.value!.kind) === null)
      .map((entry) => ({ id: entry.value!.id, kind: entry.value!.kind, url: entry.value!.url, login: entry.value!.login, addedAt: decodeHlc(entry.hlc).ms }))
      .sort((a, b) => a.addedAt - b.addedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  // ---- Easy Connect SSO providers (connect.ts) --------------------------------

  /** Replicated non-sensitive SSO metadata for one provider (full policy & secret live in the vault). */
  ssoProvider(provider: SsoProvider): SsoProviderRecord | null {
    const entry = this.lww<BodyOf<"sso.set">>(`sso:${provider}`);
    if (!entry?.value) return null;
    return { ...entry.value, hlc: entry.hlc, device: entry.device };
  }

  /** All configured Easy Connect SSO providers in the fleet log. */
  ssoProviders(): SsoProviderRecord[] {
    return this.lwwPrefix<BodyOf<"sso.set">>("sso:")
      .map((entry) => ({ ...entry.value!, hlc: entry.hlc, device: entry.device }))
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0));
  }

  // ---- screen sessions ---------------------------------------------------------

  /** Every session on a Mac's own screen the primary asked for, the newest first, with your answer and its end. */
  screenSessions(): ScreenSessionRecord[] {
    return this.lwwPrefix<{ id: string; node: string; why: string; minutes: number }>("screen:")
      .map((entry) => {
        const asked = entry.value!;
        const decision = this.lww<{ verdict: "allowed" | "denied"; via?: string }>(`screen-decision:${asked.id}`);
        const ended = this.lww(`screen-ended:${asked.id}`);
        return {
          id: asked.id,
          node: asked.node,
          why: asked.why,
          minutes: asked.minutes,
          askedAt: decodeHlc(entry.hlc).ms,
          askedBy: entry.device,
          decision: decision?.value ? { verdict: decision.value.verdict, at: decodeHlc(decision.hlc).ms, via: decision.value.via ?? null } : null,
          endedAt: ended ? decodeHlc(ended.hlc).ms : null,
        };
      })
      .sort((x, y) => y.askedAt - x.askedAt || (x.id < y.id ? -1 : 1));
  }

  // ---- skills ----------------------------------------------------------------

  /** Every skill, with every version kept, oldest skill first. Where each stands is the reader's to say (core's skillStanding). */
  skills(): SkillRecord[] {
    const versions = new Map<string, SkillVersionRecord[]>();
    for (const row of this.db.query<SkillVersionRow, []>("SELECT * FROM v_skill_versions ORDER BY skill, n").all()) {
      const list = versions.get(row.skill) ?? [];
      list.push(toSkillVersion(row));
      versions.set(row.skill, list);
    }
    return this.db
      .query<SkillRow, []>("SELECT * FROM v_skills ORDER BY created_hlc, id")
      .all()
      .map((row) => this.toSkill(row, versions.get(row.id) ?? []));
  }

  skill(id: string): SkillRecord | null {
    const row = this.db.query<SkillRow, [string]>("SELECT * FROM v_skills WHERE id = ?").get(id);
    if (!row) return null;
    return this.toSkill(row, this.db.query<SkillVersionRow, [string]>("SELECT * FROM v_skill_versions WHERE skill = ? ORDER BY n").all(id).map(toSkillVersion));
  }

  private toSkill(row: SkillRow, versions: SkillVersionRecord[]): SkillRecord {
    const stale = this.lww<{ on?: unknown }>(`skill-mark:${row.id}:stale`);
    return {
      id: row.id,
      head: row.head,
      createdHlc: row.created_hlc,
      touchedHlc: row.touched_hlc,
      uses: row.uses,
      passed: row.passed,
      failed: row.failed,
      chats: row.chats,
      usedHlc: row.used_hlc,
      locked: this.skillMarked(row.id, "locked"),
      retired: this.skillMarked(row.id, "retired"),
      staleHlc: stale?.value?.on === true ? stale.hlc : null,
      versions,
    };
  }

  /** The runs and answers a skill was given to, newest first. */
  skillUses(skill: string, limit = 50): SkillUseRecord[] {
    return this.db.query<SkillUseRecord, [string, number]>("SELECT skill, run, version, hlc, status FROM v_skill_uses WHERE skill = ? ORDER BY hlc DESC, run LIMIT ?").all(skill, limit);
  }

  /** The skills one run was given. */
  skillsUsedBy(run: string): SkillUseRecord[] {
    return this.db.query<SkillUseRecord, [string]>("SELECT skill, run, version, hlc, status FROM v_skill_uses WHERE run = ? ORDER BY hlc, skill").all(run);
  }

  /** The latest uses of any skill, newest first. */
  recentSkillUses(limit = 20): SkillUseRecord[] {
    return this.db.query<SkillUseRecord, [number]>("SELECT skill, run, version, hlc, status FROM v_skill_uses ORDER BY hlc DESC, skill, run LIMIT ?").all(limit);
  }

  /** Accepted ledger entries of one resource since `sinceMs` (by their own clocks), newest first: a day's spend is summed from these. */
  ledgerOf(resource: string, sinceMs: number, limit = 1000): (GEvent & { body: BodyOf<"ledger.recorded"> })[] {
    const since = `${String(Math.max(0, Math.floor(sinceMs))).padStart(15, "0")}.000000`;
    return this.db
      .query<{ raw: string }, [string, string, number]>(
        `SELECT e.raw FROM events e LEFT JOIN v_rejected r ON r.id = e.id
         WHERE e.kind = 'ledger.recorded' AND e.hlc >= ? AND json_extract(e.raw, '$.body.resource') = ? AND r.id IS NULL
         ORDER BY e.hlc DESC, e.id DESC LIMIT ?`,
      )
      .all(since, resource, limit)
      .map((row) => JSON.parse(row.raw) as GEvent & { body: BodyOf<"ledger.recorded"> });
  }

  // ---- sync ----------------------------------------------------------------

  /** Highest hlc held per device. Each device's events form a prefix, so this fully describes what we have. */
  frontier(): Record<string, string> {
    const rows = this.db.query<{ device: string; top: string }, []>("SELECT device, top FROM log_devices").all();
    return Object.fromEntries(rows.map((r) => [r.device, r.top]));
  }

  /**
   * Per device: how many events we hold and the set hash of their ids (SetHash), which shows
   * holes a frontier can't see. Kept as events arrive, so this costs the same at any log size.
   */
  deviceDigests(): Record<string, DeviceDigest> {
    const out: Record<string, DeviceDigest> = {};
    for (const row of this.db.query<{ device: string; n: number; ids: Uint8Array }, []>("SELECT device, n, ids FROM log_devices").all()) {
      out[row.device] = { n: row.n, h: SetHash.from(row.ids).digest() };
    }
    return out;
  }

  /**
   * Events the peer described by `have` is missing, oldest first, at most `limit`.
   *
   * With the peer's `digests` (deviceDigests on its side), it also checks each device's log
   * *below* the peer's frontier: when the peer holds a different set there (an event dated in
   * the past, a partial delivery) and we hold at least as many, that device is named in
   * `repair`. A frontier alone could never surface such a hole, and replicas would silently
   * fork; the peer then walks that device's log page by page (SyncEngine), so no answer is
   * ever larger than one page. When the peer is more than a page behind on a device the check
   * waits until it has caught up: it costs one set-hash step per event above its frontier.
   *
   * `after` (a walk's place, per device): the id of the event at `have[device]` the peer has
   * reached, so the answer goes on after that event in (hlc, id) order. By hlc alone, an event
   * dated the same instant as the last of a page could never come. That device is being walked,
   * so it isn't checked for a hole.
   */
  eventsSince(
    have: Record<string, string>,
    limit = 500,
    digests?: Record<string, DeviceDigest>,
    after?: Record<string, string>,
  ): { events: GEvent[]; more: boolean; repair?: string[] } {
    const devices = this.db.query<{ device: string; n: number; ids: Uint8Array }, []>("SELECT device, n, ids FROM log_devices").all();
    const batch: GEvent[] = [];
    const repair: string[] = [];
    const sinceHlc = this.db.query<{ id: string; raw: string }, [string, string, number]>(
      "SELECT id, raw FROM events WHERE device = ? AND hlc > ? ORDER BY hlc, id LIMIT ?",
    );
    // A row value, so the (device, hlc, id) index serves it (as in lateButHarmless).
    const sinceEvent = this.db.query<{ id: string; raw: string }, [string, string, string, number]>(
      "SELECT id, raw FROM events WHERE device = ? AND (hlc, id) > (?, ?) ORDER BY hlc, id LIMIT ?",
    );
    for (const { device, n, ids } of devices) {
      const since = have[device];
      const place = since ? after?.[device] : undefined;
      const above = place ? sinceEvent.all(device, since!, place, limit + 1) : sinceHlc.all(device, since ?? "", limit + 1);
      const theirs = place ? undefined : digests?.[device];
      if (theirs && since && above.length <= limit) {
        // What we hold up to their frontier: everything, less what's above it.
        const ours = SetHash.from(ids);
        for (const row of above) ours.remove(row.id);
        // Only when we hold at least as much below their frontier can we fill their hole;
        // otherwise they are ahead of us and our own pull will catch up.
        if (ours.digest() !== theirs.h && n - above.length >= theirs.n) repair.push(device);
      }
      for (const row of above) batch.push(JSON.parse(row.raw) as GEvent);
    }
    batch.sort(compareEvents);
    return { events: batch.slice(0, limit), more: batch.length > limit, ...(repair.length ? { repair } : {}) };
  }

  /** Most recent ledger entries, newest first (only from devices that were active when they wrote). */
  ledger(limit = 100): (GEvent & { body: BodyOf<"ledger.recorded"> })[] {
    return this.db
      .query<{ raw: string }, [number]>("SELECT raw FROM events WHERE kind = 'ledger.recorded' ORDER BY hlc DESC, id DESC LIMIT ?")
      .all(limit * 2)
      .map((row) => JSON.parse(row.raw) as GEvent & { body: BodyOf<"ledger.recorded"> })
      .filter((event) => !this.rejection(event.id))
      .slice(0, limit);
  }

  /** Recent runs of one loop (or of all), newest first, from devices that were active when they wrote. */
  loopRuns(loop?: string, limit = 20): (GEvent & { body: BodyOf<"loop.ran"> })[] {
    const rows = loop
      ? this.db
          .query<{ raw: string }, [string, number]>(
            "SELECT raw FROM events WHERE kind = 'loop.ran' AND json_extract(raw, '$.body.loop') = ? ORDER BY hlc DESC, id DESC LIMIT ?",
          )
          .all(loop, limit * 2)
      : this.db
          .query<{ raw: string }, [number]>("SELECT raw FROM events WHERE kind = 'loop.ran' ORDER BY hlc DESC, id DESC LIMIT ?")
          .all(limit * 2);
    return rows
      .map((row) => JSON.parse(row.raw) as GEvent & { body: BodyOf<"loop.ran"> })
      .filter((event) => !this.rejection(event.id))
      .slice(0, limit);
  }

  /** The latest scheduled slot a device has recorded for a loop (null: it never ran on schedule). */
  lastSlot(loop: string, device: string): number | null {
    return this.db.query<{ slot: number }, [string, string]>("SELECT slot FROM v_slots WHERE loop = ? AND device = ?").get(loop, device)?.slot ?? null;
  }

  /**
   * How many accepted ledger entries of one resource were recorded since `sinceMs` (by their own clocks):
   * an exact count, whatever else fills the ledger (the day's budget of extra attempts is counted this way).
   * With `detail`, only those whose detail is that (a key's uses by one VM: `sandbox:<id>`).
   */
  ledgerCount(resource: string, sinceMs: number, detail?: string): number {
    const since = `${String(Math.max(0, Math.floor(sinceMs))).padStart(15, "0")}.000000`;
    const sql = `SELECT COUNT(*) AS n FROM events e LEFT JOIN v_rejected r ON r.id = e.id
         WHERE e.kind = 'ledger.recorded' AND e.hlc >= ? AND json_extract(e.raw, '$.body.resource') = ? AND r.id IS NULL`;
    if (detail === undefined) return this.db.query<{ n: number }, [string, string]>(sql).get(since, resource)!.n;
    return this.db.query<{ n: number }, [string, string, string]>(`${sql} AND json_extract(e.raw, '$.body.detail') = ?`).get(since, resource, detail)!.n;
  }

  /** Devices caught signing two different histories (a stolen key, or worse). */
  forks(): string[] {
    return this.db
      .query<{ k: string }, []>("SELECT k FROM v_state WHERE k LIKE 'fork:%' ORDER BY k")
      .all()
      .map((row) => row.k.slice("fork:".length));
  }

  event(id: string): GEvent | null {
    const raw = this.db.query<{ raw: string }, [string]>("SELECT raw FROM events WHERE id = ?").get(id)?.raw;
    return raw ? (JSON.parse(raw) as GEvent) : null;
  }

  /**
   * Whether a connector was ever installed with a manifest that says its answers are your private data: any of its
   * connector.set events in the log, by its id. One removed since, or installed again without the mark, still was.
   */
  connectorWasPrivate(id: string): boolean {
    return (
      this.db
        .query<{ one: number }, [string]>("SELECT 1 AS one FROM events WHERE kind = 'connector.set' AND json_extract(raw, '$.body.id') = ? AND json_extract(raw, '$.body.manifest.private') = 1 LIMIT 1")
        .get(id) !== null
    );
  }

  /**
   * The loops new mail ever woke, by name: any loop.wakes of one in the log with a mail wake. One removed since, or set
   * again without it, still was.
   */
  loopsMailWoke(): string[] {
    return this.db
      .query<{ name: string }, []>(
        "SELECT DISTINCT json_extract(e.raw, '$.body.name') AS name FROM events e WHERE e.kind = 'loop.wakes' AND EXISTS (SELECT 1 FROM json_each(e.raw, '$.body.wakes') w WHERE json_extract(w.value, '$.kind') = 'mail')",
      )
      .all()
      .map((row) => row.name);
  }

  /** What every loop's task ever called, by the loop's name: any loop.set of one in the log with a call task. */
  loopCalls(): { name: string; connector: string }[] {
    return this.db
      .query<{ name: string; connector: unknown }, []>(
        "SELECT DISTINCT json_extract(raw, '$.body.name') AS name, json_extract(raw, '$.body.task.connector') AS connector FROM events WHERE kind = 'loop.set' AND json_extract(raw, '$.body.task.kind') = 'call'",
      )
      .all()
      .flatMap((row) => (typeof row.connector === "string" ? [{ name: row.name, connector: row.connector }] : []));
  }

  eventCount(): number {
    return this.loggedCount();
  }

  /** Hash of the materialized state. Equal digests ⇒ equal minds. */
  digest(): string {
    // Changes only when another connection commits (this one's writes clear the cache instead).
    const version = this.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
    if (this.stateDigest?.version === version) return this.stateDigest.digest;
    const dump = {
      state: this.db.query("SELECT k, v FROM v_state WHERE k != 'tail' ORDER BY k").all(),
      devices: this.db.query("SELECT * FROM v_devices ORDER BY id").all(),
      memories: this.db.query("SELECT * FROM v_memories ORDER BY id").all(),
      lww: this.db.query("SELECT * FROM v_lww ORDER BY k").all(),
      grants: this.db.query("SELECT * FROM v_grants ORDER BY kid, device").all(),
      rejected: this.db.query("SELECT * FROM v_rejected ORDER BY id").all(),
      // Only once there's a skill: a mind without one keeps the digest it always had (and an older node's).
      ...(this.db.query("SELECT 1 FROM v_skills LIMIT 1").get()
        ? {
            skills: this.db.query("SELECT * FROM v_skills ORDER BY id").all(),
            skillVersions: this.db.query("SELECT * FROM v_skill_versions ORDER BY id").all(),
            skillUses: this.db.query("SELECT * FROM v_skill_uses ORDER BY skill, run").all(),
          }
        : {}),
    };
    this.stateDigest = { version, digest: sha256B64u(canonical(dump as unknown as Json)) };
    return this.stateDigest.digest;
  }
}

/** One of your rules as the mind holds it: as written, when it was set and from which device of yours. */
export interface RuleRecord {
  name: string;
  rule: Json;
  hlc: string;
  via: string | null;
}

/** Your grant for one node to hand tasks to another's agents, as the log holds it (core's readHandoffTerms reads `terms`). */
export interface HandoffGrantRecord {
  from: string;
  to: string;
  terms: Json;
  hlc: string;
  /** The device of yours it was given from (absent: a terminal on a node). */
  via: string | null;
  /** The full node that recorded it (its event's signer): its grants end when it is revoked. */
  by: string;
}

/** A grant's value in the log's last-writer-wins view. */
type HandoffGrantValue = { from: string; to: string; terms: Json; via?: string };

/** A session on a Mac's own screen, as the log holds it (store.screenSessions; core's screenSession says where it stands). */
export interface ScreenSessionRecord {
  id: string;
  /** The Mac it is on. */
  node: string;
  why: string;
  minutes: number;
  askedAt: number;
  /** The node that asked for it. */
  askedBy: string;
  decision: { verdict: "allowed" | "denied"; at: number; via: string | null } | null;
  endedAt: number | null;
}

/** One version of a skill, as the log's event wrote it. Its words (`doc`) are as written: the reader checks them. */
export interface SkillVersionRecord {
  id: string;
  skill: string;
  n: number;
  /** The head it replaced. */
  prev: string | null;
  doc: Json;
  trust: string;
  by: string;
  run: string | null;
  via: string | null;
  /** Where it came from, as its event says (the run and why it's untrusted, the agent that proposed it). */
  source: string | null;
  hlc: string;
  approvedHlc: string | null;
}

/** A skill as the mind holds it: its head, its marks, its track record, every version. */
export interface SkillRecord {
  id: string;
  head: string;
  createdHlc: string;
  /** When it was last written, approved, rolled back or used. */
  touchedHlc: string;
  uses: number;
  passed: number;
  failed: number;
  chats: number;
  usedHlc: string | null;
  locked: boolean;
  retired: boolean;
  /** When it was last marked stale (it is stale while that's after touchedHlc). */
  staleHlc: string | null;
  versions: SkillVersionRecord[];
}

export interface SkillUseRecord {
  skill: string;
  run: string;
  version: string;
  hlc: string;
  status: string | null;
}

interface SkillRow {
  id: string;
  head: string;
  created_hlc: string;
  touched_hlc: string;
  uses: number;
  passed: number;
  failed: number;
  chats: number;
  used_hlc: string | null;
}

interface SkillVersionRow {
  id: string;
  skill: string;
  n: number;
  prev: string | null;
  doc: string;
  trust: string;
  author: string;
  run: string | null;
  via: string | null;
  source: string | null;
  hlc: string;
  approved_hlc: string | null;
}

const toSkillVersion = (row: SkillVersionRow): SkillVersionRecord => ({
  id: row.id,
  skill: row.skill,
  n: row.n,
  prev: row.prev,
  doc: JSON.parse(row.doc) as Json,
  trust: row.trust,
  by: row.author,
  run: row.run,
  via: row.via,
  source: row.source,
  hlc: row.hlc,
  approvedHlc: row.approved_hlc,
});

export const isFullNode = (device: Device | null): device is Device =>
  !!device && device.kind === "node" && device.role === "full" && !device.revokedHlc;

interface DeviceRow {
  id: string;
  name: string;
  kind: string;
  role: string;
  box: string | null;
  scopes: string;
  enrolled_by: string;
  enrolled_hlc: string;
  revoked_hlc: string | null;
  profile: string | null;
  profile_hlc: string | null;
}

const toDevice = (row: DeviceRow): Device => ({
  id: row.id,
  name: row.name,
  kind: row.kind as Device["kind"],
  role: row.role as Device["role"],
  box: row.box,
  scopes: JSON.parse(row.scopes) as Scope[],
  enrolledBy: row.enrolled_by,
  enrolledHlc: row.enrolled_hlc,
  revokedHlc: row.revoked_hlc,
  profile: row.profile ? (JSON.parse(row.profile) as Device["profile"]) : null,
});

interface MemoryRow {
  id: string;
  text: string;
  tags: string;
  device: string;
  via: string | null;
  trust: string;
  hlc: string;
}

interface LwwRow {
  k: string;
  hlc: string;
  eid: string;
  device: string;
  v: string | null;
}

const toLww = <T>(row: LwwRow): LwwEntry<T> => ({
  key: row.k,
  hlc: row.hlc,
  eid: row.eid,
  device: row.device,
  value: row.v === null ? null : (JSON.parse(row.v) as T),
});
