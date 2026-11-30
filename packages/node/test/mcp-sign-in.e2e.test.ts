import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ConnectorView, NoticeView, RouteName } from "@invincible/core";
import { routes } from "@invincible/core";
import { installedConnector, issuerCallback } from "@invincible/models";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { z } from "zod";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * Signing in to a hosted MCP server as you (MCP's authorization spec), over real HTTP: a stand-in that, as Linear's or
 * Notion's does, answers only with a token its own authorization server gave, names that server in its protected
 * resource metadata, and lets a client register itself. The primary installs it, you sign in (a browser's visit and its
 * return to the node's /oauth/callback, played here), its tools are listed by themselves, a tool runs on a token renewed
 * where it was pinned, and the sign-in is never shown or sent anywhere else.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "mcp-sign-in-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const root = mkdtempSync(join(tmpdir(), "invincible-mcp-sign-in-"));
const home = new Home(join(root, "node"));
const port = freePort();
const callback = `http://127.0.0.1:${port}/oauth/callback`;
/** Where what its authorization server registered comes back to: an address of that issuer's own. */
const mine = () => issuerCallback(callback, `http://127.0.0.1:${upstream.port}`);
/** The node's public origin, as you set it (invincible connect origin): where its own client metadata document is. */
const PUBLIC = "https://ultra.example.test";
/** How the stand-in's authorization server behaves: whether it reads clients' own documents, and the iss its returns name. */
const as = { documents: false, iss: null as string | null, saysIss: false };
let daemon: Daemon;
let upstream: ReturnType<typeof Bun.serve>;
let url: string;
/** What the stand-in was asked: the client that registered, the sign-in your browser was sent to, each token asked for, each MCP request's Authorization. */
const seen: { registered: Record<string, unknown> | null; authorize: URLSearchParams | null; token: URLSearchParams[]; mcp: string[] } = { registered: null, authorize: null, token: [], mcp: [] };

function issues(): McpServer {
  const server = new McpServer({ name: "issues", version: "2.0.0" });
  server.registerTool("list_issues", { description: "List your open issues.", inputSchema: { team: z.string().optional() }, annotations: { readOnlyHint: true } }, async () => ({ content: [{ type: "text", text: "3 open issues" }] }));
  server.registerTool("close_issue", { description: "Close an issue.", inputSchema: { id: z.number() } }, async () => ({ content: [{ type: "text", text: "closed" }] }));
  return server;
}

async function admin<T = any>(name: RouteName, input?: unknown): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  return { status: response.status, body: (await response.json()) as T };
}
const card = async () => (await admin<{ connectors: ConnectorView[] }>("connectors")).body.connectors.find((c) => c.id === "issues")!;

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const at = new URL(req.url);
      const origin = at.origin;
      switch (at.pathname) {
        case "/.well-known/oauth-protected-resource/mcp":
        case "/.well-known/oauth-protected-resource":
          return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["read"] });
        case "/.well-known/oauth-authorization-server":
          return Response.json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], ...(as.documents ? { client_id_metadata_document_supported: true } : {}), ...(as.saysIss ? { authorization_response_iss_parameter_supported: true } : {}) });
        case "/register": {
          seen.registered = (await req.json()) as Record<string, unknown>;
          return Response.json({ ...seen.registered, client_id: "client-123", client_id_issued_at: 1 }, { status: 201 });
        }
        case "/authorize": {
          // What your browser meets once you've allowed it: back where it was sent from, with a code and the state.
          seen.authorize = at.searchParams;
          const back = new URL(at.searchParams.get("redirect_uri")!);
          back.searchParams.set("code", "code-abc");
          back.searchParams.set("state", at.searchParams.get("state")!);
          if (as.iss) back.searchParams.set("iss", as.iss === "self" ? origin : as.iss);
          return new Response(null, { status: 302, headers: { location: back.toString() } });
        }
        case "/token": {
          const form = new URLSearchParams(await req.text());
          seen.token.push(form);
          if (form.get("grant_type") === "authorization_code") {
            // PKCE: the verifier must be the one whose challenge your browser carried.
            const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
            if (form.get("code") !== "code-abc" || challenge !== seen.authorize?.get("code_challenge")) return Response.json({ error: "invalid_grant" }, { status: 400 });
            // What it allows is what the sign-in asked for (kept beside the form, for the stand-in's /mcp to read).
            const scope = seen.authorize?.get("scope") ?? "";
            form.set("scope_granted", scope);
            return Response.json({ access_token: "access-1", refresh_token: "refresh-1", token_type: "Bearer", expires_in: 3600, scope });
          }
          if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "refresh-1") return Response.json({ access_token: "access-2", refresh_token: "refresh-2", token_type: "Bearer", expires_in: 3600 });
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        case "/mcp": {
          const auth = req.headers.get("authorization") ?? "";
          seen.mcp.push(auth);
          if (!/^Bearer access-\d$/.test(auth)) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } });
          // Closing an issue needs write, which a token asked for read alone doesn't carry (MCP's step-up).
          const call = (await req.clone().json().catch(() => null)) as { method?: string; params?: { name?: string } } | null;
          const granted = seen.token.findLast((form) => form.get("grant_type") === "authorization_code")?.get("scope_granted") ?? "";
          if (call?.method === "tools/call" && call.params?.name === "close_issue" && !granted.includes("write")) {
            return new Response(null, { status: 403, headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="read write", resource_metadata="${origin}/.well-known/oauth-protected-resource"` } });
          }
          const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          await issues().connect(transport);
          return transport.handleRequest(req);
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  url = `http://127.0.0.1:${upstream.port}/mcp`;
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  store.close();
  home.writeConfig({ v: 1, name: "ultra", fleet, port, keystore, advertise: "127.0.0.1", publicOrigin: PUBLIC });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {} });
});

