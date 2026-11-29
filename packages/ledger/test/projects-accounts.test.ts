import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { b64u, decodeHlc, type GEvent, HlcClock, newNodeIdentity, type NodeIdentity, type Prov, projectView, readProjectDefinition, signEvent } from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore } from "../src/index.ts";

/*
 * Projects as T3 Code structures them, and your accounts on the forges (the projects page of 28 November 2026,
 * approved). project.defined (a project's remotes and defaults), project.checkout (where a clone of it lives) and
 * account.set / account.removed (an account of yours: its forge, its login, never its token, which is the vault's) are
 * registers of their own beside project.set, which keeps its shape so an older node reads every project as it did.
 * Every replica applies the same checks on replay, so they converge like everything else: any order, duplicates, a
 * rebuild; and a replica that held them before it knew the kinds applies them once it's upgraded.
 */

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

/** Two full nodes of one fleet. With `now`, both keep that time. */
function fleet(now?: () => number): { a: NodeIdentity; b: NodeIdentity; storeA: LedgerStore; storeB: LedgerStore } {
  const a = newNodeIdentity();
  const b = newNodeIdentity();
  const storeA = new LedgerStore(":memory:", now ? new HlcClock(now) : undefined);
  foundFleet(storeA, a, { fleetName: "homelab", nodeName: "laptop" });
  enrollDevice(storeA, a, { device: b.id, name: "server", kind: "node", box: b64u(b.boxPublic) });
  const storeB = new LedgerStore(":memory:", now ? new HlcClock(now) : undefined);
  storeB.expectFleet(storeA.fleet!);
  syncInto(storeA, storeB);
  return { a, b, storeA, storeB };
}

const YOURS: Prov = { trust: "owner" };
const ACCOUNT = `ac_${"S".repeat(22)}`;
const VM = (node: string) => `vm:${node}:0123456789`;
const sovware = { id: ACCOUNT, kind: "forgejo" as const, url: "https://sovware.io", login: "wckdboy", scopes: ["read:user", "write:repository"], via: "token" };
const definition = (more: Record<string, unknown> = {}) => ({
  remotes: [
    { name: "origin", url: "https://sovware.io/wckdboy/invincible.git" },
    { name: "github", url: "https://github.com/wckdboy/invincible.git" },
  ],
  canonical: "origin",
  ...more,
});

const setProject = (store: LedgerStore, signer: NodeIdentity, name = "Invincible") => store.emit(signer, "project.set", { id: "invincible", name, instructions: "", repo: "https://sovware.io/wckdboy/invincible.git" });
const define = (store: LedgerStore, signer: NodeIdentity, more: Record<string, unknown> = {}) => store.emit(signer, "project.defined", { id: "invincible", definition: definition(more) });
const checkout = (store: LedgerStore, signer: NodeIdentity, environment: string, path: string | null = "/work/projects/invincible") => store.emit(signer, "project.checkout", { id: "invincible", environment, path });
const addAccount = (store: LedgerStore, signer: NodeIdentity, account: Record<string, unknown> = sovware, prov: Prov = YOURS): GEvent => store.emit(signer, "account.set", account as typeof sovware, prov);
const removeAccount = (store: LedgerStore, signer: NodeIdentity, id = ACCOUNT, prov: Prov = YOURS): GEvent => store.emit(signer, "account.removed", { id }, prov);

/** The projects as every surface reads them (core's projectView), by id. */
const projects = (store: LedgerStore) =>
  store
    .lwwPrefix<{ id: string; name: string; instructions: string; repo?: string }>("project:")
    .map((entry) => projectView({ set: entry.value!, setAt: decodeHlc(entry.hlc).ms, defined: store.projectDefinition(entry.value!.id), checkouts: store.projectCheckouts(entry.value!.id) }, store.accounts()));
/** Your accounts as a reader sees them, metadata alone. */
const accounts = (store: LedgerStore) => store.accounts().map(({ id, kind, url, host, login, scopes, via }) => ({ id, kind, url, host, login, scopes, via }));

/** An event signed by an enrolled node but never checked by a store's emit: what a misbehaving (or newer) node could send. */
function forged(store: LedgerStore, signer: NodeIdentity, kind: string, body: unknown, p?: Prov): GEvent {
  return signEvent({ v: 2, fleet: store.fleet!, hlc: store.clock.tick(), device: signer.id, prev: store.head(signer.id), kind, body: body as never, ...(p ? { prov: p } : {}) }, signer);
}

