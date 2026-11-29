import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { newNodeIdentity } from "@invincible/core";
import { CATALOG, GatewayTokens } from "@invincible/models";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { accountGitScope, gitScope, handleGitGateway, UPLOAD_PACK_BODY_MAX } from "../src/git-gateway.ts";

/*
 * The git read gateway: a sandbox clones one repository, private ones included,
 * without ever holding the key. Fetch only, one repository per token, the key added
 * by the node on the way to github.com and nowhere else.
 */

const KEY = "github_pat_FAKEFAKEFAKEFAKE0000_fakefakefakefakefakefakefakefakefakefakefakefake";

function setup() {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const vault = new Vault(store, identity);
  const manifest = { ...structuredClone(CATALOG.github!.manifest), id: "github-amiriteorg", auth: { secret: "github-amiriteorg", scheme: "bearer" as const } };
  store.emit(identity, "connector.set", { id: "github-amiriteorg", manifest });
  vault.set("github-amiriteorg", KEY, { provider: "github-amiriteorg", origin: "https://api.github.com" });
  const tokens = new GatewayTokens(new Database(":memory:"));
  const { token } = tokens.mint({ label: "git:q-test", providers: [gitScope("github-amiriteorg", "amiriteorg", "invincible")], ttlMinutes: 60, maxRequests: 10 });
  const seen: { url: string; method: string; auth: string | null; body: string }[] = [];
  const ledger: LedgerEntryInput[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input as string, init);
    seen.push({ url: req.url, method: req.method, auth: req.headers.get("authorization"), body: await req.text() });
    if (req.url.includes("/info/refs")) return new Response("001e# service=git-upload-pack\n0000", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
    return new Response("PACK…", { headers: { "content-type": "application/x-git-upload-pack-result" } });
  }) as typeof globalThis.fetch;
  const call = (path: string, init: RequestInit & { token?: string } = {}) =>
    handleGitGateway(new Request(`http://172.31.248.1:7402${path}`, { ...init, headers: { authorization: `Bearer ${init.token ?? token}`, ...(init.headers ?? {}) } }), { store, vault, tokens, ledger: (e) => ledger.push(e), fetch });
  return { call, seen, ledger, tokens };
}

const REFS = "/git/github-amiriteorg/amiriteorg/invincible.git/info/refs?service=git-upload-pack";