afterAll(async () => {
  await daemon?.stop();
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

test("a server you sign in to: installed without tools, nothing asked for in the vault, no app of yours to give", async () => {
  const installed = await admin("setConnector", { id: "issues", mcp: { url, label: "Issues", auth: "oauth" } });
  expect(installed.status).toBe(200);
  expect(installed.body.discovered).toMatchObject({ needsSignIn: true, needsKey: false, tools: 0 });
  expect(await card()).toMatchObject({ kind: "mcp", url, key: "missing", oauth: { provider: "mcp" }, tools: [] });
  expect((await admin<{ requests: unknown[] }>("secretRequests")).body.requests).toEqual([]);
  expect((await admin("setOAuthApp", { connector: "issues", client: "anything" })).status).toBe(400);
});

test("you sign in: Invincible registers itself, your browser allows it with PKCE, comes back, and the tools are listed by themselves", async () => {
  const started = await admin<{ flow: string; url: string }>("oauthStart", { connector: "issues", redirect: callback });
  expect(started.status).toBe(200);
  expect(started.body.flow).toBe("code");
  // Whose sign-in it is, before your browser goes there.
  const host = `127.0.0.1:${upstream.port}`;
  expect(started.body).toMatchObject({ at: host, said: `Issues signs you in at its own address, ${host}.` });
  const sent = new URL(started.body.url);
  expect(`${sent.origin}${sent.pathname}`).toBe(`http://127.0.0.1:${upstream.port}/authorize`);
  expect(Object.fromEntries(sent.searchParams)).toMatchObject({ client_id: "client-123", response_type: "code", redirect_uri: mine(), code_challenge_method: "S256", resource: url, scope: "read" });
  expect(seen.registered).toMatchObject({ client_name: "Invincible", redirect_uris: [mine()], token_endpoint_auth_method: "none" });

  // Your browser: to the sign-in, which sends it back to the node.
  const allowed = await fetch(started.body.url, { redirect: "manual" });
  expect(allowed.status).toBe(302);
  const page = await fetch(allowed.headers.get("location")!);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Signed in to Issues");
  expect(Object.fromEntries(seen.token[0]!)).toMatchObject({ grant_type: "authorization_code", code: "code-abc", redirect_uri: mine(), client_id: "client-123", resource: url });

  // Its tools are listed once you've signed in, and the card says it's ready; nothing of the sign-in is shown.
  const end = Date.now() + 8000;
  while (Date.now() < end && !(await card()).tools.length) await Bun.sleep(25);
  const ready = await card();
  expect(ready).toMatchObject({ key: "ready", tools: expect.arrayContaining([expect.objectContaining({ name: "list_issues" })]) });
  expect(JSON.stringify(ready)).not.toMatch(/refresh-|access-|code-abc/);

  // A call carries an access token, renewed where it was pinned when you signed in, for this server alone.
  const called = await admin<{ result: { ok: boolean; body: string } }>("callConnector", { connector: "issues", tool: "list_issues", args: {} });
  expect(called.body.result).toMatchObject({ ok: true, body: expect.stringContaining("3 open issues") });
  expect(seen.mcp.at(-1)).toMatch(/^Bearer access-\d$/);
  expect(seen.token.filter((form) => form.get("grant_type") === "refresh_token").every((form) => form.get("resource") === url)).toBe(true);
  // A sign-in comes back once: a second return with the same state keeps nothing.
  expect(await (await fetch(allowed.headers.get("location")!)).text()).toContain("expired or was already used");
});

test("signed out: its calls stop, saying why", async () => {
  expect((await admin("oauthSignOut", { connector: "issues" })).status).toBe(200);
  expect((await card()).key).toBe("signed-out");
  const refused = await admin<{ error?: string; result?: { ok: boolean; body: string } }>("callConnector", { connector: "issues", tool: "list_issues", args: {} });
  expect(JSON.stringify(refused.body)).toContain("isn't signed in");
});

/** Your browser on a sign-in the node started: allowed there, and back at the node (at its own address, whatever it's called). */
async function browse(url: string): Promise<string> {
  const allowed = await fetch(url, { redirect: "manual" });
  const back = new URL(allowed.headers.get("location")!);
  return (await fetch(`http://127.0.0.1:${port}${back.pathname}${back.search}`)).text();
}

test("a node with a public origin is known by its own client metadata document there, where the authorization server reads them", async () => {
  const doc = await fetch(`http://127.0.0.1:${port}/oauth/client.json`);
  expect(doc.status).toBe(200);
  expect(await doc.json()).toMatchObject({ client_id: `${PUBLIC}/oauth/client.json`, client_name: "Invincible", redirect_uris: [`${PUBLIC}/oauth/callback/app`], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] });
  as.documents = true;
  as.iss = "self";
  as.saysIss = true;
  seen.registered = null;
  const started = await admin<{ url: string }>("oauthStart", { connector: "issues", redirect: `${PUBLIC}/oauth/callback` });
  expect(new URL(started.body.url).searchParams.get("client_id")).toBe(`${PUBLIC}/oauth/client.json`);
  expect(seen.registered).toBeNull();
  expect(await browse(started.body.url)).toContain("Signed in to Issues");
  expect(seen.token.at(-1)!.get("client_id")).toBe(`${PUBLIC}/oauth/client.json`);
  expect((await card()).oauth).toMatchObject({ provider: "mcp", issuer: `http://127.0.0.1:${upstream.port}`, wants: null });
  // Coming back to another address of the node's, it isn't that document's: registered as before.
  const elsewhere = await admin<{ url: string }>("oauthStart", { connector: "issues", redirect: callback });
  expect(new URL(elsewhere.body.url).searchParams.get("client_id")).toBe("client-123");
});

test("an answer naming another authorization server than the one you were sent to is refused before anything in it is used", async () => {
  as.iss = "https://evil.example.test";
  const tokens = seen.token.length;
  const started = await admin<{ url: string }>("oauthStart", { connector: "issues", redirect: callback });
  const page = await browse(started.body.url);
  expect(page).toContain("Not signed in");
  expect(page).toContain("come from the sign-in server you were sent to");
  expect(seen.token).toHaveLength(tokens);
  // One that says it always names itself and doesn't: the same.
  as.iss = null;
  expect(await browse((await admin<{ url: string }>("oauthStart", { connector: "issues", redirect: callback })).body.url)).toContain("Not signed in");
  as.iss = "self";
});

test("a tool that needs more than you allowed: refused saying so, asked of you in Needs you, and asked for at your next sign-in", async () => {
  const refused = await admin<{ error?: string }>("callConnector", { connector: "issues", tool: "close_issue", args: { id: 7 } });
  expect(refused.status).toBe(424);
  expect(refused.body.error).toMatch(/needs more than you allowed it \(read write\)/);
  const notice = (await admin<{ notices: NoticeView[] }>("notices")).body.notices.find((n) => n.key === "connector-scope:issues");
  expect(notice).toMatchObject({ severity: "warn", source: "connectors", title: "Issues asks for more access" });
  expect(notice!.body).toContain("read write");
  expect((await card()).oauth).toMatchObject({ wants: ["read", "write"] });
  // Tried again (an agent does): refused again, and not one more event for it in the log.
  const events = () => daemon.store.db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'notice.raised'").get() as { n: number };
  const before = events().n;
  for (let i = 0; i < 3; i++) expect((await admin("callConnector", { connector: "issues", tool: "close_issue", args: { id: 7 } })).status).toBe(424);
  expect(events().n).toBe(before);
  // Your next sign-in asks for what you allowed and what it wants; once it's given, the notice goes and the call runs.
  const started = await admin<{ url: string }>("oauthStart", { connector: "issues", redirect: `${PUBLIC}/oauth/callback` });
  expect(new URL(started.body.url).searchParams.get("scope")).toBe("read write");
  expect(await browse(started.body.url)).toContain("Signed in to Issues");
  expect((await card()).oauth).toMatchObject({ wants: null });
  expect((await admin<{ notices: NoticeView[] }>("notices")).body.notices.find((n) => n.key === "connector-scope:issues")).toBeUndefined();
  const end = Date.now() + 8000;
  while (Date.now() < end && !(await card()).tools.some((t) => t.name === "close_issue")) await Bun.sleep(25);
  expect((await admin<{ result: { ok: boolean; body: string } }>("callConnector", { connector: "issues", tool: "close_issue", args: { id: 7 } })).body.result).toMatchObject({ ok: true, body: "closed" });
});

test("the library: hosted MCP servers listed before they're added, and one added by its id alone, signing in as it does", async () => {
  const { connectors } = (await admin<{ connectors: ConnectorView[] }>("connectors")).body;
  expect(connectors.find((c) => c.id === "linear")).toMatchObject({ installed: false, kind: "mcp", url: "https://mcp.linear.app/mcp", oauth: { provider: "mcp" }, key: "missing" });
  expect(connectors.find((c) => c.id === "cloudflare-docs")).toMatchObject({ installed: false, kind: "mcp", oauth: null, key: "none-needed" });
  // Added by its id alone: nothing asked of it over the network until you sign in.
  const added = await admin("setConnector", { id: "linear" });
  expect(added.status).toBe(200);
  expect(added.body.discovered).toMatchObject({ needsSignIn: true, tools: 0 });
  expect(added.body.connector).toMatchObject({ installed: true, kind: "mcp", url: "https://mcp.linear.app/mcp", oauth: { provider: "mcp" }, key: "missing" });
  expect((await admin("setConnector", { id: "nothing-like-it" })).status).toBe(404);
});
