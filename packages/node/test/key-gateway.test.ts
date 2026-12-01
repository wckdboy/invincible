import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { newNodeIdentity } from "@invincible/core";
import { GatewayTokens } from "@invincible/models";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { handleKeyGateway, keyScope, leasedScopes, ungivable } from "../src/key-gateway.ts";

/*
 * Keys an agent uses but never sees (PLAN #17): its script calls the key gateway with its VM's token where the key would
 * go, and the call leaves for the key's pinned address with the vault's key put in. The API is a stand-in that says what
 * reached it; nothing leaves this machine, and every key here is an obvious fake.
 */

const KEY = ["FAKE", "stripe", "test", "key"].join("-");

function world(grants: { secret: string; header?: string; write?: boolean }[]) {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const vault = new Vault(store, identity);
  vault.set("stripe", KEY, { origin: "https://api.stripe.test" });
  vault.set("plain", "FAKE-unpinned-value");
  vault.set("deepseek", "FAKE-model-key", { provider: "deepseek", origin: "https://api.deepseek.com" });
  const tokens = new GatewayTokens(new Database(":memory:"));
  const { token } = tokens.mint({ label: "sandbox:0123456789", providers: ["deepseek", ...grants.map((g) => keyScope({ header: "authorization", write: false, ...g }))], ttlMinutes: 30, maxRequests: 50 });
  const reached: { url: string; method: string; headers: Record<string, string>; body: string; redirect?: RequestRedirect }[] = [];
  let answer = () => Response.json({ object: "list", data: [] }, { headers: { "request-id": "req_1", "set-cookie": "s=1" } });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    reached.push({ url: String(input), method: init?.method ?? "GET", headers, body: init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "", redirect: init?.redirect });
    return answer();
  }) as typeof globalThis.fetch;
  const ledger: LedgerEntryInput[] = [];
  const call = (path: string, init: RequestInit = {}) => handleKeyGateway(new Request(`http://10.0.0.1:7401${path}`, init), { vault, tokens, fetch, ledger: (entry) => void ledger.push(entry) });
  return { token, call, reached, ledger, vault, answer: (make: () => Response) => void (answer = make) };
}

