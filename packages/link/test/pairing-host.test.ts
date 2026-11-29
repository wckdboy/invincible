import { describe, expect, test } from "bun:test";
import { b64u, clientIdentity, decodeInvite, fromB64u, newClientSecret, newNodeIdentity, pairProof, SSO_APPROVAL_TTL_MS } from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore } from "@invincible/ledger";
import { PairingHost } from "../src/pairing-host.ts";

/*
 * The lead's word of 27 November 2026: a node that asks to pair with a key failing Ed25519's strict rule (a small-order
 * or mixed-order point, or one written two ways) is refused there, before anyone can approve it: so such a key is never
 * enrolled, from today.
 */

describe("a node pairing in", () => {
  function host() {
    const store = new LedgerStore(":memory:");
    const identity = newNodeIdentity();
    foundFleet(store, identity, { fleetName: "homelab", nodeName: "here" });
    const pairing = new PairingHost(store, identity, "https://node.example.test");
    const made = pairing.createInvite("node");
    const invite = decodeInvite(made.invite);
    const ask = (device: string) => {
      const fields = { invite: invite.i, device, name: "joining", kind: "node" as const, box: b64u(new Uint8Array(32).fill(9)) };
      return pairing.request({ ...fields, proof: pairProof(fromB64u(invite.s), fields) });
    };
    return { ask };
  }

  test("with a key that fails the strict rule is refused, before anyone is asked to approve it", () => {
    const identityPoint = new Uint8Array(32);
    identityPoint[0] = 1;
    expect(() => host().ask(`n_${b64u(identityPoint)}`)).toThrow("that node's key isn't one a node may have: it fails Ed25519's strict rule");
    expect(host().ask(newNodeIdentity().id)).toMatchObject({ status: "pending" });
  });
});

describe("a device signed in by Easy Connect asking for more", () => {
  test("waits with the pairings, approved or rejected there; it lapses after a day, and a new ask replaces the old", () => {
    let now = Date.UTC(2026, 10, 29, 12, 0);
    const store = new LedgerStore(":memory:");
    const identity = newNodeIdentity();
    foundFleet(store, identity, { fleetName: "homelab", nodeName: "here" });
    const pairing = new PairingHost(store, identity, "https://node.example.test", () => now);
    const device = clientIdentity(newClientSecret()).id;
    enrollDevice(store, identity, { device, name: "Phone", kind: "client", scopes: ["chat", "mind:read"] });

    const first = pairing.awaitScopes({ device, name: "Phone", via: "google", scopes: ["fleet:admin", "vault:write"] });
    expect(first.code).toMatch(/^\d{3} \d{3}$/);
    expect(first.expiresAt).toBe(now + SSO_APPROVAL_TTL_MS);
    const second = pairing.awaitScopes({ device, name: "Phone", via: "google", scopes: ["fleet:admin"] });
    const listed = pairing.pending();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ device, kind: "client", sas: second.code, via: "google", scopes: ["fleet:admin"], conflict: false });

    // A day on, it has lapsed: nothing to approve, and the device keeps what it had.
    now += SSO_APPROVAL_TTL_MS + 1;
    expect(pairing.pending()).toEqual([]);
    expect(() => pairing.approve(listed[0]!.invite, device)).toThrow();
    expect(store.activeDevice(device)!.scopes).toEqual(["chat", "mind:read"]);

    // Asked again and approved: its scopes are what it had and what it asked for.
    pairing.awaitScopes({ device, name: "Phone", via: "github", scopes: ["vault:write"] });
    const again = pairing.pending()[0]!;
    expect(() => pairing.approve(again.invite, clientIdentity(newClientSecret()).id)).toThrow("nothing to approve");
    pairing.approve(again.invite, device);
    expect([...store.activeDevice(device)!.scopes].sort()).toEqual(["chat", "mind:read", "vault:write"]);
    expect(pairing.pending()).toEqual([]);
  });
});
