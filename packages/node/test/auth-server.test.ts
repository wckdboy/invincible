import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { onTailnetOrLoopback } from "@invincible/core";
import { SHARED_RANGE } from "@invincible/core/a2a";
import { AuthServer, type AuthEvent, privateAddress } from "../src/auth-server.ts";

/*
 * The node's OAuth 2.1 authorization server, rule by rule (docs/CONNECTED-APPS.md): each test names the rule it holds,
 * and turns red when that rule is taken out. Everything over stand-ins: a clock, a metadata document's host and its
 * address, no network.
 */

const ORIGIN = "https://node.example.test";
const MCP = `${ORIGIN}/mcp`;
const CIMD = "https://app.example.test/oauth/client.json";
const REDIRECT = "https://app.example.test/oauth/callback";
const VERIFIER = "v".repeat(43) + "-verifier-of-a-test";
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

interface World {
  auth: AuthServer;
  clock: { now: number };
  events: AuthEvent[];
  documents: Map<string, { body: unknown; status?: number; headers?: Record<string, string> }>;
  addresses: Map<string, string[]>;
  fetched: string[];
  /** The addresses that don't answer: refused at once, or (the value) held until they are let go of. */
  down: Map<string, "refused" | "held">;
  /** The addresses each document was asked at, in order. */
  at: string[];
  on: { value: boolean };
}

function world(): World {
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const events: AuthEvent[] = [];
  const documents = new Map<string, { body: unknown; status?: number; headers?: Record<string, string> }>();
  const addresses = new Map<string, string[]>([["app.example.test", ["203.0.113.7"]]]);
  const fetched: string[] = [];
  const down = new Map<string, "refused" | "held">();
  const tried: string[] = [];
  const on = { value: true };
  documents.set(CIMD, { body: { client_id: CIMD, client_name: "Example App", redirect_uris: [REDIRECT] } });
  const auth = new AuthServer({
    db: new Database(":memory:"),
    origin: () => ORIGIN,
    on: () => on.value,
    resources: [{ path: "/mcp", scopes: ["mind:read", "chat", "mind:write", "connect", "sandbox"], waiting: ["mind:write", "connect", "sandbox"], label: "MCP" }],
    // What is given back: a charge kept under a key named "declined".
    released: (key) => key.startsWith("declined"),
    consentPath: (id) => `/#/apps/allow/${id}`,
    now: () => clock.now,
    onEvent: (e) => events.push(e),
    lookup: async (host) => addresses.get(host) ?? [],
    // (It is fetched at its checked address, its own name in the Host: told apart here by that name.)
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const at = new URL(String(input));
      tried.push(at.hostname);
      const how = down.get(at.hostname);
      if (how === "refused") throw new Error("ECONNREFUSED");
      if (how === "held") await new Promise((_, gone) => init?.signal?.addEventListener("abort", () => gone(new Error("timed out")), { once: true }));
      const url = `https://${new Headers(init?.headers).get("host")}${at.pathname}`;
      fetched.push(url);
      const doc = documents.get(url);
      if (!doc) return new Response("no", { status: 404 });
      return new Response((doc as { text?: string }).text ?? JSON.stringify(doc.body), { status: doc.status ?? 200, headers: { "content-type": "application/json", ...(doc.headers ?? {}) } });
    }) as typeof fetch,
  });
  // An A2A endpoint registers itself as the A2A thread does: its path, its scopes, none of them waiting.
  auth.register({ path: "/a2a", scopes: ["chat"], waiting: [] });
  return { auth, clock, events, documents, addresses, fetched, down, at: tried, on };
}

const get = (w: World, path: string) => w.auth.handle(new Request(`${ORIGIN}${path}`), new URL(`${ORIGIN}${path}`).pathname, "198.51.100.1");
const post = (w: World, path: string, form: Record<string, string>) =>
  w.auth.handle(new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() }), path, "198.51.100.1");