describe("the key gateway", () => {
  test("a read leaves for the key's own address with the key put in, never the VM's token; what of the answer comes back", async () => {
    const w = world([{ secret: "stripe" }]);
    const res = await w.call("/key/stripe/v1/charges?limit=1", { headers: { authorization: `Bearer ${w.token}`, "stripe-version": "2026-10-01", cookie: "owner=1", accept: "application/json" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("request-id")).toBe("req_1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(w.reached).toHaveLength(1);
    const [sent] = w.reached;
    expect(sent!.url).toBe("https://api.stripe.test/v1/charges?limit=1");
    expect(sent!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(sent!.headers["stripe-version"]).toBe("2026-10-01");
    expect(sent!.headers.cookie).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(w.token);
    // (It goes to that address alone: a redirect is never followed.)
    expect(sent!.redirect).toBe("manual");
    // (Which VM's lease made the call: an agent's page counts its uses by it.)
    expect(w.ledger).toEqual([expect.objectContaining({ class: "read", resource: "key.stripe", target: "GET https://api.stripe.test/v1/charges", verdict: "allow", detail: "sandbox:0123456789" })]);
  });

  test("in the API's own header: the token found there, the key put there, as it is", async () => {
    const w = world([{ secret: "stripe", header: "x-api-key" }]);
    expect((await w.call("/key/stripe/v1/items", { headers: { "x-api-key": w.token } })).status).toBe(200);
    expect(w.reached[0]!.headers["x-api-key"]).toBe(KEY);
    expect(w.reached[0]!.headers.authorization).toBeUndefined();
  });

  test("reads alone unless you said writes too: a change waits, and goes once you have", async () => {
    const read = world([{ secret: "stripe" }]);
    const refused = await read.call("/key/stripe/v1/charges", { method: "POST", headers: { authorization: `Bearer ${read.token}`, "content-type": "application/json" }, body: '{"amount":1}' });
    expect(refused.status).toBe(403);
    expect(read.reached).toEqual([]);
    const write = world([{ secret: "stripe", write: true }]);
    expect((await write.call("/key/stripe/v1/charges", { method: "POST", headers: { authorization: `Bearer ${write.token}`, "content-type": "application/json" }, body: '{"amount":1}' })).status).toBe(200);
    expect(write.reached[0]).toMatchObject({ method: "POST", body: '{"amount":1}' });
    expect(write.ledger[0]).toMatchObject({ class: "modify", target: "POST https://api.stripe.test/v1/charges" });
  });

  test("no token, a token without the key, a path that climbs: refused before anything leaves", async () => {
    const w = world([]);
    expect((await w.call("/key/stripe/v1/charges")).status).toBe(401);
    expect((await w.call("/key/stripe/v1/charges", { headers: { authorization: `Bearer ${w.token}` } })).status).toBe(401);
    // (A climb out of the key's path is folded by the URL itself into another name, which it wasn't given.)
    const given = world([{ secret: "stripe" }]);
    for (const path of ["/key/stripe/v1/../../admin", "/key/stripe/%2e%2e/%2e%2e/other"]) expect([400, 401, 404]).toContain((await given.call(path, { headers: { authorization: `Bearer ${given.token}` } })).status);
    expect([...w.reached, ...given.reached]).toEqual([]);
  });

  test("an API that echoes the key back in an error has it scrubbed", async () => {
    const w = world([{ secret: "stripe" }]);
    w.answer(() => new Response(`invalid key ${KEY}`, { status: 401 }));
    const res = await w.call("/key/stripe/v1/charges", { headers: { authorization: `Bearer ${w.token}` } });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(KEY);
    // (In JSON too, as its strings say it: spelled in escapes, and another at a line's beginning.)
    const aws = ["AKIA", "FAKE".repeat(4)].join("");
    const echoed = [...KEY].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    w.answer(() => new Response(`{ "error":"invalid key ${echoed}\\n${aws}" }`, { status: 401 }));
    expect(await (await w.call("/key/stripe/v1/charges", { headers: { authorization: `Bearer ${w.token}` } })).text()).toBe('{ "error":"invalid key [redacted]\\n[redacted AWS access key]" }');
  });

  test("what can be given: a key pinned to an https address that is nobody else's; a model's or a connector's, or one pinned nowhere, never", async () => {
    const w = world([{ secret: "plain" }, { secret: "deepseek" }]);
    expect(ungivable(w.vault, "stripe")).toBeNull();
    expect(ungivable(w.vault, "plain")).toContain("pinned to no address");
    expect(ungivable(w.vault, "deepseek")).toContain("deepseek's key");
    expect(ungivable(w.vault, "missing")).toContain("there is no secret missing in the vault");
    // Given anyway (a grant from before the key changed), the call goes nowhere.
    for (const name of ["plain", "deepseek"]) expect((await w.call(`/key/${name}/v1`, { headers: { authorization: `Bearer ${w.token}` } })).status).toBe(424);
    expect(w.reached).toEqual([]);
  });

  test("Easy Connect's own records (connect:…, an SSO provider's policy and OAuth client secret) are never given to an agent", async () => {
    const w = world([{ secret: "connect:sso:google" }]);
    // Sealed as Easy Connect seals it (ledger's writeSsoVaultRecord): pinned to the provider's https token endpoint.
    w.vault.set("connect:sso:google", JSON.stringify({ policy: { v: 1, provider: "google" }, clientSecret: "FAKE-google-client-secret", v: 1 }), { origin: "https://oauth2.googleapis.com" });
    w.vault.set("connect:sso:github", JSON.stringify({ policy: { v: 1, provider: "github" }, clientSecret: "FAKE-github-client-secret", v: 1 }), { origin: "https://github.com" });
    for (const name of ["connect:sso:google", "connect:sso:github"]) expect(ungivable(w.vault, name)).toContain("Easy Connect");
    // (A grant's name and the gateway's path take no ":" today either: asked for anyway, it goes nowhere and carries nothing.)
    expect((await w.call("/key/connect:sso:google/token", { method: "GET", headers: { authorization: `Bearer ${w.token}` } })).ok).toBe(false);
    expect(w.reached).toEqual([]);
  });

  test("an agent's uses of a key are counted from the ledger, by the VM that made them, over the days asked", () => {
    const identity = newNodeIdentity();
    const store = new LedgerStore(":memory:");
    foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
    const line = (detail: string, resource = "key.stripe") => store.emit(identity, "ledger.recorded", { class: "read", resource, target: "GET https://api.stripe.test/v1/x", verdict: "allow", detail });
    line("sandbox:0123456789");
    line("sandbox:0123456789");
    line("sandbox:aaaaaaaaaa");
    line("sandbox:0123456789", "key.acme");
    expect(store.ledgerCount("key.stripe", 0, "sandbox:0123456789")).toBe(2);
    expect(store.ledgerCount("key.stripe", 0)).toBe(3);
    expect(store.ledgerCount("key.stripe", Date.now() + 60_000, "sandbox:0123456789")).toBe(0);
  });
});

/* What an agent's lease carries besides its models (the owner's decision, 27 November 2026): its repository's read scope
 * and the keys of yours it may use, for its own work; for a task another node handed over, neither. */
test("a lease carries its agent's repository and keys for its own work, and neither for another node's task", () => {
  const member = { repository: "https://github.com/example/app", keys: [{ secret: "stripe", header: "authorization", write: false }] };
  expect(leasedScopes(member, false)).toEqual({ repository: "https://github.com/example/app", keys: ["key:stripe:authorization:read"] });
  expect(leasedScopes(member, true)).toEqual({ keys: [] });
  expect(leasedScopes({}, false)).toEqual({ keys: [] });
  // For a task a connected app asked for: its repository, to work in, and none of your keys (the review of 30 November 2026).
  expect(leasedScopes(member, false, true)).toEqual({ repository: "https://github.com/example/app", keys: [] });
  expect(leasedScopes(member, true, true)).toEqual({ keys: [] });
});

describe("a script's call that changes something, over a connection kept from one before it", () => {
  for (const method of ["PUT", "DELETE", "PATCH", "POST"]) {
    test(`a ${method} goes once: its answer lost, it is said so, never sent again by itself`, async () => {
      const read: string[] = [];
      let connections = 0;
      const api = createServer((socket) => {
        const nth = ++connections;
        socket.on("error", () => {});
        socket.on("data", (data) => {
          const asked = String(data).split(" ")[0]!;
          read.push(`${asked} on ${nth}`);
          if (asked === "GET") return void socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\n{}");
          if (read.filter((r) => !r.startsWith("GET")).length === 1) return void socket.destroy();
          socket.end("HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\n\r\n");
        });
      });
      await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
      const origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
      const identity = newNodeIdentity();
      const store = new LedgerStore(":memory:");
      foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
      const vault = new Vault(store, identity);
      vault.set("stripe", KEY, { origin: "https://api.stripe.test" });
      const toHere = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace("https://api.stripe.test", origin), init)) as typeof fetch;
      const tokens = new GatewayTokens(new Database(":memory:"));
      const { token } = tokens.mint({ label: "sandbox:0123456789", providers: [keyScope({ header: "authorization", secret: "stripe", write: true })], ttlMinutes: 30, maxRequests: 50 });
      const call = (asked: string) => handleKeyGateway(new Request(`http://10.0.0.1:7401/key/stripe/v1/things/7`, { method: asked, headers: { authorization: `Bearer ${token}` }, ...(asked === "GET" || asked === "DELETE" ? {} : { body: "{}" }) }), { vault, tokens, fetch: toHere });
      try {
        for (let i = 0; i < 2; i++) expect((await call("GET")).status).toBe(200);
        await Bun.sleep(20);
        const lost = await call(method);
        expect([lost.status, ((await lost.json()) as { error: { message: string } }).error.message]).toEqual([502, expect.stringContaining("gave no answer, so it may have gone through (look before you send it again)")]);
        expect(read).toEqual(["GET on 1", "GET on 1", `${method} on 2`]);
      } finally {
        api.close();
      }
    });
  }
});
