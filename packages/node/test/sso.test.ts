import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  b64u,
  CLIENT_DEFAULT_SCOPES,
  clientIdentity,
  newClientSecret,
  newNodeIdentity,
  nodeChallenge,
  parseCompletionCode,
  parseConnectLink,
  randomBytes,
  SCOPES,
  sha256B64u,
  signP256,
  signRequest,
  SSO_MAX_PENDING,
  ssoFinishSigningInput,
  ssoPolicyFromInput,
  ssoSecretName,
  SsoSetInput,
  ssoStartSigningInput,
  verifyNodeProof,
} from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore, revokeDevice, Vault, writeSsoVaultRecord } from "@invincible/ledger";
import { PairingHost } from "@invincible/link";
import type { Capabilities } from "../src/capabilities.ts";
import { startDaemon } from "../src/daemon.ts";
import { loadEnv } from "../src/env.ts";
import { Home } from "../src/home.ts";
import { JwksCache, JwtVerifyError } from "../src/jwks.ts";
import { type SsoEndpoints, SsoLocalStore, SsoService } from "../src/sso.ts";
import { freePort } from "./ports.ts";

// ---- RSA key helpers for realistic RS256 mock IdPs -------------------------

const RSA_2048 = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_2048_ALT = generateKeyPairSync("rsa", { modulusLength: 2048 });
const RSA_1024_WEAK = generateKeyPairSync("rsa", { modulusLength: 1024 });

function jwkOf(pub: KeyObject, kid: string) {
  const exported = pub.export({ format: "jwk" }) as { kty: string; n: string; e: string };
  return { kty: exported.kty, n: exported.n, e: exported.e, kid, alg: "RS256", use: "sig" };
}

function signRs256Jwt(privateKey: KeyObject, header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(privateKey).toString("base64url");
  return `${h}.${p}.${sig}`;
}

function signHs256Jwt(secretKey: Buffer | string, header: Record<string, unknown>, claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = createHmac("sha256", secretKey).update(`${h}.${p}`).digest().toString("base64url");
  return `${h}.${p}.${sig}`;
}

/** The hidden fields of the node's confirmation page (tx and its confirm token), or null where there is no such form. */
function confirmFields(html: string): { tx: string; confirm: string } | null {
  const tx = html.match(/name="tx" value="([A-Za-z0-9_-]+)"/)?.[1];
  const confirm = html.match(/name="confirm" value="([A-Za-z0-9_-]+)"/)?.[1];
  return tx && confirm ? { tx, confirm } : null;
}

// ---- Test harness ----------------------------------------------------------

const NODE_ORIGIN = "https://node.example.test";
const GOOGLE_CLIENT_ID = "1234567890-fake.apps.googleusercontent.com";
const GOOGLE_SECRET = "FAKE-google-client-secret-value-001";
const GITHUB_CLIENT_ID = "Iv1.0123456789abcdef";
const GITHUB_SECRET = "FAKE-github-client-secret-value-001";
const CF_TEAM = "acme-team";
const CF_AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TRUSTED_PROXY = "127.0.0.1";

interface MockIdpState {
  googleJwksKeys: ReturnType<typeof jwkOf>[];
  googleJwksFetches: number;
  googleJwksBodyOverride?: string;
  googleIdTokenClaims: (args: { code: string; codeVerifier: string; nonce: string }) => Record<string, unknown>;
  googleIdTokenHeader?: Record<string, unknown>;
  googleSigningKey: KeyObject;
  googleCustomJwt?: string;
  cfJwksKeys: ReturnType<typeof jwkOf>[];
  cfJwksFetches: number;
  githubAccessToken: string;
  githubUser: Record<string, unknown>;
  githubLookupUsers: Record<string, Record<string, unknown>>;
  lastTokenRequestBody?: string;
  lastNonceSeen?: string;
  /** The addresses whose answers come packed, and what each request said it takes (`decompress` too). */
  packed: Set<string>;
  taken: { url: string; encoding: string | null; decompress: unknown }[];
}

function createHarness(startTime = Date.UTC(2026, 10, 29, 12, 0)) {
  let now = startTime;
  let origin: string | null = NODE_ORIGIN;
  const logs: string[] = [];
  let enrolledCallbacks = 0;

  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  const vault = new Vault(store, identity);
  const localDb = new Database(":memory:", { strict: true });
  const local = new SsoLocalStore(localDb);
  // Where a device asks you for what it may only do once you approve it: pairing's own Needs-you path.
  const pairing = new PairingHost(store, identity, NODE_ORIGIN, () => now);

  const mock: MockIdpState = {
    googleJwksKeys: [jwkOf(RSA_2048.publicKey, "g-kid-1")],
    googleJwksFetches: 0,
    googleSigningKey: RSA_2048.privateKey,
    googleIdTokenClaims: ({ nonce }) => ({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "100000000000000000042",
      email: "owner@example.test",
      email_verified: true,
      nonce,
      iat: Math.floor(now / 1000) - 5,
      exp: Math.floor(now / 1000) + 300,
    }),
    cfJwksKeys: [jwkOf(RSA_2048.publicKey, "cf-kid-1")],
    cfJwksFetches: 0,
    githubAccessToken: "FAKE-gh-access-token-secret-9999",
    githubUser: { id: 583231, login: "owner", type: "User", name: "Owner" },
    packed: new Set(),
    taken: [],
    githubLookupUsers: {
      owner: { id: 583231, login: "owner", type: "User", name: "Owner", created_at: "2020-01-01T00:00:00Z" },
      "acme-org": { id: 999001, login: "acme-org", type: "Organization", name: "Acme" },
    },
  };

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    mock.taken.push({ url, encoding: new Headers(init?.headers).get("accept-encoding"), decompress: (init as { decompress?: unknown } | undefined)?.decompress });
    const answer = await answered(url, init);
    return mock.packed.has(url) ? new Response(answer.body, { status: answer.status, headers: { ...Object.fromEntries(answer.headers), "content-encoding": "br" } }) : answer;
  }) as typeof fetch;

  const answered = async (url: string, init?: RequestInit): Promise<Response> => {

    if (url === "https://mock-google.example.test/certs") {
      mock.googleJwksFetches++;
      const body = mock.googleJwksBodyOverride ?? JSON.stringify({ keys: mock.googleJwksKeys });
      return new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });
    }
    if (url === "https://mock-google.example.test/token") {
      const formText = String(init?.body ?? "");
      mock.lastTokenRequestBody = formText;
      const params = new URLSearchParams(formText);
      const code = params.get("code") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      if (params.get("client_secret") !== GOOGLE_SECRET) return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
      const idToken =
        mock.googleCustomJwt ??
        signRs256Jwt(
          mock.googleSigningKey,
          mock.googleIdTokenHeader ?? { alg: "RS256", kid: "g-kid-1", typ: "JWT" },
          mock.googleIdTokenClaims({ code, codeVerifier, nonce: mock.lastNonceSeen ?? "" }),
        );
      return new Response(
        JSON.stringify({ access_token: "FAKE-google-access-token-8888", refresh_token: "FAKE-google-refresh-7777", id_token: idToken }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === `https://mock-cf.example.test/${CF_TEAM}/cdn-cgi/access/certs`) {
      mock.cfJwksFetches++;
      return new Response(JSON.stringify({ keys: mock.cfJwksKeys }), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
      });
    }
    if (url === "https://mock-github.example.test/token") {
      const formText = String(init?.body ?? "");
      mock.lastTokenRequestBody = formText;
      const params = new URLSearchParams(formText);
      if (params.get("client_secret") !== GITHUB_SECRET) return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 401 });
      return new Response(JSON.stringify({ access_token: mock.githubAccessToken, token_type: "bearer" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://mock-github-api.example.test/user") {
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== `Bearer ${mock.githubAccessToken}`) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      return new Response(JSON.stringify(mock.githubUser), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.startsWith("https://mock-github-api.example.test/users/")) {
      const login = decodeURIComponent(url.slice("https://mock-github-api.example.test/users/".length));
      const found = mock.githubLookupUsers[login];
      if (!found) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(JSON.stringify(found), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected outbound fetch to ${url}`);
  };

  const endpoints: Partial<SsoEndpoints> = {
    googleAuthorize: "https://mock-google.example.test/auth",
    googleToken: "https://mock-google.example.test/token",
    googleJwks: "https://mock-google.example.test/certs",
    githubAuthorize: "https://mock-github.example.test/authorize",
    githubToken: "https://mock-github.example.test/token",
    githubApi: "https://mock-github-api.example.test",
    cloudflareOrigin: (team) => `https://mock-cf.example.test/${team}`,
  };

  const sso = new SsoService({
    identity,
    nodeName: "alpha",
    store,
    vault,
    local,
    getOrigin: () => ({ origin, source: origin ? "config" : null }),
    setOrigin: (next) => {
      origin = next;
      return { origin, source: origin ? "config" : null };
    },
    fetch: mockFetch,
    endpoints,
    now: () => now,
    log: (msg) => logs.push(msg),
    onEnrolled: () => enrolledCallbacks++,
    // The proxy in front of this node (cloudflared, say) connects from here: only its forwarded client address counts.
    trustedProxies: [TRUSTED_PROXY],
    approvals: pairing,
  });

  async function req(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; peer?: string | null } = {}): Promise<Response> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
      bodyText = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    const request = new Request(`${NODE_ORIGIN}${path}`, { method, headers, ...(bodyText !== undefined ? { body: bodyText } : {}) });
    const pathname = new URL(request.url).pathname;
    const res = await sso.handleRequest(request, pathname, opts.peer ?? null);
    if (!res) throw new Error(`no route for ${method} ${pathname}`);
    return res;
  }

  /**
   * A provider's return, as your browser goes on from it: where the node's page asks you to confirm the device, you
   * confirm it there (a same-origin post of that page's form). Anything else is returned as it came.
   */
  async function callback(path: string, opts: { headers?: Record<string, string>; peer?: string | null } = {}): Promise<Response> {
    const res = await req("GET", path, opts);
    if (res.status !== 200 || !(res.headers.get("content-type") ?? "").includes("text/html")) return res;
    const form = confirmFields(await res.clone().text());
    if (!form) return res;
    return req("POST", "/connect/sso/confirm", {
      body: new URLSearchParams({ ...form, action: "connect" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      peer: opts.peer ?? null,
    });
  }

  function makeClient() {
    const secret = newClientSecret();
    const id = clientIdentity(secret);
    const clientVerifier = b64u(randomBytes(32));
    const clientCommitment = sha256B64u(clientVerifier);
    return { secret, ...id, clientVerifier, clientCommitment };
  }

  async function startFlow(
    client: ReturnType<typeof makeClient>,
    provider: "google" | "cloudflare" | "github",
    opts: { returnTo?: "web" | "native" | "cli-loopback" | "code"; loopbackPort?: number; name?: string; ts?: number; ip?: string; peer?: string; extraHeaders?: Record<string, string>; origin?: string | null } = {},
  ) {
    const challenge = nodeChallenge();
    const fields = {
      provider,
      device: client.id,
      name: opts.name ?? "Test Phone",
      returnTo: opts.returnTo ?? "web",
      ...(opts.loopbackPort !== undefined ? { loopbackPort: opts.loopbackPort } : {}),
      clientCommitment: client.clientCommitment,
      challenge,
      ts: opts.ts ?? now,
    };
    const sig = b64u(signP256(client.secret, ssoStartSigningInput(fields)));
    // A browser's post says which page it came from: the web app's, at the node's own address, unless a test says.
    const origin = opts.origin === undefined ? (fields.returnTo === "web" ? NODE_ORIGIN : null) : opts.origin;
    const headers: Record<string, string> = { ...(origin !== null ? { origin } : {}), ...(opts.extraHeaders ?? {}) };
    if (opts.ip) headers["cf-connecting-ip"] = opts.ip;
    // A client address given came through the trusted proxy; else the request reached the node from opts.peer.
    const res = await req("POST", "/connect/sso/start", { body: { ...fields, sig }, headers, peer: opts.ip ? TRUSTED_PROXY : (opts.peer ?? null) });
    return { res, challenge, fields, sig };
  }

  async function finishFlow(
    client: ReturnType<typeof makeClient>,
    args: { tx: string; ticket: string; node?: string; clientVerifier?: string; ts?: number; ip?: string; signWith?: Uint8Array; origin?: string | null },
  ) {
    const challenge = nodeChallenge();
    const ts = args.ts ?? now;
    const ticketHash = sha256B64u(args.ticket);
    const sig = b64u(
      signP256(
        args.signWith ?? client.secret,
        ssoFinishSigningInput({ tx: args.tx, ticketHash, device: client.id, node: args.node ?? identity.id, challenge, ts }),
      ),
    );
    // As from the web app's page at the node's own address, unless a test says (an app and inv send none; it is asked only
    // of a web sign-in).
    const origin = args.origin === undefined ? NODE_ORIGIN : args.origin;
    const headers: Record<string, string> = origin !== null ? { origin } : {};
    if (args.ip) headers["cf-connecting-ip"] = args.ip;
    const res = await req("POST", "/connect/sso/finish", {
      ...(args.ip ? { peer: TRUSTED_PROXY } : {}),
      body: {
        tx: args.tx,
        ticket: args.ticket,
        device: client.id,
        clientVerifier: args.clientVerifier ?? client.clientVerifier,
        challenge,
        ts,
        sig,
      },
      headers,
    });
    return { res, challenge };
  }

  return {
    identity,
    store,
    vault,
    local,
    localDb,
    sso,
    mock,
    logs,
    req,
    callback,
    pairing,
    makeClient,
    startFlow,
    finishFlow,
    advance: (ms: number) => (now += ms),
    getNow: () => now,
    getEnrolledCallbacks: () => enrolledCallbacks,
    setOriginDirect: (o: string | null) => (origin = o),
  };
}

// ---- Tests -----------------------------------------------------------------

describe("Easy Connect: discovery, security headers, and owner authorization", () => {
  test("off by default with zero unauthenticated metadata leakage and strict security headers", async () => {
    const h = createHarness();
    const res = await h.req("GET", "/connect/methods");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual({ v: 1, pair: true, google: false, cloudflare: false, github: false, cloudflareHint: false });
  });

  test("owner config enforces vault:write, scope clamping, never echoes secrets, and leaks zero hint chars", async () => {
    const h = createHarness();
    // Missing vault:write rejected
    await expect(
      h.sso.setProvider(
        SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
        ["fleet:admin", "mind:read"],
        { trust: "owner" },
      ),
    ).rejects.toThrow("vault:write");

    // Scope escalation beyond caller's held scopes rejected
    await expect(
      h.sso.setProvider(
        SsoSetInput.parse({
          provider: "google",
          clientId: GOOGLE_CLIENT_ID,
          clientSecret: GOOGLE_SECRET,
          allowed: [{ email: "owner@example.test" }],
          scopes: ["mind:read", "sandbox"],
        }),
        ["fleet:admin", "vault:write", "mind:read"],
        { trust: "owner" },
      ),
    ).rejects.toThrow("does not hold");

    // Initial setup without clientSecret rejected for Google
    await expect(
      h.sso.setProvider(
        SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, allowed: [{ email: "owner@example.test" }] }),
        CLIENT_DEFAULT_SCOPES,
        { trust: "owner" },
      ),
    ).rejects.toThrow("clientSecret is required");

    // Valid setup succeeds
    const setRes = await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "Owner@Example.Test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    expect(setRes.callbackUrl).toBe(`${NODE_ORIGIN}/connect/sso/callback/google`);

    // Config view never includes clientSecret
    const cfg = await h.sso.getConfig();
    expect(JSON.stringify(cfg)).not.toContain(GOOGLE_SECRET);
    expect(cfg.providers.google.hasSecret).toBe(true);
    expect(cfg.providers.google.allowed).toEqual([{ email: "owner@example.test", sub: null, observedSub: null }]);
    // Vault hint leaks zero chars of secret
    const info = h.vault.info(ssoSecretName("google"));
    expect(info?.origin).toBe("https://oauth2.googleapis.com");
    expect(info?.hint).not.toContain("001");
  });
});

