import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  b64u,
  CLIENT_DEFAULT_SCOPES,
  clientIdentity,
  type GEvent,
  HlcClock,
  newClientSecret,
  newNodeIdentity,
  type NodeIdentity,
  type Prov,
  signEvent,
  signWord,
  ssoPolicyDigest,
  ssoPolicyFromInput,
  ssoSecretName,
  SsoSetInput,
  wordDigest,
  WORDS_SIGNED_FROM,
} from "@invincible/core";
import {
  deleteSsoVaultRecord,
  enrollDevice,
  foundFleet,
  LedgerStore,
  readVerifiedSsoConfig,
  Vault,
  writeSsoVaultRecord,
} from "../src/index.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const allEvents = (store: LedgerStore): GEvent[] => store.eventsSince({}, 100_000).events;

function syncInto(from: LedgerStore, to: LedgerStore): void {
  for (;;) {
    const { events, more } = from.eventsSince(to.frontier(), 7);
    to.ingest(events);
    if (!more) return;
  }
}

function fleet(now?: () => number) {
  const a = newNodeIdentity();
  const b = newNodeIdentity();
  const storeA = new LedgerStore(":memory:", now ? new HlcClock(now) : undefined);
  foundFleet(storeA, a, { fleetName: "homelab", nodeName: "alpha" });
  enrollDevice(storeA, a, { device: b.id, name: "beta", kind: "node", box: b64u(b.boxPublic) });
  const storeB = new LedgerStore(":memory:", now ? new HlcClock(now) : undefined);
  storeB.expectFleet(storeA.fleet!);
  syncInto(storeA, storeB);
  return { a, b, storeA, storeB };
}

function forged(store: LedgerStore, signer: NodeIdentity, kind: string, body: unknown, prov?: Prov): GEvent {
  return signEvent(
    { v: 2, fleet: store.fleet!, hlc: store.clock.tick(), device: signer.id, prev: store.head(signer.id), kind, body: body as never, ...(prov ? { prov } : {}) },
    signer,
  );
}

const YOURS: Prov = { trust: "owner" };

const googlePolicy = ssoPolicyFromInput(
  SsoSetInput.parse({
    provider: "google",
    clientId: "1234567890-fake.apps.googleusercontent.com",
    allowed: [{ email: "owner@example.test" }],
  }),
);
const cloudflarePolicy = ssoPolicyFromInput(
  SsoSetInput.parse({
    provider: "cloudflare",
    teamDomain: "example-team",
    aud: ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
    allowedEmails: ["owner@example.test"],
  }),
);
const githubPolicy = ssoPolicyFromInput(
  SsoSetInput.parse({
    provider: "github",
    clientId: "Iv1.0123456789abcdef",
    allowed: [{ id: 583231, label: "owner" }],
  }),
);

