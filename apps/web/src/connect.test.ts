import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sha256B64u } from "@invincible/core";
import { b64u } from "@invincible/core/bytes";
import { formatCompletionCode, verifySsoFinishSignature } from "@invincible/core/connect";
import { clientIdFromKey, nodeIdentity } from "@invincible/core/identity";
import { nodeProofInput } from "@invincible/core/request-auth";
import { buildAssets } from "../../../packages/node/src/assets.ts";
import {
  clearPendingSso,
  discoverMethods,
  enabledSsoProviders,
  finishSsoTransaction,
  loadPendingSso,
  type PendingSso,
  savePendingSso,
  shownCompletionCode,
  ssoErrorMessage,
  takeCompletionCode,
  webSignInElsewhere,
} from "./connect.ts";
import type { BrowserIdentity } from "./identity.ts";
import {
  enabledProviderNames,
  hasEnabledSso,
  normalizeTeamDomain,
  parseGithubIdInput,
  SSO_CLIENT_SCOPES,
  ssoRowSummary,
} from "./views/connect-settings.ts";

describe("Easy Connect Web helpers", () => {
  test("enabledSsoProviders returns providers in canonical order", () => {
    expect(enabledSsoProviders({ v: 1, pair: true, google: false, cloudflare: false, github: false, cloudflareHint: false })).toEqual([]);
    expect(enabledSsoProviders({ v: 1, pair: true, google: false, cloudflare: true, github: false, cloudflareHint: true })).toEqual(["cloudflare"]);
    expect(enabledSsoProviders({ v: 1, pair: true, google: true, cloudflare: true, github: true, cloudflareHint: false })).toEqual(["google", "cloudflare", "github"]);
  });

  // The re-check of 30 November 2026, W1: a page at another address than the node's own (a relay passing the node's
  // own web app on) took the code the node's address showed and finished the sign-in through itself. The code says the
  // address it was shown at, and a page takes it only where that is its own.
  test("the completion code names the address it was shown at, and the paste box takes one only where that is this page's", () => {
    const tx = "a".repeat(32);
    const ticket = "b".repeat(43);
    const here = "https://keep.example.test";
    const shown = shownCompletionCode({ tx, ticket }, here);
    expect(shown).toBe(formatCompletionCode({ tx, ticket, origin: here }));
    expect(takeCompletionCode(`  ${shown}\n`, here)).toEqual({ tx, ticket });
    // However this page's address is written.
    expect(takeCompletionCode(shown, "https://keep.example.test.")).toEqual({ tx, ticket });
    // Shown at another address: refused, naming this page's address and never the one the code named.
    const problem = (taken: ReturnType<typeof takeCompletionCode>) => ("problem" in taken ? taken.problem : "");
    const elsewhere = problem(takeCompletionCode(shownCompletionCode({ tx, ticket }, "https://keep.example.test"), "https://keep-example.test"));
    expect(elsewhere).toContain("keep-example.test");
    expect(elsewhere).not.toContain("keep.example.test");
    // An older page's code, <tx>.<ticket>, names no address: refused, saying to reload and sign in again.
    expect(problem(takeCompletionCode(`${tx}.${ticket}`, here))).toMatch(/reload/i);
    // Anything else is no code.
    for (const bad of ["short.code", `${tx}.${ticket}.extra`, `${tx}.<script>`, `ic2.${tx}.${ticket}`, ""]) {
      expect(problem(takeCompletionCode(bad, here))).toMatch(/full completion code/i);
    }
  });

  test("a sign-in the node refuses for this page's address says so, naming this page's address", () => {
    expect(webSignInElsewhere("https://keep-example.test")).toContain("keep-example.test");
    expect(webSignInElsewhere("https://keep-example.test")).toMatch(/own address/);
  });

  test("ssoErrorMessage maps callback error codes to calm messages", () => {
    expect(ssoErrorMessage("access_denied")).toMatch(/allowlist|declined/i);
    expect(ssoErrorMessage("expired")).toMatch(/expired/i);
    // What to change where Cloudflare Access reused a token from an earlier sign-in (N6).
    expect(ssoErrorMessage("expired")).toContain("Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'");
    expect(ssoErrorMessage("not_configured")).toMatch(/enabled/i);
    expect(ssoErrorMessage("invalid_state")).toMatch(/already used|match/i);
    expect(ssoErrorMessage("provider_error")).toMatch(/identity provider/i);
  });

  test("the pending sign-in is kept beside the key (IndexedDB), never in session storage; expired and corrupt ones go", async () => {
    // A stand-in for the browser's IndexedDB: one store, get, put and delete by key.
    const bag = new Map<string, unknown>();
    const answer = <T>(result: () => T) => {
      const r: { result?: T; onsuccess?: () => void; onerror?: () => void } = {};
      setTimeout(() => {
        r.result = result();
        r.onsuccess?.();
      }, 0);
      return r;
    };
    const store = {
      get: (k: string) => answer(() => bag.get(k)),
      put: (v: unknown, k: string) => answer(() => void bag.set(k, structuredClone(v))),
      delete: (k: string) => answer(() => void bag.delete(k)),
    };
    const prev = (globalThis as { indexedDB?: unknown }).indexedDB;
    (globalThis as { indexedDB?: unknown }).indexedDB = { open: () => answer(() => ({ transaction: () => ({ objectStore: () => store }), close: () => {} })) };
    try {
      const pending: PendingSso = {
        tx: "t".repeat(24),
        clientVerifier: "v".repeat(43),
        node: "n_test",
        provider: "google",
        expiresAt: 10_000,
      };
      await savePendingSso(pending);
      expect([...bag.keys()]).toEqual(["sso-pending"]);
      expect(await loadPendingSso(5_000)).toEqual(pending);
      expect(await loadPendingSso(10_000)).toBeNull();
      expect(bag.size).toBe(0);

      bag.set("sso-pending", { tx: 42 });
      expect(await loadPendingSso(5_000)).toBeNull();
      expect(bag.size).toBe(0);

      await savePendingSso(pending);
      await clearPendingSso();
      expect(await loadPendingSso(5_000)).toBeNull();
    } finally {
      (globalThis as { indexedDB?: unknown }).indexedDB = prev;
    }
  });
});