describe("Easy Connect: Google OIDC end-to-end + sub pinning", () => {
  test("3-step handshake enrolls client, pins NodeProof, records observedSub locally, and emits owner alert", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    const methods = await (await h.req("GET", "/connect/methods")).json();
    expect(methods).toEqual({ v: 1, pair: true, google: true, cloudflare: false, github: false, cloudflareHint: false });

    const client = h.makeClient();
    const { res: startRes, challenge: c1 } = await h.startFlow(client, "google", {
      returnTo: "web",
      name: "iPhone 17 Pro",
      // Spoofed Host header must be completely ignored!
      extraHeaders: { host: "evil.example.test", "x-forwarded-host": "evil.example.test" },
    });
    expect(startRes.status).toBe(200);
    const start = (await startRes.json()) as { tx: string; authorizeUrl: string; expiresAt: number; node: string; proof: string };
    expect(start.node).toBe(h.identity.id);
    expect(verifyNodeProof(start.node, c1, start.proof)).toBe(true);

    const authUrl = new URL(start.authorizeUrl);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${NODE_ORIGIN}/connect/sso/callback/google`);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("openid email profile");
    const state = authUrl.searchParams.get("state")!;
    h.mock.lastNonceSeen = authUrl.searchParams.get("nonce")!;

    // Callback verifies Google id_token and redirects strictly to NODE_ORIGIN/#sso=<tx>.<ticket>
    const cbRes = await h.callback(`/connect/sso/callback/google?code=FAKE-AUTH-CODE-123&state=${encodeURIComponent(state)}`, {
      headers: { host: "evil.example.test" },
    });
    expect(cbRes.status).toBe(303); // confirmed on the node's page, then on to the return
    expect(cbRes.headers.get("cache-control")).toBe("no-store");
    const loc = cbRes.headers.get("location")!;
    expect(loc.startsWith(`${NODE_ORIGIN}/#sso=${start.tx}.`)).toBe(true);
    const ticket = loc.slice(`${NODE_ORIGIN}/#sso=${start.tx}.`.length);

    // Callback cannot be replayed!
    const replayCb = await h.callback(`/connect/sso/callback/google?code=FAKE-AUTH-CODE-123&state=${encodeURIComponent(state)}`);
    expect(replayCb.status).toBe(400);

    // Finish enrolls device as client only
    const { res: finishRes, challenge: c2 } = await h.finishFlow(client, { tx: start.tx, ticket });
    expect(finishRes.status).toBe(200);
    const finish = (await finishRes.json()) as { enrolled: boolean; device: string; scopes: string[]; node: string; proof: string };
    expect(finish.enrolled).toBe(true);
    expect(finish.device).toBe(client.id);
    expect(finish.scopes).not.toContain("gateway:mint");
    expect(verifyNodeProof(finish.node, c2, finish.proof)).toBe(true);
    expect(h.getEnrolledCallbacks()).toBe(1);

    // Device enrolled as kind="client", role="client"
    const dev = h.store.activeDevice(client.id);
    expect(dev?.kind).toBe("client");
    expect(dev?.role).toBe("client");
    expect(dev?.scopes).not.toContain("gateway:mint");

    // Observed sub saved in local.db only, surfaced in ssoConfig for one-click pinning
    const cfg = await h.sso.getConfig();
    expect(cfg.providers.google.allowed[0]?.observedSub).toBe("100000000000000000042");

    // Replicated ledger contains alert notice + ledger entry, with ZERO raw email/tokens/secrets
    const allEventsJson = JSON.stringify(h.store.eventsSince({}, 1000).events);
    expect(allEventsJson).toContain("sso-enrolled:");
    expect(allEventsJson).toContain("connect.sso");
    expect(allEventsJson).not.toContain("owner@example.test");
    expect(allEventsJson).not.toContain(GOOGLE_SECRET);
    expect(allEventsJson).not.toContain("FAKE-AUTH-CODE-123");
    expect(allEventsJson).not.toContain(ticket);
    expect(allEventsJson).not.toContain("FAKE-google-access-token-8888");
    expect(allEventsJson).not.toContain("100000000000000000042");

    // Now pin sub to 100000000000000000042 (keeping existing vault secret)
    await h.sso.setProvider(
      SsoSetInput.parse({
        provider: "google",
        clientId: GOOGLE_CLIENT_ID,
        allowed: [{ email: "owner@example.test", sub: "100000000000000000042" }],
      }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    // Reassigned Workspace email with different sub is DENIED
    const cReassigned = h.makeClient();
    const s2 = await (await h.startFlow(cReassigned, "google", { returnTo: "native" })).res.json();
    const u2 = new URL(s2.authorizeUrl);
    h.mock.lastNonceSeen = u2.searchParams.get("nonce")!;
    h.mock.googleIdTokenClaims = ({ nonce }) => ({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "999999999999999999999", // different sub!
      email: "owner@example.test",
      email_verified: true,
      nonce,
      iat: Math.floor(h.getNow() / 1000) - 5,
      exp: Math.floor(h.getNow() / 1000) + 300,
    });
    const cbDenied = await h.callback(`/connect/sso/callback/google?code=c2&state=${encodeURIComponent(u2.searchParams.get("state")!)}`);
    expect(cbDenied.status).toBe(302);
    expect(cbDenied.headers.get("location")).toBe(`invincible://sso-callback?tx=${s2.tx}&error=access_denied&origin=${encodeURIComponent(NODE_ORIGIN)}`);
  });

  test("code returnTo renders strict-CSP monochrome completion-code HTML page", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const client = h.makeClient();
    const start = await (await h.startFlow(client, "google", { returnTo: "code" })).res.json();
    const u = new URL(start.authorizeUrl);
    h.mock.lastNonceSeen = u.searchParams.get("nonce")!;
    const cb = await h.callback(`/connect/sso/callback/google?code=abc&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
    expect(cb.status).toBe(200);
    expect(cb.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(cb.headers.get("cache-control")).toBe("no-store");
    const html = await cb.text();
    const match = html.match(/<pre>([^<]+)<\/pre>/);
    expect(match).not.toBeNull();
    // The code names the node's own address, which inv takes it only where it asked (core's completion code, M1).
    const code = parseCompletionCode(match![1]!);
    expect(code).toMatchObject({ v: 2, tx: start.tx, origin: NODE_ORIGIN });
    if (code?.v !== 2) throw new Error("no code");
    expect(html).toContain(new URL(NODE_ORIGIN).host);
    const { res: fin } = await h.finishFlow(client, { tx: code.tx, ticket: code.ticket });
    expect(fin.status).toBe(200);
  });
});

describe("Easy Connect: what a sign-in can't do until you approve it, as a pairing", () => {
  const OWNER_ONLY = ["fleet:admin", "vault:write", "brain:write", "gateway:mint"];
  async function enrolled(h: ReturnType<typeof createHarness>, name = "New Phone") {
    const client = h.makeClient();
    const started = await (await h.startFlow(client, "github", { returnTo: "native", name })).res.json();
    const cb = await h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`);
    const ticket = new URL(cb.headers.get("location")!).searchParams.get("ticket")!;
    const { res } = await h.finishFlow(client, { tx: started.tx, ticket });
    expect(res.status).toBe(200);
    return { client, finished: (await res.json()) as { scopes: string[]; awaiting: { scopes: string[]; code: string; expiresAt: number } | null } };
  }

  test("enrolled at once with the everyday scopes; fleet:admin, vault:write and brain:write wait in Needs you, with a code to compare", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const { client, finished } = await enrolled(h);
    // Granted now: none that runs the fleet, holds its keys or changes how your agent works.
    for (const scope of OWNER_ONLY) {
      expect(finished.scopes).not.toContain(scope);
      expect(h.store.activeDevice(client.id)!.scopes).not.toContain(scope);
    }
    expect(finished.scopes).toContain("chat");
    // The rest waits for you, where a pairing waits: the same list, the same approve and reject.
    expect(finished.awaiting!.scopes.sort()).toEqual(["brain:write", "fleet:admin", "vault:write"]);
    expect(finished.awaiting!.code).toMatch(/^\d{3} \d{3}$/);
    const asking = h.pairing.pending().find((p) => p.device === client.id)!;
    expect(asking).toMatchObject({ name: "New Phone", kind: "client", sas: finished.awaiting!.code, conflict: false, via: "github" });
    expect(asking.scopes!.sort()).toEqual(["brain:write", "fleet:admin", "vault:write"]);
    // The notice says so.
    const notice = h.store.eventsSince({}, 1000).events.find((e) => e.kind === "notice.raised" && (e.body as { key: string }).key === `sso-enrolled:${client.id}`);
    expect((notice!.body as { body: string }).body).toContain("approve");

    // Approved (from a device that may): it holds them now, and nothing waits any more.
    h.pairing.approve(asking.invite, client.id, { scopes: SCOPES });
    const now = h.store.activeDevice(client.id)!.scopes;
    for (const scope of ["fleet:admin", "vault:write", "brain:write"] as const) expect(now).toContain(scope);
    expect(now).not.toContain("gateway:mint");
    expect(h.pairing.pending().find((p) => p.device === client.id)).toBeUndefined();
  });

  test("rejected, it keeps the everyday scopes alone; with no one to ask (no approvals), nothing more is ever granted by itself", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const { client } = await enrolled(h);
    const asking = h.pairing.pending().find((p) => p.device === client.id)!;
    h.pairing.reject(asking.invite, client.id);
    expect(h.store.activeDevice(client.id)!.scopes).not.toContain("fleet:admin");
    expect(() => h.pairing.approve(asking.invite, client.id, { scopes: SCOPES })).toThrow();
    expect(h.store.activeDevice(client.id)!.scopes).not.toContain("fleet:admin");

    // A request revoked before it was approved: approving it grants nothing.
    const second = await enrolled(h, "Second Phone");
    const asked = h.pairing.pending().find((p) => p.device === second.client.id)!;
    revokeDevice(h.store, h.identity, second.client.id, "lost");
    expect(() => h.pairing.approve(asked.invite, second.client.id, { scopes: SCOPES })).toThrow();

    // A policy whose scopes hold none of the owner's: nothing waits.
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, allowed: [{ id: 583231 }], scopes: ["chat", "mind:read"] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const plain = await enrolled(h, "Reader");
    expect(plain.finished.scopes.sort()).toEqual(["chat", "mind:read"]);
    expect(plain.finished.awaiting).toBeNull();
  });
});

