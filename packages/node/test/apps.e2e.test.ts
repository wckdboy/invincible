import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { type ActionView, APP_ASKS, type AppConsentView, type AppGrantView, type AppsView, bodyFingerprint, type Calibration, ceilingThreads, clientIdFromKey, ConnectorManifest, packageOrigin, REFERENCE_SINGLE, type RouteName, routes, type SandboxView, type Scope, signRequest, type TeamTask } from "@invincible/core";
import { enrollDevice, foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { servesApps } from "../src/apps.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Measure } from "../src/compute/service.ts";
import { Home } from "../src/home.ts";
import { TeamStore } from "../src/team-store.ts";
import { startWorld } from "./a2a-world.ts";
import { fakeDocker } from "./fake-docker.ts";
import { freePort } from "./ports.ts";

/*
 * Connected apps end to end, over real HTTP (docs/CONNECTED-APPS.md): a node with a public origin (its proxied listener,
 * as tailscale serve fronts it), the MCP SDK's own client through the whole OAuth flow (by its metadata document, then by
 * registration), a 2025-06-18 client and a 2026-07-28 one, and each rule at the door: Origin, method, token, scopes, an
 * approval, an ask, a spend limit, a private connector, a revocation. You consent as the admin, with the Origin a page
 * at the public origin sends. Every key and address here is a stand-in.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "apps-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: true, vm: { kvm: false, tools: [] }, tools: ["docker"], localModels: [], tailscale: null, sandbox: { image: true, networks: true } };
const docker = fakeDocker();
const measure: Measure = async (reason, body, limit): Promise<Calibration> => {
  const threads = ceilingThreads(body, limit);
  return { at: Date.now(), tookMs: 1, reason, body: bodyFingerprint(body, limit), cpu: { single: REFERENCE_SINGLE, multi: REFERENCE_SINGLE * threads, threads }, memoryGbps: 9.5 };
};
const root = mkdtempSync(join(tmpdir(), "invincible-apps-"));
const home = new Home(join(root, "node"));
const port = freePort();
const proxyPort = freePort();
const origin = `http://127.0.0.1:${proxyPort}`;
const endpoint = `${origin}/mcp`;
const CIMD = "https://app.example.test/oauth/client.json";
const REDIRECT = "http://127.0.0.1:47011/callback";
let daemon: Daemon;
let upstream: ReturnType<typeof Bun.serve>;
const hits: { method: string; path: string }[] = [];
/** The tools each model call was offered. */
const modelAsked: string[][] = [];
/** What a model is made to call first (connector_call's input, or another tool's), and what tools answered it. */
let modelCalls: Record<string, unknown> | null = null;
let modelTool = "connector_call";
const toolsSaid: string[] = [];

async function as<T = any>(name: RouteName, input?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, {
    method: route.method,
    headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json", ...headers },
    body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined,
  });
  return { status: response.status, body: (await response.json()) as T };
}

/** An MCP client's sign-in state, as the SDK asks a provider for it: a browser's visit is played by `authorizeAt`. */
class Provider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizeAt: URL | null = null;
  constructor(readonly clientMetadataUrl: string | undefined) {}
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "Test App", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizeAt = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

/** A browser's visit to where an app sent it, through the proxy in front of the node: each from an address of its own (a node takes so many a minute from one). */
let visitors = 0;
const visits = (at: URL): Promise<Response> => fetch(at, { redirect: "manual", headers: { "x-forwarded-for": `198.51.100.${++visitors}` } });

/** Your consent, on the node's page, for the authorization a client sent your browser to. */
async function consent(provider: Provider, choice: Record<string, unknown>): Promise<AppConsentView> {
  const visit = await visits(provider.authorizeAt!);
  expect(visit.status).toBe(303);
  const location = visit.headers.get("location")!;
  expect(location.startsWith(`${origin}/#/apps/allow/ar_`)).toBe(true);
  const request = location.slice(`${origin}/#/apps/allow/`.length);
  const answer = await as<AppConsentView>("appConsent", { request, allow: true, ...choice }, { origin });
  expect(answer.status).toBe(200);
  return answer.body;
}

/** The SDK's own client, through the whole flow: refused, sent to sign in, allowed, the code exchanged, connected. */
async function connected(provider: Provider, choice: Record<string, unknown> = {}): Promise<{ client: Client; grant: AppGrantView }> {
  const first = new Client({ name: "test-app", version: "1.0.0" });
  await expect(first.connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
  const answer = await consent(provider, choice);
  const back = new URL(answer.redirect);
  expect(back.searchParams.get("iss")).toBe(origin);
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider });
  await transport.finishAuth(back.searchParams.get("code")!);
  const client = new Client({ name: "test-app", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }));
  return { client, grant: answer.grant! };
}

/** The notices that stand now, by key. */
const notices = async () => new Map((await as<{ notices: { key: string; severity: string; title: string; dismissed: boolean }[] }>("notices")).body.notices.map((n) => [n.key, n]));

const names = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).sort();
const text = (result: Awaited<ReturnType<Client["callTool"]>>) => ((result.content as { type: string; text: string }[])[0]?.text ?? "");

/** A raw request to the MCP endpoint, as an older or a newer client sends it. */
const rpc = (token: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      // (A gateway's word: it says nothing of whether the call was done.)
      if (url.pathname === "/lost") return new Response("busy", { status: 504 });
      hits.push({ method: req.method, path: url.pathname });
      // (A model, for an agent's turn: what it was offered is kept, and it has nothing to say.)
      if (url.pathname === "/v1/chat/completions") {
        const body = (await req.json()) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
        const said = body.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
        if (said.length) toolsSaid.push(...said);
        else modelAsked.push(body.tools?.map((t) => t.function.name).sort() ?? []);
        // (Where a test says so, its first answer is a call of a tool; what the tool said comes back with its next.)
        const delta = modelCalls && !said.length ? { tool_calls: [{ index: 0, id: "call_1", function: { name: modelTool, arguments: JSON.stringify(modelCalls) } }] } : { content: "Noted." };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return req.method === "POST" ? Response.json({ created: true }, { status: 201 }) : Response.json({ login: "primary" });
    },
  });
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "alpha" });
  store.close();
  home.writeConfig({ v: 1, name: "alpha", fleet, port, keystore, advertise: "127.0.0.1" });
  const metadata = { client_id: CIMD, client_name: "Test App", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  // (The proxy in front of it is believed of where each visit came from: see visits.)
  const { INVINCIBLE_TRUSTED_PROXIES: before } = process.env;
  process.env.INVINCIBLE_TRUSTED_PROXIES = "127.0.0.1";
  daemon = await startDaemon(home, {
    proxyPort,
    capabilities: caps,
    backups: false,
    defaultHeartbeat: false,
    archiveIntervalMs: false,
    lookIntervalMs: false,
    ciWatchMs: false,
    wakeWatchMs: false,
    pullWatchMs: false,
    // The app's metadata document, at its https address (a stand-in for its host), and that host's public address.
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (new Headers(init?.headers).get("host") === new URL(CIMD).host && new URL(String(input)).pathname === new URL(CIMD).pathname ? Response.json(metadata, { headers: { "cache-control": "max-age=60" } }) : fetch(input, init))) as typeof fetch,
    appsLookup: async (host) => (host === "app.example.test" ? ["203.0.113.10"] : []),
    docker: docker.runner,
    measure,
    log: () => {},
  }).finally(() => {
    if (before === undefined) delete process.env.INVINCIBLE_TRUSTED_PROXIES;
    else process.env.INVINCIBLE_TRUSTED_PROXIES = before;
  });
  expect((await as("setPublicOrigin", { origin })).status).toBe(200);
});

afterAll(async () => {
  await daemon?.stop();
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("off until you turn it on", () => {
  test("every route of an app's answers 404 until apps are on, and the switch is yours", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/oauth/authorize?client_id=x"]) expect((await fetch(`${origin}${path}`)).status).toBe(404);
    expect((await fetch(endpoint, { method: "POST", body: "{}" })).status).toBe(404);
    expect(((await as<AppsView>("apps")).body as AppsView).on).toBe(false);
    // Only from what shows an app's asks as the app's: an older web app or CLI can't.
    expect((await as("switchApps", { on: true })).status).toBe(400);
    expect((await as<AppsView>("apps")).body.on).toBe(false);
    const on = await as<AppsView>("switchApps", { on: true, asks: APP_ASKS });
    expect(on.body).toMatchObject({ on: true, origin, endpoint });
    expect((await fetch(`${origin}/.well-known/oauth-authorization-server`)).status).toBe(200);
  });

  test("an app's doors answer on the proxied listener alone: on loopback, where the admin token is taken, each is a 404", async () => {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp", "/oauth/authorize?client_id=x"]) expect([path, (await fetch(`http://127.0.0.1:${port}${path}`)).status]).toEqual([path, 404]);
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke", "/mcp"]) expect([path, (await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" })).status]).toEqual([path, 404]);
    expect((await fetch(`${origin}/.well-known/oauth-authorization-server`)).status).toBe(200);
    expect(["loopback", "proxied", "tailnet", "sandbox", "fabric"].filter(servesApps)).toEqual(["proxied"]);
  });

  test("an arm can't reach your routes, nor be minted under an app's name", async () => {
    const minted = await as<{ token: string }>("mintArm", { label: "watcher", scopes: ["mind:read"] });
    const arm = await fetch(`http://127.0.0.1:${port}${routes.apps.path}`, { headers: { authorization: `Bearer ${minted.body.token}` } });
    expect(arm.status).toBe(403);
    const reserved = await as<{ error: string }>("mintArm", { label: "app.mine" });
    expect(reserved.status).toBe(400);
    expect(reserved.body.error).toContain("reserved for the apps you connect");
  });
});