describe("Easy Connect Settings helpers", () => {
  test("SSO_CLIENT_SCOPES never offers gateway:mint", () => {
    expect(SSO_CLIENT_SCOPES).not.toContain("gateway:mint");
    expect(SSO_CLIENT_SCOPES).toContain("chat");
    expect(SSO_CLIENT_SCOPES).toContain("fleet:admin");
  });

  test("normalizeTeamDomain strips scheme, suffix, and path", () => {
    expect(normalizeTeamDomain("https://MyTeam.cloudflareaccess.com/")).toBe("myteam");
    expect(normalizeTeamDomain("  team-one.cloudflareaccess.com/cdn-cgi/access ")).toBe("team-one");
    expect(normalizeTeamDomain("acme")).toBe("acme");
  });

  test("parseGithubIdInput accepts positive integers only", () => {
    expect(parseGithubIdInput("123456")).toBe(123456);
    expect(parseGithubIdInput("0")).toBeNull();
    expect(parseGithubIdInput("-5")).toBeNull();
    expect(parseGithubIdInput("octocat")).toBeNull();
    expect(parseGithubIdInput("12.34")).toBeNull();
  });

  test("ssoRowSummary and ConnectInfoResponse helpers format cleanly", () => {
    expect(
      ssoRowSummary({
        provider: "google",
        configured: true,
        enabled: true,
        healthy: true,
        issue: null,
        clientId: "cid",
        hasSecret: true,
        allowed: [
          { email: "a@example.test", sub: "111", observedSub: "111" },
          { email: "b@example.test", sub: null, observedSub: "222" },
        ],
        scopes: ["chat"],
        callbackUrl: "https://node.example.test/connect/sso/callback/google",
        refusals: { lastDay: 0, lastAt: null },
      }),
    ).toBe("2 emails · 1 pinned");

    expect(
      ssoRowSummary({
        provider: "cloudflare",
        configured: true,
        enabled: true,
        healthy: true,
        issue: null,
        teamDomain: "acme",
        aud: ["a".repeat(64)],
        allowedEmails: ["a@example.test"],
        scopes: ["chat"],
        callbackUrl: null,
        accessPath: "/connect/sso/cloudflare/*",
        bypassPaths: ["/api/*"],
        refusals: { lastDay: 3, lastAt: 1_797_206_400_000 },
        thisNode: "a".repeat(64),
      }),
    ).toBe("acme.cloudflareaccess.com · 1 email · 3 refused today");

    expect(
      ssoRowSummary({
        provider: "github",
        configured: false,
        enabled: false,
        healthy: false,
        issue: null,
        clientId: null,
        hasSecret: false,
        allowed: [],
        scopes: [],
        callbackUrl: null,
        refusals: { lastDay: 0, lastAt: null },
      }),
    ).toBe("Sign in with your GitHub account");

    const info = {
      publicOrigin: "https://node.example.test",
      originSource: "config" as const,
      connectUrl: "invincible://connect?origin=https%3A%2F%2Fnode.example.test",
      sso: { google: true, cloudflare: false, github: true },
    };
    expect(hasEnabledSso(info)).toBe(true);
    expect(enabledProviderNames(info)).toEqual(["Google", "GitHub"]);
    expect(hasEnabledSso({ ...info, sso: { google: false, cloudflare: false, github: false } })).toBe(false);
  });
});