function authorizeUrl(over: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: CIMD,
    redirect_uri: REDIRECT,
    code_challenge: challengeOf(VERIFIER),
    code_challenge_method: "S256",
    resource: MCP,
    scope: "mind:read chat",
    state: "st-1",
    ...over,
  };
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null) query.set(k, v);
  return `/oauth/authorize?${query}`;
}

/** An authorization the node sends to its consent page: its request id. */
async function asked(w: World, over: Record<string, string | null> = {}): Promise<string> {
  const response = (await get(w, authorizeUrl(over)))!;
  expect(response.status).toBe(303);
  const location = response.headers.get("location")!;
  expect(location.startsWith(`${ORIGIN}/#/apps/allow/ar_`)).toBe(true);
  return location.slice(`${ORIGIN}/#/apps/allow/`.length);
}

/** Allowed, and the code exchanged: the app's tokens. */
async function connected(w: World, scopes = ["mind:read", "chat"], resource = MCP, terms: { agents?: string[]; dailyUsd?: number } = {}): Promise<{ access: string; refresh: string; grant: string }> {
  const id = await asked(w, { resource, scope: scopes.join(" ") });
  const { redirect, grant } = w.auth.consent(id, { allow: true, scopes, waiting: [], agents: terms.agents ?? [], dailyUsd: terms.dailyUsd ?? 0, terms: {}, expiresAt: w.clock.now + 30 * 86_400_000, by: "c_owner" }, ORIGIN);
  const code = new URL(redirect).searchParams.get("code")!;
  const response = (await post(w, "/oauth/token", { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: VERIFIER, resource }))!;
  expect(response.status).toBe(200);
  const body = (await response.json()) as { access_token: string; refresh_token: string };
  return { access: body.access_token, refresh: body.refresh_token, grant: grant!.id };
}

const errorOf = (response: Response) => new URL(response.headers.get("location")!).searchParams;

