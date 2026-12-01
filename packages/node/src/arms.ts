import type { Database } from "bun:sqlite";
import { APP_ARM_PREFIX, randomId, type RouteScope, sha256B64u } from "@invincible/core";

/*
 * Arm tokens: how coding agents (Claude Code, OpenCode, Codex, Hermes, T3 Code)
 * talk to the primary through the MCP server, with least privilege.
 *
 * An arm may read and write memory (tagged as *agent*, never *owner*), run
 * sandboxes, read the ledger and ask for secrets. It can never touch the vault,
 * devices, providers or the gateway: those scopes are refused at mint time.
 * Tokens are node-local, stored as hashes, valid on the loopback listener only.
 */

export const ARM_DEFAULT_SCOPES: RouteScope[] = ["mind:read", "mind:write", "sandbox", "vault:read", "chat", "connect"];
export const ARM_FORBIDDEN_SCOPES: RouteScope[] = ["vault:write", "fleet:admin", "gateway:mint", "brain:write"];

/** The primary itself, when its own chat runs tools: an agent's name no minted agent may take. */
export const PRIMARY_ARM = "primary";
export const ARM_LABEL = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export interface ArmInfo {
  label: string;
  scopes: RouteScope[];
  createdAt: number;
}

export class ArmTokens {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS arm_tokens (
      label TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  }

  /** Mint (or re-mint, replacing the old token) a credential for one arm. */
  mint(label: string, scopes: RouteScope[] = ARM_DEFAULT_SCOPES): { token: string; info: ArmInfo } {
    if (!ARM_LABEL.test(label)) throw new Error("arm labels are lowercase letters, digits, . _ - (max 48)");
    if (label === PRIMARY_ARM) throw new Error(`"${PRIMARY_ARM}" is your agent itself (its tools in chat); choose another name`);
    if (label.startsWith("team.")) throw new Error(`"${label}" is reserved for Invincible's internal workers; choose another name`);
    if (label.startsWith(APP_ARM_PREFIX)) throw new Error(`"${label}" is reserved for the apps you connect; choose another name`);
    const forbidden = scopes.filter((s) => ARM_FORBIDDEN_SCOPES.includes(s));
    if (forbidden.length) throw new Error(`arms may never hold: ${forbidden.join(", ")}`);
    const token = `arm_${randomId(32)}`;
    this.db
      .query(
        `INSERT INTO arm_tokens (label, hash, scopes, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (label) DO UPDATE SET hash = excluded.hash, scopes = excluded.scopes, created_at = excluded.created_at`,
      )
      .run(label, sha256B64u(token), JSON.stringify([...new Set(scopes)]), this.now());
    return { token, info: this.get(label)! };
  }

  /** Change an arm's scopes and keep its token (granting connect, say). */
  grant(label: string, add: RouteScope[] = [], remove: RouteScope[] = []): ArmInfo {
    const current = this.get(label);
    if (!current) throw new Error(`no agent named ${label}`);
    const forbidden = add.filter((s) => ARM_FORBIDDEN_SCOPES.includes(s));
    if (forbidden.length) throw new Error(`arms may never hold: ${forbidden.join(", ")}`);
    const scopes = [...new Set([...current.scopes.filter((s) => !remove.includes(s)), ...add.filter((s) => !remove.includes(s))])];
    this.db.query("UPDATE arm_tokens SET scopes = ? WHERE label = ?").run(JSON.stringify(scopes), label);
    return this.get(label)!;
  }

  verify(token: string): ArmInfo | null {
    if (!/^arm_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = this.db.query<Row, [string]>("SELECT * FROM arm_tokens WHERE hash = ?").get(sha256B64u(token));
    // Tokens minted before workers existed must not acquire an internal worker's identity; nor one minted
    // before its own name was reserved, the primary's: what it alone may do is decided by that name.
    // An app's name too (`app.`): an app is a grant of the authorization server's, never an arm token.
    if (row?.label.startsWith("team.") || row?.label.startsWith(APP_ARM_PREFIX) || row?.label === PRIMARY_ARM) return null;
    return row ? toInfo(row) : null;
  }

  get(label: string): ArmInfo | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM arm_tokens WHERE label = ?").get(label);
    return row ? toInfo(row) : null;
  }

  list(): ArmInfo[] {
    return this.db.query<Row, []>("SELECT * FROM arm_tokens ORDER BY label").all().map(toInfo);
  }

  revoke(label: string): boolean {
    return this.db.query("DELETE FROM arm_tokens WHERE label = ?").run(label).changes > 0;
  }
}

interface Row {
  label: string;
  hash: string;
  scopes: string;
  created_at: number;
}

const toInfo = (row: Row): ArmInfo => ({ label: row.label, scopes: JSON.parse(row.scopes) as RouteScope[], createdAt: row.created_at });

/** The run every sandbox an arm creates belongs to: it may clean those up, nothing else. */
export const armRun = (label: string) => `arm.${label}`;