describe("a project's definition and checkouts, in the mind", () => {
  test("defined, replaced and checked out, the same on every node; its name stays project.set's", () => {
    const { a, b, storeA, storeB } = fleet();
    addAccount(storeA, a);
    setProject(storeA, a);
    define(storeA, a, { model: "opencode-go/glm-5.3" });
    checkout(storeA, a, VM(a.id));
    syncInto(storeA, storeB);
    expect(projects(storeB)).toEqual(projects(storeA));
    expect(projects(storeB)[0]).toMatchObject({
      name: "Invincible",
      model: "opencode-go/glm-5.3",
      identity: { canonicalKey: "sovware.io/wckdboy/invincible", provider: "forgejo", others: [{ remote: "github", canonicalKey: "github.com/wckdboy/invincible" }] },
      checkouts: [{ environment: VM(a.id), path: "/work/projects/invincible" }],
    });
    // Replaced on the other node: its definition whole, a second checkout, the first taken away.
    define(storeB, b, { canonical: "github", mode: "local" });
    checkout(storeB, b, b.id, "/srv/invincible");
    checkout(storeB, b, VM(a.id), null);
    syncInto(storeB, storeA);
    expect(projects(storeA)[0]).toMatchObject({ identity: { remote: "github", provider: "github" }, mode: "local", modeChosen: true, model: null, checkouts: [{ environment: b.id, path: "/srv/invincible" }] });
    expect(storeA.digest()).toBe(storeB.digest());
  });

  test("a rename on one node and a new definition on the other agree once they meet: each register its own later word", () => {
    let now = Date.now();
    const { a, b, storeA, storeB } = fleet(() => now);
    setProject(storeA, a);
    define(storeA, a);
    syncInto(storeA, storeB);
    now += 5;
    setProject(storeA, a, "Invincible 2");
    now += 5;
    define(storeB, b, { mode: "worktree" });
    syncInto(storeA, storeB);
    syncInto(storeB, storeA);
    for (const store of [storeA, storeB]) expect(projects(store)[0]).toMatchObject({ name: "Invincible 2", mode: "worktree", modeChosen: true });
    expect(storeA.digest()).toBe(storeB.digest());
  });

  test("a project removed is gone from the views, its definition and checkouts with it; the log keeps them", () => {
    const { a, storeA } = fleet();
    setProject(storeA, a);
    define(storeA, a);
    checkout(storeA, a, VM(a.id));
    storeA.emit(a, "project.removed", { id: "invincible" });
    expect(projects(storeA)).toEqual([]);
    expect(allEvents(storeA).filter((e) => e.kind.startsWith("project.")).length).toBe(4);
  });

  test("an older app's address that no remote can be (a query; a password or token in it) is kept as it was written, on every replica and through a rebuild", () => {
    // (The lead's ruling of 29 November 2026: new writes refuse them, but the log replays unchanged. Only the view reads them.)
    const { a, storeA, storeB } = fleet();
    storeA.emit(a, "project.set", { id: "docs", name: "Docs", instructions: "", repo: "https://sovware.io/wckdboy/docs?ref=main" });
    storeA.emit(a, "project.set", { id: "wiki", name: "Wiki", instructions: "", repo: "https://wckdboy:FAKE-test-token-0000@sovware.io/wckdboy/wiki.git" });
    syncInto(storeA, storeB);
    const said = (store: LedgerStore) => store.lwwPrefix<{ repo?: string }>("project:").map((entry) => entry.value?.repo).sort();
    expect(said(storeB)).toEqual(["https://sovware.io/wckdboy/docs?ref=main", "https://wckdboy:FAKE-test-token-0000@sovware.io/wckdboy/wiki.git"]);
    const digest = storeA.digest();
    expect(storeB.digest()).toBe(digest);
    storeA.rebuild();
    expect(storeA.digest()).toBe(digest);
    expect(said(storeA)).toEqual(said(storeB));
    // Every address a project.set in the log said, for the doctor's look for a secret kept there.
    expect(storeB.projectAddressesSaid().map((one) => one.id).sort()).toEqual(["docs", "wiki"]);
  });

  test("only a full node writes them", () => {
    const { a, storeA } = fleet();
    const limited = newNodeIdentity();
    storeA.emit(a, "device.enrolled", { device: limited.id, name: "sensor", kind: "node", role: "limited", box: b64u(limited.boxPublic), scopes: [] });
    expect(() => define(storeA, limited)).toThrow("only full nodes may set projects");
    expect(() => checkout(storeA, limited, limited.id)).toThrow("only full nodes may set projects");
  });
});