describe("Easy Connect: nothing is issued until you confirm, on the node's own page, the device you're connecting", () => {
  test("a sign-in someone else started: the page after the provider names the device, when and where it started, and holds no code", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    // Someone starts a sign-in for their own device, from their own address, and sends you its link.
    const attacker = h.makeClient();
    const started = await (await h.startFlow(attacker, "github", { returnTo: "code", name: "Attacker Laptop", ip: "203.0.113.66" })).res.json();
    h.advance(40_000);
    // You open it and sign in with GitHub as yourself, from your own address.
    const page = await h.req("GET", `/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`, {
      headers: { "cf-connecting-ip": "192.0.2.10" },
      peer: TRUSTED_PROXY,
    });
    expect(page.status).toBe(200);
    const html = await page.text();
    // It names the device, when it started and from where, and says it came from elsewhere than this browser.
    expect(html).toContain("Attacker Laptop");
    expect(html).toContain("12:00:00 UTC");
    expect(html).toContain("203.0.113.66");
    expect(html).toContain("192.0.2.10");
    expect(html).toContain("a different address");
    expect(html).toMatch(/only if you started this/i);
    // And holds nothing that finishes the sign-in: no completion code, no ticket.
    expect(html).not.toContain("<pre>");
    expect(html).not.toMatch(new RegExp(`${started.tx}\\.[A-Za-z0-9_-]{43}`));
    // Its form may post back to this node alone; and the page names its origin to it.
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self'");
    const form = confirmFields(html);
    expect(form).not.toBeNull();

    // A cross-site post (a page of someone else's submitting the form for you), or one with another's token: refused.
    expect((await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...form!, action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...form!, action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.test" } })).status).toBe(403);
    expect((await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...form!, confirm: b64u(randomBytes(32)), action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } })).status).toBe(400);
    // Nothing was issued meanwhile: the attacker's finish has nothing to finish with.
    expect((await h.finishFlow(attacker, { tx: started.tx, ticket: b64u(randomBytes(32)) })).res.status).toBe(401);

    // "It wasn't me": nothing is issued, and the sign-in is gone.
    const cancelled = await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...form!, action: "cancel" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } });
    expect(await cancelled.text()).not.toContain("<pre>");
    expect((await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...form!, action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } })).status).toBe(400);
    expect(h.store.device(attacker.id)).toBeNull();
  });

  test("your own sign-in: confirmed on the page, the code (or the return) follows, and the code says not to share it", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const mine = h.makeClient();
    const started = await (await h.startFlow(mine, "github", { returnTo: "code", name: "My Laptop", ip: "192.0.2.10" })).res.json();
    const page = await h.req("GET", `/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`, {
      headers: { "cf-connecting-ip": "192.0.2.10" },
      peer: TRUSTED_PROXY,
    });
    const html = await page.text();
    expect(html).not.toContain("a different address");
    const done = await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...confirmFields(html)!, action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", origin: NODE_ORIGIN } });
    expect(done.status).toBe(200);
    const codePage = await done.text();
    expect(codePage).toContain("My Laptop");
    expect(codePage).toMatch(/don't share this code/i);
    const { ticket } = parseCompletionCode(codePage.match(/<pre>([^<]+)<\/pre>/)![1]!)!;
    expect((await h.finishFlow(mine, { tx: started.tx, ticket })).res.status).toBe(200);

    // A native return: confirmed, then a 303 to the app's own scheme, which the page's form-action allows.
    const app = h.makeClient();
    const s2 = await (await h.startFlow(app, "github", { returnTo: "native" })).res.json();
    const p2 = await h.req("GET", `/connect/sso/callback/github?code=c2&state=${encodeURIComponent(new URL(s2.authorizeUrl).searchParams.get("state")!)}`);
    expect(p2.headers.get("content-security-policy")).toContain("form-action 'self' invincible:");
    const r2 = await h.req("POST", "/connect/sso/confirm", { body: new URLSearchParams({ ...confirmFields(await p2.text())!, action: "connect" }).toString(), headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" } });
    expect(r2.status).toBe(303);
    expect(r2.headers.get("location")).toStartWith(`invincible://sso-callback?tx=${s2.tx}&ticket=`);
  });
});