describe("finishSsoTransaction P-256 PoP and Ed25519 NodeProof verification", () => {
  const realNode = nodeIdentity(new Uint8Array(32).fill(11), new Uint8Array(32).fill(12));
  const evilNode = nodeIdentity(new Uint8Array(32).fill(13), new Uint8Array(32).fill(14));
  let mode: "ok" | "forged-proof" | "wrong-node" = "ok";
  const verifier = b64u(new Uint8Array(32).fill(21));
  const ticket = b64u(new Uint8Array(32).fill(22));
  const txId = b64u(new Uint8Array(24).fill(23));

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/connect/methods") {
        return Response.json({ v: 1, pair: true, google: true, cloudflare: false, github: false, cloudflareHint: false });
      }
      if (url.pathname === "/connect/sso/finish") {
        const body = (await req.json()) as {
          tx: string;
          ticket: string;
          device: string;
          clientVerifier: string;
          challenge: string;
          ts: number;
          sig: string;
        };
        if (sha256B64u(body.clientVerifier) !== sha256B64u(verifier)) {
          return Response.json({ error: "verifier mismatch" }, { status: 403 });
        }
        if (!verifySsoFinishSignature(body, realNode.id)) {
          return Response.json({ error: "bad client signature" }, { status: 401 });
        }
        const responder = mode === "wrong-node" ? evilNode : realNode;
        const signer = mode === "forged-proof" ? evilNode : responder;
        return Response.json({
          enrolled: true,
          device: body.device,
          name: "Test Browser",
          scopes: ["chat", "mind:read"],
          fleet: "f_test",
          fleetName: "test",
          node: responder.id,
          nodeName: "keep",
          primaryName: "Invincible",
          proof: b64u(signer.sign(nodeProofInput(body.challenge))),
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });

  let browserKey: BrowserIdentity;
  let stored: BrowserIdentity | undefined;
  const saved = (): BrowserIdentity | undefined => stored;
  const savedIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;
  const savedLocation = (globalThis as { location?: unknown }).location;

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    browserKey = { device: clientIdFromKey(raw), privateKey: pair.privateKey, publicKey: pair.publicKey, enrolled: false, name: "Test Browser" };
    const done = (fn: () => void) => {
      const r: { onsuccess?: () => void } = {};
      queueMicrotask(() => {
        fn();
        r.onsuccess?.();
      });
      return r;
    };
    const db = { transaction: () => ({ objectStore: () => ({ put: (v: BrowserIdentity) => done(() => (stored = { ...v })) }) }), close: () => {} };
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      open: () => {
        const r: { result?: unknown; onsuccess?: () => void } = {};
        setTimeout(() => {
          r.result = db;
          r.onsuccess?.();
        }, 0);
        return r;
      },
    };
    (globalThis as { location?: unknown }).location = new URL(`http://127.0.0.1:${server.port}/`);
  });

  afterAll(() => {
    (globalThis as { indexedDB?: unknown }).indexedDB = savedIndexedDb;
    (globalThis as { location?: unknown }).location = savedLocation;
    server.stop(true);
  });

  test("discoverMethods returns enabled methods", async () => {
    expect(await discoverMethods()).toEqual({ v: 1, pair: true, google: true, cloudflare: false, github: false, cloudflareHint: false });
  });

  test("valid P-256 finish + Ed25519 NodeProof enrolls and pins identity.node", async () => {
    mode = "ok";
    stored = undefined;
    const id: BrowserIdentity = { ...browserKey };
    const pending: PendingSso = { tx: txId, clientVerifier: verifier, node: realNode.id, provider: "google", expiresAt: Date.now() + 60_000 };
    const res = await finishSsoTransaction(id, pending, ticket);
    expect(res.enrolled).toBe(true);
    expect(res.node).toBe(realNode.id);
    expect(id.enrolled).toBe(true);
    expect(id.node).toBe(realNode.id);
    expect(saved()?.enrolled).toBe(true);
    expect(saved()?.node).toBe(realNode.id);
  });

  test("forged NodeProof and mismatched node fail closed without saving identity", async () => {
    for (const bad of ["forged-proof", "wrong-node"] as const) {
      mode = bad;
      stored = undefined;
      const id: BrowserIdentity = { ...browserKey };
      const pending: PendingSso = { tx: txId, clientVerifier: verifier, node: realNode.id, provider: "google", expiresAt: Date.now() + 60_000 };
      await expect(finishSsoTransaction(id, pending, ticket)).rejects.toThrow(/identity proof/i);
      expect(id.enrolled).toBe(false);
      expect(id.node).toBeUndefined();
      expect(saved()).toBeUndefined();
    }
  });
});