describe("your accounts on the forges, in the mind", () => {
  test("added and removed, metadata alone, the same on every node", () => {
    const { a, b, storeA, storeB } = fleet();
    addAccount(storeA, a);
    syncInto(storeA, storeB);
    expect(accounts(storeB)).toEqual([{ ...sovware, host: "sovware.io" }]);
    removeAccount(storeB, b);
    syncInto(storeB, storeA);
    expect(accounts(storeA)).toEqual([]);
    expect(storeA.digest()).toBe(storeB.digest());
  });

  test("only your word adds or removes one: an agent's, a stranger's or one with no word on whose it is is refused, on every replica", () => {
    const { a, b, storeA, storeB } = fleet();
    for (const prov of [{ trust: "agent" }, { trust: "untrusted" }] as Prov[]) {
      expect(() => addAccount(storeA, a, sovware, prov)).toThrow("an account is your word alone");
      expect(() => removeAccount(storeA, a, ACCOUNT, prov)).toThrow("an account is your word alone");
    }
    expect(() => storeA.emit(a, "account.set", sovware)).toThrow("an account is your word alone");
    // Sent anyway, by a node that never checked: kept in the log, refused by every replica, the same way.
    const sent = forged(storeA, a, "account.set", sovware, { trust: "agent" });
    storeA.ingest([sent]);
    syncInto(storeA, storeB);
    for (const store of [storeA, storeB]) {
      expect(store.rejection(sent.id)).toBe("an account is your word alone");
      expect(accounts(store)).toEqual([]);
    }
    const limited = newNodeIdentity();
    storeA.emit(a, "device.enrolled", { device: limited.id, name: "sensor", kind: "node", role: "limited", box: b64u(limited.boxPublic), scopes: [] });
    expect(() => addAccount(storeA, limited)).toThrow("only full nodes record your word");
    syncInto(storeA, storeB);
    expect(storeA.digest()).toBe(storeB.digest());
  });

  test("an account of a kind this release doesn't know is kept, listed apart, and used for nothing", () => {
    const { a, storeA } = fleet();
    const later = { ...sovware, id: `ac_${"L".repeat(22)}`, kind: "gitlab", url: "https://gitlab.com", login: "wckd" };
    addAccount(storeA, a, later);
    expect(accounts(storeA)).toEqual([]);
    expect(storeA.unknownAccounts()).toEqual([{ id: later.id, kind: "gitlab", url: "https://gitlab.com", login: "wckd", addedAt: expect.any(Number) }]);
    // Nor does it make a forge of its host for a project's identity.
    setProject(storeA, a);
    storeA.emit(a, "project.defined", { id: "invincible", definition: { remotes: [{ name: "origin", url: "https://gitlab.com/wckd/x.git" }] } });
    expect(projects(storeA)[0]!.identity).toMatchObject({ provider: "gitlab", webUrl: "https://gitlab.com/wckd/x" });
  });

  test("its body is held to its shape: a token where the metadata goes is no account, nor a password in its address", () => {
    const { a, storeA } = fleet();
    expect(() => addAccount(storeA, a, { ...sovware, token: "FAKE-token-0000" })).toThrow();
    expect(() => addAccount(storeA, a, { ...sovware, url: "https://wckdboy:FAKE-0000@sovware.io" })).toThrow();
    expect(accounts(storeA)).toEqual([]);
  });
});

