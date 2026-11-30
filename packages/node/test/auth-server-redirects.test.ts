import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { redirectProblem } from "@invincible/core";
import { AuthServer } from "../src/auth-server.ts";

/*
 * Where the authorization server lets an app return, at each of its four doors (docs/CONNECTED-APPS.md): a registration,
 * a metadata document, an authorization, and where your browser is sent at the end. https, this computer's own address
 * at its port, and no app's own scheme (core's list is empty). Over stand-ins.
 */

const ORIGIN = "https://node.example.test";
const CIMD = "https://app.example.test/oauth/client.json";
const SITE = "https://app.example.test/cb";
const VERIFIER = "v".repeat(48);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

/** Apps' own schemes, none of them on the list, and https written another way: left out where something usable is beside them. */
const LEFT_OUT = [
  "cursor:opaque", "cursor:/cb", "cursor:///cb", "cursor://h/../x", "cursor://h/%2e%2e/x", "cursor://h/a//b", "cursor://h/*", "cursor://*/cb",
  "cursor://anysphere.cursor-mcp/oauth/callback", "vscode://vendor.ext/cb", "vscode-insiders://vendor.ext/cb", "windsurf://h/cb", "zed://h/cb",
  "facetime:x", "shell:x", "ssh://h", "ms-settings:x", "x-apple.systempreferences:x",
  // https, written another way than a browser does.
  "https://APP.example.test/cb", "https://app.example.test:443/cb", "https://app.example.test%2eevil.example.test/cb", "https://app.example.test/a/../cb",
];
/** What no app returns to: they refuse the whole client. */
const REFUSED = ["javascript:alert(1)", "data:text/html,x", "intent://h/x", "https://*.example.test/cb", "https://app.example.test/*", "http://127.0.0.1:5000/*", "http://app.example.test/cb", "https://u:p@app.example.test/cb", "https://app.example.test/cb#f", "https:///app.example.test@evil.example.test/cb", "https:////app.example.test:x@evil.example.test/cb"];

function world(redirects: string[] = [SITE]) {
  const clock = { now: Date.UTC(2026, 10, 30, 12) };
  const doc = { redirect_uris: redirects };
  const auth = new AuthServer({
    db: new Database(":memory:"),
    origin: () => ORIGIN,
    on: () => true,
    resources: [{ path: "/mcp", scopes: ["mind:read"], waiting: [] }],
    consentPath: (id) => `/#/apps/allow/${id}`,
    now: () => clock.now,
    lookup: async () => ["203.0.113.7"],
    fetch: (async () => Response.json({ client_id: CIMD, client_name: "Example", ...doc })) as unknown as typeof fetch,
  });
  const authorize = async (redirect: string, client = CIMD) =>
    (await auth.handle(new Request(`${ORIGIN}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: redirect, code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, scope: "mind:read", state: "s" })}`), "/oauth/authorize", "198.51.100.1"))!;
  const register = async (uris: string[]) => {
    clock.now += 60_000;
    return (await auth.handle(new Request(`${ORIGIN}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Registered", redirect_uris: uris }) }), "/oauth/register", "198.51.100.1"))!;
  };
  const idOf = (r: Response) => r.headers.get("location")!.split("/#/apps/allow/")[1]!;
  const allow = { allow: true, scopes: ["mind:read"], waiting: [], agents: [], dailyUsd: 0, terms: {}, expiresAt: clock.now + 30 * 86_400_000, by: "c_phone" } as const;
  return { auth, clock, doc, authorize, register, idOf, allow: { ...allow, scopes: [...allow.scopes], waiting: [], agents: [] } };
}

describe("a registration", () => {
  test("an app's own scheme is left out of what is registered, and the answer says what was kept", async () => {
    const w = world();
    for (const uri of LEFT_OUT) {
      const answer = await w.register([uri, SITE, "http://localhost:8787/callback"]);
      const body = (await answer.json()) as { redirect_uris: string[]; redirect_uris_left_out?: string[] };
      expect([uri, answer.status, body.redirect_uris, body.redirect_uris_left_out]).toEqual([uri, 201, [SITE, "http://localhost:8787/callback"], [uri]]);
    }
  });

  test("with all of them usable, nothing is said to be left out", async () => {
    expect(await (await world().register([SITE])).json()).not.toHaveProperty("redirect_uris_left_out");
  });

  test("with nothing usable left, or naming what no app returns to, it is refused whole, saying what to use", async () => {
    const w = world();
    for (const uris of [...LEFT_OUT.map((u) => [u]), ...REFUSED.map((u) => [u]), ...REFUSED.map((u) => [SITE, u])]) {
      const answer = await w.register(uris);
      const body = (await answer.json()) as { error: string; error_description: string };
      expect([uris, answer.status, body.error, body.error_description]).toEqual([uris, 400, "invalid_redirect_uri", `that redirect can't be one: ${redirectProblem(uris.at(-1)!)}`]);
    }
    expect(redirectProblem("cursor://h/cb")).toContain("an app uses https, or an address on this computer");
  });
});