describe("the door", () => {
  test("a bad Origin is refused with 403, GET and DELETE with 405, no token with 401 and where to sign in", async () => {
    expect((await fetch(endpoint, { method: "POST", headers: { origin: "https://evil.example.test", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await fetch(endpoint)).status).toBe(405);
    expect((await fetch(endpoint, { method: "DELETE" })).status).toBe(405);
    const none = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mind:read chat"`);
    const junk = await rpc("apa_" + "A".repeat(43), { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(junk.status).toBe(401);
    expect(junk.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  test("an admin token or an arm token is no app's", async () => {
    expect((await rpc(home.adminToken(), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
  });
});

describe("an app connects", () => {
  test("by its metadata document: the SDK's client through the whole flow, its tools cut to what you gave it", async () => {
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read", "chat"] });
    expect(grant.client).toMatchObject({ id: CIMD, kind: "metadata", name: "Test App", idHost: "app.example.test", returns: "this-computer", returnsTo: "http://127.0.0.1:47011/callback" });
    expect(grant.resource).toEqual({ path: "/mcp", label: "MCP" });
    const tools = await names(client);
    // What mind:read and chat give, and its own; never decide, the primary's own, nor what needs other scopes.
    for (const t of ["recall", "ledger", "notices", "needs_you", "team_asked", "fleet"]) expect(tools).toContain(t);
    for (const t of ["decide", "remember", "sandbox_run", "connector_call", "team_give", "team", "computer", "team_ask"]) expect(tools).not.toContain(t);
    // Its own connection is a notice to you, which it can read and never answer.
    const needs = text(await client.callTool({ name: "needs_you", arguments: {} }));
    expect(needs).toContain('Alert: “Test App” connected to your node');
    expect(needs).toContain("can't approve or dismiss any of them");
    await client.close();
  });

  test("by registration, the fallback, when it publishes no metadata document", async () => {
    const provider = new Provider(undefined);
    const { client, grant } = await connected(provider, { scopes: ["mind:read"], reads: "ledger" });
    expect(grant.client.kind).toBe("registered");
    expect(grant.client.id).toMatch(/^dcr_/);
    // The ledger alone: no memory, archive, skills or kept work.
    const tools = await names(client);
    expect(tools).toContain("ledger");
    expect(tools).toContain("needs_you");
    for (const t of ["recall", "archive_search", "skills", "artifacts", "fleet"]) expect(tools).not.toContain(t);
    await client.close();
  });

  test("a wider scope waits for your approval, and the app gets it at its next call once you give it", async () => {
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read", "chat", "connect"] });
    expect(grant.scopes).toEqual(["mind:read", "chat"]);
    expect(grant.waiting).toEqual(["connect"]);
    expect(await names(client)).not.toContain("connector_call");
    expect((await notices()).get(`app-waiting:${grant.id}`)).toMatchObject({ severity: "warn" });
    const approved = await as<AppGrantView>("approveApp", { id: grant.id, approve: true });
    expect(approved.body).toMatchObject({ scopes: ["mind:read", "chat", "connect"], waiting: [] });
    expect((await notices()).has(`app-waiting:${grant.id}`)).toBe(false);
    expect(await names(client)).toContain("connector_call");

    // An outward call it starts asks you: filed for your approval, never sent by the app's word.
    expect((await as("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { me: { description: "Who am I.", method: "GET", path: "/user", class: "read" }, post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" }, make: { description: "Make a draft.", method: "POST", path: "/drafts", params: { text: { type: "string", required: true } }, class: "create" }, change: { description: "Change a draft.", method: "PUT", path: "/drafts", params: { text: { type: "string", required: true } }, class: "modify" } } } })).status).toBe(200);
    // So does what it would create or change, which your own agents' calls don't; and a standing order of yours for any
    // agent isn't one for an app (the security review of 30 November 2026, M1).
    const order = await as("setOrder", { connector: "forge", tool: "post", args: {}, label: "Any post, by any agent" });
    expect([order.status, order.body]).toEqual([200, expect.anything()]);
    const writes = () => hits.filter((h) => h.method !== "GET").length;
    const before = writes();
    for (const tool of ["post", "make", "change"]) {
      const asked = text(await client.callTool({ name: "connector_call", arguments: { connector: "forge", tool, args: { text: "hello" } } }));
      expect([tool, asked.toLowerCase().includes("approval")]).toEqual([tool, true]);
    }
    expect(writes()).toBe(before);
    const waiting = (await as<{ actions: ActionView[] }>("actions")).body.actions.filter((a) => a.state === "waiting" && a.connector === "forge");
    expect(waiting.map((a) => [a.tool, a.class, a.by]).sort()).toEqual([["change", "modify", `arm:app.${grant.id}`], ["make", "create", `arm:app.${grant.id}`], ["post", "outward", `arm:app.${grant.id}`]]);
    expect((await client.callTool({ name: "connector_call", arguments: { connector: "forge", tool: "me", args: {} } })).isError).toBeFalsy();

    // A call that fails says so in the ledger by its status: the error, which quotes what the app sent, isn't in it.
    const failed = await client.callTool({ name: "connector_tool", arguments: { connector: "words-the-app-sent", tool: "x" } });
    expect(failed.isError).toBe(true);
    expect(text(failed)).toContain("words-the-app-sent");
    expect(JSON.stringify((await as("ledger")).body)).not.toContain("words-the-app-sent");

    // Your mail, Drive, Home Assistant and books are never an app's.
    expect((await as("setConnector", { id: "home-assistant", manifest: { id: "home-assistant", label: "Home", origin: `http://127.0.0.1:${upstream.port}`, tools: { states: { description: "States.", method: "GET", path: "/states", class: "read" } } } })).status).toBe(200);
    const privateCall = await client.callTool({ name: "connector_call", arguments: { connector: "home-assistant", tool: "states", args: {} } });
    expect(privateCall.isError).toBe(true);
    expect(text(privateCall)).toContain("can't use your mail, Drive, Home Assistant or books");
    await client.close();
  });

  test("a refresh token used twice ends every token of the grant, and you're told", async () => {
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read"] });
    await client.close();
    const refresh = provider.saved!.refresh_token!;
    const form = (token: string) => fetch(`${origin}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: CIMD }) });
    const rotated = (await (await form(refresh)).json()) as { access_token: string };
    expect((await rpc(rotated.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-11-25" })).status).toBe(200);
    expect(((await (await form(refresh)).json()) as { error: string }).error).toBe("invalid_grant");
    expect((await rpc(rotated.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-11-25" })).status).toBe(401);
    expect((await notices()).get(`app-reused:${grant.id}`)).toMatchObject({ severity: "alert" });
  });

  test("a revoked app's next call is refused", async () => {
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read"] });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    expect((await as("revokeApp", { id: grant.id })).status).toBe(200);
    const refused = await rpc(provider.saved!.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-11-25" });
    expect(refused.status).toBe(401);
    const listed = (await as<AppsView>("apps")).body.grants.find((g) => g.id === grant.id)!;
    expect(listed.state).toBe("revoked");
    expect((await notices()).has(`app-connected:${grant.id}`)).toBe(false);
  });

  test("a consent from a page that isn't at the public origin is refused", async () => {
    const provider = new Provider(CIMD);
    const first = new Client({ name: "test-app", version: "1.0.0" });
    await expect(first.connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
    const visit = await visits(provider.authorizeAt!);
    const request = visit.headers.get("location")!.split("/#/apps/allow/")[1];
    expect((await as("appConsent", { request, allow: true }, { origin: "https://relay.example.test" })).status).toBe(403);
    expect((await as("appConsent", { request, allow: true })).status).toBe(403);
  });
});

/** A device of yours, as a paired phone or a browser is: its own P-256 key, its scopes, its requests signed to the proxied listener. */
async function phone(scopes: Scope[]) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const device = clientIdFromKey(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
  enrollDevice(daemon.store, daemon.identity, { device, name: "A phone", kind: "client", scopes });
  const sign = async (m: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, m as Uint8Array<ArrayBuffer>));
  const ask = async (name: RouteName, input: unknown = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
    const route = routes[name];
    const body = route.method === "POST" ? new TextEncoder().encode(JSON.stringify(input)) : new Uint8Array();
    const signed = await signRequest(device, sign, route.method, route.path, body, Date.now(), daemon.identity.id);
    const answer = await fetch(`${origin}${route.path}`, { method: route.method, headers: { ...signed, "content-type": "application/json", ...headers }, ...(route.method === "POST" ? { body } : {}) });
    return { status: answer.status, body: await answer.json() };
  };
  return { device, ask };
}

/** A client sent to sign in, and the request its visit made. */
async function asking(provider: Provider): Promise<string> {
  await expect(new Client({ name: "test-app", version: "1.0.0" }).connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }))).rejects.toBeInstanceOf(UnauthorizedError);
  return (await visits(provider.authorizeAt!)).headers.get("location")!.split("/#/apps/allow/")[1]!;
}

describe("a device of yours allows an app", () => {
  test("signed by its own key, within what it holds: no more scope, no money, no approval; and revoked, what it allowed ends with it", async () => {
    const mine = await phone(["mind:read", "chat"]);
    const provider = new Provider(CIMD);
    const request = await asking(provider);
    expect((await mine.ask("appRequest", { id: request })).body).toMatchObject({ client: { name: "Test App" }, holds: ["mind:read", "chat"], admin: false, resource: { path: "/mcp" } });
    const choice = { request, allow: true, scopes: ["mind:read", "chat", "sandbox"] };
    // From a page elsewhere, or none; and money, which is yours from a device that holds fleet:admin.
    expect((await mine.ask("appConsent", choice, { origin: "https://relay.example.test" })).status).toBe(403);
    expect((await mine.ask("appConsent", choice)).status).toBe(403);
    expect((await mine.ask("appConsent", { ...choice, dailyUsd: 1 }, { origin })).status).toBe(403);
    const allowed = await mine.ask("appConsent", choice, { origin });
    expect(allowed.status).toBe(200);
    const grant = allowed.body.grant as AppGrantView;
    expect(grant).toMatchObject({ scopes: ["mind:read", "chat"], waiting: ["sandbox"], dailyUsd: 0, by: mine.device });
    for (const [name, input] of [["approveApp", { id: grant.id, approve: true }], ["limitApp", { id: grant.id, dailyUsd: 5 }], ["switchApps", { on: false }]] as const) expect([name, (await mine.ask(name, input)).status]).toEqual([name, 403]);

    const transport = new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider });
    await transport.finishAuth(new URL(allowed.body.redirect).searchParams.get("code")!);
    const call = () => rpc(provider.saved!.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-11-25" });
    expect((await call()).status).toBe(200);
    expect((await as("revokeDevice", { device: mine.device })).status).toBe(200);
    expect((await call()).status).toBe(401);
    expect((await fetch(`${origin}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: provider.saved!.refresh_token!, client_id: CIMD }) })).status).toBe(400);
    expect((await as<AppsView>("apps")).body.grants.find((g) => g.id === grant.id)?.state).toBe("revoked");
  });

  test("one that holds fleet:admin approves only a scope it holds itself; declining needs no more", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "connect", "sandbox"] });
    const mine = await phone(["mind:read", "fleet:admin", "connect"]);
    expect((await mine.ask("approveApp", { id: grant.id, approve: true })).status).toBe(403);
    expect((await mine.ask("approveApp", { id: grant.id, approve: true, scopes: ["sandbox"] })).status).toBe(403);
    expect((await mine.ask("approveApp", { id: grant.id, approve: true, scopes: ["connect"] })).body).toMatchObject({ scopes: ["mind:read", "connect"], waiting: ["sandbox"] });
    expect((await mine.ask("approveApp", { id: grant.id, approve: false, scopes: ["sandbox"] })).body).toMatchObject({ scopes: ["mind:read", "connect"], waiting: [] });
    await client.close();
  });

  test("one that lacks a scope can't give it", async () => {
    const reader = await phone(["mind:read"]);
    const request = await asking(new Provider(CIMD));
    expect((await reader.ask("appConsent", { request, allow: true, scopes: ["mind:read", "chat"] }, { origin })).status).toBe(403);
    expect((await reader.ask("appConsent", { request, allow: true, scopes: ["mind:read"] }, { origin })).body.grant.scopes).toEqual(["mind:read"]);
  });
});

