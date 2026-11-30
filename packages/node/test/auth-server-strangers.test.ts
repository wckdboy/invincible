import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OAUTH_LIMITS } from "@invincible/core";
import { AuthServer, privateAddress } from "../src/auth-server.ts";

/*
 * What strangers can do at the authorization server, and what ends a grant (docs/CONNECTED-APPS.md): a native app's
 * loopback redirect at whatever port it has (OAuth 2.1 §4.1.2.1, RFC 8252 §7.3), and nothing else of a redirect loosened;
 * a metadata document's required fields, its host's every address public, and fetched at the one checked; caps over all
 * sources, which never push out a request you have open; and a grant that ends with its sign-in reused, never finished,
 * or given by a device that is no longer yours. Over stand-ins.
 */

const ORIGIN = "https://node.example.test";
const CIMD = "https://app.example.test/oauth/client.json";
const VERIFIER = "v".repeat(48);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function world(document: Record<string, unknown> = {}) {
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const yours = new Set(["c_phone"]);
  const fetched: { url: string; host: string | null; serverName: string | undefined }[] = [];
  const addresses = { of: ["203.0.113.7"] };
  const doc = { body: { client_id: CIMD, client_name: "Example", redirect_uris: ["http://127.0.0.1/callback", "http://localhost:3000/cb", "https://app.example.test/cb"], ...document } as Record<string, unknown> };
  const auth = new AuthServer({
    db: new Database(":memory:"),
    origin: () => ORIGIN,
    on: () => true,
    resources: [{ path: "/mcp", scopes: ["mind:read"], waiting: [] }],
    consentPath: (id) => `/#/apps/allow/${id}`,
    now: () => clock.now,
    stands: (device) => yours.has(device),
    lookup: async () => addresses.of,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit & { tls?: { serverName?: string } }) => {
      fetched.push({ url: String(input), host: new Headers(init?.headers).get("host"), serverName: init?.tls?.serverName });
      return Response.json(doc.body);
    }) as typeof fetch,
  });
  const authorize = (over: Record<string, string> = {}, source = "198.51.100.1") => auth.handle(new Request(`${ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: CIMD, redirect_uri: "https://app.example.test/cb", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, scope: "mind:read", ...over })}`), "/oauth/authorize", source) as Promise<Response>;
  const idOf = (r: Response) => r.headers.get("location")!.split("/#/apps/allow/")[1]!;
  const token = async (form: Record<string, string>) => (await (await auth.handle(new Request(`${ORIGIN}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CIMD, ...form }).toString() }), "/oauth/token", "198.51.100.1"))!.json()) as Record<string, string>;
  const allow = async (redirect = "https://app.example.test/cb", by = "c_phone") => {
    const { redirect: back, grant } = auth.consent(idOf(await authorize({ redirect_uri: redirect })), { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: clock.now + 30 * 86_400_000, by }, ORIGIN);
    return { code: new URL(back).searchParams.get("code")!, grant: grant!.id, redirect };
  };
  const connect = async (redirect?: string, by?: string) => {
    const a = await allow(redirect, by);
    return { ...a, ...((await token({ grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, code_verifier: VERIFIER })) as { access_token: string; refresh_token: string }) };
  };
  return { auth, clock, yours, fetched, addresses, doc, authorize, idOf, token, allow, connect };
}

describe("a native app's loopback redirect", () => {
  test("at whatever port it has, its code bound to that very one; its path, its host and a site's port stay exact", async () => {
    const w = world();
    for (const ok of ["http://127.0.0.1:51234/callback", "http://127.0.0.1/callback", "http://localhost:49152/cb"]) expect([ok, (await w.authorize({ redirect_uri: ok })).status]).toEqual([ok, 303]);
    for (const no of ["http://127.0.0.1:51234/other", "http://localhost:51234/callback", "http://127.0.0.1:51234/callback?x=1", "https://app.example.test:8443/cb", "http://[::1]:51234/callback"]) expect([no, (await w.authorize({ redirect_uri: no })).status]).toEqual([no, 400]);
    const a = await w.allow("http://127.0.0.1:51234/callback");
    expect((await w.token({ grant_type: "authorization_code", code: a.code, redirect_uri: "http://127.0.0.1:51235/callback", code_verifier: VERIFIER })).error).toBe("invalid_grant");
    expect((await w.token({ grant_type: "authorization_code", code: a.code, redirect_uri: "http://127.0.0.1:51234/callback", code_verifier: VERIFIER })).access_token).toBeString();
  });
});

describe("a metadata document", () => {
  test("one with no name, or that names a shared secret, is refused", async () => {
    for (const bad of [{ client_name: undefined }, { client_name: " " }, { client_secret: "FAKE" }, { client_secret_expires_at: 0 }, { token_endpoint_auth_method: "client_secret_post" }, { token_endpoint_auth_method: "client_secret_jwt" }]) {
      const answer = await world(bad).authorize();
      expect([bad, answer.status, answer.headers.get("location")]).toEqual([bad, 400, null]);
    }
    expect((await world({ token_endpoint_auth_method: "private_key_jwt" }).authorize()).status).toBe(303);
  });

  test("its host is fetched at the very address that was checked, its name still the one TLS verifies", async () => {
    const w = world();
    await w.authorize();
    expect(w.fetched).toEqual([{ url: "https://203.0.113.7/oauth/client.json", host: "app.example.test", serverName: "app.example.test" }]);
    const six = world();
    six.addresses.of = ["2606:4700::1"];
    await six.authorize();
    expect(six.fetched[0]?.url).toBe("https://[2606:4700::1]/oauth/client.json");
  });

  test("an address that isn't a public one is refused, however it is written; one such among several refuses them all", async () => {
    for (const no of ["0.0.0.0", "10.1.2.3", "127.0.0.1", "169.254.169.254", "172.31.255.255", "192.168.0.1", "192.0.0.8", "198.18.0.1", "198.19.255.255", "224.0.0.1", "255.255.255.255", "::", "::1", "::7f00:1", "::127.0.0.1", "::ffff:10.0.0.1", "::ffff:a00:1", "64:ff9b::a00:1", "100::1", "2001::1", "2001:db8::1", "2002:a00:1::", "fc00::1", "fd7a::1", "fe80::1", "fe80::1%en0", "fec0::1", "ff02::1", "not-an-address"]) expect([no, privateAddress(no)]).toEqual([no, true]);
    for (const ok of ["203.0.113.7", "8.8.8.8", "172.32.0.1", "192.169.0.1", "2606:4700::1", "2a00:1450::1"]) expect([ok, privateAddress(ok)]).toEqual([ok, false]);
    const w = world();
    w.addresses.of = ["203.0.113.7", "127.0.0.1"];
    expect((await w.authorize()).status).toBe(400);
    expect(w.fetched).toEqual([]);
  });
});

describe("what strangers can cost, from however many places", () => {
  test("documents fetched, authorizations and registrations are capped over all sources", async () => {
    const w = world();
    const statuses: number[] = [];
    for (let i = 0; i < OAUTH_LIMITS.inAllPerMinute.metadata + 5; i++) statuses.push((await w.authorize({ client_id: `https://app.example.test/c/${i}.json` }, `source-${i}`)).status);
    expect(w.fetched).toHaveLength(OAUTH_LIMITS.inAllPerMinute.metadata);
    const registered: number[] = [];
    for (let i = 0; i < OAUTH_LIMITS.inAllPerMinute.register + 3; i++) registered.push((await w.auth.handle(new Request(`${ORIGIN}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "A", redirect_uris: ["https://app.example.test/cb"] }) }), "/oauth/register", `r-${i}`))!.status);
    expect(registered.filter((s) => s === 201)).toHaveLength(OAUTH_LIMITS.inAllPerMinute.register);
    const asked: number[] = [];
    const other = world();
    for (let i = 0; i < OAUTH_LIMITS.inAllPerMinute.authorize + 3; i++) asked.push((await other.authorize({}, `a-${i}`)).status);
    expect(asked.filter((s) => s === 303)).toHaveLength(OAUTH_LIMITS.inAllPerMinute.authorize);
    expect(asked.at(-1)).toBe(429);
  });

  test("a request you have open is never pushed out, and room is made of the source holding the most", async () => {
    const w = world();
    const mine = w.idOf(await w.authorize({}, "home"));
    expect(w.auth.request(mine)).not.toBeNull();
    const quiet = w.idOf(await w.authorize({}, "quiet"));
    for (let i = 0; i < OAUTH_LIMITS.pendingMax + 20; i++) {
      if (i % 20 === 0) w.clock.now += 60_000 / 8;
      await w.authorize({}, `stranger-${i % 9}`);
    }
    expect(w.auth.request(mine)).not.toBeNull();
    expect(w.auth.request(quiet)).not.toBeNull();
    // From your own source too (a proxy you haven't named makes every request one source).
    for (let i = 0; i < 20; i++) await w.authorize({}, "home");
    expect(w.auth.request(mine)).not.toBeNull();
  });
});

describe("what ends a grant", () => {
  test("a refresh token or a code used twice ends it, not only its tokens", async () => {
    const w = world();
    const a = await w.connect();
    await w.token({ grant_type: "refresh_token", refresh_token: a.refresh_token });
    await w.token({ grant_type: "refresh_token", refresh_token: a.refresh_token });
    expect(w.auth.grant(a.grant)).toMatchObject({ ended: "reused" });
    expect(w.auth.grant(a.grant)!.revokedAt).not.toBeNull();
    const b = await w.connect();
    await w.token({ grant_type: "authorization_code", code: b.code, redirect_uri: b.redirect, code_verifier: VERIFIER });
    expect(w.auth.grant(b.grant)).toMatchObject({ ended: "reused" });
  });

  test("one whose app never came back for its tokens ends with its code", async () => {
    const w = world();
    const a = await w.allow();
    expect(w.auth.grants().find((g) => g.id === a.grant)).toMatchObject({ ended: null });
    w.clock.now += OAUTH_LIMITS.codeTtlMs + 1;
    expect(w.auth.grants().find((g) => g.id === a.grant)).toMatchObject({ ended: "never finished" });
    const b = await w.connect();
    w.clock.now += OAUTH_LIMITS.codeTtlMs + 1;
    expect(w.auth.grants().find((g) => g.id === b.grant)).toMatchObject({ ended: null });
  });

  test("a device that is no longer yours takes what it allowed with it: its apps' tokens are refused, and not renewed", async () => {
    const w = world();
    const a = await w.connect();
    expect(w.auth.verify(a.access_token, "/mcp").ok).toBe(true);
    w.yours.delete("c_phone");
    expect(w.auth.verify(a.access_token, "/mcp")).toEqual({ ok: false, why: "its grant has ended" });
    expect((await w.token({ grant_type: "refresh_token", refresh_token: a.refresh_token })).error).toBe("invalid_grant");
    expect(w.auth.alive(w.auth.grant(a.grant)!)).toBe(false);
  });
});