describe("Easy Connect: Google's first account ID is pinned on this node", () => {
  test("with no sub in the allowlist, the first sub seen is kept; another account for the same email is refused and you're told", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const signIn = async (sub: string) => {
      const client = h.makeClient();
      const started = await (await h.startFlow(client, "google", { returnTo: "native" })).res.json();
      const authUrl = new URL(started.authorizeUrl);
      h.mock.lastNonceSeen = authUrl.searchParams.get("nonce")!;
      h.mock.googleIdTokenClaims = ({ nonce }) => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub,
        email: "owner@example.test",
        email_verified: true,
        nonce,
        iat: Math.floor(h.getNow() / 1000) - 5,
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
      const cb = await h.callback(`/connect/sso/callback/google?code=c&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`);
      return { client, location: cb.headers.get("location") ?? "" };
    };
    const alerts = () => h.store.eventsSince({}, 1000).events.filter((e) => e.kind === "notice.raised" && String((e.body as { key: string }).key).startsWith("sso-sub-changed:"));

    const first = await signIn("100000000000000000001");
    expect(first.location).toContain("ticket=");
    expect(h.local.observedSub("owner@example.test")).toBe("100000000000000000001");

    h.advance(61_000);
    const second = await signIn("200000000000000000002");
    expect(second.location).toContain("error=access_denied");
    // The first stays pinned, never overwritten by the one refused.
    expect(h.local.observedSub("owner@example.test")).toBe("100000000000000000001");
    // You're told once (an alert, never the email itself in the log), however often it is tried within the hour.
    expect(alerts()).toHaveLength(1);
    expect(JSON.stringify(alerts())).not.toContain("owner@example.test");
    h.advance(61_000);
    expect((await signIn("200000000000000000002")).location).toContain("error=access_denied");
    expect(alerts()).toHaveLength(1);

    // The first account still signs in.
    h.advance(61_000);
    expect((await signIn("100000000000000000001")).location).toContain("ticket=");

    // A sub you pin in the allowlist is the one that counts, and becomes this node's pin too.
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, allowed: [{ email: "owner@example.test", sub: "200000000000000000002" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    h.advance(61_000);
    expect((await signIn("200000000000000000002")).location).toContain("ticket=");
    expect(h.local.observedSub("owner@example.test")).toBe("200000000000000000002");
  });
});

describe("Easy Connect: Cloudflare Access (web zero-reload + native handoff + service_token rejection)", () => {
  test("zero-reload web verify + native complete from the edge's header + CSRF guard + rejects service_token", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({
        provider: "cloudflare",
        teamDomain: CF_TEAM,
        aud: [CF_AUD],
        allowedEmails: ["owner@example.test"],
        thisNode: CF_AUD,
      }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    const makeCfJwt = (overrides: Record<string, unknown> = {}) =>
      signRs256Jwt(
        RSA_2048.privateKey,
        { alg: "RS256", kid: "cf-kid-1", typ: "JWT" },
        {
          iss: `https://${CF_TEAM}.cloudflareaccess.com`,
          aud: [CF_AUD],
          type: "app",
          email: "owner@example.test",
          sub: "cf-user-1",
          iat: Math.floor(h.getNow() / 1000) - 5,
          exp: Math.floor(h.getNow() / 1000) + 300,
          // (The edge mints each token afresh: each is used once.)
          identity_nonce: b64u(randomBytes(12)),
          ...overrides,
        },
      );

    // Discovery hint reflects presence of CF Access token
    const mNoJwt = await (await h.req("GET", "/connect/methods")).json();
    expect(mNoJwt.cloudflare).toBe(true);
    expect(mNoJwt.cloudflareHint).toBe(false);
    const mWithJwt = await (await h.req("GET", "/connect/methods", { headers: { "cf-access-jwt-assertion": makeCfJwt() } })).json();
    expect(mWithJwt.cloudflareHint).toBe(true);

    // 1. Web zero-reload fast path (POST /connect/sso/cloudflare/verify)
    const webClient = h.makeClient();
    const sWeb = await (await h.startFlow(webClient, "cloudflare", { returnTo: "web" })).res.json();

    // Cross-site request or non-JSON content-type blocked before verification
    const crossSite = await h.req("POST", "/connect/sso/cloudflare/verify", {
      body: { tx: sWeb.tx },
      headers: { "sec-fetch-site": "cross-site", "cf-access-jwt-assertion": makeCfJwt() },
    });
    expect(crossSite.status).toBe(403);
    const badCt = await h.req("POST", "/connect/sso/cloudflare/verify", {
      body: JSON.stringify({ tx: sWeb.tx }),
      headers: { "content-type": "text/plain", "sec-fetch-site": "same-origin", "cf-access-jwt-assertion": makeCfJwt() },
    });
    expect(badCt.status).toBe(415);

    // Same-origin JSON succeeds without page reload
    const verifyRes = await h.req("POST", "/connect/sso/cloudflare/verify", {
      body: { tx: sWeb.tx },
      headers: { "sec-fetch-site": "same-origin", "cf-access-jwt-assertion": makeCfJwt() },
    });
    expect(verifyRes.status).toBe(200);
    const { ticket: webTicket } = (await verifyRes.json()) as { tx: string; ticket: string };
    expect((await h.finishFlow(webClient, { tx: sWeb.tx, ticket: webTicket })).res.status).toBe(200);

    // 2. Native handoff (GET /connect/sso/cloudflare/complete?tx=...) with the JWT the edge adds (never the cookie)
    const nativeClient = h.makeClient();
    const sNative = await (await h.startFlow(nativeClient, "cloudflare", { returnTo: "native" })).res.json();
    const completeRes = await h.callback(`/connect/sso/cloudflare/complete?tx=${sNative.tx}`, {
      headers: { cookie: "other=1", "cf-access-jwt-assertion": makeCfJwt() },
    });
    expect(completeRes.status).toBe(303);
    const nativeLoc = new URL(completeRes.headers.get("location")!);
    expect(nativeLoc.protocol).toBe("invincible:");
    expect(nativeLoc.host).toBe("sso-callback");
    expect((await h.finishFlow(nativeClient, { tx: nativeLoc.searchParams.get("tx")!, ticket: nativeLoc.searchParams.get("ticket")! })).res.status).toBe(200);

    // 3. Reject a service token's JWT, in the shape Cloudflare Access sends one (type "app" like a person's, a
    //    common_name of the token's client id, an empty sub, no email): valid signature, iss and aud notwithstanding.
    const svcClient = h.makeClient();
    const sSvc = await (await h.startFlow(svcClient, "cloudflare", { returnTo: "web" })).res.json();
    const svcRes = await h.req("POST", "/connect/sso/cloudflare/verify", {
      body: { tx: sSvc.tx },
      headers: { "sec-fetch-site": "same-origin", "cf-access-jwt-assertion": makeCfJwt({ common_name: "FAKE-client-id.access", sub: "", email: undefined }) },
    });
    expect(svcRes.status).toBe(403);

    // 4. Reject unsigned Cf-Access-Authenticated-User-Email header without JWT
    const spoofClient = h.makeClient();
    const sSpoof = await (await h.startFlow(spoofClient, "cloudflare", { returnTo: "web" })).res.json();
    const spoofRes = await h.req("POST", "/connect/sso/cloudflare/verify", {
      body: { tx: sSpoof.tx },
      headers: { "sec-fetch-site": "same-origin", "cf-access-authenticated-user-email": "owner@example.test" },
    });
    expect(spoofRes.status).toBe(401);
  });
});

describe("Easy Connect: a provider's answer that comes compressed", () => {
  test("is asked not to, never unpacked, and refused unread: at Google's and GitHub's token addresses, and GitHub's account and lookup", async () => {
    const h = createHarness();
    await h.sso.setProvider(SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }), CLIENT_DEFAULT_SCOPES, { trust: "owner" });
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const signIn = async (provider: "google" | "github"): Promise<string> => {
      const started = await (await h.startFlow(h.makeClient(), provider, { returnTo: "native" })).res.json();
      const url = new URL(started.authorizeUrl);
      h.mock.lastNonceSeen = url.searchParams.get("nonce") ?? "";
      const back = await h.callback(`/connect/sso/callback/${provider}?code=c&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
      return back.headers.get("location") ?? "";
    };
    const token = { google: "https://mock-google.example.test/token", github: "https://mock-github.example.test/token" };
    const account = "https://mock-github-api.example.test/user";
    const lookup = "https://mock-github-api.example.test/users/owner";
    // As they come today: each is taken.
    for (const provider of ["google", "github"] as const) expect(await signIn(provider)).toContain("ticket=");
    expect((await h.sso.resolveGithubUser("owner")).id).toBe(583231);
    for (const url of [token.google, token.github, account, lookup]) expect(h.mock.taken.find((t) => t.url === url)).toEqual({ url, encoding: "identity", decompress: false });
    // Compressed all the same: refused.
    for (const [provider, url] of [["google", token.google], ["github", token.github], ["github", account]] as const) {
      h.mock.packed = new Set([url]);
      expect([url, await signIn(provider)]).toEqual([url, expect.stringContaining("error=provider_error")]);
    }
    h.mock.packed = new Set([lookup]);
    await expect(h.sso.resolveGithubUser("owner")).rejects.toThrow("GitHub API: the answer came compressed, which it was asked not to: refused before it was read");
  });
});

describe("Easy Connect: refusals stay on the node that refused", () => {
  test("a stranger's refused sign-ins write nothing to the replicated log; this node counts them, by provider and reason", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const replicated = () => h.store.eventsSince({}, 10_000).events.length;
    const before = replicated();

    // GitHub: an account not on the allowlist, and one that isn't a user, many times over.
    let refusedGithub = 0;
    for (const user of [{ id: 777777, login: "stranger", type: "User" }, { id: 888888, login: "acme", type: "Organization" }]) {
      h.mock.githubUser = user;
      for (let i = 0; i < 6; i++) {
        const started = await (await h.startFlow(h.makeClient(), "github", { returnTo: "native", ip: `192.0.2.${i + 1}` })).res.json();
        const state = new URL(started.authorizeUrl).searchParams.get("state")!;
        const cb = await h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(state)}`);
        expect(cb.headers.get("location")).toContain("error=access_denied");
        refusedGithub++;
      }
      h.advance(61_000);
    }

    // Google: an email not on the allowlist, and one not verified.
    for (const claims of [{ email: "stranger@example.test", email_verified: true }, { email: "owner@example.test", email_verified: false }]) {
      const started = await (await h.startFlow(h.makeClient(), "google", { returnTo: "native" })).res.json();
      const authUrl = new URL(started.authorizeUrl);
      h.mock.lastNonceSeen = authUrl.searchParams.get("nonce")!;
      h.mock.googleIdTokenClaims = ({ nonce }) => ({ iss: "https://accounts.google.com", aud: GOOGLE_CLIENT_ID, sub: "300000000000000000003", nonce, iat: Math.floor(h.getNow() / 1000) - 5, exp: Math.floor(h.getNow() / 1000) + 300, ...claims });
      const cb = await h.callback(`/connect/sso/callback/google?code=c&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`);
      expect(cb.headers.get("location")).toContain("error=access_denied");
    }

    // A finish whose proof fails (the ticket held, the device key not).
    h.mock.githubUser = { id: 583231, login: "owner", type: "User" };
    const victim = h.makeClient();
    const started = await (await h.startFlow(victim, "github", { returnTo: "native" })).res.json();
    const cb = await h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`);
    const ticket = new URL(cb.headers.get("location")!).searchParams.get("ticket")!;
    expect((await h.finishFlow(h.makeClient(), { tx: started.tx, ticket })).res.status).toBe(401);

    // Not one event more in the log every node replicates and keeps.
    expect(replicated()).toBe(before);
    expect(h.store.device(victim.id)).toBeNull();

    // This node keeps the count, in local.db, and shows it to you.
    const cfg = await h.sso.getConfig();
    expect(cfg.providers.github.refusals.lastDay).toBe(refusedGithub + 1);
    expect(cfg.providers.google.refusals.lastDay).toBe(2);
    expect(cfg.providers.github.refusals.lastAt).toBe(h.getNow());
    expect(cfg.providers.cloudflare.refusals).toEqual({ lastDay: 0, lastAt: null });
    // A day on, they have aged out of the day's count.
    h.advance(25 * 60 * 60_000);
    expect((await h.sso.getConfig()).providers.github.refusals.lastDay).toBe(0);

    // What you do, and a device that does enroll, are still in the log for every node.
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, allowed: [{ id: 583231 }, { id: 583232 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    expect(h.store.eventsSince({}, 10_000).events.filter((e) => e.kind === "ledger.recorded").length).toBeGreaterThan(0);
  });
});

describe("Easy Connect: a Cloudflare Access token is fresh, used once, from Cloudflare's header, for this node's own application", () => {
  const OTHER_AUD = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  async function cfHarness(thisNode: string | null = CF_AUD) {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "cloudflare", teamDomain: CF_TEAM, aud: [CF_AUD, OTHER_AUD], allowedEmails: ["owner@example.test"], thisNode }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const token = (claims: Record<string, unknown> = {}) =>
      signRs256Jwt(
        RSA_2048.privateKey,
        { alg: "RS256", kid: "cf-kid-1", typ: "JWT" },
        { iss: `https://${CF_TEAM}.cloudflareaccess.com`, aud: [CF_AUD], type: "app", email: "owner@example.test", sub: "cf-user-1", iat: Math.floor(h.getNow() / 1000) - 5, exp: Math.floor(h.getNow() / 1000) + 3600, ...claims },
      );
    /** A sign-in started by a new device, completed with `headers`: the device enrolled, or null. */
    const attempt = async (headers: Record<string, string>) => {
      const client = h.makeClient();
      const started = await (await h.startFlow(client, "cloudflare", { returnTo: "native" })).res.json();
      if (!started.tx) return { status: "start refused", enrolled: false };
      const done = await h.callback(`/connect/sso/cloudflare/complete?tx=${started.tx}`, { headers });
      const loc = new URL(done.headers.get("location") ?? "invincible://sso-callback");
      const ticket = loc.searchParams.get("ticket");
      if (!ticket) return { status: loc.searchParams.get("error") ?? String(done.status), enrolled: false };
      const fin = await h.finishFlow(client, { tx: loc.searchParams.get("tx")!, ticket });
      h.advance(61_000);
      return { status: String(fin.res.status), enrolled: h.store.device(client.id) !== null };
    };
    return { h, token, attempt };
  }

  test("one token, issued 20 hours ago and not yet expired, enrolls nothing", async () => {
    const { h, token, attempt } = await cfHarness();
    const old = token({ iat: Math.floor(h.getNow() / 1000) - 20 * 3600, exp: Math.floor(h.getNow() / 1000) + 4 * 3600 });
    expect(await attempt({ "cf-access-jwt-assertion": old })).toMatchObject({ enrolled: false });
  });

  // N6 (29 November 2026): an Access application keeps one token for its whole session (24 hours by default), its iat at
  // your first visit, so past five minutes every sign-in was refused as "expired", with nothing to say what to change.
  test("a token Access reused from an earlier sign-in is refused in words you can act on: on the page, in the refusals, in the log", async () => {
    const { h, token } = await cfHarness();
    const words = "Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'";
    const reused = token({ iat: Math.floor(h.getNow() / 1000) - 20 * 60 });
    // A sign-in that shows its code on the node's page (inv connect --manual): the page says what to change.
    const manual = await (await h.startFlow(h.makeClient(), "cloudflare", { returnTo: "code" })).res.json();
    const page = await h.req("GET", `/connect/sso/cloudflare/complete?tx=${manual.tx}`, { headers: { "cf-access-jwt-assertion": reused } });
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain("Cloudflare Access reused a token from an earlier sign-in");
    expect(html).toContain("No duration, expires immediately");
    // The refusal counted on this node says so, whole, and the log once.
    const reasons = (h.localDb.query("SELECT reason FROM sso_refusals WHERE provider = 'cloudflare'").all() as { reason: string }[]).map((r) => r.reason);
    expect(reasons).toEqual([words]);
    expect(h.logs.filter((l) => l.includes(words))).toHaveLength(1);
    // An app's sign-in still comes back "expired", which the apps and the web say in their words.
    const app = await (await h.startFlow(h.makeClient(), "cloudflare", { returnTo: "native" })).res.json();
    const back = await h.req("GET", `/connect/sso/cloudflare/complete?tx=${app.tx}`, { headers: { "cf-access-jwt-assertion": reused } });
    expect(new URL(back.headers.get("location") ?? "invincible://sso-callback").searchParams.get("error")).toBe("expired");
    // A token issued in the future isn't one Access reused: it isn't said so.
    const ahead = await (await h.startFlow(h.makeClient(), "cloudflare", { returnTo: "code" })).res.json();
    const later = await h.req("GET", `/connect/sso/cloudflare/complete?tx=${ahead.tx}`, { headers: { "cf-access-jwt-assertion": token({ iat: Math.floor(h.getNow() / 1000) + 600 }) } });
    expect(await later.text()).not.toContain("No duration");
  });

  test("a token in the CF_Authorization cookie alone (no edge header) enrolls nothing", async () => {
    const { token, attempt } = await cfHarness();
    expect(await attempt({ cookie: `CF_Authorization=${token()}` })).toMatchObject({ enrolled: false });
  });

  test("a fresh token enrolls once; the same token again, for another device, is refused", async () => {
    const { token, attempt } = await cfHarness();
    const once = token();
    expect(await attempt({ "cf-access-jwt-assertion": once })).toEqual({ status: "200", enrolled: true });
    expect(await attempt({ "cf-access-jwt-assertion": once })).toMatchObject({ enrolled: false });
    // (A token minted afresh by the edge for the next sign-in is taken.)
    expect(await attempt({ "cf-access-jwt-assertion": token({ identity_nonce: "next" }) })).toEqual({ status: "200", enrolled: true });
  });

  test("a token for another node's Access application is refused here", async () => {
    const { token, attempt } = await cfHarness();
    expect(await attempt({ "cf-access-jwt-assertion": token({ aud: [OTHER_AUD] }) })).toMatchObject({ enrolled: false });
  });

  test("a node that didn't opt in (the policy reached it from the fleet) offers no Cloudflare sign-in and takes none", async () => {
    const { h, token, attempt } = await cfHarness(null);
    expect(((await (await h.req("GET", "/connect/methods")).json()) as { cloudflare: boolean }).cloudflare).toBe(false);
    expect(await attempt({ "cf-access-jwt-assertion": token() })).toMatchObject({ enrolled: false });
    const cfg = await h.sso.getConfig();
    expect(cfg.providers.cloudflare.thisNode).toBeNull();
    expect(cfg.providers.cloudflare.healthy).toBe(false);
    expect(cfg.providers.cloudflare.issue).toContain("this node");
  });

  // The re-check of 29 November 2026, N1: the used token was forgotten at min(exp, iat + age limit + skew), while the
  // verifier took it until min(exp + skew, iat + age limit + skew), in whole seconds: a token used once enrolled again
  // in that gap.
  test("a used token stays used for as long as it would be taken: past its exp by the skew, and to the end of its last second", async () => {
    const { h, token, attempt } = await cfHarness();
    const at = (second: number) => h.advance(second * 1000 - h.getNow());
    const s = Math.floor(h.getNow() / 1000);

    // Short-lived: exp 2 minutes after iat. Used at once; at exp + 25 s it would still be taken, so it is still used.
    const short = token({ iat: s - 5, exp: s + 120 });
    expect(await attempt({ "cf-access-jwt-assertion": short })).toEqual({ status: "200", enrolled: true });
    at(s + 145);
    expect(await attempt({ "cf-access-jwt-assertion": short })).toMatchObject({ enrolled: false });

    // Long-lived: an hour's exp, held to its age limit. Half a second into its last second, still used.
    const t = Math.floor(h.getNow() / 1000);
    const long = token({ iat: t - 5, exp: t + 3600 });
    expect(await attempt({ "cf-access-jwt-assertion": long })).toEqual({ status: "200", enrolled: true });
    at(t - 5 + 360);
    h.advance(500);
    expect(await attempt({ "cf-access-jwt-assertion": long })).toMatchObject({ enrolled: false });
  });

  // The re-check's N5: the token was spent when the page was shown, so declining a link someone sent you spent yours.
  test("a link someone else started, opened and declined, leaves your token yours: your own sign-in with it right after enrolls", async () => {
    const { h, token, attempt } = await cfHarness();
    const yours = token();
    const attacker = h.makeClient();
    const started = (await (await h.startFlow(attacker, "cloudflare", { returnTo: "native", name: "Attacker Laptop" })).res.json()) as { tx: string };
    const page = await h.req("GET", `/connect/sso/cloudflare/complete?tx=${started.tx}`, { headers: { "cf-access-jwt-assertion": yours } });
    expect(page.status).toBe(200);
    const form = confirmFields(await page.text());
    expect(form).not.toBeNull();
    const declined = await h.req("POST", "/connect/sso/confirm", {
      body: new URLSearchParams({ ...form!, action: "cancel" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
    });
    expect(declined.status).toBe(303);
    expect(h.store.device(attacker.id)).toBeNull();
    h.advance(30_000);
    expect(await attempt({ "cf-access-jwt-assertion": yours })).toEqual({ status: "200", enrolled: true });
  });

  test("a token shown on two pages is spent by the first Connect: the second page's Connect issues nothing", async () => {
    const { h, token } = await cfHarness();
    const one = token();
    const pageOf = async () => {
      const client = h.makeClient();
      const started = (await (await h.startFlow(client, "cloudflare", { returnTo: "native" })).res.json()) as { tx: string };
      const page = await h.req("GET", `/connect/sso/cloudflare/complete?tx=${started.tx}`, { headers: { "cf-access-jwt-assertion": one } });
      return confirmFields(await page.text())!;
    };
    const [first, second] = [await pageOf(), await pageOf()];
    const connect = (form: { tx: string; confirm: string }) =>
      h.req("POST", "/connect/sso/confirm", {
        body: new URLSearchParams({ ...form, action: "connect" }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      });
    const ticketOf = (res: Response) => new URL(res.headers.get("location") ?? "invincible://sso-callback").searchParams.get("ticket");
    expect(ticketOf(await connect(first))).not.toBeNull();
    const again = await connect(second);
    expect(ticketOf(again)).toBeNull();
    expect(new URL(again.headers.get("location") ?? "invincible://x").searchParams.get("error")).toBe("access_denied");
  });
});

describe("Easy Connect: Cloudflare Access service tokens never enroll", () => {
  test("a token with a common_name, or with an empty or missing sub, is refused even when it names an allowlisted email", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "cloudflare", teamDomain: CF_TEAM, aud: [CF_AUD], allowedEmails: ["owner@example.test"], thisNode: CF_AUD }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const cfJwt = (claims: Record<string, unknown>) =>
      signRs256Jwt(
        RSA_2048.privateKey,
        { alg: "RS256", kid: "cf-kid-1", typ: "JWT" },
        { iss: `https://${CF_TEAM}.cloudflareaccess.com`, aud: [CF_AUD], type: "app", iat: Math.floor(h.getNow() / 1000) - 5, exp: Math.floor(h.getNow() / 1000) + 300, ...claims },
      );
    // Cloudflare's service-token shape (no email at all), then the same with an allowlisted email added, then a
    // person's shape whose sub is empty or missing: none is a person who signed in.
    for (const claims of [
      { common_name: "FAKE-client-id.access", sub: "" },
      { common_name: "FAKE-client-id.access", sub: "", email: "owner@example.test" },
      { common_name: "FAKE-client-id.access", sub: "cf-user-1", email: "owner@example.test" },
      { sub: "", email: "owner@example.test" },
      { email: "owner@example.test" },
    ]) {
      const client = h.makeClient();
      const started = await (await h.startFlow(client, "cloudflare", { returnTo: "web" })).res.json();
      const res = await h.req("POST", "/connect/sso/cloudflare/verify", {
        body: { tx: started.tx },
        headers: { "sec-fetch-site": "same-origin", "cf-access-jwt-assertion": cfJwt(claims) },
      });
      expect({ claims, status: res.status }).toEqual({ claims, status: 403 });
      expect(h.store.device(client.id)).toBeNull();
    }
  });
});