describe("the git read gateway", () => {
  test("a clone goes to github.com with the connector's key, and comes back as git sent it", async () => {
    const { call, seen, ledger } = setup();
    const refs = await call(REFS);
    expect(refs.status).toBe(200);
    expect(refs.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
    expect(await refs.text()).toContain("service=git-upload-pack");
    const pack = await call("/git/github-amiriteorg/amiriteorg/invincible.git/git-upload-pack", { method: "POST", body: "0032want abc\n", headers: { "content-type": "application/x-git-upload-pack-request" } });
    expect(await pack.text()).toBe("PACK…");
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET https://github.com/amiriteorg/invincible.git/info/refs?service=git-upload-pack",
      "POST https://github.com/amiriteorg/invincible.git/git-upload-pack",
    ]);
    expect(seen.every((s) => s.auth === `Basic ${Buffer.from(`x-access-token:${KEY}`).toString("base64")}`)).toBe(true);
    expect(seen[1]!.body).toBe("0032want abc\n");
    expect(ledger).toEqual([expect.objectContaining({ class: "read", resource: "connector.github-amiriteorg", target: "git fetch amiriteorg/invincible" })]);
  });

  test("a request to upload-pack carries at most what git sends for one, as through your accounts: at the cap it goes, a byte over is refused", async () => {
    const { call, seen } = setup();
    const at = new Uint8Array(UPLOAD_PACK_BODY_MAX).fill(0x30);
    const over = new Uint8Array(UPLOAD_PACK_BODY_MAX + 1).fill(0x30);
    const chunked = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 65_536) c.enqueue(bytes.subarray(i, i + 65_536)); c.close(); } });
    const post = (body: BodyInit) => call("/git/github-amiriteorg/amiriteorg/invincible.git/git-upload-pack", { method: "POST", body, headers: { "content-type": "application/x-git-upload-pack-request" } });
    expect((await post(at)).status).toBe(200);
    expect((await post(chunked(at))).status).toBe(200);
    expect((await post(over)).status).toBe(413);
    expect((await post(chunked(over))).status).toBe(413);
    // (What's over it never reaches github.com; what's at it reaches it whole.)
    expect(seen.map((s) => s.body.length)).toEqual([UPLOAD_PACK_BODY_MAX, UPLOAD_PACK_BODY_MAX]);
  });

  test("a token that names no scope reads no connector's repository, nor searches: those scopes are named, or not had (F3)", async () => {
    // (The security review of 29 November 2026, F3, the GitHub connector's same gap: a token minted with no list of
    // providers read every repository the connector's key reads, and searched.)
    const { call, seen, tokens } = setup();
    const open = tokens.mint({ label: "run:opencode", ttlMinutes: 60, maxRequests: 1000 }).token;
    expect(tokens.consume(open, gitScope("github-amiriteorg", "amiriteorg", "private"))).toEqual({ ok: false, reason: "token not valid for git:github-amiriteorg:amiriteorg:private" });
    expect(tokens.consume(open, "search")).toEqual({ ok: false, reason: "token not valid for search" });
    expect(tokens.consume(open, "openai")).toEqual({ ok: true });
    expect((await call(REFS, { token: open })).status).toBe(401);
    expect(seen).toEqual([]);
  });

  test("the node asks github.com what it says itself, never what a sandbox appends (F4)", async () => {
    const { call, seen } = setup();
    expect((await call(`${REFS}&service=git-receive-pack`)).status).toBe(400);
    expect((await call("/git/github-amiriteorg/amiriteorg/invincible.git/git-upload-pack?x=1", { method: "POST", body: "0000" })).status).toBe(400);
    expect(seen).toEqual([]);
    expect((await call(REFS)).status).toBe(200);
    expect(seen.map((s) => new URL(s.url).search)).toEqual(["?service=git-upload-pack"]);
  });

  test("pushing is refused, whatever the path says", async () => {
    const { call, seen } = setup();
    expect((await call("/git/github-amiriteorg/amiriteorg/invincible.git/info/refs?service=git-receive-pack")).status).toBe(403);
    expect((await call("/git/github-amiriteorg/amiriteorg/invincible.git/git-receive-pack", { method: "POST", body: "x" })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  test("the token reads one repository through one connector; nothing else", async () => {
    const { call, seen, tokens } = setup();
    expect((await call("/git/github-amiriteorg/amiriteorg/secrets.git/info/refs?service=git-upload-pack")).status).toBe(401);
    expect((await call("/git/github/amiriteorg/invincible.git/info/refs?service=git-upload-pack")).status).toBe(401);
    expect((await call(REFS, { token: "gw_" + "x".repeat(43) })).status).toBe(401);
    const { token: modelToken } = tokens.mint({ label: "sandbox:x", providers: ["orcarouter"], ttlMinutes: 60, maxRequests: 10 });
    expect((await call(REFS, { token: modelToken })).status).toBe(401);
    expect((await call("/git/github-amiriteorg/amiriteorg/invincible.git/objects/info/packs")).status).toBe(404);
    expect((await call("/git/github-amiriteorg/amiriteorg/invincible.git/info/refs")).status).toBe(400);
    expect(seen).toEqual([]);
  });
});

/*
 * Your accounts' repositories through the same gateway (the projects page of 28 November 2026, approved): a VM clones
 * one repository on a forge you hold an account at, GitHub or a Forgejo at any address, without ever holding its
 * token. Fetch only (upload-pack), one repository per token minted, sent to the account's own forge address alone.
 */
describe("the git read gateway, for your accounts' repositories", () => {
  const FORGEJO_TOKEN = "test-forgejo-FAKE-gateway-0123456789";
  const ACCOUNT = `ac_${"F".repeat(22)}`;

  function accountSetup() {
    const identity = newNodeIdentity();
    const store = new LedgerStore(":memory:");
    foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
    const vault = new Vault(store, identity);
    store.emit(identity, "account.set", { id: ACCOUNT, kind: "forgejo", url: "https://forge.example", login: "wckdboy", scopes: ["write:repository"], via: "token" }, { trust: "owner" });
    vault.set(`account:${ACCOUNT}`, FORGEJO_TOKEN, { origin: "https://forge.example" });
    const tokens = new GatewayTokens(new Database(":memory:"));
    const mint = (owner: string, repo: string, account = ACCOUNT) => tokens.mint({ label: "git:q-test", providers: [accountGitScope(account, owner, repo)], ttlMinutes: 60, maxRequests: 10 }).token;
    const token = mint("wckdboy", "invincible");
    const seen: { url: string; method: string; auth: string | null; size?: number }[] = [];
    const ledger: LedgerEntryInput[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input as string, init);
      seen.push({ url: req.url, method: req.method, auth: req.headers.get("authorization"), ...(req.method === "POST" ? { size: (await req.arrayBuffer()).byteLength } : {}) });
      if (req.url.includes("/info/refs")) return new Response("001e# service=git-upload-pack\n0000", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
      return new Response("PACK…", { headers: { "content-type": "application/x-git-upload-pack-result" } });
    }) as typeof globalThis.fetch;
    const accounts = { account: (id: string) => store.accounts().find((a) => a.id === id) ?? null, token: async (a: { id: string }) => vault.reveal(`account:${a.id}`) };
    const call = (path: string, init: RequestInit & { token?: string } = {}) =>
      handleGitGateway(new Request(`http://172.31.248.1:7402${path}`, { ...init, headers: { authorization: `Bearer ${init.token ?? token}`, ...(init.headers ?? {}) } }), { store, vault, tokens, ledger: (e) => ledger.push(e), fetch, accounts });
    // (A token minted with no list of providers, as `invincible token mint` mints one.)
    const mintOpen = () => tokens.mint({ label: "run:opencode", ttlMinutes: 60, maxRequests: 1000 }).token;
    return { call, seen, ledger, mint, mintOpen, tokens, store, identity };
  }

  const AT = `/git/@${ACCOUNT}/wckdboy/invincible.git`;

  test("a clone goes to the account's forge, its address alone, with its token as the forge takes one, and comes back as git sent it", async () => {
    const { call, seen, ledger } = accountSetup();
    expect((await call(`${AT}/info/refs?service=git-upload-pack`)).status).toBe(200);
    expect(await (await call(`${AT}/git-upload-pack`, { method: "POST", body: "0032want abc\n", headers: { "content-type": "application/x-git-upload-pack-request" } })).text()).toBe("PACK…");
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(["GET https://forge.example/wckdboy/invincible.git/info/refs?service=git-upload-pack", "POST https://forge.example/wckdboy/invincible.git/git-upload-pack"]);
    expect(seen.every((s) => s.auth === `Basic ${Buffer.from(`wckdboy:${FORGEJO_TOKEN}`).toString("base64")}`)).toBe(true);
    expect(ledger).toEqual([expect.objectContaining({ class: "read", resource: `account.${ACCOUNT}`, target: "git fetch wckdboy/invincible" })]);
  });

  test("a VM can't reach receive-pack, another repository, or another host through it", async () => {
    const { call, seen, mint } = accountSetup();
    // Pushing, either way git asks.
    expect((await call(`${AT}/info/refs?service=git-receive-pack`)).status).toBe(403);
    expect((await call(`${AT}/git-receive-pack`, { method: "POST", body: "x" })).status).toBe(403);
    // Another repository of the account's, or another account's: not what the token was minted for.
    expect((await call(`/git/@${ACCOUNT}/wckdboy/secrets.git/info/refs?service=git-upload-pack`)).status).toBe(401);
    expect((await call(`/git/@ac_${"O".repeat(22)}/wckdboy/invincible.git/info/refs?service=git-upload-pack`)).status).toBe(401);
    // A path that climbs, or names no repository, is no path; the account's id as a connector's is none either.
    expect((await call(`/git/@${ACCOUNT}/../invincible.git/info/refs?service=git-upload-pack`)).status).toBe(404);
    expect((await call(`/git/${ACCOUNT}/wckdboy/invincible.git/info/refs?service=git-upload-pack`)).status).toBe(404);
    expect(seen).toEqual([]);
    // Another host: whatever a path's owner says, even with a token minted for it, the clone goes to the account's forge.
    const evil = mint("evil.example", "x");
    expect((await call(`/git/@${ACCOUNT}/evil.example/x.git/info/refs?service=git-upload-pack`, { token: evil })).status).toBe(200);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(["forge.example"]);
  });

  test("a request to upload-pack carries at most what git sends for one: at the cap it goes, a byte over is refused, whole or in chunks", async () => {
    // (The lead's call of 29 November 2026. Measured with git 2.55 against its own http-backend: a clone wanting 20,000
    // refs sends 1,000,174 bytes; a fetch whose 100,000 commits share nothing with the remote, 1,090,465 at most.)
    const { call, seen } = accountSetup();
    const at = new Uint8Array(UPLOAD_PACK_BODY_MAX).fill(0x30);
    const over = new Uint8Array(UPLOAD_PACK_BODY_MAX + 1).fill(0x30);
    const chunked = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 65_536) c.enqueue(bytes.subarray(i, i + 65_536)); c.close(); } });
    const post = (body: BodyInit) => call(`${AT}/git-upload-pack`, { method: "POST", body, headers: { "content-type": "application/x-git-upload-pack-request" } });
    expect((await post(at)).status).toBe(200);
    expect((await post(chunked(at))).status).toBe(200);
    const refused = await post(over);
    expect(refused.status).toBe(413);
    expect(await refused.text()).toContain("at most 4 MB");
    expect((await post(chunked(over))).status).toBe(413);
    // (What's over it never reaches the forge; what's at it reaches it whole.)
    expect(seen.map((s) => s.size)).toEqual([UPLOAD_PACK_BODY_MAX, UPLOAD_PACK_BODY_MAX]);
  });

  test("a token that names no scope reads none of your accounts' repositories: their scopes are named, or not had (F3)", async () => {
    // (The security review of 29 November 2026, F3: a token minted with no list of providers, as `invincible run -- <cmd>`
    // and `invincible token mint` mint one, read every repository of every account.)
    const { call, seen, mintOpen, tokens } = accountSetup();
    const open = mintOpen();
    expect(tokens.consume(open, `git:@${ACCOUNT}:wckdboy:invincible`)).toEqual({ ok: false, reason: `token not valid for git:@${ACCOUNT}:wckdboy:invincible` });
    // (A model provider it still reaches: what it was minted for.)
    expect(tokens.consume(open, "openai")).toEqual({ ok: true });
    // Through the gateway: refused before anything reaches the forge.
    expect((await call(`${AT}/info/refs?service=git-upload-pack`, { token: open })).status).toBe(401);
    expect(seen).toEqual([]);
  });

  test("the node asks the forge what it says itself, never what a VM appends: another parameter is refused, nothing asked (F4)", async () => {
    // (The security review of 29 November 2026, F4: the VM's query string went on to the forge with your token.)
    const { call, seen } = accountSetup();
    expect((await call(`${AT}/info/refs?service=git-upload-pack&service=git-receive-pack`)).status).toBe(400);
    expect((await call(`${AT}/info/refs?service=git-upload-pack&anything=goes`)).status).toBe(400);
    expect((await call(`${AT}/git-upload-pack?anything=goes&x=../../`, { method: "POST", body: "0000" })).status).toBe(400);
    expect(seen).toEqual([]);
    // (As git asks: the advertisement with its one service, the POST with nothing.)
    expect((await call(`${AT}/info/refs?service=git-upload-pack`)).status).toBe(200);
    expect((await call(`${AT}/git-upload-pack`, { method: "POST", body: "0000" })).status).toBe(200);
    expect(seen.map((s) => new URL(s.url).search)).toEqual(["?service=git-upload-pack", ""]);
  });

  test("an account taken away has no repositories here", async () => {
    const { call, seen, store, identity } = accountSetup();
    store.emit(identity, "account.removed", { id: ACCOUNT }, { trust: "owner" });
    expect((await call(`${AT}/info/refs?service=git-upload-pack`)).status).toBe(404);
    expect(seen).toEqual([]);
  });
});