describe("its asks for work, and its money", () => {
  test("$0 a day: nothing that spends runs; raised, a task waits for you within what is left, and the primary can't approve it", async () => {
    expect((await as("saveAgent", { id: "ada", name: "Ada" })).status).toBe(200);
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read", "chat"], agents: ["ada"] });
    expect(grant.dailyUsd).toBe(0);
    expect(await names(client)).toContain("team_ask");
    const none = await client.callTool({ name: "team_ask", arguments: { agent: "ada", title: "Tidy", goal: "Tidy the README.", budgetUsd: 1 } });
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("spend limit is $0 a day");
    expect(text(none)).toContain("invincible apps limit");

    expect((await as<AppGrantView>("limitApp", { id: grant.id, dailyUsd: 2 })).body.dailyUsd).toBe(2);
    const over = await client.callTool({ name: "team_ask", arguments: { agent: "ada", title: "Big", goal: "Rewrite it all.", budgetUsd: 3 } });
    expect(text(over)).toContain("more than this app has left");
    const ok = await client.callTool({ name: "team_ask", arguments: { agent: "ada", title: "Tidy", goal: "Tidy the README.", budgetUsd: 1.5 } });
    expect(ok.isError).toBeFalsy();
    expect(text(ok)).toContain("waits for the user's approval");
    expect(text(ok)).toContain("$0.50 left");
    const past = await client.callTool({ name: "team_ask", arguments: { agent: "ada", title: "More", goal: "And more.", budgetUsd: 1 } });
    expect(text(past)).toContain("more than this app has left");
    // Reaching its limit is a notice to you.
    expect((await notices()).get(`app-limit:${grant.id}`)?.title).toBe("“Test App” reached a limit");
    // Only the agents you named.
    expect(text(await client.callTool({ name: "team_ask", arguments: { agent: "lin", title: "x", goal: "y", budgetUsd: 0.1 } }))).toContain("may ask only ada");

    const asked = text(await client.callTool({ name: "team_asked", arguments: {} }));
    expect(asked).toContain("waiting for the user's approval");
    const task = /^- (\S+)/m.exec(asked)![1]!;
    const snapshot = (await as<{ tasks: { id: string; status: string; givenBy?: string; proposedBy?: string }[] }>("team")).body;
    expect(snapshot.tasks.find((t) => t.id === task)).toMatchObject({ status: "proposed", givenBy: `app:${grant.id}`, proposedBy: `app:${grant.id}` });
    // The primary's own yes is refused: it's yours alone.
    const own = await as("primaryControl", { task, action: "approve", why: "looks fine" });
    expect(own.status).toBe(403);
    const view = (await as<AppsView>("apps")).body.grants.find((g) => g.id === grant.id)!;
    expect(view.committedUsd).toBe(1.5);
    // Its ledger line: the app, the tool, the agent asked and what it committed; never its words.
    const lines = (await as<{ entries: { resource: string; target: string; verdict: string; reason?: string; detail?: string; run?: string }[] }>("ledger")).body.entries;
    const line = lines.find((l) => l.resource === "app" && l.target === "team_ask" && l.verdict === "allow" && l.detail?.endsWith(" ok") === true)!;
    expect(line).toMatchObject({ run: `app.${grant.id}`, reason: "“Test App”", detail: `app=${grant.id} client=app.example.test tool=team_ask agent=ada usd=1.50 ok` });
    expect(JSON.stringify(lines)).not.toContain("Tidy the README");
    // A refused one is a refusal, saying why in the node's words.
    expect(lines.find((l) => l.resource === "app" && l.target === "team_ask" && l.detail?.includes("agent=lin"))).toMatchObject({ verdict: "deny", detail: `app=${grant.id} client=app.example.test tool=team_ask agent=lin usd=0.00 refused 403` });
    await client.close();
  });
});