describe("Easy Connect: GitHub OAuth + immutable numeric ID (rename-safe)", () => {
  test("authorizes solely by immutable numeric id + type==='User', ignoring username renames & squatters", async () => {
    const h = createHarness();
    // Lookup helper resolves User and rejects Organization
    const resolved = await h.sso.resolveGithubUser("owner");
    expect(resolved.id).toBe(583231);
    await expect(h.sso.resolveGithubUser("acme-org")).rejects.toThrow("not a GitHub user");

    await h.sso.setProvider(
      SsoSetInput.parse({
        provider: "github",
        clientId: GITHUB_CLIENT_ID,
        clientSecret: GITHUB_SECRET,
        allowed: [{ id: 583231, label: "owner" }],
      }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    // 1. Owner renamed their GitHub username from "owner" to "owner-new" -> numeric id still matches -> ALLOWED
    h.mock.githubUser = { id: 583231, login: "owner-new", type: "User" };
    const cliClient = h.makeClient();
    const s1 = await (await h.startFlow(cliClient, "github", { returnTo: "cli-loopback", loopbackPort: 45123 })).res.json();
    const u1 = new URL(s1.authorizeUrl);
    const cb1 = await h.callback(`/connect/sso/callback/github?code=ghcode1&state=${encodeURIComponent(u1.searchParams.get("state")!)}`);
    expect(cb1.status).toBe(303);
    const loc1 = new URL(cb1.headers.get("location")!);
    expect(loc1.origin).toBe("http://127.0.0.1:45123");
    expect((await h.finishFlow(cliClient, { tx: loc1.searchParams.get("tx")!, ticket: loc1.searchParams.get("ticket")! })).res.status).toBe(200);

    // 2. Attacker squats old username "owner" with a different numeric id -> DENIED
    h.mock.githubUser = { id: 999999, login: "owner", type: "User" };
    const squatter = h.makeClient();
    const s2 = await (await h.startFlow(squatter, "github", { returnTo: "native" })).res.json();
    const u2 = new URL(s2.authorizeUrl);
    const cb2 = await h.callback(`/connect/sso/callback/github?code=ghcode2&state=${encodeURIComponent(u2.searchParams.get("state")!)}`);
    expect(cb2.status).toBe(302);
    expect(cb2.headers.get("location")).toBe(`invincible://sso-callback?tx=${s2.tx}&error=access_denied&origin=${encodeURIComponent(NODE_ORIGIN)}`);

    // 3. Non-User account (Bot/Organization) -> DENIED
    h.mock.githubUser = { id: 583231, login: "owner", type: "Organization" };
    const bot = h.makeClient();
    const s3 = await (await h.startFlow(bot, "github", { returnTo: "native" })).res.json();
    const u3 = new URL(s3.authorizeUrl);
    const cb3 = await h.callback(`/connect/sso/callback/github?code=ghcode3&state=${encodeURIComponent(u3.searchParams.get("state")!)}`);
    expect(cb3.status).toBe(302);
    expect(cb3.headers.get("location")).toBe(`invincible://sso-callback?tx=${s3.tx}&error=access_denied&origin=${encodeURIComponent(NODE_ORIGIN)}`);
  });
});

describe("Easy Connect: Section 4 negative security & threat suite", () => {
  test("JWT attacks: forged signature, alg:none, HS256 key confusion, wrong iss/aud/nonce, email_verified:false, expired/stale iat", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    const runGoogleCallback = async (setup: (nonce: string) => void): Promise<string> => {
      h.mock.googleCustomJwt = undefined;
      h.mock.googleSigningKey = RSA_2048.privateKey;
      h.mock.googleIdTokenHeader = undefined;
      const client = h.makeClient();
      const s = await (await h.startFlow(client, "google", { returnTo: "native", ip: `192.0.2.${Math.floor(Math.random() * 200) + 1}` })).res.json();
      const u = new URL(s.authorizeUrl);
      const nonce = u.searchParams.get("nonce")!;
      h.mock.lastNonceSeen = nonce;
      setup(nonce);
      const cb = await h.callback(`/connect/sso/callback/google?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`, {
        headers: { "cf-connecting-ip": `192.0.2.${Math.floor(Math.random() * 200) + 1}` },
      });
      return cb.headers.get("location") ?? "";
    };

    // 1. Forged signature (signed with wrong RSA key)
    const loc1 = await runGoogleCallback(() => {
      h.mock.googleSigningKey = RSA_2048_ALT.privateKey;
    });
    expect(loc1).toContain("error=provider_error");

    // 2. alg: "none"
    const loc2 = await runGoogleCallback((nonce) => {
      const hPart = Buffer.from(JSON.stringify({ alg: "none", kid: "g-kid-1" })).toString("base64url");
      const pPart = Buffer.from(
        JSON.stringify({ iss: "https://accounts.google.com", aud: GOOGLE_CLIENT_ID, sub: "1", email: "owner@example.test", email_verified: true, nonce, iat: Math.floor(h.getNow() / 1000), exp: Math.floor(h.getNow() / 1000) + 300 }),
      ).toString("base64url");
      h.mock.googleCustomJwt = `${hPart}.${pPart}.AAAA`;
    });
    expect(loc2).toContain("error=provider_error");

    // 3. HS256 algorithm confusion using the RSA public key PEM as HMAC secret
    const loc3 = await runGoogleCallback((nonce) => {
      const pubPem = RSA_2048.publicKey.export({ type: "spki", format: "pem" });
      h.mock.googleCustomJwt = signHs256Jwt(
        pubPem,
        { alg: "HS256", kid: "g-kid-1" },
        { iss: "https://accounts.google.com", aud: GOOGLE_CLIENT_ID, sub: "1", email: "owner@example.test", email_verified: true, nonce, iat: Math.floor(h.getNow() / 1000), exp: Math.floor(h.getNow() / 1000) + 300 },
      );
    });
    expect(loc3).toContain("error=provider_error");

    // 4. Wrong iss
    const loc4 = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://evil.example.test",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: true,
        nonce,
        iat: Math.floor(h.getNow() / 1000),
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc4).toContain("error=provider_error");

    // 5. Wrong aud
    const loc5 = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: "other-client.apps.googleusercontent.com",
        sub: "1",
        email: "owner@example.test",
        email_verified: true,
        nonce,
        iat: Math.floor(h.getNow() / 1000),
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc5).toContain("error=provider_error");

    // 6. Wrong nonce
    const loc6 = await runGoogleCallback(() => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: true,
        nonce: "wrong-nonce-value",
        iat: Math.floor(h.getNow() / 1000),
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc6).toContain("error=invalid_state");

    // 7. email_verified: false (and string "true")
    const loc7 = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: false,
        nonce,
        iat: Math.floor(h.getNow() / 1000),
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc7).toContain("error=access_denied");

    const loc7b = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: "true",
        nonce,
        iat: Math.floor(h.getNow() / 1000),
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc7b).toContain("error=access_denied");

    // 8. Expired JWT & stale iat (> 10 min old)
    const loc8 = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: true,
        nonce,
        iat: Math.floor(h.getNow() / 1000) - 800,
        exp: Math.floor(h.getNow() / 1000) - 120,
      });
    });
    expect(loc8).toContain("error=provider_error");

    const loc9 = await runGoogleCallback((nonce) => {
      h.mock.googleIdTokenClaims = () => ({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: "1",
        email: "owner@example.test",
        email_verified: true,
        nonce,
        iat: Math.floor(h.getNow() / 1000) - 700, // > 600s + 60s skew
        exp: Math.floor(h.getNow() / 1000) + 300,
      });
    });
    expect(loc9).toContain("error=provider_error");
  });

  test("JWKS hardening: rejects RSA < 2048 bits, caps body at 64 KB, and rate-limits unknown-kid refresh to 1/60s", async () => {
    let now = Date.UTC(2026, 10, 29, 12, 0);
    let fetches = 0;
    let body = JSON.stringify({ keys: [jwkOf(RSA_1024_WEAK.publicKey, "weak-1024"), jwkOf(RSA_2048.publicKey, "good-2048")] });
    const jwks = new JwksCache({
      now: () => now,
      fetch: (async () => {
        fetches++;
        return new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=3600" } });
      }) as unknown as typeof fetch,
    });

    // Weak 1024-bit RSA key is filtered out -> unknown_kid
    const weakJwt = signRs256Jwt(RSA_1024_WEAK.privateKey, { alg: "RS256", kid: "weak-1024" }, { exp: Math.floor(now / 1000) + 300 });
    await expect(jwks.verifyRs256Jwt(weakJwt, { providerKey: "google", jwksUrl: "https://jwks.example.test/certs" })).rejects.toBeInstanceOf(JwtVerifyError);
    expect(fetches).toBe(2); // initial + 1 forced refresh

    // Rapid kid-fuzzing within 60s triggers ZERO additional outbound fetches!
    for (let i = 0; i < 10; i++) {
      const fuzzJwt = signRs256Jwt(RSA_2048.privateKey, { alg: "RS256", kid: `fuzz-${i}` }, { exp: Math.floor(now / 1000) + 300 });
      await expect(jwks.verifyRs256Jwt(fuzzJwt, { providerKey: "google", jwksUrl: "https://jwks.example.test/certs" })).rejects.toThrow("signing key not found");
    }
    expect(fetches).toBe(2);

    // After 61s, forced refresh is allowed once again (key rotation works!)
    now += 61_000;
    body = JSON.stringify({ keys: [jwkOf(RSA_2048_ALT.publicKey, "rotated-kid")] });
    const rotatedJwt = signRs256Jwt(RSA_2048_ALT.privateKey, { alg: "RS256", kid: "rotated-kid" }, { exp: Math.floor(now / 1000) + 300 });
    const ok = await jwks.verifyRs256Jwt(rotatedJwt, { providerKey: "google", jwksUrl: "https://jwks.example.test/certs" });
    expect(ok.header.kid).toBe("rotated-kid");
    expect(fetches).toBe(3);

    // Oversized (> 64 KB) JWKS body rejected
    jwks.clear();
    body = JSON.stringify({ keys: [], pad: "x".repeat(70 * 1024) });
    const anyJwt = signRs256Jwt(RSA_2048.privateKey, { alg: "RS256", kid: "good-2048" }, { exp: Math.floor(now / 1000) + 300 });
    await expect(jwks.verifyRs256Jwt(anyJwt, { providerKey: "google", jwksUrl: "https://jwks.example.test/certs" })).rejects.toThrow("too large");
  });

  test("callback hijacking (stolen ticket), Login CSRF, replay of start/finish, clock skew, already-enrolled, and TOCTOU policy change", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    // 1. Stolen ticket without victim's device key / clientVerifier fails AND burns tx atomically
    const victim = h.makeClient();
    const attacker = h.makeClient();
    const s1 = await (await h.startFlow(victim, "google", { returnTo: "native" })).res.json();
    const u1 = new URL(s1.authorizeUrl);
    h.mock.lastNonceSeen = u1.searchParams.get("nonce")!;
    const cb1 = await h.callback(`/connect/sso/callback/google?code=c1&state=${encodeURIComponent(u1.searchParams.get("state")!)}`);
    const ticket1 = new URL(cb1.headers.get("location")!).searchParams.get("ticket")!;

    // Attacker tries to claim victim's ticket with attacker's key
    const hijackRes = await h.finishFlow(attacker, { tx: s1.tx, ticket: ticket1 });
    expect(hijackRes.res.status).toBe(401);
    expect(h.store.device(attacker.id)).toBeNull();
    // Even if victim tries afterwards, tx was atomically burned on first finish attempt!
    const afterHijack = await h.finishFlow(victim, { tx: s1.tx, ticket: ticket1 });
    expect(afterHijack.res.status).toBe(401);

    // 2. Stolen ticket + victim device id, wrong clientVerifier (e.g. Login CSRF / wrong signature)
    const s2 = await (await h.startFlow(victim, "google", { returnTo: "web" })).res.json();
    const u2 = new URL(s2.authorizeUrl);
    h.mock.lastNonceSeen = u2.searchParams.get("nonce")!;
    const cb2 = await h.callback(`/connect/sso/callback/google?code=c2&state=${encodeURIComponent(u2.searchParams.get("state")!)}`);
    const ticket2 = cb2.headers.get("location")!.split("#sso=")[1]!.split(".")[1]!;
    const wrongVerifier = await h.finishFlow(victim, { tx: s2.tx, ticket: ticket2, clientVerifier: b64u(randomBytes(32)) });
    expect(wrongVerifier.res.status).toBe(401);

    // 3. Replay of start body rejected (401)
    const cReplay = h.makeClient();
    const { res: rStart1, fields: fReplay, sig: sigReplay } = await h.startFlow(cReplay, "google", { returnTo: "web" });
    expect(rStart1.status).toBe(200);
    const rStart2 = await h.req("POST", "/connect/sso/start", { body: { ...fReplay, sig: sigReplay } });
    expect(rStart2.status).toBe(401);

    // 4. Clock skew > 60s returns 401 with Date header
    const cSkew = h.makeClient();
    const { res: skewStart } = await h.startFlow(cSkew, "google", { ts: h.getNow() - 120_000 });
    expect(skewStart.status).toBe(401);
    expect(skewStart.headers.get("date")).not.toBeNull();

    // 5. Already-enrolled device rejected (409)
    const enrolledClient = h.makeClient();
    enrollDevice(h.store, h.identity, { device: enrolledClient.id, name: "Already", kind: "client", scopes: CLIENT_DEFAULT_SCOPES });
    const { res: dupStart } = await h.startFlow(enrolledClient, "google");
    expect(dupStart.status).toBe(409);

    // 6. TOCTOU: policy disabled mid-flow (via removeSsoProvider) rejects finish!
    const cToctou = h.makeClient();
    const sT = await (await h.startFlow(cToctou, "google", { returnTo: "native" })).res.json();
    const uT = new URL(sT.authorizeUrl);
    h.mock.lastNonceSeen = uT.searchParams.get("nonce")!;
    const cbT = await h.callback(`/connect/sso/callback/google?code=cT&state=${encodeURIComponent(uT.searchParams.get("state")!)}`);
    const ticketT = new URL(cbT.headers.get("location")!).searchParams.get("ticket")!;
    // Owner disables Google SSO mid-flow
    h.sso.removeProvider("google", CLIENT_DEFAULT_SCOPES, { trust: "owner" });
    const finAfterDisable = await h.finishFlow(cToctou, { tx: sT.tx, ticket: ticketT });
    expect(finAfterDisable.res.status).toBe(401); // purged on remove!

    // 7. TOCTOU cross-node: policyDigest changes in ledger WITHOUT local purge (e.g. synced from peer node)
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_SECRET, allowed: [{ email: "owner@example.test" }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const cSync = h.makeClient();
    const sSync = await (await h.startFlow(cSync, "google", { returnTo: "native", ip: "192.0.2.50" })).res.json();
    const uSync = new URL(sSync.authorizeUrl);
    h.mock.lastNonceSeen = uSync.searchParams.get("nonce")!;
    const cbSync = await h.callback(`/connect/sso/callback/google?code=cS&state=${encodeURIComponent(uSync.searchParams.get("state")!)}`, {
      headers: { "cf-connecting-ip": "192.0.2.50" },
    });
    const ticketSync = new URL(cbSync.headers.get("location")!).searchParams.get("ticket")!;
    // Simulate a synced policy change (owner removed email on peer node) directly in vault + store
    const updatedPolicy = ssoPolicyFromInput(
      SsoSetInput.parse({ provider: "google", clientId: GOOGLE_CLIENT_ID, allowed: [{ email: "other@example.test" }] }),
    );
    writeSsoVaultRecord(h.vault, { policy: updatedPolicy, clientSecret: GOOGLE_SECRET });
    h.store.emit(
      h.identity,
      "sso.set",
      { provider: "google", enabled: true, scopes: CLIENT_DEFAULT_SCOPES, policyDigest: sha256B64u("changed"), secret: ssoSecretName("google") },
      { trust: "owner" },
    );
    const finSync = await h.finishFlow(cSync, { tx: sSync.tx, ticket: ticketSync, ip: "192.0.2.50" });
    expect(finSync.res.status).toBe(403);
    expect(h.store.device(cSync.id)).toBeNull();

    // 8. Log redaction assertion: ZERO emails, secrets, tokens, or tickets in logs
    const joinedLogs = h.logs.join("\n");
    expect(joinedLogs).not.toContain("owner@example.test");
    expect(joinedLogs).not.toContain(GOOGLE_SECRET);
    expect(joinedLogs).not.toContain(ticket1);
    expect(joinedLogs).not.toContain(ticket2);
    expect(joinedLogs).not.toContain("FAKE-google-access-token");
  });

  test("rate limits return 429 + Retry-After and SSO_MAX_PENDING caps memory", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "cloudflare", teamDomain: CF_TEAM, aud: [CF_AUD], allowedEmails: ["owner@example.test"], thisNode: CF_AUD }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );

    // Per-IP start limit is 10/min
    for (let i = 0; i < 10; i++) {
      const { res } = await h.startFlow(h.makeClient(), "cloudflare", { ip: "192.0.2.10" });
      expect(res.status).toBe(200);
    }
    const eleventh = await h.startFlow(h.makeClient(), "cloudflare", { ip: "192.0.2.10" });
    expect(eleventh.res.status).toBe(429);
    expect(Number(eleventh.res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Global start limit is 30/min across distinct IPs
    for (let i = 0; i < 20; i++) {
      const { res } = await h.startFlow(h.makeClient(), "cloudflare", { ip: `192.0.2.${20 + i}` });
      expect(res.status).toBe(200);
    }
    const thirtyFirst = await h.startFlow(h.makeClient(), "cloudflare", { ip: "192.0.2.99" });
    expect(thirtyFirst.res.status).toBe(429);

    // Advance 65 seconds -> rate window resets, fill up to SSO_MAX_PENDING = 64 (30 + 30 + 4)
    h.advance(65_000);
    for (let i = 0; i < 30; i++) {
      expect((await h.startFlow(h.makeClient(), "cloudflare", { ip: `198.51.100.${i + 1}` })).res.status).toBe(200);
    }
    h.advance(65_000);
    for (let i = 0; i < SSO_MAX_PENDING - 60; i++) {
      expect((await h.startFlow(h.makeClient(), "cloudflare", { ip: `203.0.113.${i + 1}` })).res.status).toBe(200);
    }
    // The 65th pending tx (within the 5 min TTL) is taken: the oldest pending one makes room (review finding 6).
    const overflow = await h.startFlow(h.makeClient(), "cloudflare", { ip: "203.0.113.200" });
    expect(overflow.res.status).toBe(200);
  });

  test("forwarded addresses count only from the trusted proxy; pending sign-ins are capped per source and the oldest make room", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const stateOf = async (started: Response) => new URL(((await started.json()) as { authorizeUrl: string }).authorizeUrl).searchParams.get("state")!;
    const callback = (state: string) => h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(state)}`);

    // 1. One client that isn't the proxy, a new X-Forwarded-For / CF-Connecting-IP on every request: one source to the
    //    node, held to one source's rate (10 a minute), however it names itself.
    let taken = 0;
    for (let i = 0; i < 30; i++) {
      const spoofed = `198.51.100.${i + 1}`;
      const { res } = await h.startFlow(h.makeClient(), "github", { peer: "192.0.2.200", extraHeaders: { "x-forwarded-for": spoofed, "cf-connecting-ip": spoofed } });
      if (res.status === 200) taken++;
    }
    expect(taken).toBe(10);

    // 2. One source holds at most four sign-ins pending: its fifth makes room by its own oldest, never anyone else's.
    h.advance(61_000);
    const states: string[] = [];
    for (let i = 0; i < 5; i++) states.push(await stateOf((await h.startFlow(h.makeClient(), "github", { ip: "192.0.2.77" })).res));
    expect((await callback(states[0]!)).status).toBe(400); // made room: "expired or already used"
    expect((await callback(states[4]!)).status).toBe(303);

    // 3. Many sources fill every pending slot: your own start is still taken (the oldest of the busiest source goes).
    h.advance(61_000);
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 30; i++) {
        const { res } = await h.startFlow(h.makeClient(), "github", { ip: `203.0.113.${round * 30 + i + 1}` });
        if (res.status !== 200) break;
      }
      h.advance(61_000);
    }
    const yours = await h.startFlow(h.makeClient(), "github", { ip: "192.0.2.10" });
    expect(yours.res.status).toBe(200);
    expect((await callback(await stateOf(yours.res))).status).toBe(303);
  });

  // The re-check of 29 November 2026, N2: room was made from sign-ins in any state, so behind a proxy you haven't named
  // (every request one source) a stranger's four starts pushed out yours while it waited on its confirmation page.
  test("a sign-in past its provider, on its confirmation page, is never pushed out to make room: only those still pending are", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const yours = await h.startFlow(h.makeClient(), "github", { peer: "192.0.2.5", returnTo: "native" });
    const state = new URL(((await yours.res.json()) as { authorizeUrl: string }).authorizeUrl).searchParams.get("state")!;
    const page = await h.req("GET", `/connect/sso/callback/github?code=c&state=${encodeURIComponent(state)}`, { peer: "192.0.2.5" });
    const form = confirmFields(await page.text());
    expect(form).not.toBeNull();

    // A stranger at the same address (one source, as behind an unnamed proxy): more starts than one source may hold.
    for (let i = 0; i < 6; i++) expect((await h.startFlow(h.makeClient(), "github", { peer: "192.0.2.5" })).res.status).toBe(200);

    const confirmed = await h.req("POST", "/connect/sso/confirm", {
      body: new URLSearchParams({ ...form!, action: "connect" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" },
      peer: "192.0.2.5",
    });
    expect(confirmed.status).toBe(303);
    expect(new URL(confirmed.headers.get("location") ?? "invincible://sso-callback").searchParams.get("ticket")).not.toBeNull();
  });

  test("a source's limit is the same every minute: ten starts, not eleven, after a quiet minute", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "cloudflare", teamDomain: CF_TEAM, aud: [CF_AUD], allowedEmails: ["owner@example.test"], thisNode: CF_AUD }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    for (let minute = 0; minute < 3; minute++) {
      let taken = 0;
      for (let i = 0; i < 15; i++) if ((await h.startFlow(h.makeClient(), "cloudflare", { ip: "192.0.2.44" })).res.status === 200) taken++;
      expect({ minute, taken }).toEqual({ minute, taken: 10 });
      h.advance(61_000);
    }
  });

  test("INVINCIBLE_TRUSTED_PROXIES: addresses only, comma-separated; unset, none is believed", () => {
    expect(loadEnv({ INVINCIBLE_TRUSTED_PROXIES: "127.0.0.1, ::1" }).INVINCIBLE_TRUSTED_PROXIES).toEqual(["127.0.0.1", "::1"]);
    expect(loadEnv({}).INVINCIBLE_TRUSTED_PROXIES).toBeUndefined();
    expect(() => loadEnv({ INVINCIBLE_TRUSTED_PROXIES: "proxy.example.test" })).toThrow("INVINCIBLE_TRUSTED_PROXIES");
  });

  test("a finish that can't show the ticket leaves the sign-in alone: only one that holds it uses it up", async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    const owner = h.makeClient();
    const started = await (await h.startFlow(owner, "github", { returnTo: "code" })).res.json();
    const page = await (await h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`)).text();
    const { ticket } = parseCompletionCode(page.match(/<pre>([^<]+)<\/pre>/)![1]!)!;
    // Someone who saw the sign-in's id (it is in the link) but not the ticket tries to finish it, with the owner's
    // device id and with their own.
    const stranger = h.makeClient();
    expect((await h.finishFlow(stranger, { tx: started.tx, ticket: b64u(randomBytes(32)) })).res.status).toBe(401);
    expect((await h.finishFlow(owner, { tx: started.tx, ticket: b64u(randomBytes(32)), signWith: stranger.secret })).res.status).toBe(401);
    // The owner's own finish still goes through.
    expect((await h.finishFlow(owner, { tx: started.tx, ticket })).res.status).toBe(200);
  });
});