describe("PWA bundle & CSP invariants", () => {
  test("buildAssets builds all bundles cleanly with zero CSP relaxation and no zod in app.js", async () => {
    const assets = await buildAssets();
    expect(assets.has("/")).toBe(true);
    expect(assets.has("/app.js")).toBe(true);
    expect(assets.has("/pair.js")).toBe(true);
    expect(assets.has("/sw.js")).toBe(true);

    const htmlRes = assets.serve("/");
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).not.toContain("accounts.google.com");
    expect(csp).not.toContain("github.com");

    const appJs = await assets.serve("/app.js").text();
    expect(appJs).not.toContain("ZodError");
    const pairJs = await assets.serve("/pair.js").text();
    expect(pairJs).toContain("Continue with ");
  });
});

describe("the sign-in page", () => {
  test("says each of its promises once: under the trust strip, no footer says the key's again", async () => {
    const source = await Bun.file(new URL("./connect.ts", import.meta.url)).text();
    // (The strip, screens.ts' trustStrip, says "Key never leaves this device"; the joining page, pair.ts, says it there alone.)
    expect(source).toContain("trustStrip(),");
    expect(source).not.toMatch(/h\("footer", \{ class: "solo-foot" \}, h\("span", \{\}, "Your device key stays on this device[^"]*"\)\)/);
  });
});
