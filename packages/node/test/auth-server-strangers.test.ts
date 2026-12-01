import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OAUTH_LIMITS } from "@invincible/core";
import { addressKind } from "@invincible/core/a2a";
import { type AuthEvent, AuthServer, privateAddress } from "../src/auth-server.ts";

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
  const events: AuthEvent[] = [];
  const doc = { body: { client_id: CIMD, client_name: "Example", redirect_uris: ["http://127.0.0.1/callback", "http://localhost:3000/cb", "https://app.example.test/cb"], ...document } as Record<string, unknown> };
  const db = new Database(":memory:");
  const auth = new AuthServer({
    db,
    origin: () => ORIGIN,
    on: () => true,
    resources: [{ path: "/mcp", scopes: ["mind:read", "connect", "sandbox", "mind:write"], waiting: ["connect", "sandbox", "mind:write"] }],
    onEvent: (event) => void events.push(event),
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
  const raw = async (form: Record<string, string>, source = "198.51.100.1") => (await auth.handle(new Request(`${ORIGIN}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: CIMD, ...form }).toString() }), "/oauth/token", source))!;
  const token = async (form: Record<string, string>) => (await (await raw(form)).json()) as Record<string, string>;
  const allow = async (redirect = "https://app.example.test/cb", by = "c_phone", waiting: string[] = [], dailyUsd = 0) => {
    const { redirect: back, grant } = auth.consent(idOf(await authorize({ redirect_uri: redirect })), { allow: true, scopes: ["mind:read"], waiting, agents: [], dailyUsd, terms: {}, expiresAt: clock.now + 30 * 86_400_000, by }, ORIGIN);
    return { code: new URL(back).searchParams.get("code")!, grant: grant!.id, redirect };
  };
  const connect = async (redirect?: string, by?: string, waiting?: string[], dailyUsd?: number) => {
    const a = await allow(redirect, by, waiting, dailyUsd);
    return { ...a, ...((await token({ grant_type: "authorization_code", code: a.code, redirect_uri: a.redirect, code_verifier: VERIFIER })) as { access_token: string; refresh_token: string }) };
  };
  return { auth, db, clock, yours, fetched, addresses, doc, authorize, idOf, raw, token, allow, connect, events };
}

describe("a native app's loopback redirect", () => {
  test("at whatever port it has, its code bound to that very one; its path, its host and a site's port stay exact", async () => {
    const w = world();
    for (const ok of ["http://127.0.0.1:51234/callback", "http://localhost:49152/cb"]) expect([ok, (await w.authorize({ redirect_uri: ok })).status]).toEqual([ok, 303]);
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
    for (const ok of ["64:ff9b::cb00:7109", "203.0.113.7", "8.8.8.8", "172.32.0.1", "192.169.0.1", "2606:4700::1", "2a00:1450::1"]) expect([ok, privateAddress(ok)]).toEqual([ok, false]);
    // (One list with an outside agent's, core's addressKind, of everything that isn't a public unicast address.)
    for (const no of ["192.88.99.1", "5f00::1", "3fff:fff::1", "2001:2::1", "2606:4700::1%en0", "64:ff9b:1::cb00:7109", "::ffff:203.0.113.9", "2002:cb00:7109::1", "010.0.0.1"]) expect([no, privateAddress(no), addressKind(no) === "public"]).toEqual([no, true, false]);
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

// The security review of 30 November 2026 (M2, L1, L4).
describe("a refresh token used twice", () => {
  test("is known for what it is as long as its grant lasts: a month later it ends the grant, and says so", async () => {
    const w = world();
    const first = await w.connect();
    let refresh = first.refresh_token;
    for (let day = 0; day < 29; day++) {
      w.clock.now += 86_400_000;
      refresh = ((await w.token({ grant_type: "refresh_token", refresh_token: refresh })) as { refresh_token: string }).refresh_token;
    }
    const last = (await w.token({ grant_type: "refresh_token", refresh_token: refresh })) as { access_token: string };
    expect(w.auth.verify(last.access_token, "/mcp").ok).toBe(true);
    expect((await w.token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).error).toBe("invalid_grant");
    expect(w.auth.verify(last.access_token, "/mcp").ok).toBe(false);
    expect(w.auth.grant(first.grant)).toMatchObject({ ended: "reused" });
  });

  test("and a grant is refreshed a day's share of times, so what is kept of it is bounded", async () => {
    const w = world();
    const a = await w.connect();
    let refresh = a.refresh_token;
    for (let i = 0; i < OAUTH_LIMITS.refreshesPerDay; i++) {
      if (i % 40 === 0) w.clock.now += 60_000;
      refresh = ((await w.token({ grant_type: "refresh_token", refresh_token: refresh })) as { refresh_token: string }).refresh_token;
    }
    const past = await w.raw({ grant_type: "refresh_token", refresh_token: refresh });
    expect([past.status, past.headers.get("retry-after") !== null, ((await past.json()) as { error: string }).error]).toEqual([429, true, "temporarily_unavailable"]);
    // Refused, not used: a day on it goes.
    w.clock.now += 86_400_000;
    expect(((await w.token({ grant_type: "refresh_token", refresh_token: refresh })) as { access_token?: string }).access_token).toBeString();
  });
});

describe("the token endpoint", () => {
  test("counts what fails alone: a flood from one place is told to wait, and locks out nobody whose token is good, there or elsewhere", async () => {
    const w = world();
    const a = await w.connect();
    let refresh = a.refresh_token;
    const bad = () => w.raw({ grant_type: "refresh_token", refresh_token: `apr_${"x".repeat(43)}` }, "203.0.113.50");
    const answers: number[] = [];
    for (let i = 0; i < OAUTH_LIMITS.perMinute.token + 5; i++) answers.push((await bad()).status);
    expect(answers.filter((s) => s === 400).length).toBe(OAUTH_LIMITS.perMinute.token);
    const told = await bad();
    expect([told.status, Number(told.headers.get("retry-after")) > 0, ((await told.json()) as { error: string }).error]).toEqual([429, true, "temporarily_unavailable"]);
    for (const source of ["203.0.113.50", "198.51.100.1"]) {
      const good = await w.raw({ grant_type: "refresh_token", refresh_token: refresh }, source);
      expect([source, good.status]).toEqual([source, 200]);
      refresh = ((await good.json()) as { refresh_token: string }).refresh_token;
    }
    // However many that succeed, none of them is counted.
    for (let i = 0; i < OAUTH_LIMITS.perMinute.token + 5; i++) refresh = ((await w.token({ grant_type: "refresh_token", refresh_token: refresh })) as { refresh_token: string }).refresh_token;
    expect((await w.raw({ grant_type: "refresh_token", refresh_token: "apr_x" }, "198.51.100.1")).status).toBe(400);
    // Its reuse is caught though the place is told to wait: what counts failures never shields a stolen token.
    expect((await w.raw({ grant_type: "refresh_token", refresh_token: a.refresh_token }, "203.0.113.50")).status).toBe(429);
    expect(w.auth.grant(a.grant)).toMatchObject({ ended: "reused" });
  });
});

describe("what a device approved", () => {
  test("stands while that device is yours: removed, its scopes wait again and its limit is the one before", async () => {
    const w = world();
    for (const d of ["c_laptop", "c_tablet"]) w.yours.add(d);
    const a = await w.connect("https://app.example.test/cb", "c_phone", ["connect", "sandbox", "mind:write"]);
    const now = () => w.auth.grant(a.grant)!;
    w.auth.decide(a.grant, ["connect"], true, "c_laptop");
    w.auth.decide(a.grant, ["sandbox"], true, "c_tablet");
    w.auth.decide(a.grant, ["mind:write"], false, "c_tablet");
    w.auth.setDaily(a.grant, 5, "c_laptop");
    w.auth.setDaily(a.grant, 20, "c_tablet");
    expect(now()).toMatchObject({ scopes: ["mind:read", "connect", "sandbox"], waiting: [], dailyUsd: 20 });
    w.yours.delete("c_tablet");
    expect(now()).toMatchObject({ scopes: ["mind:read", "connect"], waiting: ["sandbox"], dailyUsd: 5 });
    expect((w.auth.verify(a.access_token, "/mcp") as { grant: { scopes: string[]; dailyUsd: number } }).grant).toMatchObject({ scopes: ["mind:read", "connect"], dailyUsd: 5 });
    w.yours.delete("c_laptop");
    expect(now()).toMatchObject({ scopes: ["mind:read"], waiting: ["connect", "sandbox"], dailyUsd: 0 });
    // Approved again by one that is, it has it again; what was declined stays declined.
    w.auth.decide(a.grant, ["sandbox"], true, "c_phone");
    expect(now()).toMatchObject({ scopes: ["mind:read", "sandbox"], waiting: ["connect"] });
    // Declined, what fell back to waiting is gone for good.
    w.auth.decide(a.grant, ["connect"], false, "c_phone");
    expect(now()).toMatchObject({ scopes: ["mind:read", "sandbox"], waiting: [] });
    // However often a limit is set, the last stands, and a removed device's only where it is the lower.
    w.yours.add("c_laptop");
    for (let i = 0; i < 40; i++) w.auth.setDaily(a.grant, 1 + (i % 7), i % 2 ? "c_phone" : "c_laptop");
    w.auth.setDaily(a.grant, 50, "c_laptop");
    expect(now().dailyUsd).toBe(50);
    w.yours.delete("c_laptop");
    expect(now().dailyUsd).toBeLessThanOrEqual(7);
    // What you lowered isn't raised by the removal of whoever raised it before that.
    w.auth.setDaily(a.grant, 9, "c_phone");
    w.auth.setDaily(a.grant, 1, "c_phone");
    expect(now().dailyUsd).toBe(1);
  });

  // The re-review's N7: one removal erased who had set each limit, so the next one's didn't undo its own.
  test("removed one after another, each takes the limit it set, swept between or not; and the same limit stands either way", async () => {
    const order: [string, number][] = [["c_laptop", 50], ["c_tablet", 60], ["c_phone", 8], ["c_tablet", 70], ["c_laptop", 40]];
    const limits = async (sets: [string, number][], gone: string[], sweep: boolean) => {
      const w = world();
      for (const d of ["c_laptop", "c_tablet"]) w.yours.add(d);
      const a = await w.connect();
      for (const [by, usd] of sets) w.auth.setDaily(a.grant, usd, by);
      return gone.map((d) => {
        w.yours.delete(d);
        if (sweep) w.auth.sweep();
        return w.auth.grant(a.grant)!.dailyUsd;
      });
    };
    expect(await limits([["c_laptop", 50], ["c_tablet", 60]], ["c_tablet", "c_laptop"], true)).toEqual([50, 0]);
    expect(await limits([["c_laptop", 50], ["c_tablet", 60]], ["c_laptop", "c_tablet"], true)).toEqual([60, 0]);
    expect(await limits([["c_laptop", 50], ["c_tablet", 5]], ["c_tablet", "c_laptop"], true)).toEqual([5, 0]);
    for (const sets of [order, order.slice(0, 4), order.slice(1), [...order].reverse()]) {
      for (const gone of [["c_tablet", "c_laptop"], ["c_laptop", "c_tablet"]]) expect(await limits(sets, gone, true)).toEqual(await limits(sets, gone, false));
    }
  });

  test("a limit one of them lowered below what the consent gave stays there once swept, and its lowering another's is kept with that one", async () => {
    const w = world();
    for (const d of ["c_laptop", "c_tablet"]) w.yours.add(d);
    const a = await w.connect(undefined, undefined, undefined, 30);
    const now = () => (w.auth.sweep(), w.auth.grant(a.grant)!.dailyUsd);
    expect(now()).toBe(30);
    w.auth.setDaily(a.grant, 5, "c_laptop");
    w.yours.delete("c_laptop");
    expect([now(), now()]).toEqual([5, 5]);
    w.auth.setDaily(a.grant, 20, "c_tablet");
    expect(now()).toBe(20);
    w.yours.delete("c_tablet");
    expect(now()).toBe(5);
  });

  test("however often it was set, a removal of everyone who set it falls to what the consent gave, or lower", async () => {
    const w = world();
    for (const d of ["c_laptop", "c_tablet"]) w.yours.add(d);
    const a = await w.connect();
    for (let i = 0; i < 40; i++) w.auth.setDaily(a.grant, 10 + i, i % 2 ? "c_tablet" : "c_laptop");
    expect(w.auth.grant(a.grant)!.dailyUsd).toBe(49);
    for (const d of ["c_tablet", "c_laptop"]) w.yours.delete(d);
    expect(w.auth.grant(a.grant)!.dailyUsd).toBe(0);
  });

  test("a limit one of them lowered stays lowered: no removal raises what an app may commit", async () => {
    const w = world();
    w.yours.add("c_laptop");
    const a = await w.connect();
    w.auth.setDaily(a.grant, 20, "c_phone");
    w.auth.setDaily(a.grant, 2, "c_laptop");
    w.yours.delete("c_laptop");
    expect(w.auth.grant(a.grant)!.dailyUsd).toBe(2);
  });

  test("its removal is told once, with what it took; and a grant whose own device is gone, or whose days are, is ended, once, its tokens with it", async () => {
    const w = world();
    w.yours.add("c_laptop");
    const a = await w.connect("https://app.example.test/cb", "c_phone", ["connect"]);
    const b = await w.connect("https://app.example.test/cb", "c_laptop");
    w.auth.decide(a.grant, ["connect"], true, "c_laptop");
    w.auth.setDaily(a.grant, 5, "c_laptop");
    w.auth.sweep();
    expect(w.events).toEqual([]);
    w.yours.delete("c_laptop");
    w.auth.sweep();
    w.auth.sweep();
    expect(w.events.map((e) => [e.kind, e.grant.id, e.kind === "undone" ? e.scopes : e.kind === "ended" ? e.why : null])).toEqual([["undone", a.grant, ["connect"]], ["ended", b.grant, "its device was removed"]]);
    expect(w.auth.grant(a.grant)).toMatchObject({ scopes: ["mind:read"], waiting: ["connect"], dailyUsd: 0, ended: null });
    w.events.length = 0;
    w.clock.now += 31 * 86_400_000;
    w.auth.sweep();
    w.auth.sweep();
    expect(w.events.map((e) => [e.kind, e.grant.id, e.kind === "ended" ? e.why : null])).toEqual([["ended", a.grant, "its days were over"]]);
  });
});

// L2 (RFC 9700 §4.11.2): the authorization endpoint is no open redirector.
describe("an authorization that fails before you are asked", () => {
  const bad: Record<string, string>[] = [{ code_challenge_method: "plain" }, { resource: "https://other.example.test/mcp" }, { response_type: "token" }];
  test("goes back to an app only where you allowed it already, at that very redirect; anyone else's is a page of the node's", async () => {
    const w = world();
    const site = "https://app.example.test/cb";
    for (const over of bad) {
      const answer = await w.authorize({ ...over, redirect_uri: site });
      expect([over, answer.status, answer.headers.get("location"), (await answer.text()).includes("This app can")]).toEqual([over, 400, null, true]);
    }
    const a = await w.connect(site);
    for (const over of bad) {
      const back = new URL((await w.authorize({ ...over, redirect_uri: site, state: "st" })).headers.get("location")!);
      expect([over, `${back.origin}${back.pathname}`, back.searchParams.get("state"), back.searchParams.get("iss"), back.searchParams.get("error") !== null]).toEqual([over, site, "st", ORIGIN, true]);
      for (const other of ["http://localhost:3000/cb", "http://127.0.0.1:51234/callback"]) expect([other, (await w.authorize({ ...over, redirect_uri: other })).headers.get("location")]).toEqual([other, null]);
    }
    w.auth.end(a.grant, "you");
    for (const over of bad) expect((await w.authorize({ ...over, redirect_uri: site })).headers.get("location")).toBeNull();
  });
});

// L9: a restored backup brings back grants you may have ended since, and tokens someone may have kept.
describe("the grants of a restored backup", () => {
  const restored = async (keep: boolean) => {
    const w = world();
    const a = await w.connect();
    const b = await w.connect();
    w.auth.end(b.grant, "you");
    w.events.length = 0;
    w.db.exec("CREATE TABLE backup_of (day TEXT NOT NULL); INSERT INTO backup_of VALUES ('20261120')");
    w.auth.fromBackup(keep);
    return { w, a, b };
  };
  test("are ended as the node starts on it, their tokens with them, and told; once, so what you allow after stands", async () => {
    const { w, a, b } = await restored(false);
    expect(w.auth.verify(a.access_token, "/mcp").ok).toBe(false);
    expect((await w.token({ grant_type: "refresh_token", refresh_token: a.refresh_token })).error).toBe("invalid_grant");
    expect(w.events.map((e) => [e.kind, e.grant.id, e.kind === "ended" ? e.why : null])).toEqual([["ended", a.grant, "restored from a backup of 20261120"]]);
    expect(w.auth.grant(b.grant)).toMatchObject({ ended: "you" });
    const c = await w.connect();
    w.auth.fromBackup(false);
    expect(w.auth.verify(c.access_token, "/mcp").ok).toBe(true);
  });
  test("stand where you said so, once; and a database that is no backup's ends none", async () => {
    const { w, a } = await restored(true);
    expect(w.auth.verify(a.access_token, "/mcp").ok).toBe(true);
    w.auth.fromBackup(false);
    expect(w.auth.verify(a.access_token, "/mcp").ok).toBe(true);
    expect(w.events).toEqual([]);
  });
});