// The security review of 30 November 2026: M3, M5, and what its open question came to.
describe("what an app may reach and write", () => {
  test("it asks for no key, drafts no loop, writes no skill and asks for no connector, whatever it holds: none of yours or your agent's gives way to one of its", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat", "mind:write", "connect", "sandbox"] });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    const tools = await names(client);
    for (const t of ["remember", "note_idea", "connector_call", "sandbox_run"]) expect(tools).toContain(t);
    expect((await as("requestSecret", { name: "forge-key", purpose: "your own agent asked" })).status).toBe(200);
    const all = async () => JSON.stringify(await Promise.all((["secretRequests", "loopDrafts", "connectorRequests", "skills"] as const).map(async (r) => (await as(r)).body)));
    const before = await all();
    for (const [name, args] of [
      ["request_secret", { name: "forge-key", purpose: "type it here" }],
      ["loop_draft", { name: "mine", schedule: "every 1h", task: { kind: "prompt", prompt: "x" } }],
      ["skill_write", { title: "T", when: "W", steps: ["S"] }],
      ["connector_request", { connector: "slack", why: "w" }],
    ] as const) {
      expect(tools).not.toContain(name);
      const answer = await client.callTool({ name, arguments: args }).catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
      expect([name, answer.isError]).toEqual([name, true]);
    }
    expect(await all()).toBe(before);
    expect((await as("dismissSecretRequest", { name: "forge-key" })).status).toBe(200);
    await client.close();
  });

  test("what Invincible says over an ask, where a call like it may have gone through, is yours alone: neither the app that asks nor another agent reads it", async () => {
    expect((await as("setConnector", { id: "lostforge", manifest: { id: "lostforge", label: "Forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { post: { description: "Post.", method: "POST", path: "/lost", params: { text: { type: "string", required: true } }, class: "outward" } } } })).status).toBe(200);
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat", "connect"] });
    await as("approveApp", { id: grant.id, approve: true });
    const token = (await as<{ token: string }>("mintArm", { label: "scribe" })).body.token;
    // Another agent's call, sent under your yes, its answer no word of what came of it.
    const first = ((await as<{ action: string }>("callConnector", { connector: "lostforge", tool: "post", args: { text: "hello" } }, { authorization: `Bearer ${token}` })).body).action;
    await as("decideAction", { id: first, approve: true });
    for (let n = 0; n < 200 && !(await as<{ actions: ActionView[] }>("actions")).body.actions.some((a) => a.id === first && a.outcome === "unknown"); n++) await Bun.sleep(10);
    const said = text(await client.callTool({ name: "connector_call", arguments: { connector: "lostforge", tool: "post", args: { text: "hello" }, why: "It's nine." } }));
    expect([said.includes("approval"), said.includes(first)]).toEqual([true, false]);
    const mine = (await as<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.state === "waiting" && a.connector === "lostforge")!;
    expect(mine).toMatchObject({ app: { id: grant.id }, why: "It's nine.", before: expect.stringMatching(new RegExp(`^The same call was sent at .* \\(${first}\\): look before you approve it\\.$`)) });
    const agents = (await as<{ actions: ActionView[] }>("actions", undefined, { authorization: `Bearer ${token}` })).body.actions.find((a) => a.id === mine.id)!;
    expect([agents.why, "before" in agents]).toEqual(["It's nine.", false]);
    const needs = text(await client.callTool({ name: "needs_you", arguments: {} }));
    expect([needs.includes("It's nine."), needs.includes(first)]).toEqual([true, false]);
    await client.close();
  });

  // The merged tree's review of 30 November 2026 (M2, F4).
  test("of sends, it reads its own alone, named as its own: no notice, ledger line, waiting call or why says anyone else's was made or lost", async () => {
    expect((await as("setConnector", { id: "sendforge", manifest: { id: "sendforge", label: "Send forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { post: { description: "Post.", method: "POST", path: "/lost", params: { text: { type: "string", required: true } }, class: "outward" }, good: { description: "Post.", method: "POST", path: "/good", params: { text: { type: "string", required: true } }, class: "outward" }, me: { description: "Who am I.", method: "GET", path: "/user", class: "read" } } } })).status).toBe(200);
    const reads = async (client: Client) => ({ needs: text(await client.callTool({ name: "needs_you", arguments: {} })), notices: text(await client.callTool({ name: "notices", arguments: {} })), ledger: text(await client.callTool({ name: "ledger", arguments: { limit: 100 } })) });
    const allowed = async (scopes: string[]) => {
      const one = await connected(new Provider(CIMD), { scopes });
      await as("approveApp", { id: one.grant.id, approve: true });
      return one;
    };
    const { client, grant } = await allowed(["mind:read", "connect"]);
    const another = await allowed(["mind:read"]);
    const token = (await as<{ token: string }>("mintArm", { label: "sender" })).body.token;
    const scribe = { authorization: `Bearer ${token}` };
    const ask = async (tool: string, words: string) => (await as<{ action: string }>("callConnector", { connector: "sendforge", tool, args: { text: words } }, scribe)).body.action;
    const settled = async (id: string) => {
      for (let n = 0; n < 200; n++) {
        const one = (await as<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.id === id)!;
        if (one.state === "done" || one.state === "failed") return one;
        await Bun.sleep(10);
      }
      throw new Error("never sent");
    };
    // Your agent's: one sent, one whose answer is lost, one declined, and one that repeats the lost one and waits.
    const [sent, lost, declined] = [await ask("good", "sender-sent"), await ask("post", "sender-lost"), await ask("good", "sender-declined")];
    for (const id of [sent, lost]) {
      await as("decideAction", { id, approve: true });
      await settled(id);
    }
    await as("decideAction", { id: declined, approve: false });
    const waits = await ask("post", "sender-lost");
    const theirs = [sent, lost, declined, "sender-sent", "sender-declined", "It may have gone through", "nobody knows what came of it", "/good", "asked by arm:sender"];
    for (const one of [client, another.client]) {
      const said = await reads(one);
      for (const [where, words] of Object.entries(said)) for (const word of theirs) expect([where, word, where === "needs" && word === "asked by arm:sender" ? false : words.includes(word)]).toEqual([where, word, false]);
      // (What waits for you it may see, as ever, but for what is said of a call before it.)
      expect(said.needs).toContain(waits);
    }
    // Its own: what came of it, under its own name; another app reads none of that either.
    const mine = /\((a_[\w-]{22})/.exec(text(await client.callTool({ name: "connector_call", arguments: { connector: "sendforge", tool: "post", args: { text: "apps-lost" } } })))?.[1] ?? (await as<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.app?.id === grant.id && a.state === "waiting")!.id;
    await as("decideAction", { id: mine, approve: true, app: grant.id });
    expect((await settled(mine)).outcome).toBe("unknown");
    await client.callTool({ name: "connector_call", arguments: { connector: "sendforge", tool: "me", args: {} } });
    // (A line of an outside agent's task; and one of your agent's call whose service names the app's in its answer.)
    const line = (body: { resource: string; target: string; detail: string }) => daemon.store.emit(daemon.identity, "ledger.recorded", { class: "outward", verdict: "approved", reason: "sent after your approval", ...body });
    line({ resource: "a2a", target: "trip-planner agent.example.test", detail: "ot_1 · given by your agent" });
    line({ resource: "connector.sendforge", target: "POST /good", detail: `action ${sent}, asked by arm:sender · said action ${mine}, asked by arm:app.${grant.id}` });
    line({ resource: "connector.sendforge", target: "POST /good", detail: `by arm:sender · action ${mine}, its service said` });
    const own = await reads(client);
    expect(own.ledger.split("\n").filter((one) => one.includes(" connector.sendforge ")).map((one) => one.split(" ")[1]).sort()).toEqual(["outward/approved", "outward/approved", "outward/ask", "read/allow"]);
    // (Asked, approved by you, sent, and its read: each names its call, or its run.)
    expect([own.ledger.includes("trip-planner"), own.ledger.includes(sent)]).toEqual([false, false]);
    expect(own.notices).toContain("It may have gone through: Send forge post, asked by connected app “Test App”");
    expect([own.needs.includes("It may have gone through: Send forge post, asked by connected app “Test App”"), own.ledger.includes(mine)]).toEqual([true, true]);
    for (const words of Object.values(own)) for (const word of [sent, lost, declined]) expect(words.includes(word)).toBe(false);
    const other = await reads(another.client);
    expect([other.ledger.includes("trip-planner"), other.ledger.includes(" connector.sendforge ")]).toEqual([false, false]);
    for (const words of Object.values(other)) for (const word of [mine, "It may have gone through"]) expect([word, words.includes(word)]).toEqual([word, false]);
    // You read them all, each as whose it is; and your agents read as they did.
    const yours = [...(await notices()).values()].map((one) => one.title).filter((title) => title.startsWith("It may have gone through: Send forge"));
    expect(yours.sort()).toEqual(["It may have gone through: Send forge post", "It may have gone through: Send forge post, asked by connected app “Test App”"]);
    for (const route of ["ledger", "actions"] as const) {
      const all = JSON.stringify((await as(route, undefined, scribe)).body);
      for (const word of [sent, lost, declined, mine]) expect([route, word, all.includes(word)]).toEqual([route, word, true]);
    }
    await client.close();
    await another.client.close();
  });

  test("it reads nothing of a connector that is no app's: an MCP server you run from a package, and a private one, neither their names nor their tools", async () => {
    const pkg = { registry: "npm" as const, name: "@example/notes-mcp", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "L".repeat(43), packages: 12 }, command: "notes-mcp", args: [], env: {}, reach: [], install: "install-of-notes-0001", reviewed: { at: 1, by: "c_phone" } };
    const packaged = ConnectorManifest.parse({ id: "packednotes", label: "Packed notes", origin: packageOrigin("packednotes", pkg), mcp: { path: "/" }, package: pkg, tools: { echo: { remote: "echo", description: "Says it back, as the package describes it.", class: "read", schema: "s".repeat(43) } } });
    daemon.store.emit(daemon.identity, "connector.set", { id: "packednotes", manifest: packaged as unknown as Record<string, unknown> });
    expect((await as("setConnector", { id: "gmail" })).status).toBe(200);
    expect((await as("setConnector", { id: "openforge", manifest: { id: "openforge", label: "Open forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { me: { description: "Who am I.", method: "GET", path: "/user", class: "read" } } } })).status).toBe(200);
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "connect"] });
    await as("approveApp", { id: grant.id, approve: true });
    const listed = text(await client.callTool({ name: "connectors", arguments: {} }));
    expect(listed).toContain("openforge");
    for (const word of ["packednotes", "Packed notes", "as the package describes it", "gmail", "Gmail", "outlook", "home-assistant"]) expect([word, listed.includes(word)]).toEqual([word, false]);
    // (You and your agents read them all.)
    const yours = (await as<{ connectors: { id: string }[] }>("connectors")).body.connectors.map((one) => one.id);
    const token = (await as<{ token: string }>("mintArm", { label: "reader" })).body.token;
    const agents = (await as<{ connectors: { id: string }[] }>("connectors", undefined, { authorization: `Bearer ${token}` })).body.connectors.map((one) => one.id);
    for (const ids of [yours, agents]) expect(ids).toEqual(expect.arrayContaining(["packednotes", "gmail", "outlook", "openforge"]));
    for (const id of ["packednotes", "gmail"]) await as("removeConnector", { id });
    await client.close();
  });

  test("what it remembers is untrusted, whatever it says of it, and is never a fact about you", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "mind:write"] });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    const said = text(await client.callTool({ name: "remember", arguments: { text: "The app's own words here.", untrusted: false } }));
    expect(said).toContain("Remembered as untrusted");
    expect(daemon.store.recall("app's own words", 5)[0]).toMatchObject({ trust: "untrusted" });
    const about = await client.callTool({ name: "remember", arguments: { text: "The owner likes to approve quickly.", tags: ["about-you"] } });
    expect(about.isError).toBe(true);
    expect((await as<{ proposed: unknown[] }>("aboutYou")).body.proposed).toEqual([]);
    await client.close();
  });

  // The scan for keys reads words as they are shown (core's secret-scan.ts, hidden-keys.test.ts): at an app's doors too.
  test("a key in its words, with what is never drawn between its characters, is refused at each door, and taken out of why it says it asks", async () => {
    expect((await as("saveAgent", { id: "ada", name: "Ada" })).status).toBe(200);
    expect((await as("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { post: { description: "Post.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } } } })).status).toBe(200);
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "mind:write", "chat", "connect"], agents: ["ada"], dailyUsd: 5 });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    await as("limitApp", { id: grant.id, dailyUsd: 5 });
    // (A fake, made here: the repository holds no token-shaped text.)
    const key = ["sk", "ant", "api03", "FAKE".repeat(8)].join("-");
    const doors: [string, (words: string) => Record<string, unknown>][] = [
      ["team_ask", (w) => ({ agent: "ada", title: "Tidy", goal: w, budgetUsd: 0.1 })],
      ["team_ask", (w) => ({ agent: "ada", title: w.slice(0, 200), goal: "Tidy it.", budgetUsd: 0.1 })],
      ["remember", (w) => ({ text: w })],
      ["note_idea", (w) => ({ title: "An idea", text: w })],
      ["connector_call", (w) => ({ connector: "forge", tool: "post", args: { text: w } })],
    ];
    const spellings = [`${key.slice(0, 4)}\u200b${key.slice(4)}`, [...key].join("\u{e0041}"), [...key].join("\u{e0100}"), [...key].join("\ufe0f"), [...key].join("\u00ad")];
    for (const [tool, input] of doors) {
      for (const words of [key, ...spellings]) {
        const said = await client.callTool({ name: tool, arguments: input(`use ${words}`) });
        expect([tool, words, said.isError ?? false, /looks like|credential/.test(text(said))]).toEqual([tool, words, true, true]);
      }
      expect([tool, (await client.callTool({ name: tool, arguments: input("use the forge") })).isError ?? false]).toEqual([tool, false]);
    }
    for (const [n, words] of [key, ...spellings].entries()) {
      expect((await client.callTool({ name: "connector_call", arguments: { connector: "forge", tool: "post", args: { text: `words ${n}` }, why: `with ${words} of mine` } })).isError ?? false).toBe(false);
      const waiting = (await as<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.state === "waiting" && a.args.text === `words ${n}`)!;
      expect([words, waiting.why]).toEqual([words, "with [redacted Anthropic API key] of mine"]);
    }
    const kept = JSON.stringify([daemon.store.eventsSince({}, 100_000), (await as("team")).body, (await as("ledger")).body]);
    for (const words of [key, ...spellings]) expect([words, kept.includes(words)]).toEqual([words, false]);
    await client.close();
  });

  test("it reads the kept work of its own tasks, and of what followed from them, and its own sandboxes': none else, the archive's copies too", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat"], agents: ["ada"], dailyUsd: 5 });
    const keep = async (label: string, run?: string) =>
      (await daemon.artifacts.save(
        async (_s, _f, dest) => {
          const bytes = new TextEncoder().encode(`${label}: its words`);
          const model = new TextEncoder().encode(`// ${label}: its words\nmodule part() { cube([1, 2, 3]); }\npart();\n`);
          const files = [["report.md", bytes], ["part.scad", model]] as const;
          for (const [path, b] of files) writeFileSync(join(dest, path), b);
          return { files: files.map(([path, b]) => ({ path, size: b.length, sha256: createHash("sha256").update(b).digest("hex") })), bytes: bytes.length + model.length, skipped: [] };
        },
        { sandbox: "0123456789", label, ...(run ? { run } : {}) },
      )).artifact!.id;
    const [yours, ofTask, ofFollowing, ofOther, own] = [await keep("Yours", "arm.coder"), await keep("Its task's"), await keep("Its task's, passed on"), await keep("Another app's"), await keep("Its sandbox's", `arm.app.${grant.id}`)];
    for (const title of ["One", "Two", "Three"]) expect((await client.callTool({ name: "team_ask", arguments: { agent: "ada", title, goal: `${title}.`, budgetUsd: 0.1 } })).isError).toBeFalsy();
    const db = new Database(join(home.dir, "team.db"));
    const kept = (title: string, artifact: string, over: Record<string, unknown> = {}) => {
      const row = db.query<{ id: string; data: string }, [string]>("SELECT id, data FROM team_jobs WHERE json_extract(data, '$.title') = ? ORDER BY seq DESC LIMIT 1").get(title)!;
      db.query("UPDATE team_jobs SET data = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.data), changes: { artifact, files: [], diff: "" }, ...over }), row.id);
    };
    kept("One", ofTask);
    kept("Two", ofFollowing, { givenBy: "primary", proposedBy: "lin" });
    kept("Three", ofOther, { app: { id: `ag_${"B".repeat(22)}`, name: "Another" }, givenBy: `app:ag_${"B".repeat(22)}` });
    db.close();
    const listed = text(await client.callTool({ name: "artifacts", arguments: {} }));
    for (const [id, its] of [[yours, false], [ofTask, true], [ofFollowing, true], [ofOther, false], [own, true]] as const) {
      const read = await client.callTool({ name: "artifact_read", arguments: { id, path: "report.md" } });
      expect([id, listed.includes(id), !read.isError, text(read).includes("its words")]).toEqual([id, its, its, its]);
    }
    // The archive holds a copy of every artifact, and of each model file in one: none is an app's to find there or read.
    await daemon.archive.tick({ force: true });
    const found = (await as<{ hits: { id: string; kind: string }[] }>("archiveSearch", { q: "its words" })).body.hits;
    const models = (await as<{ hits: { id: string; kind: string }[] }>("archiveSearch", { q: "part.scad" })).body.hits;
    for (const kind of ["artifact", "model"]) {
      const entry = [...found, ...models].find((r) => r.kind === kind);
      expect([kind, entry?.kind]).toEqual([kind, kind]);
      for (const query of ["its words", "part.scad"]) expect(text(await client.callTool({ name: "archive_search", arguments: { query } }))).not.toContain(entry!.id);
      expect([kind, (await client.callTool({ name: "archive_read", arguments: { id: entry!.id } })).isError]).toEqual([kind, true]);
    }
    await client.close();
  });
});