describe("where it serves", () => {
  test("its metadata names the public origin, S256 alone, metadata documents and iss", async () => {
    const w = world();
    const meta = (await (await get(w, "/.well-known/oauth-authorization-server"))!.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(ORIGIN);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);
    expect(meta.token_endpoint_auth_methods_supported).toEqual(["none"]);
    const prm = (await (await get(w, "/.well-known/oauth-protected-resource/mcp"))!.json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: MCP, authorization_servers: [ORIGIN] });
    expect(((await (await get(w, "/.well-known/oauth-protected-resource"))!.json()) as Record<string, unknown>).resource).toBe(MCP);
    // A registered A2A endpoint: its own document, the same authorization server.
    const a2a = (await (await get(w, "/.well-known/oauth-protected-resource/a2a"))!.json()) as Record<string, unknown>;
    expect(a2a).toMatchObject({ resource: `${ORIGIN}/a2a`, authorization_servers: [ORIGIN], scopes_supported: ["chat"] });
    expect((await get(w, "/.well-known/oauth-protected-resource/nowhere"))!.status).toBe(404);
  });

  test("a resource that isn't served now isn't there: not in the metadata, not to authorize, not to allow; what was granted for it stands", async () => {
    const w = world();
    let served = true;
    w.auth.register({ path: "/later", scopes: ["chat"], waiting: [], on: () => served });
    const later = `${ORIGIN}/later`;
    const held = await connected(w, ["chat"], later);
    expect(w.auth.verify(held.access, "/later").ok).toBe(true);
    const opened = await asked(w, { resource: later, scope: "chat" });
    served = false;
    expect((await get(w, "/.well-known/oauth-protected-resource/later"))!.status).toBe(404);
    expect((await get(w, "/.well-known/oauth-protected-resource"))!.status).toBe(200);
    expect(errorOf((await get(w, authorizeUrl({ resource: later })))!).get("error")).toBe("invalid_target");
    // One you have open is refused as you answer it, and nothing is granted.
    const before = w.auth.grants().length;
    expect(() => w.auth.consent(opened, { allow: true, scopes: ["chat"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 86_400_000, by: "n_device" }, ORIGIN)).toThrow("isn't served");
    expect(w.auth.grants().length).toBe(before);
    // Served again, it is there again: its grant stood.
    served = true;
    expect(w.auth.verify(held.access, "/later").ok).toBe(true);
    const meta = (await (await get(w, "/.well-known/oauth-protected-resource/later"))!.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({ resource: later, scopes_supported: ["chat"] });
  });

  test("what a resource that isn't served would grant isn't among the scopes this server names", async () => {
    const w = world();
    let served = false;
    w.auth.register({ path: "/later", scopes: ["later:all"], waiting: [], on: () => served });
    const scopes = async () => ((await (await get(w, "/.well-known/oauth-authorization-server"))!.json()) as { scopes_supported: string[] }).scopes_supported;
    expect(await scopes()).not.toContain("later:all");
    served = true;
    expect(await scopes()).toContain("later:all");
  });

  test("a resource registers once, at a plain path, with what waits among its scopes", () => {
    const w = world();
    expect(() => w.auth.register({ path: "/a2a", scopes: ["chat"], waiting: [] })).toThrow("registered already");
    expect(() => w.auth.register({ path: "a2a", scopes: ["chat"], waiting: [] })).toThrow();
    expect(() => w.auth.register({ path: "/x", scopes: ["chat"], waiting: ["sandbox"] })).toThrow("among its scopes");
  });

  test("off, or with no public origin, nothing of it answers", async () => {
    const w = world();
    w.on.value = false;
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", authorizeUrl()]) expect((await get(w, path))!.status).toBe(404);
    expect((await post(w, "/oauth/token", { grant_type: "refresh_token" }))!.status).toBe(404);
    const none = new AuthServer({ db: new Database(":memory:"), origin: () => null, on: () => true, resources: [{ path: "/mcp", scopes: ["mind:read"], waiting: [] }], consentPath: (id) => id });
    expect((await none.handle(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), "/.well-known/oauth-authorization-server", "x"))!.status).toBe(404);
  });

  test("the connector sign-in's own return is not its", async () => {
    expect(await get(world(), "/oauth/callback?code=x")).toBeNull();
  });
});