describe("Easy Connect: live daemon HTTP server integration (/api/connect/* auth wall + /connect/* flow)", () => {
  test("enforces /api/* auth wall, persists publicOrigin, enrolls via proxied listener, and serves signed v2 whoami", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-sso-daemon-"));
    const port = freePort();
    const proxyPort = freePort();
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
    const caps: Capabilities = {
      os: "linux",
      arch: "x64",
      hostname: "sso-test",
      cores: 4,
      cpu: "test",
      memoryGb: 8,
      hasBattery: false,
      gpu: [],
      docker: false,
      vm: { kvm: false, tools: [] },
      tools: [],
      localModels: [],
      tailscale: null,
    };

    let nonceSeen = "";
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mock-google.example.test/certs") {
        return Response.json({ keys: [jwkOf(RSA_2048.publicKey, "g-kid-1")] });
      }
      if (url === "https://mock-google.example.test/token") {
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = signRs256Jwt(
          RSA_2048.privateKey,
          { alg: "RS256", kid: "g-kid-1", typ: "JWT" },
          {
            iss: "https://accounts.google.com",
            aud: GOOGLE_CLIENT_ID,
            sub: "100000000000000000077",
            email: "owner@example.test",
            email_verified: true,
            nonce: nonceSeen,
            iat: nowSec - 2,
            exp: nowSec + 300,
          },
        );
        return Response.json({ access_token: "FAKE-tok", id_token: idToken });
      }
      return fetch(input, init);
    }) as typeof fetch;

    const home = new Home(join(dir, "node"));
    const { identity } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
    store.close();
    home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore: "file", advertise: "127.0.0.1" });

    const daemon = await startDaemon(home, {
      proxyPort,
      capabilities: caps,
      backups: false,
      defaultHeartbeat: false,
      archiveIntervalMs: false,
      lookIntervalMs: false,
      ciWatchMs: false,
      wakeWatchMs: false,
      pullWatchMs: false,
      fetch: mockFetch,
      ssoEndpoints: {
        googleAuthorize: "https://mock-google.example.test/auth",
        googleToken: "https://mock-google.example.test/token",
        googleJwks: "https://mock-google.example.test/certs",
      },
      log: () => {},
    });

    try {
      const adminToken = home.adminToken();
      const loopback = `http://127.0.0.1:${port}`;

      // 1. /api/connect/* requires auth (zero exceptions on /api/*)
      expect((await fetch(`${proxyOrigin}/api/connect/sso`)).status).toBe(401);
      expect((await fetch(`${proxyOrigin}/api/connect/info`)).status).toBe(401);

      // Admin token rejected on proxied listener (loopback only!)
      expect((await fetch(`${proxyOrigin}/api/connect/sso`, { headers: { authorization: `Bearer ${adminToken}` } })).status).toBe(401);

      // Arm token rejected (403) even on loopback
      const mintRes = await fetch(`${loopback}/api/arms`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "bot-arm", scopes: ["mind:read"] }),
      });
      expect(mintRes.status).toBe(200);
      const { token: armToken } = (await mintRes.json()) as { token: string };
      expect((await fetch(`${loopback}/api/connect/sso`, { headers: { authorization: `Bearer ${armToken}` } })).status).toBe(403);

      // Peer full node (holds fleet:admin!) is ALSO rejected (403) because Easy Connect is ownerOnly!
      const peerNode = newNodeIdentity();
      enrollDevice(daemon.store, identity, { device: peerNode.id, name: "peer-node", kind: "node", box: b64u(peerNode.boxPublic) });
      const peerHeaders = await signRequest(peerNode.id, peerNode.sign, "GET", "/api/connect/sso", new Uint8Array(), Date.now(), identity.id);
      expect((await fetch(`${proxyOrigin}/api/connect/sso`, { headers: peerHeaders })).status).toBe(403);

      // 2. Owner sets node-local publicOrigin and configures Google SSO
      const setOrig = await fetch(`${loopback}/api/connect/origin`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ origin: proxyOrigin }),
      });
      expect(setOrig.status).toBe(200);
      expect(home.readConfig().publicOrigin).toBe(proxyOrigin);

      const setSso = await fetch(`${loopback}/api/connect/sso`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "google",
          enabled: true,
          clientId: GOOGLE_CLIENT_ID,
          clientSecret: GOOGLE_SECRET,
          allowed: [{ email: "owner@example.test" }],
        }),
      });
      expect(setSso.status).toBe(200);

      // 3. Unauthenticated client connects over proxied listener
      const methodsRes = await fetch(`${proxyOrigin}/connect/methods`);
      expect(methodsRes.status).toBe(200);
      expect(await methodsRes.json()).toEqual({ v: 1, pair: true, google: true, cloudflare: false, github: false, cloudflareHint: false });

      const secret = newClientSecret();
      const client = clientIdentity(secret);
      const clientVerifier = b64u(randomBytes(32));
      const c1 = nodeChallenge();
      const startFields = {
        provider: "google" as const,
        device: client.id,
        name: "Live Client",
        returnTo: "web" as const,
        clientCommitment: sha256B64u(clientVerifier),
        challenge: c1,
        ts: Date.now(),
      };
      // The web app's posts, from its page at the node's own address: a browser says so (Origin).
      const startRes = await fetch(`${proxyOrigin}/connect/sso/start`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: proxyOrigin },
        body: JSON.stringify({ ...startFields, sig: b64u(signP256(secret, ssoStartSigningInput(startFields))) }),
      });
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as { tx: string; authorizeUrl: string; node: string; proof: string };
      expect(verifyNodeProof(started.node, c1, started.proof)).toBe(true);

      const authUrl = new URL(started.authorizeUrl);
      nonceSeen = authUrl.searchParams.get("nonce")!;
      const page = await fetch(
        `${proxyOrigin}/connect/sso/callback/google?code=live-code&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
        { redirect: "manual" },
      );
      // The node's own page names the device; confirming it there (a same-origin post) issues the ticket.
      expect(page.status).toBe(200);
      const pageHtml = await page.text();
      expect(pageHtml).toContain("Live Client");
      const cbRes = await fetch(`${proxyOrigin}/connect/sso/confirm`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: proxyOrigin },
        body: new URLSearchParams({ ...confirmFields(pageHtml)!, action: "connect" }).toString(),
        redirect: "manual",
      });
      expect(cbRes.status).toBe(303);
      const ticket = cbRes.headers.get("location")!.split("#sso=")[1]!.split(".")[1]!;

      const c2 = nodeChallenge();
      const finTs = Date.now();
      const finSig = b64u(
        signP256(
          secret,
          ssoFinishSigningInput({ tx: started.tx, ticketHash: sha256B64u(ticket), device: client.id, node: started.node, challenge: c2, ts: finTs }),
        ),
      );
      const finRes = await fetch(`${proxyOrigin}/connect/sso/finish`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: proxyOrigin },
        body: JSON.stringify({ tx: started.tx, ticket, device: client.id, clientVerifier, challenge: c2, ts: finTs, sig: finSig }),
      });
      expect(finRes.status).toBe(200);
      const finished = (await finRes.json()) as { enrolled: boolean; node: string; proof: string };
      expect(finished.enrolled).toBe(true);
      expect(verifyNodeProof(finished.node, c2, finished.proof)).toBe(true);

      // 4. Enrolled client immediately makes a signed invincible-req/v2 call to GET /api/whoami!
      const c3 = nodeChallenge();
      const whoPath = `/api/whoami?challenge=${encodeURIComponent(c3)}`;
      const reqHeaders = await signRequest(client.id, client.sign, "GET", whoPath, new Uint8Array(), Date.now(), started.node);
      const whoRes = await fetch(`${proxyOrigin}${whoPath}`, { headers: reqHeaders });
      expect(whoRes.status).toBe(200);
      const who = (await whoRes.json()) as { device: string; kind: string; node: string; proof: string; scopes: string[] };
      expect(who.device).toBe(client.id);
      expect(who.kind).toBe("client");
      expect(who.scopes).not.toContain("gateway:mint");
      expect(verifyNodeProof(who.node, c3, who.proof)).toBe(true);

      // 5. What a sign-in never grants by itself waits in Needs you, as a pairing does; the device can't see it there.
      expect(who.scopes).not.toContain("fleet:admin");
      const awaiting = (finished as unknown as { awaiting: { scopes: string[]; code: string } }).awaiting;
      expect(awaiting.scopes).toContain("fleet:admin");
      const signed = async (method: "GET" | "POST", path: string, body?: unknown) => {
        const bytes = body === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(body));
        const headers = await signRequest(client.id, client.sign, method, path, bytes, Date.now(), started.node);
        return fetch(`${proxyOrigin}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: bytes }) });
      };
      expect((await signed("GET", "/api/pairings")).status).toBe(403);
      const admin = async (method: "GET" | "POST", path: string, body?: unknown) =>
        fetch(`${loopback}${path}`, { method, headers: { authorization: `Bearer ${adminToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const { pairings } = (await (await admin("GET", "/api/pairings")).json()) as { pairings: { invite: string; device: string; sas: string; via?: string; scopes?: string[] }[] };
      const asking = pairings.find((p) => p.device === client.id)!;
      expect(asking).toMatchObject({ sas: awaiting.code, via: "google" });
      // Approved from a device that holds fleet:admin (here, the terminal): it may do the rest now.
      expect((await admin("POST", "/api/pairings/approve", { invite: asking.invite, device: client.id })).status).toBe(200);
      const c4 = nodeChallenge();
      const who2 = (await (await signed("GET", `/api/whoami?challenge=${encodeURIComponent(c4)}`)).json()) as { scopes: string[] };
      expect(who2.scopes).toContain("fleet:admin");
      // The notice that it joined is never its own to dismiss, even now that it may dismiss others; another device may.
      const key = `sso-enrolled:${client.id}`;
      expect((await signed("POST", "/api/notices/dismiss", { key })).status).toBe(403);
      expect((await admin("POST", "/api/notices/dismiss", { key })).status).toBe(200);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Easy Connect: the web app signs in only from a page at the node's own address", () => {
  /*
   * The re-check of 30 November 2026, W1: the web app opened at another address (a relay forwarding to your node, or
   * another name for it) starts a sign-in whose return lands at the node's own address, where no pending sign-in is
   * held, so the page there shows a completion code to paste back into the page you started from; a relay serving that
   * page takes the code and enrols your browser through itself. A browser's post says which page sent it (Origin): a web
   * sign-in starts and finishes only from a page at the node's own public origin, and a post that says none is refused.
   */
  const github = async () => {
    const h = createHarness();
    await h.sso.setProvider(
      SsoSetInput.parse({ provider: "github", clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: 583231 }] }),
      CLIENT_DEFAULT_SCOPES,
      { trust: "owner" },
    );
    return h;
  };

  test("a web start from a page at another address, or one that doesn't say, is refused; the node's own page starts", async () => {
    const h = await github();
    for (const page of ["https://node-example.test", "https://evil.node.example.test", "https://node.example.test:8443", "http://127.0.0.1:7777", "null", null]) {
      const { res } = await h.startFlow(h.makeClient(), "github", { returnTo: "web", origin: page });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toMatch(/own address/);
    }
    h.advance(61_000); // (a source's starts are limited to ten a minute)
    // The node's own page, however its origin is written (case, a default port, a host's final dot aside).
    for (const page of [NODE_ORIGIN, "HTTPS://Node.Example.Test:443", "https://node.example.test."]) {
      expect((await h.startFlow(h.makeClient(), "github", { returnTo: "web", origin: page })).res.status).toBe(200);
    }
    // An app's and inv's start carry no page: unchanged.
    expect((await h.startFlow(h.makeClient(), "github", { returnTo: "native", origin: null })).res.status).toBe(200);
    expect((await h.startFlow(h.makeClient(), "github", { returnTo: "code", origin: null })).res.status).toBe(200);
  });

  test("a web finish from a page at another address, or one that doesn't say, is refused, and uses its ticket up", async () => {
    const h = await github();
    /** A web sign-in started on the node's own page, through the provider and confirmed: its ticket, from #sso=. */
    const signedIn = async () => {
      const client = h.makeClient();
      const started = (await (await h.startFlow(client, "github", { returnTo: "web" })).res.json()) as { tx: string; authorizeUrl: string };
      const back = await h.callback(`/connect/sso/callback/github?code=c&state=${encodeURIComponent(new URL(started.authorizeUrl).searchParams.get("state")!)}`);
      expect(back.status).toBe(303);
      const [, ticket] = new URL(back.headers.get("location")!).hash.slice("#sso=".length).split(".");
      return { client, tx: started.tx, ticket: ticket! };
    };
    for (const page of ["https://node-example.test", null]) {
      const s = await signedIn();
      const refused = (await h.finishFlow(s.client, { tx: s.tx, ticket: s.ticket, origin: page })).res;
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toMatch(/own address/);
      expect(h.store.device(s.client.id)).toBeNull();
      // Used up: the page at the node's own address can't finish it after.
      expect((await h.finishFlow(s.client, { tx: s.tx, ticket: s.ticket })).res.status).toBe(401);
      expect(h.store.device(s.client.id)).toBeNull();
    }
    // Counted on this node as refused, never in the replicated mind.
    const reasons = (h.localDb.query("SELECT reason FROM sso_refusals WHERE provider = 'github'").all() as { reason: string }[]).map((r) => r.reason);
    expect(reasons.some((r) => /own address/.test(r))).toBe(true);
    // From the node's own page, it finishes.
    const own = await signedIn();
    expect((await h.finishFlow(own.client, { tx: own.tx, ticket: own.ticket })).res.status).toBe(200);
    expect(h.store.device(own.client.id)).not.toBeNull();
  });
});

describe("Easy Connect: a relay at another address can't connect a device to your fleet through itself", () => {
  /*
   * The reviewer's relay (29 November 2026, H1): someone sends you a Quick Connect link naming an address of theirs that
   * forwards everything to your node. You sign in at the real provider and confirm on your node's real page, and the
   * device would be enrolled in your fleet at the relay's address, the relay reading all it says. The node can't tell a
   * relay from you, so its return names its own address (which the relay can't rewrite: your browser fetched that page
   * from the node itself), and the app and inv take a return only from the address they asked.
   */
  test("an app's and inv's return names the node's own address, so a client that checks it refuses a relay's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-sso-relay-"));
    const port = freePort();
    const proxyPort = freePort();
    const realOrigin = `http://127.0.0.1:${proxyPort}`;
    const user = { id: 583231, login: "owner", type: "User" };
    const codes = new Map<string, string>();
    const tokens = new Set<string>();
    // GitHub's stand-in: it sends you back to the redirect_uri it was given, as GitHub does for a registered one.
    const github = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/login/oauth/authorize") {
          const code = b64u(randomBytes(16));
          codes.set(code, u.searchParams.get("code_challenge") ?? "");
          return Response.redirect(`${u.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(u.searchParams.get("state") ?? "")}`, 302);
        }
        if (u.pathname === "/login/oauth/access_token") {
          const form = new URLSearchParams(await req.text());
          const challenge = codes.get(form.get("code") ?? "");
          if (!challenge || sha256B64u(form.get("code_verifier") ?? "") !== challenge) return Response.json({ error: "bad_verification_code" }, { status: 401 });
          const token = b64u(randomBytes(16));
          tokens.add(token);
          return Response.json({ access_token: token, token_type: "bearer" });
        }
        if (u.pathname === "/user") return tokens.delete((req.headers.get("authorization") ?? "").replace(/^Bearer /, "")) ? Response.json(user) : Response.json({}, { status: 401 });
        return new Response("not found", { status: 404 });
      },
    });
    const githubBase = `http://127.0.0.1:${github.port}`;

    const home = new Home(join(dir, "node"));
    const { identity } = await home.createIdentity("file");
    const ledger = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(ledger, identity, { fleetName: "homelab", nodeName: "keep" });
    ledger.close();
    home.writeConfig({ v: 1, name: "keep", fleet, port, keystore: "file", advertise: "127.0.0.1" });
    const caps: Capabilities = { os: "linux", arch: "x64", hostname: "sso-relay", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
    const daemon = await startDaemon(home, {
      proxyPort,
      capabilities: caps,
      backups: false,
      defaultHeartbeat: false,
      archiveIntervalMs: false,
      lookIntervalMs: false,
      ciWatchMs: false,
      wakeWatchMs: false,
      pullWatchMs: false,
      ssoEndpoints: { githubAuthorize: `${githubBase}/login/oauth/authorize`, githubToken: `${githubBase}/login/oauth/access_token`, githubApi: githubBase },
      log: () => {},
    });

    // The relay: the address the link names (it stands for https://keep-example.test). It forwards everything as it came.
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const u = new URL(req.url);
        const headers = new Headers(req.headers);
        headers.delete("host");
        const body = req.method === "GET" ? undefined : new Uint8Array(await req.arrayBuffer());
        const answer = await fetch(realOrigin + u.pathname + u.search, { method: req.method, headers, body, redirect: "manual" });
        return new Response(await answer.arrayBuffer(), { status: answer.status, headers: answer.headers });
      },
    });
    const relayOrigin = `http://127.0.0.1:${relay.port}`;

    try {
      const admin = (path: string, body: unknown) =>
        fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      // The node's own address (it stands for https://keep.example.test), and GitHub sign-in on for you.
      expect((await admin("/api/connect/origin", { origin: realOrigin })).status).toBe(200);
      expect((await admin("/api/connect/sso", { provider: "github", enabled: true, clientId: GITHUB_CLIENT_ID, clientSecret: GITHUB_SECRET, allowed: [{ id: user.id }] })).status).toBe(200);

      /** A device signing in at `contacted`, as the app or inv does, up to the node's return: its start's checks pass. */
      const signIn = async (contacted: string, returnTo: "native" | "cli-loopback") => {
        const secret = newClientSecret();
        const me = clientIdentity(secret);
        const verifier = b64u(randomBytes(32));
        const challenge = nodeChallenge();
        const fields = { provider: "github" as const, device: me.id, name: "Invincible app on iPhone", returnTo, ...(returnTo === "cli-loopback" ? { loopbackPort: 45123 } : {}), clientCommitment: sha256B64u(verifier), challenge, ts: Date.now() };
        const started = (await (await fetch(`${contacted}/connect/sso/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...fields, sig: b64u(signP256(secret, ssoStartSigningInput(fields))) }) })).json()) as { tx: string; authorizeUrl: string; node: string; proof: string };
        // Every check the start has passes at the relay too: it is the real node answering, proving itself.
        expect(started.node).toBe(identity.id);
        expect(verifyNodeProof(started.node, challenge, started.proof)).toBe(true);
        // Your browser: the provider, then the node's own page, fetched from the node itself, and confirmed there.
        const back = (await fetch(started.authorizeUrl, { redirect: "manual" })).headers.get("location") ?? "";
        expect(new URL(back).origin).toBe(realOrigin);
        const page = await (await fetch(back, { redirect: "manual" })).text();
        const confirmed = await fetch(`${realOrigin}/connect/sso/confirm`, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: realOrigin, "sec-fetch-site": "same-origin" },
          body: new URLSearchParams({ ...confirmFields(page)!, action: "connect" }),
        });
        expect(confirmed.status).toBe(303);
        return { secret, me, verifier, started, location: confirmed.headers.get("location") ?? "" };
      };
      /** The finish, sent to `contacted` as the app sends it. */
      const finish = async (contacted: string, s: Awaited<ReturnType<typeof signIn>>, ticket: string) => {
        const challenge = nodeChallenge();
        const ts = Date.now();
        const sig = b64u(signP256(s.secret, ssoFinishSigningInput({ tx: s.started.tx, ticketHash: sha256B64u(ticket), device: s.me.id, node: s.started.node, challenge, ts })));
        return fetch(`${contacted}/connect/sso/finish`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tx: s.started.tx, ticket, device: s.me.id, clientVerifier: s.verifier, challenge, ts, sig }) });
      };
      /** The rule the app (SignIn.finish) and inv connect follow: a return is taken only from the address they asked. */
      const takes = (origin: string | undefined, contacted: string) => origin !== undefined && origin === contacted;

      // 1. The app, at the relay's address: the node's return names the node's own address, not the relay's.
      const app = await signIn(relayOrigin, "native");
      const back = parseConnectLink(app.location);
      expect(back).toMatchObject({ kind: "sso-callback", tx: app.started.tx, origin: realOrigin });
      if (back?.kind !== "sso-callback" || !back.ticket) throw new Error("no ticket");
      // So the app refuses it: nothing is finished, and the device is in no fleet.
      expect(takes(back.origin, relayOrigin)).toBe(false);
      expect(daemon.store.device(app.me.id)).toBeNull();
      // What the node itself can't tell: a client that took that return would be enrolled, at the relay's address.
      const blind = await signIn(relayOrigin, "native");
      const blindBack = parseConnectLink(blind.location);
      if (blindBack?.kind !== "sso-callback" || !blindBack.ticket) throw new Error("no ticket");
      expect((await finish(relayOrigin, blind, blindBack.ticket)).status).toBe(200);
      expect(daemon.store.device(blind.me.id)).not.toBeNull();

      // 2. inv, at the relay's address: its loopback return names the node's own address too.
      const cli = await signIn(relayOrigin, "cli-loopback");
      const loop = new URL(cli.location);
      expect(`${loop.origin}${loop.pathname}`).toBe("http://127.0.0.1:45123/sso-callback");
      expect(loop.searchParams.getAll("origin")).toEqual([realOrigin]);
      expect(takes(loop.searchParams.get("origin") ?? undefined, relayOrigin)).toBe(false);

      // 4. The web app, at the relay's address (the re-check of 30 November 2026, W1): its sign-in's return lands at the
      // node's own address, where the page would show a code to paste back into the page at the relay, which would finish
      // it through itself. A browser's post from that page says where it is (Origin), so the node refuses the start.
      const webStart = async (contacted: string, page: string | null) => {
        const secret = newClientSecret();
        const me = clientIdentity(secret);
        const fields = { provider: "github" as const, device: me.id, name: "Safari on iPhone", returnTo: "web" as const, clientCommitment: sha256B64u(b64u(randomBytes(32))), challenge: nodeChallenge(), ts: Date.now() };
        const headers: Record<string, string> = { "content-type": "application/json", ...(page !== null ? { origin: page, "sec-fetch-site": "same-origin" } : {}) };
        const res = await fetch(`${contacted}/connect/sso/start`, { method: "POST", headers, body: JSON.stringify({ ...fields, sig: b64u(signP256(secret, ssoStartSigningInput(fields))) }) });
        return { res, me };
      };
      const atRelay = await webStart(relayOrigin, relayOrigin);
      expect(atRelay.res.status).toBe(403);
      expect(((await atRelay.res.json()) as { error: string }).error).toMatch(/own address/);
      expect(daemon.store.device(atRelay.me.id)).toBeNull();
      // From the node's own page, at its own address, it starts.
      expect((await webStart(realOrigin, realOrigin)).res.status).toBe(200);

      // 3. At the node's own address, the same sign-in is taken and finishes.
      const direct = await signIn(realOrigin, "native");
      const directBack = parseConnectLink(direct.location);
      if (directBack?.kind !== "sso-callback" || !directBack.ticket) throw new Error("no ticket");
      expect(takes(directBack.origin, realOrigin)).toBe(true);
      expect((await finish(realOrigin, direct, directBack.ticket)).status).toBe(200);
      expect(daemon.store.device(direct.me.id)).not.toBeNull();
    } finally {
      relay.stop(true);
      github.stop(true);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