describe("a metadata document", () => {
  test("an app's own scheme in it is ignored, and the document still serves; one with nothing usable, or what no app returns to, is refused", async () => {
    for (const uri of LEFT_OUT) {
      const w = world([uri, SITE]);
      const answer = await w.authorize(SITE);
      expect([uri, answer.status]).toEqual([uri, 303]);
      expect(w.auth.request(w.idOf(answer))!.client.redirectUris).toEqual([SITE]);
    }
    for (const uris of [...LEFT_OUT.map((u) => [u]), ...REFUSED.map((u) => [SITE, u])]) {
      const answer = await world(uris).authorize(SITE);
      expect([uris, answer.status, answer.headers.get("location")]).toEqual([uris, 400, null]);
      expect(await answer.text()).toContain("a redirect it names can&#39;t be one");
    }
  });
});

describe("an authorization", () => {
  test("never returns to an app's own scheme, or to what no app returns to, though its client named it", async () => {
    for (const uri of LEFT_OUT) {
      const w = world([uri, SITE]);
      const answer = await w.authorize(uri);
      expect([uri, answer.status, answer.headers.get("location")]).toEqual([uri, 400, null]);
      expect(await answer.text()).toContain(uri.startsWith("https") ? "written as a browser writes it" : "an app uses https, or an address on this computer");
      const registered = (await (await w.register([uri, SITE])).json()) as { client_id: string };
      expect([uri, (await w.authorize(uri, registered.client_id)).status, (await w.authorize(SITE, registered.client_id)).status]).toEqual([uri, 400, 303]);
    }
    for (const uri of REFUSED) expect([uri, (await world().authorize(uri)).status]).toEqual([uri, 400]);
  });

  test("returns to this computer only at a port it names", async () => {
    const w = world(["http://127.0.0.1/callback"]);
    expect((await w.authorize("http://127.0.0.1:51234/callback")).status).toBe(303);
    const answer = await w.authorize("http://127.0.0.1/callback");
    expect([answer.status, answer.headers.get("location")]).toEqual([400, null]);
  });
});

describe("where your browser goes at the end", () => {
  test("allowed or denied, to the one redirect that authorization asked for, and to nothing else its client listed", async () => {
    const other = "https://app.example.test/other";
    const w = world([other, SITE, "http://127.0.0.1/callback"]);
    for (const asked of [SITE, "http://127.0.0.1:51234/callback"]) {
      for (const answer of [w.allow, { allow: false } as const]) {
        const to = new URL(w.auth.consent(w.idOf(await w.authorize(asked)), answer, ORIGIN).redirect);
        expect(`${to.origin}${to.pathname}`).toBe(asked);
      }
    }
  });

  test("an authorization whose redirect can't be one (kept from before) is answered, and opens nothing", async () => {
    for (const uri of ["javascript:alert(1)", "cursor://h/cb", "facetime:x", "data:text/html,x", "https://u:p@app.example.test/cb"]) {
      for (const answer of [{ allow: false } as const, "allow" as const]) {
        const w = world();
        const id = w.idOf(await w.authorize(SITE));
        const waiting = (w.auth as unknown as { pending: Map<string, { redirect: string }> }).pending;
        waiting.get(id)!.redirect = uri;
        expect(() => w.auth.consent(id, answer === "allow" ? w.allow : answer, ORIGIN)).toThrow("where it asked to return can't be opened");
        expect(w.auth.grants()).toEqual([]);
      }
    }
  });
});