describe("authorization", () => {
  test("no PKCE is refused, back at an app you allowed already, with iss and state", async () => {
    const w = world();
    await connected(w);
    const response = (await get(w, authorizeUrl({ code_challenge: null, code_challenge_method: null })))!;
    expect(response.status).toBe(303);
    const back = errorOf(response);
    expect(back.get("error")).toBe("invalid_request");
    expect(back.get("iss")).toBe(ORIGIN);
    expect(back.get("state")).toBe("st-1");
    expect(back.get("code")).toBeNull();
  });

  test("plain PKCE is refused, and so is a challenge with no method (plain, by default)", async () => {
    const w = world();
    await connected(w);
    expect(errorOf((await get(w, authorizeUrl({ code_challenge_method: "plain", code_challenge: VERIFIER })))!).get("error")).toBe("invalid_request");
    expect(errorOf((await get(w, authorizeUrl({ code_challenge_method: null })))!).get("error")).toBe("invalid_request");
  });

  test("a resource that isn't this node's is refused (RFC 8707), and none named is too", async () => {
    const w = world();
    await connected(w);
    expect(errorOf((await get(w, authorizeUrl({ resource: "https://other.example.test/mcp" })))!).get("error")).toBe("invalid_target");
    expect(errorOf((await get(w, authorizeUrl({ resource: null })))!).get("error")).toBe("invalid_target");
    // Its canonical form: a final slash is the same resource.
    expect(await asked(w, { resource: `${MCP}/` })).toMatch(/^ar_/);
  });

  test("a metadata document whose client_id isn't its own address is refused, on the node's page, never a redirect", async () => {
    const w = world();
    w.documents.set(CIMD, { body: { client_id: "https://app.example.test/oauth/other.json", client_name: "Example App", redirect_uris: [REDIRECT] } });
    const response = (await get(w, authorizeUrl()))!;
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("client_id isn");
  });

  test("a redirect its metadata doesn't name is refused on the node's page", async () => {
    const w = world();
    const response = (await get(w, authorizeUrl({ redirect_uri: "https://app.example.test/oauth/callback-evil" })))!;
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  test("a metadata document on a private address is never fetched, nor a redirect followed", async () => {
    const w = world();
    w.addresses.set("app.example.test", ["10.0.0.5"]);
    expect((await get(w, authorizeUrl()))!.status).toBe(400);
    expect(w.fetched).toEqual([]);
    w.addresses.set("app.example.test", ["203.0.113.7"]);
    w.documents.set(CIMD, { body: {}, status: 302, headers: { location: "https://elsewhere.example.test/x.json" } });
    expect((await get(w, authorizeUrl()))!.status).toBe(400);
    expect(w.fetched).toEqual([CIMD]);
    for (const address of ["127.0.0.1", "169.254.169.254", "192.168.1.1", "172.20.0.1", "::1", "fd7a:115c:a1e0::1", "fe80::1", "::ffff:10.0.0.1"]) expect(privateAddress(address)).toBe(true);
    for (const address of ["203.0.113.7", "8.8.8.8", "2606:4700::1"]) expect(privateAddress(address)).toBe(false);
  });

  // (A node whose IPv6 goes nowhere resolves it first all the same: Claude Code against a dev node, 1 December 2026.)
  test("a metadata document whose host's first address doesn't answer is asked at one of the other kind, in the same five seconds", async () => {
    for (const how of ["refused", "held"] as const) {
      const w = world();
      w.addresses.set("app.example.test", ["2606:4700::7", "2606:4700::8", "203.0.113.7", "203.0.113.8"]);
      w.down.set("[2606:4700::7]", how);
      const started = performance.now();
      expect([how, await asked(w)]).toEqual([how, expect.stringMatching(/^ar_/)]);
      expect([how, w.at, performance.now() - started < 4_000]).toEqual([how, ["[2606:4700::7]", "203.0.113.7"], true]);
    }
    // One that answers, whatever it says, is the answer; two of one kind are both asked; and where neither answers, the page says which host.
    const w = world();
    w.addresses.set("app.example.test", ["2606:4700::7", "203.0.113.7"]);
    w.documents.delete(CIMD);
    expect(await (await get(w, authorizeUrl()))!.text()).toContain("answered 404");
    expect(w.at).toEqual(["[2606:4700::7]"]);
    w.at.length = 0;
    w.addresses.set("app.example.test", ["203.0.113.7", "203.0.113.8", "203.0.113.9"]);
    for (const address of ["203.0.113.7", "203.0.113.8"]) w.down.set(address, "refused");
    const page = (await get(w, authorizeUrl()))!;
    expect([page.status, page.headers.get("location"), w.at]).toEqual([400, null, ["203.0.113.7", "203.0.113.8"]]);
    expect(await page.text()).toContain("this node couldn&#39;t reach app.example.test, which says who the app is");
    // (Nor is any asked where one of them is private.)
    w.at.length = 0;
    w.addresses.set("app.example.test", ["203.0.113.7", "10.0.0.5"]);
    expect([(await get(w, authorizeUrl()))!.status, w.at]).toEqual([400, []]);
  }, 20_000);

  test("RFC 6598's shared range, Tailscale's, is private from its first address to its last, and no further", () => {
    // (Its ends, and what is just outside them, from the range the code itself holds; core's own reading of the tailnet's
    // range, which shares no code with it, says the same of each.)
    const { a, from, to } = SHARED_RANGE;
    for (const [address, within] of [[`${a}.${from}.0.0`, true], [`${a}.${to}.255.255`, true], [`${a}.${from - 1}.255.255`, false], [`${a}.${to + 1}.0.0`, false]] as const) {
      expect([address, privateAddress(address), onTailnetOrLoopback(address)]).toEqual([address, within, within]);
    }
  });

  test("a metadata document nested 20,000 deep is refused on the node's page", async () => {
    const w = world();
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    w.documents.set(CIMD, { body: JSON.parse(`{"client_id":"${CIMD}","client_name":"Deep","redirect_uris":["${REDIRECT}"],"extra":[]}`) });
    // (Served as text: a document that is 40 KB of brackets, past its 16 KB too, and one within 16 KB but too deep.)
    for (const extra of [deep, `${"[".repeat(2_000)}${"]".repeat(2_000)}`]) {
      w.documents.set(CIMD, { body: undefined, text: `{"client_id":"${CIMD}","client_name":"Deep","redirect_uris":["${REDIRECT}"],"extra":${extra}}` } as never);
      const response = (await get(w, authorizeUrl()))!;
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  test("a waiting authorization says the client, where it returns and what it asked; unknown scopes are named, never granted", async () => {
    const w = world();
    const id = await asked(w, { scope: "mind:read vault:write fleet:admin" });
    const request = w.auth.request(id)!;
    expect(request.client).toMatchObject({ id: CIMD, kind: "metadata", name: "Example App" });
    expect(request.asked).toEqual(["mind:read"]);
    expect(request.unknown).toEqual(["vault:write", "fleet:admin"]);
    // Ten minutes, then gone.
    w.clock.now += 10 * 60_000 + 1;
    expect(w.auth.request(id)).toBeNull();
  });

  test("denied: access_denied back at the app, and the request is used up", async () => {
    const w = world();
    const id = await asked(w);
    const { redirect, grant } = w.auth.consent(id, { allow: false }, ORIGIN);
    expect(grant).toBeNull();
    expect(new URL(redirect).searchParams.get("error")).toBe("access_denied");
    expect(new URL(redirect).searchParams.get("iss")).toBe(ORIGIN);
    expect(() => w.auth.consent(id, { allow: false }, ORIGIN)).toThrow();
  });
});

describe("tokens", () => {
  test("the code goes only with its verifier, its redirect and its client", async () => {
    const w = world();
    const id = await asked(w);
    const { redirect } = w.auth.consent(id, { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 86_400_000, by: "c_owner" }, ORIGIN);
    const code = new URL(redirect).searchParams.get("code")!;
    expect(new URL(redirect).searchParams.get("iss")).toBe(ORIGIN);
    const exchange = (over: Record<string, string>) => post(w, "/oauth/token", { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: VERIFIER, ...over });
    expect((await (await exchange({ code_verifier: `${"w".repeat(43)}-another-verifier` }))!.json()).error).toBe("invalid_grant");
    expect((await (await exchange({ redirect_uri: "https://app.example.test/other" }))!.json()).error).toBe("invalid_grant");
    expect((await (await exchange({ client_id: "https://app.example.test/other.json" }))!.json()).error).toBe("invalid_grant");
    expect((await (await exchange({ resource: `${ORIGIN}/a2a` }))!.json()).error).toBe("invalid_target");
    const ok = (await exchange({}))!;
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { scope: string }).scope).toBe("mind:read");
  });

  test("a code used twice ends every token it gave", async () => {
    const w = world();
    const id = await asked(w);
    const { redirect } = w.auth.consent(id, { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 86_400_000, by: "c_owner" }, ORIGIN);
    const code = new URL(redirect).searchParams.get("code")!;
    const form = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: VERIFIER };
    const first = (await (await post(w, "/oauth/token", form))!.json()) as { access_token: string };
    expect(w.auth.verify(first.access_token, "/mcp").ok).toBe(true);
    expect((await (await post(w, "/oauth/token", form))!.json()).error).toBe("invalid_grant");
    expect(w.auth.verify(first.access_token, "/mcp").ok).toBe(false);
    expect(w.events.map((e) => e.kind)).toEqual(["ended", "reused"]);
  });

  test("a code past five minutes is refused", async () => {
    const w = world();
    const id = await asked(w);
    const { redirect } = w.auth.consent(id, { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 86_400_000, by: "c_owner" }, ORIGIN);
    w.clock.now += 5 * 60_000 + 1;
    const response = (await post(w, "/oauth/token", { grant_type: "authorization_code", code: new URL(redirect).searchParams.get("code")!, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: VERIFIER }))!;
    expect((await response.json()).error).toBe("invalid_grant");
  });

  test("an MCP grant's token is refused at /a2a", async () => {
    const w = world();
    const { access } = await connected(w);
    expect(w.auth.verify(access, "/mcp").ok).toBe(true);
    expect(w.auth.verify(access, "/a2a")).toEqual({ ok: false, why: "the token is for another resource" });
  });

  test("an A2A grant's token is refused at /mcp", async () => {
    const w = world();
    const { access } = await connected(w, ["chat"], `${ORIGIN}/a2a`);
    expect(w.auth.verify(access, "/a2a").ok).toBe(true);
    expect(w.auth.verify(access, "/mcp")).toEqual({ ok: false, why: "the token is for another resource" });
  });

  test("verify hands the resource the grant itself: its scopes, agents, day, end, the app as consented, its principal", async () => {
    const w = world();
    const { access, grant } = await connected(w, ["mind:read", "chat"], MCP, { agents: ["ada"], dailyUsd: 5 });
    const verified = w.auth.verify(access, "/mcp");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.grant).toMatchObject({
      id: grant,
      resource: "/mcp",
      scopes: ["mind:read", "chat"],
      agents: ["ada"],
      dailyUsd: 5,
      principal: `app.${grant}`,
      client: { id: CIMD, name: "Example App", redirect: REDIRECT },
    });
    expect(verified.grant.expiresAt).toBe(w.clock.now + 30 * 86_400_000);
  });

  test("an expired token is refused, and so is a revoked grant's", async () => {
    const w = world();
    const { access, grant } = await connected(w);
    w.clock.now += 15 * 60_000 + 1;
    expect(w.auth.verify(access, "/mcp")).toEqual({ ok: false, why: "the token has expired" });
    const again = await connected(w);
    expect(w.auth.verify(again.access, "/mcp").ok).toBe(true);
    expect(w.auth.end(again.grant, "you")).toBe(true);
    expect(w.auth.verify(again.access, "/mcp").ok).toBe(false);
    expect((await (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: again.refresh, client_id: CIMD }))!.json()).error).toBe("invalid_grant");
    expect(w.auth.grant(grant)!.revokedAt).toBeNull();
  });

  test("a grant past its end gives no token, whatever the token says", async () => {
    const w = world();
    const id = await asked(w);
    const { redirect } = w.auth.consent(id, { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 60_000, by: "c_owner" }, ORIGIN);
    const tokens = (await (await post(w, "/oauth/token", { grant_type: "authorization_code", code: new URL(redirect).searchParams.get("code")!, redirect_uri: REDIRECT, client_id: CIMD, code_verifier: VERIFIER }))!.json()) as { access_token: string; expires_in: number; refresh_token: string };
    expect(tokens.expires_in).toBe(60);
    w.clock.now += 60_001;
    expect(w.auth.verify(tokens.access_token, "/mcp").ok).toBe(false);
    expect((await (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CIMD }))!.json()).error).toBe("invalid_grant");
  });

  test("refresh tokens rotate, and one used twice ends every token of its grant", async () => {
    const w = world();
    const { refresh } = await connected(w);
    const rotated = (await (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: CIMD }))!.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(refresh);
    expect(w.auth.verify(rotated.access_token, "/mcp").ok).toBe(true);
    const reuse = (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: CIMD }))!;
    expect((await reuse.json()).error).toBe("invalid_grant");
    expect(w.auth.verify(rotated.access_token, "/mcp").ok).toBe(false);
    expect((await (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: rotated.refresh_token, client_id: CIMD }))!.json()).error).toBe("invalid_grant");
    expect(w.events.map((e) => [e.kind, e.kind === "reused" ? e.what : e.kind === "ended" ? e.why : ""])).toEqual([["ended", "reused"], ["reused", "refresh token"]]);
  });

  test("a refresh token is its app's alone", async () => {
    const w = world();
    const { refresh } = await connected(w);
    expect((await (await post(w, "/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: "dcr_AAAAAAAAAAAAAAAAAAAAAA" }))!.json()).error).toBe("invalid_grant");
  });

  test("the app's own revocation of its refresh token ends its grant", async () => {
    const w = world();
    const { access, refresh, grant } = await connected(w);
    expect((await post(w, "/oauth/revoke", { token: refresh, client_id: CIMD }))!.status).toBe(200);
    expect(w.auth.verify(access, "/mcp").ok).toBe(false);
    expect(w.auth.grant(grant)!.ended).toBe("the app");
    expect((await post(w, "/oauth/revoke", { token: "apr_unknown" }))!.status).toBe(200);
  });

  test("approval moves what waits into what it holds; a decline drops it", async () => {
    const w = world();
    const id = await asked(w);
    const { grant } = w.auth.consent(id, { allow: true, scopes: ["mind:read"], waiting: ["sandbox", "connect", "vault:write"], agents: [], dailyUsd: 0, terms: {}, expiresAt: w.clock.now + 86_400_000, by: "c_owner" }, ORIGIN);
    expect(grant!.waiting).toEqual(["sandbox", "connect"]);
    expect(w.auth.decide(grant!.id, ["sandbox"], true, "c_owner")).toMatchObject({ scopes: ["mind:read", "sandbox"], waiting: ["connect"] });
    expect(w.auth.decide(grant!.id, ["connect"], false, "c_owner")).toMatchObject({ scopes: ["mind:read", "sandbox"], waiting: [] });
  });
});

describe("registration (RFC 7591), the fallback", () => {
  const register = (w: World, body: unknown) => w.auth.handle(new Request(`${ORIGIN}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), "/oauth/register", "198.51.100.1");

  test("a registered client connects as one with metadata does", async () => {
    const w = world();
    const response = (await register(w, { client_name: "Registered App", redirect_uris: ["http://127.0.0.1:33418/callback"], token_endpoint_auth_method: "client_secret_post" }))!;
    expect(response.status).toBe(201);
    const client = (await response.json()) as { client_id: string; token_endpoint_auth_method: string };
    expect(client.client_id).toMatch(/^dcr_/);
    expect(client.token_endpoint_auth_method).toBe("none");
    const id = await asked(w, { client_id: client.client_id, redirect_uri: "http://127.0.0.1:33418/callback" });
    expect(w.auth.request(id)!.client).toMatchObject({ kind: "registered", name: "Registered App" });
  });

  test("a redirect that can't be one is refused", async () => {
    const w = world();
    for (const uri of ["http://app.example.test/callback", "javascript:alert(1)", "https://app.example.test/cb#frag", "https://user:pw@app.example.test/cb", "data:text/html,x"]) {
      expect((await register(w, { client_name: "Bad", redirect_uris: [uri] }))!.status).toBe(400);
    }
  });

  test("a registration nested 20,000 deep is a 400, never a parse of it", async () => {
    const w = world();
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    // (40 KB of it, past a registration's 16 KB; and 8 KB of it, within its size, refused for its depth alone.)
    for (const extra of [deep, `${"[".repeat(4_000)}${"]".repeat(4_000)}`]) {
      const answer = (await w.auth.handle(new Request(`${ORIGIN}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: `{"client_name":"Deep","redirect_uris":["https://app.example.test/cb"],"extra":${extra}}` }), "/oauth/register", "198.51.100.1"))!;
      expect(answer.status).toBe(400);
      expect(((await answer.json()) as { error: string }).error).toBe("invalid_client_metadata");
    }
  });

  test("registrations from one place are limited", async () => {
    const w = world();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await register(w, { client_name: `App ${i}`, redirect_uris: ["https://app.example.test/cb"] }))!.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(10);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("a grant's day: one count, whichever resource it acts at", () => {
  test("a charge is taken only if it fits what is left, and refusing one is a limit reached", async () => {
    const w = world();
    const { grant: id } = await connected(w, ["chat"], `${ORIGIN}/a2a`, { dailyUsd: 2 });
    const grant = w.auth.grant(id)!;
    let made = 0;
    expect(w.auth.charge(grant, 1.5, "a task", () => `task-${++made}`)).toEqual({ ok: true, key: "task-1" });
    expect(w.auth.charge(grant, 1, "a task", () => `task-${++made}`)).toEqual({ ok: false, left: 0.5, dailyUsd: 2 });
    expect(made).toBe(1);
    expect(w.events.at(-1)).toMatchObject({ kind: "limit", usd: 1, left: 0.5 });
    // What is spent after the fact counts in the same day.
    w.auth.spent(grant, 0.5, "a turn's model calls");
    expect(w.auth.committed(id)).toBe(2);
    expect(w.auth.left(grant)).toBe(0);
    expect(w.auth.charge(grant, 0.01, "a task").ok).toBe(false);
    // A day later, it is all left again.
    w.clock.now += 86_400_001;
    expect(w.auth.left(grant)).toBe(2);
  });

  test("what was charged one day and is spent another counts on that day alone, once; with nothing of it kept it is charged anew", async () => {
    const w = world();
    const grant = w.auth.grant((await connected(w, ["chat"], `${ORIGIN}/a2a`, { dailyUsd: 2 })).grant)!;
    const other = w.auth.grant((await connected(w, ["chat"], `${ORIGIN}/a2a`, { dailyUsd: 2 })).grant)!;
    expect(w.auth.charge(grant, 1.5, "a task", () => "task-1").ok).toBe(true);
    // (Taken up the same day: once.)
    w.auth.recharge(grant, "task-1", 1.5, "its run");
    expect(w.auth.committed(grant.id)).toBe(1.5);
    w.clock.now += 2 * 86_400_000;
    expect(w.auth.committed(grant.id)).toBe(0);
    w.auth.recharge(grant, "task-1", 1.5, "its run");
    expect([w.auth.committed(grant.id), w.auth.committed(other.id)]).toEqual([1.5, 0]);
    expect(w.auth.charge(grant, 1, "a task").ok).toBe(false);
    // Nothing of it kept: charged anew, whatever is left of its day, and a limit reached is said.
    w.auth.recharge(grant, "task-2", 1, "its run");
    expect([w.auth.committed(grant.id), w.events.at(-1)]).toMatchObject([2.5, { kind: "limit", usd: 1, left: 0 }]);
    w.auth.recharge(grant, "task-3", 0, "its run");
    expect(w.auth.committed(grant.id)).toBe(2.5);
  });

  test("$0 a day takes nothing; a charge given back (a declined task) no longer counts", async () => {
    const w = world();
    const free = w.auth.grant((await connected(w)).grant)!;
    expect(w.auth.charge(free, 0.01, "a task").ok).toBe(false);
    const paid = w.auth.grant((await connected(w, ["mind:read"], MCP, { dailyUsd: 1 })).grant)!;
    expect(w.auth.charge(paid, 1, "a task", () => "declined-1").ok).toBe(true);
    expect(w.auth.committed(paid.id)).toBe(0);
    expect(w.auth.charge(paid, 1, "a task", () => "kept-1").ok).toBe(true);
    expect(w.auth.committed(paid.id)).toBe(1);
    // A limit raised from now on.
    expect(w.auth.left(w.auth.setDaily(paid.id, 3, "c_owner"))).toBe(2);
  });
});