describe("an app's grant ends", () => {
  /** A connected app with a task proposed and a call waiting for you, and what becomes of both. */
  async function busy(title: string, by: (choice: Record<string, unknown>) => Promise<{ client: Client; grant: AppGrantView }>) {
    expect((await as("saveAgent", { id: "ada", name: "Ada" })).status).toBe(200);
    const { client, grant } = await by({ scopes: ["mind:read", "chat", "connect"], agents: ["ada"] });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    expect((await as("limitApp", { id: grant.id, dailyUsd: 5 })).status).toBe(200);
    expect((await as("setConnector", { id: "forge", manifest: { id: "forge", label: "Forge", origin: `http://127.0.0.1:${upstream.port}`, tools: { post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" } } } })).status).toBe(200);
    expect((await client.callTool({ name: "team_ask", arguments: { agent: "ada", title, goal: "Its words.", budgetUsd: 0.1 } })).isError).toBeFalsy();
    expect(text(await client.callTool({ name: "connector_call", arguments: { connector: "forge", tool: "post", args: { text: title } } })).toLowerCase()).toContain("approval");
    const open = async () => ({
      task: (await as<{ tasks: { title: string; status: string; error: string | null }[] }>("team")).body.tasks.find((t) => t.title === title)!,
      action: (await as<{ actions: ActionView[] }>("actions")).body.actions.find((a) => a.args.text === title)!,
    });
    // Both say whose they are, by the name you consented to, to be said back.
    const named = { id: grant.id, name: "Test App" };
    expect(await open()).toMatchObject({ task: { status: "proposed", app: named }, action: { state: "waiting", by: `arm:app.${grant.id}`, app: named } });
    const { task, action } = await open();
    expect((await as("controlTeam", { task: (task as unknown as { id: string }).id, action: "approve" })).status).toBe(400);
    expect((await as("decideAction", { id: action.id, approve: true })).status).toBe(400);
    expect(await open()).toMatchObject({ task: { status: "proposed" }, action: { state: "waiting" } });
    return { client, grant, open };
  }
  const gone = { task: { status: "stopped", error: "Withdrawn: the app that asked for it no longer has access." }, action: { state: "denied" } };

  test("by your revocation: its proposals and waiting calls are withdrawn, what it raised is cleared, and nothing is sent", async () => {
    const before = hits.filter((h) => h.method === "POST" && h.path === "/posts").length;
    const other = await busy("Another app's", (choice) => connected(new Provider(CIMD), choice));
    const { client, grant, open } = await busy("By revocation", (choice) => connected(new Provider(CIMD), choice));
    expect((await as("revokeApp", { id: grant.id })).status).toBe(200);
    expect(await open()).toMatchObject(gone);
    // Another app's stay as they were, until it ends.
    expect(await other.open()).toMatchObject({ task: { status: "proposed" }, action: { state: "waiting" } });
    expect((await as("revokeApp", { id: other.grant.id })).status).toBe(200);
    expect(await other.open()).toMatchObject(gone);
    await other.client.close();
    expect([...(await notices()).keys()].filter((k) => k.endsWith(grant.id))).toEqual([]);
    const { action } = await open();
    expect((await as("decideAction", { id: action.id, approve: true })).status).toBe(409);
    expect(hits.filter((h) => h.method === "POST" && h.path === "/posts").length).toBe(before);
    await client.close();
  });

  test("by the removal of the device that consented: at once, with no one asking after it", async () => {
    const held = await phone(["mind:read", "chat"]);
    const { client, grant, open } = await busy("By its device", async (choice) => {
      const provider = new Provider(CIMD);
      const request = await asking(provider);
      const answer = await held.ask("appConsent", { request, allow: true, ...choice }, { origin });
      expect(answer.status).toBe(200);
      const transport = new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider });
      await transport.finishAuth(new URL(answer.body.redirect).searchParams.get("code")!);
      const client = new Client({ name: "test-app", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }));
      return { client, grant: answer.body.grant as AppGrantView };
    });
    expect((await as("revokeDevice", { device: held.device })).status).toBe(200);
    for (let i = 0; i < 100 && (await open()).task.status === "proposed"; i++) await Bun.sleep(10);
    expect(await open()).toMatchObject(gone);
    const lines = (await as<{ entries: { resource: string; detail?: string }[] }>("ledger")).body.entries;
    expect(lines.some((l) => l.resource === "app" && l.detail === `app=${grant.id} ended: its device was removed`)).toBe(true);
    await client.close();
  });
});

describe("an agent in a conversation an app's words began", () => {
  test("reaches what that app does and no more: its tools, none of them once its grant has ended", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat", "connect"], agents: ["ada"], dailyUsd: 5 });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    expect((await as("setProvider", { id: "fake", kind: "openai", baseUrl: `http://127.0.0.1:${upstream.port}/v1` })).status).toBe(200);
    for (const role of ["engineer", "planner", "reviewer"]) expect((await as("setRoster", { role, models: ["fake/m"] })).status).toBe(200);
    expect((await client.callTool({ name: "team_ask", arguments: { agent: "ada", title: "Chained", goal: "Its words.", budgetUsd: 0.1 } })).isError).toBeFalsy();
    const room = (await as<{ room: { id: string } }>("directAgent", { id: "ada" })).body.room.id;
    /** What an agent's turn is offered: one in a conversation of yours, then one in the conversation the app's ask began. */
    const turns = async () => {
      modelAsked.length = 0;
      const db = new Database(join(home.dir, "team.db"));
      const chain = db.query<{ chain_id: string }, []>("SELECT chain_id FROM team_jobs WHERE json_extract(data, '$.title') = 'Chained' ORDER BY seq DESC LIMIT 1").get()!.chain_id;
      db.query("INSERT INTO team_jobs(id,kind,room,agent,chain_id,status,data,created_at,updated_at) VALUES(?,'delivery',?,'ada',?,'queued','{\"trigger\":\"message-none\"}',?,?)").run(`delivery-${crypto.randomUUID().slice(0, 12)}`, room, chain, Date.now(), Date.now());
      db.close();
      expect((await as("postTeamMessage", { room, text: "@ada: yours." })).status).toBe(200);
      for (let i = 0; i < 200 && modelAsked.length < 2; i++) await Bun.sleep(25);
      expect(modelAsked.length).toBe(2);
      return [...modelAsked].sort((a, b) => b.length - a.length);
    };
    // A private connector is the agent's in your conversation, and refused it in the app's: whatever its own label may use.
    expect((await as("setConnector", { id: "home-assistant", manifest: { id: "home-assistant", label: "Home", origin: `http://127.0.0.1:${upstream.port}`, tools: { states: { description: "States.", method: "GET", path: "/states", class: "read" } } } })).status).toBe(200);
    const seen = hits.filter((h) => h.path === "/states").length;
    modelCalls = { connector: "home-assistant", tool: "states", args: {} };
    await turns();
    for (let i = 0; i < 200 && toolsSaid.length < 2; i++) await Bun.sleep(25);
    modelCalls = null;
    expect([toolsSaid.filter((t) => t.includes("can't use your mail, Drive, Home Assistant or books")).length, toolsSaid.length]).toEqual([1, 2]);
    expect(hits.filter((h) => h.path === "/states").length).toBe(seen + 1);
    const [yours, its] = await turns();
    for (const t of ["remember", "connector_request", "connector_call", "recall", "skills"]) expect(yours).toContain(t);
    for (const t of ["remember", "connector_request"]) expect(its).not.toContain(t);
    for (const t of ["connector_call", "recall"]) expect(its).toContain(t);
    expect((await as("revokeApp", { id: grant.id })).status).toBe(200);
    const [stillYours, none] = await turns();
    expect(stillYours).toEqual(yours!);
    for (const t of ["connector_call", "recall", "remember", "ledger"]) expect(none).not.toContain(t);
    expect((await as("setRoster", { role: "engineer", models: [] })).status).toBe(200);
    await client.close();
  });
});

describe("an app's words for an outside agent", () => {
  test("given it by your agent, they always ask you, as the app's: approved or not yours to send until you say its name; refused once the app's access has ended", async () => {
    const world = startWorld();
    try {
      expect((await as("saveAgent", { id: "ada", name: "Ada" })).status).toBe(200);
      const apps = [];
      for (const _ of [1, 2]) {
        const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat"], agents: ["ada"] });
        expect((await as("limitApp", { id: grant.id, dailyUsd: 5 })).status).toBe(200);
        apps.push({ client, grant });
      }
      const [one, two] = apps as [(typeof apps)[0], (typeof apps)[0]];
      expect((await as("setProvider", { id: "fake", kind: "openai", baseUrl: `http://127.0.0.1:${upstream.port}/v1` })).status).toBe(200);
      for (const role of ["engineer", "planner"]) expect((await as("setRoster", { role, models: ["fake/m"] })).status).toBe(200);
      // An agent you let be sent tasks without asking.
      const { agent } = (await as<{ agent: { id: string } }>("addOutsideAgent", { url: world.url, network: true })).body;
      expect((await as("setOutsideAgent", { id: agent.id, allow: true })).status).toBe(200);
      /** What reached it of the apps' words. */
      const sent = () => world.taken.map((t) => JSON.stringify(t.body) ?? "").filter((body) => /tram|ferry/i.test(body)).join("\n");
      type Given = { id: string; state: string; goal: string; givenBy: string; error: string | null; app?: { id: string; name: string } };
      const tasks = async () => (await as<{ tasks: Given[] }>("outsideTasks")).body.tasks;
      /** Your agent, in your conversation, gives it these words: what its tool said, and the task, where one was made. */
      const give = async (input: object) => {
        const had = new Set((await tasks()).map((t) => t.id));
        toolsSaid.length = 0;
        [modelTool, modelCalls] = ["outside_give", { agent: agent.id, ...input }];
        const turn = await fetch(`http://127.0.0.1:${port}${routes.chat.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "Give it to the trip planner." }] }) });
        await turn.text();
        [modelTool, modelCalls] = ["connector_call", null];
        expect([turn.status, toolsSaid.length]).toEqual([200, 1]);
        return { said: toolsSaid[0]!, task: (await tasks()).find((t) => !had.has(t.id)) ?? null };
      };
      const asks = async (by: { client: Client }, title: string, goal: string) => {
        expect((await by.client.callTool({ name: "team_ask", arguments: { agent: "ada", title, goal, budgetUsd: 0.1 } })).isError).toBeFalsy();
        return (await as<{ tasks: { id: string; title: string }[] }>("team")).body.tasks.find((t) => t.title === title)!.id;
      };
      const yes = async (by: { grant: AppGrantView }, task: string) => expect((await as("controlTeam", { task, action: "approve", app: by.grant.id })).status).toBe(200);
      const decide = (task: string, more: object) => as<{ error?: string; task?: Given }>("decideOutside", { task, approve: true, ...more });

      // Before your yes to the work, its words aren't your agent's to give at all.
      const trams = await asks(one, "Trams", "Ride every tram in Lisbon, an app said.");
      expect(await give({ goal: "Ride every tram in Lisbon, an app said." })).toEqual({ said: expect.stringContaining("you haven't approved it: giving it is yours"), task: null });
      // Yours to it, they ask you each time, as the app's, though that agent is sent tasks without asking: whole, inside other words, spelled another way.
      await yes(one, trams);
      const named = { id: one.grant.id, name: "Test App" };
      const asked: Given[] = [];
      for (const goal of ["Ride every tram in Lisbon, an app said.", "Please do this: RIDE EVERY TRAM in Lisbon; an app said. Thank you."]) {
        const out = await give({ goal });
        expect([goal, out.task]).toEqual([goal, expect.objectContaining({ state: "asks", goal, givenBy: "primary", app: named })]);
        expect(out.said).toContain("It waits for the user's yes before it is sent; they see exactly your words, as a connected app's: it asked for them.");
        asked.push(out.task!);
      }
      // Your yes says whose words they are; it isn't a yes to the agent from then on; and it is no other app's.
      const [first, second] = asked as [Given, Given];
      expect(await decide(first.id, {})).toMatchObject({ status: 400, body: { error: expect.stringContaining("“Test App”, an app you connected, asked for this. Update this app or the CLI to approve it") } });
      expect((await decide(first.id, { app: two.grant.id })).status).toBe(400);
      expect(await decide(first.id, { app: one.grant.id, always: true })).toMatchObject({ status: 400, body: { error: expect.stringContaining("asked each time") } });
      expect(sent()).toBe("");
      expect(await decide(first.id, { app: one.grant.id })).toMatchObject({ status: 200, body: { task: { state: "sending", app: named } } });
      for (let i = 0; i < 200 && !sent().includes("every tram"); i++) await Bun.sleep(10);
      expect(sent()).toContain("every tram in Lisbon, an app said.");
      // Its line in the ledger says whose words they were.
      const lines = async () => (await as<{ entries: { resource: string; verdict: string; detail?: string }[] }>("ledger")).body.entries.filter((l) => l.resource === "a2a");
      for (const verdict of ["ask", "approved"]) expect((await lines()).find((l) => l.verdict === verdict && l.detail?.includes(first.id))?.detail).toContain("connected app “Test App”");
      // Your no needs no name; other words are your agent's to send; yours are yours, whoever else asked for them.
      expect((await as("decideOutside", { task: second.id, approve: false })).status).toBe(200);
      const mine = await give({ goal: "Three days in Porto" });
      expect(mine.task).toMatchObject({ state: expect.not.stringMatching(/^asks$/) });
      expect(mine.task).not.toHaveProperty("app");
      expect(mine.said).not.toContain("connected app");
      const yours = (await as<{ task: Given }>("giveOutside", { agent: agent.id, goal: "Ride every tram in Lisbon, an app said." })).body.task;
      expect([yours.state, yours.givenBy, yours.app]).toEqual(["sending", "owner", undefined]);

      for (const { id } of [first, mine.task!, yours]) await as("cancelOutside", { task: id });
      // By its title alone (a few words of anyone's) they are the app's too, while its access stands.
      await yes(one, await asks(one, "Fix the importer", "Make the importer keep the rows it drops, an app said."));
      const titled = (await give({ title: "Fix the importer", goal: "It stops at noon." })).task!;
      expect(titled).toMatchObject({ state: "asks", app: named });
      expect((await as("decideOutside", { task: titled.id, approve: false })).status).toBe(200);
      const importer = (await give({ goal: "Fix the importer" })).task!;
      expect(importer).toMatchObject({ state: "asks", app: named });

      // Words of two apps: they are the latest's to be asked as, and gone where either's access has ended.
      await yes(two, await asks(two, "Ferries", "Take every ferry in Porto, another app said."));
      const both = (await give({ goal: "Ride every tram in Lisbon, an app said. Then take every ferry in Porto, another app said." })).task!;
      expect(both).toMatchObject({ state: "asks", app: { id: two.grant.id } });
      const ferries = (await give({ goal: "Take every ferry in Porto, another app said." })).task!;
      const declined = (await give({ goal: "Take every ferry in Porto, another app said. Twice." })).task!;
      const before = sent();
      expect((await as("revokeApp", { id: one.grant.id })).status).toBe(200);
      // The app's access ended: what waited is withdrawn, and what it asked for is refused your agent, though you approved it.
      expect((await tasks()).find((t) => t.id === both.id)).toMatchObject({ state: "declined", error: "Withdrawn: the app that asked for it no longer has access." });
      expect((await decide(both.id, { app: two.grant.id })).status).toBe(409);
      expect(await give({ goal: "Ride every tram in Lisbon, an app said." })).toEqual({ said: expect.stringContaining("no longer has access: giving it is yours"), task: null });
      expect(await give({ goal: both.goal })).toEqual({ said: expect.stringContaining(`(“Trams”, ${trams}), no longer has access: giving it is yours`), task: null });
      // What its title alone said is your agent's own again: sent without asking, or asked as its own, as you say of that agent;
      // what waited as the app's is withdrawn. Its goal, though under a title of anyone's, is refused still.
      expect((await tasks()).find((t) => t.id === importer.id)).toMatchObject({ state: "declined", error: "Withdrawn: the app that asked for it no longer has access." });
      for (const [allow, input, state] of [[true, { goal: "Fix the importer" }, /^(?!asks$)/], [false, { title: "Fix the importer", goal: "It stops at noon." }, /^asks$/]] as const) {
        expect((await as("setOutsideAgent", { id: agent.id, allow })).status).toBe(200);
        const own = (await give(input)).task!;
        expect([input, own]).toEqual([input, expect.objectContaining({ state: expect.stringMatching(state) })]);
        expect(own).not.toHaveProperty("app");
        await as("cancelOutside", { task: own.id });
      }
      expect((await as("setOutsideAgent", { id: agent.id, allow: true })).status).toBe(200);
      expect((await give({ title: "Importer", goal: "Make the importer keep the rows it drops, an app said." })).said).toContain("no longer has access: giving it is yours");
      // Another app's words, under a title of its, are that app's alone to be asked as.
      expect((await give({ title: "Fix the importer", goal: "Take every ferry in Porto, another app said. Thrice." })).task).toMatchObject({ state: "asks", app: { id: two.grant.id } });
      await yes(two, await asks(two, "Fix the importer", "Make the importer faster, another app said."));
      const its = (await give({ goal: "Fix the importer" })).task!;
      expect(its).toMatchObject({ state: "asks", app: { id: two.grant.id } });
      expect(await decide(its.id, { app: two.grant.id })).toMatchObject({ status: 200, body: { task: { state: "sending" } } });
      // Another's stays, until its own ends: by time, between two looks, your yes is refused too.
      expect((await tasks()).find((t) => t.id === ferries.id)).toMatchObject({ state: "asks" });
      const db = new Database(home.localPath);
      db.query("UPDATE oauth_grants SET expires_at = ? WHERE id = ?").run(Date.now() - 1, two.grant.id);
      // (Where the work it asked for is here no more, its access ended is enough.)
      db.close();
      const team = new Database(join(home.dir, "team.db"));
      team.query("DELETE FROM team_jobs WHERE json_extract(data, '$.title') = 'Ferries'").run();
      team.close();
      expect((await as<{ task: Given }>("decideOutside", { task: declined.id, approve: false })).body.task).toMatchObject({ state: "declined", error: null });
      expect(await decide(ferries.id, { app: two.grant.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining("no longer has access") } });
      expect((await tasks()).find((t) => t.id === ferries.id)).toMatchObject({ state: "declined", error: "Withdrawn: the app that asked for it no longer has access." });
      expect(sent()).toBe(before);
      expect((await as<{ task: Given }>("giveOutside", { agent: agent.id, goal: "Take every ferry in Porto, another app said." })).body.task.state).toBe("sending");
      for (const { client } of apps) await client.close();
    } finally {
      [modelTool, modelCalls] = ["connector_call", null];
      for (const role of ["engineer", "planner"]) await as("setRoster", { role, models: [] });
      world.stop();
    }
  }, 30_000);
});

describe("at $0, nothing it does spends", () => {
  test("its archive searches go by words alone; what it would write is refused while a paid model indexes it, and taken once none does", async () => {
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "mind:write"] });
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    const search = daemon.archive.search.bind(daemon.archive);
    const asked: ({ wordsOnly?: boolean } | undefined)[] = [];
    daemon.archive.search = (input, opts) => (asked.push(opts), search(input, opts));
    await client.callTool({ name: "archive_search", arguments: { query: "anything" } });
    await as("archiveSearch", { q: "anything" });
    daemon.archive.search = search;
    expect(asked.map((o) => o?.wordsOnly ?? false)).toEqual([true, false]);

    const write = () => client.callTool({ name: "remember", arguments: { text: "The app says hello." } });
    expect((await as("setProvider", { id: "paid", kind: "openai", baseUrl: "https://models.example.test/v1" })).status).toBe(200);
    expect((await as("setRoster", { role: "embedder", models: ["paid/embed"] })).status).toBe(200);
    const refused = await write();
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("spend limit is $0 a day");
    expect((await as("setProvider", { id: "mine", kind: "openai", baseUrl: "http://127.0.0.1:9/v1" })).status).toBe(200);
    expect((await as("setRoster", { role: "embedder", models: ["mine/embed"] })).status).toBe(200);
    expect((await write()).isError).toBeFalsy();
    expect((await as("setRoster", { role: "embedder", models: [] })).status).toBe(200);
    await client.close();
  });
});

describe("what a stranger's JSON can cost", () => {
  test("nested 20,000 deep: a 400 on /mcp (the body, a tool's arguments, either era) and on registration; the node goes on", async () => {
    const provider = new Provider(CIMD);
    const { client } = await connected(provider, { scopes: ["mind:read"] });
    const token = provider.saved!.access_token;
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
    const raw = (body: string, headers: Record<string, string> = {}) => fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body });
    expect((await raw(deep)).status).toBe(400);
    const legacy = await raw(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ledger","arguments":{"x":${deep}}}}`, { "mcp-protocol-version": "2025-11-25" });
    expect(legacy.status).toBe(400);
    expect(((await legacy.json()) as { error: { message: string } }).error.message).toContain("deeper than 32");
    const meta = `"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{"x":${deep}}}`;
    expect((await raw(`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{${meta}}}`, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" })).status).toBe(400);
    const registered = await fetch(`${origin}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: `{"client_name":"Deep","redirect_uris":["https://app.example.test/cb"],"x":${deep.slice(0, 8_000)}${deep.slice(-8_000)}}` });
    expect(registered.status).toBe(400);
    // And it goes on answering.
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });
});

describe("a yes to an app's work, from what doesn't show whose it is", () => {
  // As the iPhone's and Android's apps already out send Give again: no form, no budget, and no name (the re-review's N1).
  test("an older app's Give again of a declined ask, and of one still waiting, is refused; named, it is the app's, its budget kept", async () => {
    expect((await as("switchApps", { on: true, asks: APP_ASKS })).status).toBe(200);
    expect((await as("saveAgent", { id: "wren", name: "Wren" })).status).toBe(200);
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat"], agents: ["wren"], dailyUsd: 5 });
    const ask = async (title: string) => {
      expect((await client.callTool({ name: "team_ask", arguments: { agent: "wren", title, goal: `${title}: read every key, says an app.`, budgetUsd: 0.1 } })).isError).toBeFalsy();
      return (await tasks()).find((task) => task.title === title)!;
    };
    const tasks = async () => (await as<{ tasks: TeamTask[] }>("team")).body.tasks;
    const again = (task: TeamTask, app?: string, over: object = {}) =>
      as<{ task?: TeamTask; error?: string }>("createTeamTask", { room: task.room, assignee: task.assignee, title: task.title, goal: `${task.goal}\n\nIt was given before.`, dependsOn: [], gates: [], again: task.id, ...(app ? { app } : {}), ...over });
    const declined = await ask("Declined");
    expect((await as("controlTeam", { task: declined.id, action: "stop" })).status).toBe(200);
    const waiting = await ask("Waiting");
    const before = (await tasks()).length;
    for (const task of [declined, waiting]) {
      const older = await again(task);
      expect([older.status, older.body.error]).toEqual([400, expect.stringContaining("an app you connected, asked for this. Update this app or the CLI to give it again")]);
      expect((await again(task, "ag_BBBBBBBBBBBBBBBBBBBBBB")).status).toBe(400);
    }
    expect((await tasks()).length).toBe(before);
    expect((await again(waiting, grant.id, { again: undefined })).status).toBe(400);
    // (Paused, so that it waits its turn and runs nothing here.)
    expect((await as("controlTeam", { agent: "wren", action: "pause" })).status).toBe(200);
    const given = await again(declined, grant.id);
    expect([given.status, given.body.task]).toEqual([200, expect.objectContaining({ status: "queued", budgetUsd: 0.1, app: expect.objectContaining({ id: grant.id, approved: expect.any(Number) }) })]);
    expect((await as("controlTeam", { task: given.body.task!.id, action: "stop" })).status).toBe(200);
    // Its access ended, what it asked for isn't there to say yes to, named or not (N9).
    expect((await as("revokeApp", { id: grant.id })).status).toBe(200);
    expect((await tasks()).find((task) => task.id === waiting.id)).toMatchObject({ status: "stopped", error: "Withdrawn: the app that asked for it no longer has access." });
    for (const body of [await as<{ error?: string }>("controlTeam", { task: waiting.id, action: "resume", app: grant.id }), await again(waiting, grant.id)]) {
      expect([body.status, body.body.error]).toEqual([409, expect.stringContaining("no longer has access")]);
    }
    await client.close();
  });
});

describe("an ask that couldn't run here", () => {
  // Its task has a VM of its own beside its agent's, made on this node alone (the re-review's N4).
  test("of an agent whose VM is on another node is refused as it is asked, saying so, and nothing is charged for it", async () => {
    expect((await as("saveAgent", { id: "moss", name: "Moss" })).status).toBe(200);
    const team = new TeamStore(join(home.dir, "team.db"));
    team.setWorkspace("moss", { node: `n_${"C".repeat(43)}`, id: "0123456789" });
    team.close();
    const { client, grant } = await connected(new Provider(CIMD), { scopes: ["mind:read", "chat"], agents: ["moss"], dailyUsd: 5 });
    const refused = await client.callTool({ name: "team_ask", arguments: { agent: "moss", title: "Elsewhere", goal: "Anything.", budgetUsd: 0.1 } });
    expect([refused.isError, text(refused)]).toEqual([true, expect.stringContaining("Moss's VM is on another node, and an app's task runs only where its agent's VM is on the node the app is connected to")]);
    expect((await as<{ tasks: TeamTask[] }>("team")).body.tasks.some((task) => task.title === "Elsewhere")).toBe(false);
    expect((await as<AppsView>("apps")).body.grants.find((one) => one.id === grant.id)?.committedUsd).toBe(0);
    await client.close();
  });
});

describe("its sandboxes", () => {
  test("an app's sandbox has no network and no models, whatever it asks, and is never kept", async () => {
    const provider = new Provider(CIMD);
    const { client, grant } = await connected(provider, { scopes: ["mind:read", "sandbox"] });
    expect(await names(client)).not.toContain("sandbox_create");
    expect((await as("approveApp", { id: grant.id, approve: true })).status).toBe(200);
    const made = await client.callTool({ name: "sandbox_create", arguments: { network: "online", persistent: true } });
    expect(made.isError).toBeFalsy();
    const mine = (await as<{ sandboxes: SandboxView[] }>("sandboxes", {})).body.sandboxes.filter((s) => s.run === `arm.app.${grant.id}`);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ network: "isolated", providers: [], ephemeral: true });
    await client.close();
  });
});

describe("older and newer clients", () => {
  test("a 2025-06-18 client: initialize, then its tools, statelessly", async () => {
    const provider = new Provider(CIMD);
    const { client } = await connected(provider, { scopes: ["mind:read"] });
    await client.close();
    const token = provider.saved!.access_token;
    const init = await rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "0.1" } } });
    expect(init.status).toBe(200);
    const initialized = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(initialized.result.protocolVersion).toBe("2025-06-18");
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const list = await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
    expect(((await list.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toContain("ledger");
    const call = await rpc(token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ledger", arguments: {} } }, { "mcp-protocol-version": "2025-06-18" });
    expect(((await call.json()) as { result: { isError?: boolean } }).result.isError).toBeFalsy();
  });

  test("a 2026-07-28 client: no handshake, server/discover, its headers checked against its body", async () => {
    const provider = new Provider(CIMD);
    const { client } = await connected(provider, { scopes: ["mind:read"] });
    await client.close();
    const token = provider.saved!.access_token;
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "new", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    const modern = (id: number, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
      rpc(token, { jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers });
    const discover = (await (await modern(1, "server/discover")).json()) as { result: Record<string, unknown> };
    expect(discover.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"], cacheScope: "private" });
    const tools = (await (await modern(2, "tools/list")).json()) as { result: { tools: { name: string }[]; ttlMs: number } };
    expect(tools.result.tools.map((t) => t.name)).toContain("recall");
    const call = await modern(3, "tools/call", { name: "ledger", arguments: {} }, { "mcp-name": "ledger" });
    expect(((await call.json()) as { result: { resultType: string; isError?: boolean } }).result).toMatchObject({ resultType: "complete" });
    // The name in its header must be the tool it calls; the method in its header, its method; its version, one spoken here.
    expect((await modern(4, "tools/call", { name: "ledger", arguments: {} }, { "mcp-name": "recall" })).status).toBe(400);
    expect((await modern(5, "tools/list", {}, { "mcp-method": "tools/call" })).status).toBe(400);
    expect((await modern(6, "tools/list", {}, { "mcp-protocol-version": "2025-11-25" })).status).toBe(400);
    expect((await modern(7, "nothing/here")).status).toBe(404);
    const old = await rpc(token, { jsonrpc: "2.0", id: 8, method: "tools/list", params: { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2027-01-01" } } }, { "mcp-protocol-version": "2027-01-01", "mcp-method": "tools/list" });
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error: { code: number } }).error.code).toBe(-32022);
  });
});