describe("convergence with the new kinds", () => {
  test("PROPERTY: any delivery order, with duplicates, yields identical projects and accounts and the identical mind; a rebuild too", () => {
    const { a, b, storeA, storeB } = fleet();
    const random = rng(53);
    const quietly = (work: () => unknown): void => {
      try {
        work();
      } catch {
        /* refused by this replica: not in its log */
      }
    };
    for (let round = 0; round < 70; round++) {
      const [store, signer] = random() < 0.5 ? [storeA, a] : [storeB, b];
      const pick = random();
      if (pick < 0.15) setProject(store, signer, `Invincible ${round}`);
      else if (pick < 0.35) define(store, signer, { model: `opencode-go/m${round}`, mode: round % 2 ? "local" : null, pinnedAt: round });
      else if (pick < 0.5) checkout(store, signer, random() < 0.5 ? VM(a.id) : b.id, random() < 0.3 ? null : `/work/projects/p${round}`);
      else if (pick < 0.6) store.emit(signer, "project.removed", { id: "invincible" });
      else if (pick < 0.75) quietly(() => addAccount(store, signer, { ...sovware, login: `who${round}` }, random() < 0.15 ? { trust: "agent" } : YOURS));
      else if (pick < 0.85) quietly(() => removeAccount(store, signer));
      else store.ingest([forged(store, signer, "account.set", { ...sovware, login: "intruder" }, { trust: "untrusted" })]);
      store.remember(signer, `note ${round}`);
      if (round % 11 === 10) {
        syncInto(storeA, storeB);
        syncInto(storeB, storeA);
      }
    }
    const everything = [...new Map([...allEvents(storeA), ...allEvents(storeB)].map((e) => [e.id, e])).values()];
    expect(everything.filter((e) => e.kind === "project.defined").length).toBeGreaterThan(5);
    let reference: { digest: string; projects: unknown; accounts: unknown } | null = null;
    for (let seed = 1; seed <= 8; seed++) {
      const order = rng(seed);
      const replica = new LedgerStore(":memory:");
      replica.expectFleet(storeA.fleet!);
      const shuffled = shuffle([...everything, ...everything.slice(0, 12)], order);
      for (let i = 0; i < shuffled.length; i += 1 + Math.floor(order() * 5)) replica.ingest(shuffled.slice(i, i + 5));
      replica.ingest(shuffled);
      reference ??= { digest: replica.digest(), projects: projects(replica), accounts: accounts(replica) };
      expect(replica.digest()).toBe(reference.digest);
      expect(projects(replica)).toEqual(reference.projects as never);
      expect(accounts(replica)).toEqual(reference.accounts as never);
      replica.rebuild();
      expect(replica.digest()).toBe(reference.digest);
      expect(projects(replica)).toEqual(reference.projects as never);
      replica.close();
    }
    syncInto(storeA, storeB);
    syncInto(storeB, storeA);
    expect(storeA.digest()).toBe(reference!.digest);
    expect(storeB.digest()).toBe(reference!.digest);
  }, 60_000);

  test("a replica that held them before it knew them applies them when it's upgraded", () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-projects-"));
    try {
      const path = join(dir, "ledger.db");
      const a = newNodeIdentity();
      const b = newNodeIdentity();
      const store = new LedgerStore(path);
      foundFleet(store, a, { fleetName: "homelab", nodeName: "laptop" });
      enrollDevice(store, a, { device: b.id, name: "server", kind: "node", box: b64u(b.boxPublic) });
      addAccount(store, a);
      setProject(store, a);
      define(store, a, { mode: "local" });
      checkout(store, a, VM(a.id));
      const sent = forged(store, a, "account.set", { ...sovware, login: "intruder" }, { trust: "agent" });
      store.ingest([sent]);
      const digest = store.digest();
      const seen = { projects: projects(store), accounts: accounts(store) };
      store.close();
      // As the older code left it: the events in the log, nothing of them in the views, the older schema version.
      const raw = new Database(path);
      raw.exec(`DELETE FROM v_lww WHERE k LIKE 'project-def:%' OR k LIKE 'project-checkout:%' OR k LIKE 'account:%'; DELETE FROM v_rejected WHERE id = '${sent.id}'; PRAGMA user_version = 9;`);
      raw.close();
      const upgraded = new LedgerStore(path);
      expect(upgraded.schemaVersion()).toBe(11);
      expect({ projects: projects(upgraded), accounts: accounts(upgraded) }).toEqual(seen);
      expect(upgraded.rejection(sent.id)).toBe("an account is your word alone");
      expect(upgraded.digest()).toBe(digest);
      upgraded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("your marks and an older node's word (the re-check of 29 November 2026, R1)", () => {
  const PRIVATE = "https://sovware.io/wckdboy/private.git";
  /** Main's setProject, on the word of a device that may not use your accounts: project.set alone, its address its own. */
  const olderSet = (store: LedgerStore, signer: NodeIdentity, repo: string | undefined, name = "Invincible") => store.emit(signer, "project.set", { id: "invincible", name, instructions: "", ...(repo ? { repo } : {}) });
  /** A mark only on a remote whose address is as the latest project.defined set it: what no older node's word may change. */
  const marksHold = (store: LedgerStore): void => {
    const defined = store.projectDefinition("invincible");
    if (!defined) return;
    const set = readProjectDefinition(defined.definition);
    for (const view of projects(store)) {
      for (const name of view.withAccount) {
        expect(set.withAccount).toContain(name);
        expect(view.remotes.find((remote) => remote.name === name)?.url).toBe(set.remotes.find((remote) => remote.name === name)?.url);
      }
    }
  };

  test("its address moved by a node still on an older release: on every replica, that remote is no longer one your account clones", () => {
    // (Each store's clock from now: an event more than five minutes ahead of a replica's is refused, whatever the day.)
    let clock = Date.now();
    const { a, b, storeA, storeB } = fleet(() => clock);
    // You, on a node of this release (vault:write): project.set and project.defined at once, both remotes yours.
    setProject(storeA, a);
    define(storeA, a, { withAccount: ["origin", "github"] });
    syncInto(storeA, storeB);
    clock += 5;
    // A phone with brain:write alone, on a node still on main: its address another.
    olderSet(storeB, b, PRIVATE);
    syncInto(storeB, storeA);
    for (const store of [storeA, storeB]) {
      const [view] = projects(store);
      expect(view?.remotes).toEqual([{ name: "origin", url: PRIVATE }, { name: "github", url: "https://github.com/wckdboy/invincible.git" }]);
      expect(view?.withAccount).toEqual(["github"]);
      marksHold(store);
    }
  });

  test("PROPERTY: your word and an older node's, in any order, with duplicates: the same view on every replica and through a rebuild; on each, at every step, a mark only on a remote as you set it", () => {
    // (Each store's clock from now: an event more than five minutes ahead of a replica's is refused, whatever the day.)
    let clock = Date.now();
    const { a, b, storeA, storeB } = fleet(() => clock);
    const random = rng(29);
    const addresses = ["https://sovware.io/wckdboy/invincible.git", PRIVATE, "https://github.com/wckdboy/elsewhere.git", undefined];
    for (let round = 0; round < 60; round++) {
      clock += 1 + Math.floor(random() * 3);
      const [store, signer] = random() < 0.5 ? [storeA, a] : [storeB, b];
      if (random() < 0.45) {
        // You, on a node of this release: project.set and project.defined at once, your marks on both remotes or one.
        setProject(store, signer, `Invincible ${round}`);
        define(store, signer, { withAccount: random() < 0.5 ? ["origin", "github"] : ["origin"] });
      } else olderSet(store, signer, addresses[Math.floor(random() * addresses.length)], `Older ${round}`);
      if (random() < 0.3) {
        syncInto(storeA, storeB);
        syncInto(storeB, storeA);
      }
      marksHold(storeA);
      marksHold(storeB);
    }
    syncInto(storeA, storeB);
    syncInto(storeB, storeA);
    const everything = [...new Map([...allEvents(storeA), ...allEvents(storeB)].map((e) => [e.id, e])).values()];
    let reference: { digest: string; projects: unknown } | null = null;
    for (let seed = 1; seed <= 8; seed++) {
      const order = rng(seed);
      const replica = new LedgerStore(":memory:");
      replica.expectFleet(storeA.fleet!);
      const shuffled = shuffle([...everything, ...everything.slice(0, 12)], order);
      for (let i = 0; i < shuffled.length; i += 1 + Math.floor(order() * 5)) replica.ingest(shuffled.slice(i, i + 5));
      replica.ingest(shuffled);
      reference ??= { digest: replica.digest(), projects: projects(replica) };
      expect(replica.digest()).toBe(reference.digest);
      expect(projects(replica)).toEqual(reference.projects as never);
      marksHold(replica);
      replica.rebuild();
      expect(projects(replica)).toEqual(reference.projects as never);
      replica.close();
    }
    // (Every replica holds the project: none passed for holding nothing.)
    expect(reference!.projects as unknown[]).toHaveLength(1);
    expect(projects(storeA)).toEqual(reference!.projects as never);
    expect(projects(storeB)).toEqual(reference!.projects as never);
  }, 60_000);
});
