import {
  approvalProof,
  pairedNodeProof,
  b64u,
  encodeInvite,
  INVITE_TTL_MS,
  type Invite,
  isClientId,
  isNodeId,
  isStrictNodeId,
  newInvite,
  type NodeIdentity,
  type PairingView,
  pairProof,
  PairRequest,
  proofMatches,
  randomBytes,
  sasCode,
  type Scope,
  SSO_APPROVAL_TTL_MS,
  type SsoProvider,
  statusProof,
} from "@invincible/core";
import { enrollDevice, type LedgerStore } from "@invincible/ledger";

interface PendingRequest {
  device: string;
  name: string;
  kind: "node" | "client";
  box?: string;
  endpoint?: string;
  sas: string;
  requestedAt: number;
  status: "pending" | "approved" | "rejected";
}

interface InviteRecord {
  invite: Invite;
  secret: Uint8Array;
  scopes?: Scope[];
  /** The device is one others speak through (core's TEAM_SCOPE), enrolled with no scope. */
  team?: true;
  expiresAt: number;
  requests: Map<string, PendingRequest>;
  /** A second device used the same invite: possible interception. Nothing on it can be approved. */
  conflict: boolean;
  done: boolean;
}

/** A device enrolled by signing in (Easy Connect) that asks for the scopes a sign-in never grants by itself. */
interface ScopeRequest {
  device: string;
  name: string;
  via: SsoProvider;
  scopes: Scope[];
  sas: string;
  requestedAt: number;
  expiresAt: number;
  status: "pending" | "approved" | "rejected";
}

export class PairingError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * The approving side of pairing. Invites live only in this process's memory:
 * restarting the daemon invalidates every outstanding invite.
 */
export class PairingHost {
  private readonly invites = new Map<string, InviteRecord>();
  /** Easy Connect's asks for more, by id ("sso.…"): listed, approved and rejected with the pairings, where you decide them. */
  private readonly asks = new Map<string, ScopeRequest>();

  constructor(
    private readonly store: LedgerStore,
    private readonly identity: NodeIdentity,
    private readonly endpoint: string,
    private readonly now: () => number = Date.now,
    private readonly onEnrolled: (device: string) => void = () => {},
  ) {}

  /** `team`: the device is one others speak through (core's TEAM_SCOPE), and is enrolled with no scope: approving it says so (approve). */
  createInvite(kind: "node" | "client", opts: { scopes?: Scope[]; origin?: string; team?: boolean } = {}) {
    const fleet = this.store.fleet;
    if (!fleet) throw new PairingError("no fleet yet");
    this.sweep();
    const { invite, secret } = newInvite(this.endpoint, fleet, kind);
    const expiresAt = this.now() + INVITE_TTL_MS;
    if (opts.team && (kind !== "client" || opts.scopes?.length)) throw new PairingError("a device others speak through is paired with no scope of its own");
    this.invites.set(invite.i, { invite, secret, scopes: opts.team ? [] : opts.scopes, ...(opts.team ? { team: true as const } : {}), expiresAt, requests: new Map(), conflict: false, done: false });
    const text = encodeInvite(invite);
    const url = opts.origin ? `${opts.origin.replace(/\/$/, "")}/#pair=${text}` : null;
    return { invite: text, url, expiresAt, id: invite.i };
  }

  private record(inviteId: string): InviteRecord {
    const record = this.invites.get(inviteId);
    if (!record || record.expiresAt <= this.now()) throw new PairingError("invite unknown or expired", 404);
    return record;
  }

  /** Unauthenticated endpoint: the joiner proves possession of the invite secret. */
  request(raw: unknown): { status: "pending"; sas: string } {
    const req = PairRequest.parse(raw);
    const record = this.record(req.invite);
    if (record.done) throw new PairingError("invite already used", 409);
    const { proof, ...fields } = req;
    if (!proofMatches(pairProof(record.secret, fields), proof)) throw new PairingError("invalid invite proof", 403);
    if (req.kind !== record.invite.k) throw new PairingError(`this invite is for a ${record.invite.k}`);
    if (req.kind === "node" && (!isNodeId(req.device) || !req.box)) throw new PairingError("nodes must present an ed25519 id and box key");
    // A key that fails the strict rule (a small-order or mixed-order point, or one written two ways) is never enrolled:
    // its signatures could be forged (core's isStrictNodeId; the lead's word of 27 November 2026).
    if (req.kind === "node" && !isStrictNodeId(req.device)) throw new PairingError("that node's key isn't one a node may have: it fails Ed25519's strict rule");
    if (req.kind === "client" && !isClientId(req.device)) throw new PairingError("clients must present a P-256 id");
    if (this.store.device(req.device)) throw new PairingError("device already enrolled", 409);

    const existing = record.requests.get(req.device);
    // A second device, or the same device id presenting different keys or details,
    // means someone else is holding this invite. Lock it.
    const changed =
      existing &&
      (existing.name !== req.name || existing.kind !== req.kind || existing.box !== req.box || existing.endpoint !== req.endpoint);
    if ((!existing && record.requests.size > 0) || changed) {
      record.conflict = true;
      for (const pending of record.requests.values()) pending.status = "rejected";
      throw new PairingError("invite was used by two devices: possible interception; create a new invite", 409);
    }
    const sas = sasCode(record.secret, record.invite.f, req.device);
    if (!existing) {
      record.requests.set(req.device, {
        device: req.device,
        name: req.name,
        kind: req.kind,
        ...(req.box ? { box: req.box } : {}),
        ...(req.endpoint ? { endpoint: req.endpoint } : {}),
        sas,
        requestedAt: this.now(),
        status: "pending",
      });
    }
    return { status: "pending", sas };
  }