describe("Easy Connect SSO events in the ledger", () => {
  test("PROPERTY: sso.set and sso.removed converge in any order with duplicates and rebuild identically", () => {
    let now = Date.UTC(2026, 10, 29, 12, 0);
    const { a, b, storeA, storeB } = fleet(() => (now += 10));

    storeA.emit(
      a,
      "sso.set",
      { provider: "google", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );
    storeB.emit(
      b,
      "sso.set",
      { provider: "cloudflare", enabled: true, scopes: ["mind:read", "chat"], policyDigest: ssoPolicyDigest(cloudflarePolicy), secret: ssoSecretName("cloudflare") },
      YOURS,
    );
    storeA.emit(
      a,
      "sso.set",
      { provider: "github", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: ssoPolicyDigest(githubPolicy), secret: ssoSecretName("github") },
      YOURS,
    );
    storeB.emit(b, "sso.removed", { provider: "github" }, YOURS);
    storeA.emit(
      a,
      "sso.set",
      { provider: "google", enabled: false, scopes: ["mind:read"], policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );

    syncInto(storeA, storeB);
    syncInto(storeB, storeA);
    expect(storeA.digest()).toBe(storeB.digest());
    expect(storeA.ssoProviders().map((p) => [p.provider, p.enabled])).toEqual([
      ["cloudflare", true],
      ["google", false],
    ]);
    expect(storeA.ssoProvider("github")).toBeNull();

    const everything = allEvents(storeA);
    for (let seed = 1; seed <= 10; seed++) {
      const random = rng(seed);
      const replica = new LedgerStore(":memory:");
      replica.expectFleet(storeA.fleet!);
      const order = shuffle([...everything, ...everything.slice(0, 6)], random);
      for (let i = 0; i < order.length; i += 1 + Math.floor(random() * 5)) replica.ingest(order.slice(i, i + 5));
      replica.ingest(order);
      expect(replica.digest()).toBe(storeA.digest());
      replica.rebuild();
      expect(replica.digest()).toBe(storeA.digest());
      expect(replica.ssoProviders()).toEqual(storeA.ssoProviders());
      replica.close();
    }
  });

  test("migrates a schema version 10 replica holding sso.set/sso.removed to version 11 deterministically", () => {
    const dir = mkdtempSync(join(tmpdir(), "inv-sso-mig-"));
    try {
      const dbPath = join(dir, "ledger.db");
      const a = newNodeIdentity();
      const store = new LedgerStore(dbPath);
      expect(store.schemaVersion()).toBe(11);
      foundFleet(store, a, { fleetName: "homelab", nodeName: "alpha" });
      store.emit(
        a,
        "sso.set",
        { provider: "google", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
        YOURS,
      );
      const expectedDigest = store.digest();
      store.close();

      // Simulate a v10 replica that received sso.set before knowing the kind: no v_lww row for sso:google, user_version = 10.
      const raw = new Database(dbPath);
      raw.exec("DELETE FROM v_lww WHERE k LIKE 'sso:%'");
      raw.exec("PRAGMA user_version = 10");
      raw.close();

      const upgraded = new LedgerStore(dbPath);
      expect(upgraded.schemaVersion()).toBe(11);
      expect(upgraded.ssoProvider("google")?.enabled).toBe(true);
      expect(upgraded.digest()).toBe(expectedDigest);
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("authorization rules: full nodes only, owner trust only, never gateway:mint, matching secret name", () => {
    const { a, storeA } = fleet();
    const limited = newNodeIdentity();
    storeA.emit(a, "device.enrolled", { device: limited.id, name: "arm-node", kind: "node", role: "limited", box: b64u(limited.boxPublic), scopes: ["mind:read"] });

    // Limited node cannot record sso.set or sso.removed
    const limSet = forged(
      storeA,
      limited,
      "sso.set",
      { provider: "google", enabled: true, scopes: ["mind:read"], policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );
    storeA.ingest([limSet]);
    expect(storeA.rejection(limSet.id)).toBe("only full nodes may record SSO config");
    expect(storeA.ssoProvider("google")).toBeNull();

    // Missing prov, agent prov, untrusted prov all rejected
    for (const badProv of [undefined, { trust: "agent" as const }, { trust: "untrusted" as const }]) {
      const ev = forged(
        storeA,
        a,
        "sso.set",
        { provider: "google", enabled: true, scopes: ["mind:read"], policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
        badProv,
      );
      storeA.ingest([ev]);
      expect(storeA.rejection(ev.id)).toBe("SSO config is your word alone");
    }

    // gateway:mint forbidden even when forged directly into log
    const mintEv = forged(
      storeA,
      a,
      "sso.set",
      { provider: "google", enabled: true, scopes: ["mind:read", "gateway:mint"], policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );
    storeA.ingest([mintEv]);
    expect(storeA.rejection(mintEv.id)).toBe("SSO cannot grant gateway:mint");

    // Mismatched secret name rejected
    const wrongSecret = forged(
      storeA,
      a,
      "sso.set",
      { provider: "google", enabled: true, scopes: ["mind:read"], policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("github") },
      YOURS,
    );
    storeA.ingest([wrongSecret]);
    expect(storeA.rejection(wrongSecret.id)).toBe("SSO secret name must match its provider");
    expect(storeA.ssoProvider("google")).toBeNull();
  });

  test("word.signed enforcement at WORDS_SIGNED_FROM protects sso.set and sso.removed", () => {
    let now = WORDS_SIGNED_FROM + 10_000;
    const { a, storeA } = fleet(() => (now += 100));
    const adminClient = clientIdentity(newClientSecret());
    const readerClient = clientIdentity(newClientSecret());
    enrollDevice(storeA, a, { device: adminClient.id, name: "Owner Phone", kind: "client", scopes: CLIENT_DEFAULT_SCOPES });
    enrollDevice(storeA, a, { device: readerClient.id, name: "Read-Only Tablet", kind: "client", scopes: ["mind:read"] });

    const body = {
      provider: "google" as const,
      enabled: true,
      scopes: CLIENT_DEFAULT_SCOPES,
      policyDigest: ssoPolicyDigest(googlePolicy),
      secret: ssoSecretName("google"),
    };

    // Without word.signed companion: rejected
    const unsigned = forged(storeA, a, "sso.set", body, { trust: "owner", via: adminClient.id });
    storeA.ingest([unsigned]);
    expect(storeA.rejection(unsigned.id)).toContain("companion");
    expect(storeA.ssoProvider("google")).toBeNull();

    // Signed by a client lacking fleet:admin: rejected
    const companionOf = (signer: ReturnType<typeof clientIdentity>, stmt: { v: 1; fleet: string; kind: string; digest: string; nonce: string; at: number }) => ({
      v: stmt.v,
      device: signer.id,
      nonce: stmt.nonce,
      at: stmt.at,
      kind: stmt.kind,
      digest: stmt.digest,
      sig: signWord(signer, stmt),
    });

    const readerStmt = { v: 1 as const, fleet: storeA.fleet!, kind: "sso.set", digest: wordDigest(body), nonce: "nonce-reader-000001", at: now };
    storeA.emit(a, "word.signed", companionOf(readerClient, readerStmt));
    const byReader = forged(storeA, a, "sso.set", body, { trust: "owner", via: readerClient.id });
    storeA.ingest([byReader]);
    expect(storeA.rejection(byReader.id)).toContain("may say it");

    // Signed by admin client, but body policyDigest tampered after signing: rejected
    const tamperedBody = { ...body, policyDigest: "B".repeat(43) };
    const mismatchStmt = { v: 1 as const, fleet: storeA.fleet!, kind: "sso.set", digest: wordDigest(body), nonce: "nonce-mismatch-0001", at: now };
    storeA.emit(a, "word.signed", companionOf(adminClient, mismatchStmt));
    const tampered = forged(storeA, a, "sso.set", tamperedBody, { trust: "owner", via: adminClient.id });
    storeA.ingest([tampered]);
    expect(storeA.rejection(tampered.id)).toContain("another word");

    // Signed cleanly by admin client: accepted!
    const validNonce = "nonce-admin-valid01";
    const okStmt = { v: 1 as const, fleet: storeA.fleet!, kind: "sso.set", digest: wordDigest(body), nonce: validNonce, at: now };
    storeA.emit(a, "word.signed", companionOf(adminClient, okStmt));
    const okEv = storeA.emit(a, "sso.set", body, { trust: "owner", via: adminClient.id });
    expect(storeA.rejection(okEv.id)).toBeNull();
    expect(storeA.ssoProvider("google")?.policyDigest).toBe(body.policyDigest);

    // Replaying the same nonce for sso.removed: rejected!
    const rmBody = { provider: "google" as const };
    const replayStmt = { v: 1 as const, fleet: storeA.fleet!, kind: "sso.removed", digest: wordDigest(rmBody), nonce: validNonce, at: now };
    storeA.emit(a, "word.signed", companionOf(adminClient, replayStmt));
    const replayed = forged(storeA, a, "sso.removed", rmBody, { trust: "owner", via: adminClient.id });
    storeA.ingest([replayed]);
    expect(storeA.rejection(replayed.id)).toContain("nonce was used");

    // Fresh nonce for sso.removed: accepted!
    const rmStmt = { v: 1 as const, fleet: storeA.fleet!, kind: "sso.removed", digest: wordDigest(rmBody), nonce: "nonce-admin-rm-0002", at: now };
    storeA.emit(a, "word.signed", companionOf(adminClient, rmStmt));
    const rmEv = storeA.emit(a, "sso.removed", rmBody, { trust: "owner", via: adminClient.id });
    expect(storeA.rejection(rmEv.id)).toBeNull();
    expect(storeA.ssoProvider("google")).toBeNull();
  });
});

describe("Easy Connect Vault sealing & policyDigest tamper fail-closed", () => {
  test("seals policy + secret with origin pin, zero hint leak, and verifies cleanly across synced full nodes", () => {
    const { a, b, storeA, storeB } = fleet();
    const vaultA = new Vault(storeA, a);
    const vaultB = new Vault(storeB, b);

    const info = writeSsoVaultRecord(vaultA, { policy: googlePolicy, clientSecret: "FAKE-google-secret-9999" });
    expect(info.origin).toBe("https://oauth2.googleapis.com");
    // Trailing `"v":1}` guarantees plaintext hint never reveals secret or email chars
    expect(info.hint).not.toContain("9999");
    expect(info.hint).not.toContain("test");
    storeA.emit(
      a,
      "sso.set",
      { provider: "google", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );

    // Sync to full node B — B decrypts and verifies identically
    syncInto(storeA, storeB);
    const verified = readVerifiedSsoConfig(storeB, vaultB, "google");
    expect(verified.status).toBe("ok");
    if (verified.status === "ok") {
      expect(verified.enabled).toBe(true);
      expect(verified.policy).toEqual(googlePolicy);
      expect(verified.clientSecret).toBe("FAKE-google-secret-9999");
    }

    // Delete cleans up vault
    deleteSsoVaultRecord(vaultA, "google");
    storeA.emit(a, "sso.removed", { provider: "google" }, YOURS);
    syncInto(storeA, storeB);
    expect(readVerifiedSsoConfig(storeB, vaultB, "google")).toEqual({ status: "unconfigured" });
  });

  test("fails closed on tampered vault policyDigest, missing vault entry, origin drift, or locked vault", () => {
    const { a, storeA } = fleet();
    const vaultA = new Vault(storeA, a);

    // 1. sso.set without vault entry yet -> fails closed
    storeA.emit(
      a,
      "sso.set",
      { provider: "google", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: ssoPolicyDigest(googlePolicy), secret: ssoSecretName("google") },
      YOURS,
    );
    expect(readVerifiedSsoConfig(storeA, vaultA, "google").status).toBe("invalid");

    // 2. Write matching vault entry -> ok
    writeSsoVaultRecord(vaultA, { policy: googlePolicy, clientSecret: "FAKE-google-secret-1234" });
    expect(readVerifiedSsoConfig(storeA, vaultA, "google").status).toBe("ok");

    // 3. Attacker tampers with vault entry (adds attacker@example.test) without matching signed sso.set.policyDigest -> fails closed!
    const tamperedPolicy = ssoPolicyFromInput(
      SsoSetInput.parse({
        provider: "google",
        clientId: "1234567890-fake.apps.googleusercontent.com",
        allowed: [{ email: "owner@example.test" }, { email: "attacker@example.test" }],
      }),
    );
    writeSsoVaultRecord(vaultA, { policy: tamperedPolicy, clientSecret: "FAKE-google-secret-1234" });
    const tamperedRes = readVerifiedSsoConfig(storeA, vaultA, "google");
    expect(tamperedRes.status).toBe("invalid");
    if (tamperedRes.status === "invalid") expect(tamperedRes.reason).toContain("digest mismatch");

    // 4. Restore policy, but tamper with origin pin -> fails closed!
    vaultA.set(ssoSecretName("google"), JSON.stringify({ policy: googlePolicy, clientSecret: "FAKE-google-secret-1234", v: 1 }), {
      origin: "https://evil.example.test",
    });
    const originDrift = readVerifiedSsoConfig(storeA, vaultA, "google");
    expect(originDrift.status).toBe("invalid");
    if (originDrift.status === "invalid") expect(originDrift.reason).toContain("origin pin mismatch");

    // 5. Restore valid origin, check a node without a vault grant -> fails closed as "locked"
    writeSsoVaultRecord(vaultA, { policy: googlePolicy, clientSecret: "FAKE-google-secret-1234" });
    const ungranted = newNodeIdentity();
    const ungrantedVault = new Vault(storeA, ungranted);
    expect(readVerifiedSsoConfig(storeA, ungrantedVault, "google").status).toBe("locked");
  });
});
