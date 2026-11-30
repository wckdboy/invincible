import { describe, expect, test } from "bun:test";
import { ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { accessToken, clientAuthMethod, finishMcpSignIn, forgetAccess, issuerCallback, keyState, startMcpSignIn, writeKeep } from "../src/index.ts";

/*
 * Signing in to a remote MCP server (mcp-oauth.ts): where it is found, what is refused, and what the vault keeps. A
 * stand-in fetch plays the server and its authorization server; nothing here is anyone's sign-in.
 */

const SERVER = "https://mcp.example.test/mcp";
const AUTH = "https://auth.example.test";
const BACK = "https://ultra.example.test/oauth/callback";

/** A stand-in: its protected resource metadata (or none), its authorization server's metadata, and its registration. */
function hosted(over: { resource?: Record<string, unknown> | null; metadata?: Record<string, unknown>; oidc?: boolean } = {}) {
  const asked: string[] = [];
  const registered: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    if (url.includes("/.well-known/oauth-protected-resource")) return over.resource === null ? new Response("no", { status: 404 }) : Response.json(over.resource ?? { resource: SERVER, authorization_servers: [AUTH] });
    // An OpenID provider alone: its configuration where OpenID Connect discovery puts it, and nothing at RFC 8414's.
    if (url.includes(over.oidc ? "/.well-known/oauth-authorization-server" : "/.well-known/openid-configuration")) return new Response("no", { status: 404 });
    if (url.includes("/.well-known/oauth-authorization-server") || url.includes("/.well-known/openid-configuration")) {
      const at = new URL(url).origin;
      const oidc = over.oidc ? { jwks_uri: `${at}/jwks`, subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"] } : {};
      return Response.json({ issuer: at, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token`, registration_endpoint: `${at}/register`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], ...oidc, ...over.metadata });
    }
    if (url.endsWith("/register")) {
      // As Visma Connect (Dinero's) does: a server that takes no client without a secret hands one back.
      const asked = JSON.parse(String(init?.body ?? "{}")) as { token_endpoint_auth_method?: string };
      bodies.push(asked);
      registered.push(asked.token_endpoint_auth_method ?? "");
      const method = asked.token_endpoint_auth_method ?? "none";
      return Response.json({ client_id: "client-123", redirect_uris: [BACK], token_endpoint_auth_method: method, ...(method === "none" ? {} : { client_secret: "test-client-secret-FAKE" }) }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, asked, registered, bodies };
}

/** Your agent's own client metadata document, as the node serves it at its public origin (CIMD). */
const DOCUMENT = "https://ultra.example.test/oauth/client.json";
/** Where what AUTH registered comes back to. */
const MINE = issuerCallback(BACK, AUTH);
const OWN = { id: DOCUMENT, redirect: `${new URL(DOCUMENT).origin}/oauth/callback/app` };
const metadata = { issuer: AUTH, authorization_endpoint: `${AUTH}/authorize`, token_endpoint: `${AUTH}/token`, response_types_supported: ["code"] };

describe("signing in to an MCP server", () => {
  test("its authorization server as its metadata names it: your browser goes there, for this server alone, with PKCE", async () => {
    const h = hosted();
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "state-1", scopes: [], fetch: h.fetch });
    const sent = new URL(started.url);
    expect(sent.origin).toBe(AUTH);
    expect(Object.fromEntries(sent.searchParams)).toMatchObject({ client_id: "client-123", redirect_uri: MINE, state: "state-1", code_challenge_method: "S256", resource: SERVER });
    expect(started.verifier.length).toBeGreaterThan(40);
    expect(started.pending).toMatchObject({ server: SERVER, authServer: AUTH, client: { client_id: "client-123" } });
  });

  test("Your agent registers with no secret where the server allows it; one that takes only clients with a secret gets one asked for, and it is kept", async () => {
    expect([clientAuthMethod(undefined), clientAuthMethod([]), clientAuthMethod(["none", "client_secret_basic"])]).toEqual(["none", "none", "none"]);
    expect([clientAuthMethod(["client_secret_basic", "client_secret_post"]), clientAuthMethod(["client_secret_basic"]), clientAuthMethod(["private_key_jwt"])]).toEqual(["client_secret_post", "client_secret_basic", "client_secret_post"]);
    const open = hosted({ metadata: { token_endpoint_auth_methods_supported: ["none"] } });
    await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: open.fetch });
    expect(open.registered).toEqual(["none"]);
    const strict = hosted({ metadata: { token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"] } });
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: strict.fetch });
    expect(strict.registered).toEqual(["client_secret_post"]);
    expect(started.pending.client).toMatchObject({ client_id: "client-123", client_secret: "test-client-secret-FAKE" });
  });

  test("a server from before that metadata: its own origin answers for it", async () => {
    const h = hosted({ resource: null });
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: h.fetch });
    expect(new URL(started.url).origin).toBe("https://mcp.example.test");
  });

  test("refused: an authorization server off https, a sign-in page off https, one that won't let your agent register", async () => {
    await expect(startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: hosted({ resource: { resource: SERVER, authorization_servers: ["http://auth.example.test"] } }).fetch })).rejects.toThrow("isn't on https");
    await expect(startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: hosted({ metadata: { authorization_endpoint: "http://auth.example.test/authorize" } }).fetch })).rejects.toThrow("isn't on https");
    await expect(startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: hosted({ metadata: { registration_endpoint: undefined } }).fetch })).rejects.toThrow("give it a key instead");
  });
});

describe("signing in as MCP 2025-11-25 and 2026-07-28 say", () => {
  test("where its authorization server takes client metadata documents, your agent is known by its own (CIMD): nothing registered", async () => {
    const h = hosted({ metadata: { client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true } });
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: h.fetch, document: OWN });
    expect(h.registered).toEqual([]);
    expect(new URL(started.url).searchParams.get("client_id")).toBe(DOCUMENT);
    // (Back to that document's own address, where no other sign-in comes back to.)
    expect([started.redirect, new URL(started.url).searchParams.get("redirect_uri")]).toEqual([OWN.redirect, OWN.redirect]);
    expect(started.pending).toMatchObject({ client: { client_id: DOCUMENT }, issuer: AUTH, how: "document" });
  });

  test("one that doesn't take them: registered as before, saying what kind of client it is; one that takes neither: a key instead", async () => {
    const h = hosted();
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: h.fetch, document: OWN });
    expect(h.registered).toEqual(["none"]);
    expect(h.bodies[0]).toMatchObject({ application_type: "web", redirect_uris: [MINE] });
    expect(started.pending).toMatchObject({ client: { client_id: "client-123" }, how: "registered" });
    const local = hosted();
    await startMcpSignIn({ server: SERVER, redirect: "http://127.0.0.1:7400/oauth/callback", state: "s", scopes: [], fetch: local.fetch });
    expect(local.bodies[0]).toMatchObject({ application_type: "native" });
    await expect(startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: hosted({ metadata: { registration_endpoint: undefined, client_id_metadata_document_supported: false } }).fetch, document: OWN })).rejects.toThrow("give it a key instead");
  });

  test("a registration is used again only at its issuer, for the return it was made for, and with no secret; else a new one", async () => {
    const kept = { issuer: AUTH, client: "client-old", redirect: MINE };
    const start = async (over: object, meta: Record<string, unknown> = {}) => {
      const h = hosted({ metadata: meta });
      const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: h.fetch, kept: { ...kept, ...over } });
      return [started.pending.client.client_id, started.pending.how, h.registered.length];
    };
    expect(await start({})).toEqual(["client-old", "kept", 0]);
    expect(await start({ issuer: "https://other-auth.example.test" })).toEqual(["client-123", "registered", 1]);
    // (One from before each issuer's had an address of its own registers again, for that.)
    for (const redirect of ["https://elsewhere.example.test/oauth/callback", issuerCallback("https://elsewhere.example.test/oauth/callback", AUTH), BACK, issuerCallback(BACK, "https://other-auth.example.test")]) expect([redirect, ...(await start({ redirect }))]).toEqual([redirect, "client-123", "registered", 1]);
    expect(await start({}, { token_endpoint_auth_methods_supported: ["client_secret_post"] })).toEqual(["client-123", "registered", 1]);
  });

  test("an authorization server found by OpenID Connect discovery alone", async () => {
    const h = hosted({ oidc: true });
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch: h.fetch });
    expect(new URL(started.url).origin).toBe(AUTH);
    expect(h.asked.some((u) => u.includes("/.well-known/openid-configuration"))).toBe(true);
  });

  test("more asked for than before: what you allowed then and what it asks now, together", async () => {
    const h = hosted();
    const started = await startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: ["issues:read", "issues:write", "issues:read"], fetch: h.fetch });
    expect(new URL(started.url).searchParams.get("scope")).toBe("issues:read issues:write");
  });

  test("the answer must come from the authorization server it was sent to (RFC 9207's iss), and what is kept names it", async () => {
    const token = (async () => Response.json({ access_token: "a", token_type: "Bearer", refresh_token: "test-refresh-FAKE-1", expires_in: 3600, scope: "issues:read" })) as unknown as typeof globalThis.fetch;
    const pending = { server: SERVER, authServer: AUTH, metadata, client: { client_id: "client-123", redirect_uris: [BACK] }, issuer: AUTH, how: "registered" as const };
    const finish = (iss: string | undefined, over: Record<string, unknown> = {}) => finishMcpSignIn({ ...pending, metadata: { ...metadata, ...over } }, { code: "c", verifier: "v".repeat(43), redirect: BACK, fetch: token, ...(iss !== undefined ? { iss } : {}) });
    await expect(finish("https://evil.example.test")).rejects.toThrow();
    await expect(finish(undefined, { authorization_response_iss_parameter_supported: true })).rejects.toThrow();
    expect(await finish(AUTH, { authorization_response_iss_parameter_supported: true })).toMatchObject({ client: "client-123", issuer: AUTH, scope: "issues:read", refresh: "test-refresh-FAKE-1" });
    // (One that never says iss, and says it never will, is taken as before.)
    expect(await finish(undefined)).toMatchObject({ issuer: AUTH });
  });
});

describe("what a sign-in's addresses answer, bounded as it comes", () => {
  const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
  const answering = (where: string, body: string) => {
    const h = hosted();
    return (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes(where) ? new Response(body, { status: where === "/register" ? 201 : 200, headers: { "content-type": "application/json" } }) : h.fetch(input, init))) as typeof globalThis.fetch;
  };
  const start = (fetch: typeof globalThis.fetch) => startMcpSignIn({ server: SERVER, redirect: BACK, state: "s", scopes: [], fetch });

  test("metadata, a registration or tokens nested 20,000 deep, or endless: refused, nothing of it kept", async () => {
    const meta = `{"issuer":"${AUTH}","authorization_endpoint":"${AUTH}/authorize","token_endpoint":"${AUTH}/token","registration_endpoint":"${AUTH}/register","response_types_supported":["code"],"x":`;
    await expect(start(answering("oauth-authorization-server", `${meta}${deep}}`))).rejects.toThrow("nests deeper than 100");
    await expect(start(answering("oauth-authorization-server", `${meta}"${"x".repeat(300_000)}"}`))).rejects.toThrow("over 256 KB");
    await expect(start(answering("/register", `{"client_id":"c","redirect_uris":["${BACK}"],"x":${deep}}`))).rejects.toThrow("nests deeper than 100");
    const pending = { server: SERVER, authServer: AUTH, metadata, client: { client_id: "c", redirect_uris: [BACK] }, issuer: AUTH, how: "registered" as const };
    await expect(finishMcpSignIn(pending, { code: "c", verifier: "v".repeat(43), redirect: BACK, fetch: answering("/token", `{"access_token":"a","token_type":"Bearer","x":${deep}}`) })).rejects.toThrow("nests deeper than 100");
  });
});

const vault = () => {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  return new Vault(store, identity);
};
const issues = ConnectorManifest.parse({ id: "issues", label: "Issues", origin: "https://mcp.example.test", auth: { secret: "issues", scheme: "oauth", oauth: { provider: "mcp", scopes: [] } }, mcp: { path: "/mcp" }, tools: {} });
const pinned = { origin: "https://mcp.example.test", provider: "issues" };

describe("what the vault keeps of it, and each call's token", () => {
  test("a lasting sign-in is renewed only where it was pinned, for this server alone", async () => {
    const v = vault();
    const asked: { url: string; form: URLSearchParams }[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ url: String(input), form: new URLSearchParams(String(init?.body)) });
      return Response.json({ access_token: "test-access-FAKE-2", refresh_token: "test-refresh-FAKE-2", expires_in: 3600 });
    }) as typeof globalThis.fetch;
    v.set("issues", writeKeep({ client: "client-123", refresh: "test-refresh-FAKE-1", token: `${AUTH}/token`, resource: SERVER }), pinned);
    forgetAccess("issues");
    let saved = "";
    expect(await accessToken({ vault: v, fetch, save: (_name, value) => void (saved = value) }, issues)).toBe("test-access-FAKE-2");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe(`${AUTH}/token`);
    expect(Object.fromEntries(asked[0]!.form)).toMatchObject({ grant_type: "refresh_token", refresh_token: "test-refresh-FAKE-1", client_id: "client-123", resource: SERVER });
    // A rotated sign-in is kept in its place.
    expect(saved).toContain("test-refresh-FAKE-2");
    expect(keyState(v, issues)).toBe("ready");
  });

  test("a server that gives no lasting sign-in: its access token is kept sealed and used until it lapses, then you sign in again", async () => {
    const v = vault();
    let now = 1_000_000;
    const fetch = (async () => Response.json({ access_token: "test-access-FAKE-only", token_type: "Bearer", expires_in: 600 })) as unknown as typeof globalThis.fetch;
    const keep = await finishMcpSignIn({ server: SERVER, authServer: AUTH, metadata: { issuer: AUTH, authorization_endpoint: `${AUTH}/authorize`, token_endpoint: `${AUTH}/token`, response_types_supported: ["code"] }, client: { client_id: "client-123", redirect_uris: [BACK] }, issuer: AUTH, how: "registered" }, { code: "c", verifier: "v".repeat(43), redirect: BACK, fetch, now });
    expect(keep).toEqual({ client: "client-123", token: `${AUTH}/token`, resource: SERVER, issuer: AUTH, redirect: BACK, access: "test-access-FAKE-only", expires: now + 600_000 });
    v.set("issues", writeKeep(keep), pinned);
    forgetAccess("issues");
    expect(await accessToken({ vault: v, now: () => now }, issues)).toBe("test-access-FAKE-only");
    now += 601_000;
    await expect(accessToken({ vault: v, now: () => now }, issues)).rejects.toThrow("sign in again");
  });

  test("a client given a secret renews with it: in the body, or in the header where the server registered it so", async () => {
    for (const basic of [false, true]) {
      const v = vault();
      const asked: { form: URLSearchParams; authorization: string | null }[] = [];
      const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        asked.push({ form: new URLSearchParams(String(init?.body)), authorization: new Headers(init?.headers).get("authorization") });
        return Response.json({ access_token: "test-access-FAKE-3", expires_in: 3600 });
      }) as typeof globalThis.fetch;
      const pending = { server: SERVER, authServer: AUTH, metadata: { issuer: AUTH, authorization_endpoint: `${AUTH}/authorize`, token_endpoint: `${AUTH}/token`, response_types_supported: ["code"] }, client: { client_id: "client-123", client_secret: "test-client-secret-FAKE", token_endpoint_auth_method: basic ? "client_secret_basic" : "client_secret_post", redirect_uris: [BACK] }, issuer: AUTH, how: "registered" as const };
      const keep = await finishMcpSignIn(pending, { code: "c", verifier: "v".repeat(43), redirect: BACK, fetch: (async () => Response.json({ access_token: "a", token_type: "Bearer", refresh_token: "test-refresh-FAKE-9", expires_in: 3600 })) as unknown as typeof globalThis.fetch });
      expect(keep).toMatchObject({ client: "client-123", secret: "test-client-secret-FAKE", refresh: "test-refresh-FAKE-9", ...(basic ? { basic: true } : {}) });
      expect("basic" in keep).toBe(basic);
      v.set("issues", writeKeep(keep), pinned);
      forgetAccess("issues");
      expect(await accessToken({ vault: v, fetch }, issues)).toBe("test-access-FAKE-3");
      if (basic) {
        expect(asked[0]!.authorization).toBe(`Basic ${Buffer.from("client-123:test-client-secret-FAKE").toString("base64")}`);
        expect(asked[0]!.form.has("client_secret")).toBe(false);
      } else {
        expect(asked[0]!.authorization).toBeNull();
        expect(asked[0]!.form.get("client_secret")).toBe("test-client-secret-FAKE");
      }
    }
  });

  test("never signed in: says so, and never asks for an app of yours", async () => {
    await expect(accessToken({ vault: vault() }, issues)).rejects.toThrow("isn't signed in yet");
  });
});