  /** Unauthenticated endpoint: the joiner polls with a proof bound to its device id. */
  status(inviteId: string, device: string, proof: string) {
    const record = this.record(inviteId);
    if (!proofMatches(statusProof(record.secret, inviteId, device), proof)) throw new PairingError("invalid status proof", 403);
    const pending = record.requests.get(device);
    if (!pending) throw new PairingError("no such request", 404);
    if (pending.status !== "approved") return { status: pending.status };
    return {
      status: "approved" as const,
      fleet: record.invite.f,
      approval: approvalProof(record.secret, inviteId, device, record.invite.f),
      node: this.identity.id,
      nodeProof: pairedNodeProof(record.secret, inviteId, device, this.identity.id),
    };
  }

  /**
   * A device just enrolled by signing in, with fewer scopes than its policy names: the rest wait here for your approval
   * from a device that holds fleet:admin, beside the pairings (one ask per device; a new one replaces it). Its code is
   * shown on the device that asks and in Needs you: approve only where both read the same. In memory, as invites are:
   * a restart forgets the ask, and the device keeps what it was granted at once.
   */
  awaitScopes(req: { device: string; name: string; via: SsoProvider; scopes: Scope[] }): { code: string; expiresAt: number } {
    this.sweep();
    for (const [id, ask] of this.asks) if (ask.device === req.device) this.asks.delete(id);
    const bytes = randomBytes(4);
    const n = (((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0) % 1_000_000;
    const digits = n.toString().padStart(6, "0");
    const code = `${digits.slice(0, 3)} ${digits.slice(3)}`;
    const requestedAt = this.now();
    const expiresAt = requestedAt + SSO_APPROVAL_TTL_MS;
    this.asks.set(`sso.${b64u(randomBytes(18))}`, { device: req.device, name: req.name, via: req.via, scopes: [...req.scopes], sas: code, requestedAt, expiresAt, status: "pending" });
    return { code, expiresAt };
  }

  pending(): PairingView[] {
    this.sweep();
    const out: PairingView[] = [];
    for (const [id, ask] of this.asks) {
      if (ask.status !== "pending") continue;
      out.push({ invite: id, device: ask.device, name: ask.name, kind: "client", sas: ask.sas, requestedAt: ask.requestedAt, conflict: false, via: ask.via, scopes: [...ask.scopes] });
    }
    for (const record of this.invites.values()) {
      for (const r of record.requests.values()) {
        if (r.status !== "pending") continue;
        out.push({
          invite: record.invite.i,
          device: r.device,
          name: r.name,
          kind: r.kind,
          sas: r.sas,
          requestedAt: r.requestedAt,
          conflict: record.conflict,
          ...(record.team ? { team: true as const } : {}),
        });
      }
    }
    return out;
  }

  /**
   * `approver`: the scopes of whoever approves. An Easy Connect ask grants only what its approver holds itself, as an
   * invite carries only what its maker holds (the re-check of 29 November 2026, N3); one it can't grant in full waits on.
   * `bare`: others speak through that device since it asked (core's TEAM_SCOPE): it holds none, and its ask is rejected.
   * Answers whether the device is one others speak through, as its invite said.
   */
  approve(inviteId: string, device: string, approver: { scopes: readonly string[]; bare?: boolean }): { team: boolean } {
    const ask = this.asks.get(inviteId);
    if (ask) {
      if (ask.device !== device || ask.status !== "pending" || ask.expiresAt <= this.now()) throw new PairingError("nothing to approve", 404);
      if (approver.bare) {
        ask.status = "rejected";
        throw new PairingError("others speak through that device: it holds no scope of its own", 409);
      }
      const beyond = ask.scopes.filter((scope) => !approver.scopes.includes(scope));
      if (beyond.length) throw new PairingError(`this device can't grant what it doesn't hold: ${beyond.join(", ")}`, 403);
      // Granted to the device as it stands now: revoked meanwhile, nothing is.
      const active = this.store.activeDevice(device);
      if (!active) {
        ask.status = "rejected";
        throw new PairingError("that device was revoked: nothing to approve", 409);
      }
      this.store.emit(this.identity, "device.scoped", { device, scopes: [...new Set([...active.scopes, ...ask.scopes])] });
      ask.status = "approved";
      this.onEnrolled(device);
      return { team: false };
    }
    const record = this.record(inviteId);
    const pending = record.requests.get(device);
    if (!pending || pending.status !== "pending") throw new PairingError("nothing to approve", 404);
    if (record.conflict) throw new PairingError("invite is in conflict; it cannot be approved", 409);
    enrollDevice(this.store, this.identity, {
      device,
      name: pending.name,
      kind: pending.kind,
      ...(pending.box ? { box: pending.box } : {}),
      ...(record.scopes ? { scopes: record.scopes } : {}),
    });
    pending.status = "approved";
    record.done = true;
    this.onEnrolled(device);
    return { team: record.team === true };
  }

  reject(inviteId: string, device: string): void {
    const ask = this.asks.get(inviteId);
    if (ask) {
      if (ask.device === device && ask.status === "pending") ask.status = "rejected";
      return;
    }
    const pending = this.record(inviteId).requests.get(device);
    if (pending) pending.status = "rejected";
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, record] of this.invites) if (record.expiresAt + 60_000 < now) this.invites.delete(id);
    for (const [id, ask] of this.asks) if (ask.expiresAt <= now || (ask.status !== "pending" && ask.requestedAt + 60_000 < now)) this.asks.delete(id);
  }
}
