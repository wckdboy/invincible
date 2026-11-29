import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { newNodeIdentity } from "@invincible/core";
import { CATALOG, GatewayTokens } from "@invincible/models";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { accountGitScope, gitScope, handleGitGateway } from "../src/git-gateway.ts";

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
    const seen: { url: string; method: string; auth: string | null }[] = [];
    const ledger: LedgerEntryInput[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input as string, init);
      seen.push({ url: req.url, method: req.method, auth: req.headers.get("authorization") });
      if (req.url.includes("/info/refs")) return new Response("001e# service=git-upload-pack\n0000", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } });
      return new Response("PACK…", { headers: { "content-type": "application/x-git-upload-pack-result" } });
    }) as typeof globalThis.fetch;
    const accounts = { account: (id: string) => store.accounts().find((a) => a.id === id) ?? null, token: async (a: { id: string }) => vault.reveal(`account:${a.id}`) };
    const call = (path: string, init: RequestInit & { token?: string } = {}) =>
      handleGitGateway(new Request(`http://172.31.248.1:7402${path}`, { ...init, headers: { authorization: `Bearer ${init.token ?? token}`, ...(init.headers ?? {}) } }), { store, vault, tokens, ledger: (e) => ledger.push(e), fetch, accounts });
    return { call, seen, ledger, mint, store, identity };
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

  test("an account taken away has no repositories here", async () => {
    const { call, seen, store, identity } = accountSetup();
    store.emit(identity, "account.removed", { id: ACCOUNT }, { trust: "owner" });
    expect((await call(`${AT}/info/refs?service=git-upload-pack`)).status).toBe(404);
    expect(seen).toEqual([]);
  });
});
