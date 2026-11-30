import { describe, expect, test } from "bun:test";
import { APP_SCHEMES, mayOpen, redirectProblem, redirectsKept, returnProblem } from "@invincible/core";

/*
 * Where an app may return (the lead's ruling of 30 November 2026, after the connected apps' review): https, this
 * computer's own address over http, or one of a short list of apps' own schemes, which is empty (no app's documentation
 * names a scheme of its own for this). No scheme is refused by name: whatever isn't on the list isn't one.
 */

const ONE = ["example-app"];
const NEVER = [
  "cursor:opaque", "cursor:/cb", "cursor:///cb", "cursor://h/../x", "cursor://h/%2e%2e/x", "cursor://h/a//b", "cursor://anysphere.cursor-mcp/oauth/callback",
  "vscode://vendor.ext/cb", "vscode-insiders://vendor.ext/cb", "windsurf://h/cb", "zed://h/cb",
  "facetime:x", "facetime://h/cb", "shell:x", "shell://h/cb", "ssh://h", "ssh://h/cb", "ms-settings:x", "ms-settings://h/cb", "x-apple.systempreferences:x", "x-apple.systempreferences://h/cb",
  "javascript:alert(1)", "javascript://h/%0aalert(1)", "data:text/html,x", "intent://h/x", "intent:x", "file:///x", "vbscript:x", "blob:https://a.example.test/x", "view-source:https://a.example.test/", "about:blank",
  "https://*.example.test/cb", "https://app.example.test/*", "https://app.example.test/cb?x=*", "http://127.0.0.1:5000/*", "example-app://*/cb",
  "http://app.example.test/cb", "http://127.0.0.2:5000/cb", "http://127.1:5000/cb", "http://0x7f.0.0.1:5000/cb", "http://2130706433:5000/cb", "http://localhost.example.test:5000/cb", "http://LOCALHOST:5000/cb", "http://[::ffff:127.0.0.1]:5000/cb",
  "https://user@app.example.test/cb", "https://@app.example.test/cb", "https:app.example.test/cb", "https://user:pw@app.example.test/cb", "https://app.example.test/cb#f", "https://app.example.test/cb#", "http://127.0.0.1:5000/cb#f", "http://a@127.0.0.1:5000/cb", "http://127.0.0.1:0/cb",
  "https:\\\\app.example.test/cb", "https://app.example.test/c b", "https://app.example.test/\u202ecb", "//app.example.test/cb", "/cb", "not an address", "",
];
/** https written so that a page's reader, or a check of the words, sees one place and a browser goes to another (the re-review's N6). */
const DISGUISED = [
  "https:///app.example.test@evil.example.test/cb", "https:////app.example.test:x@evil.example.test/cb", "https:///evil.example.test/cb", "https://///evil.example.test/cb", "https:/evil.example.test/cb",
  "https://app.example.test%2eevil.example.test/cb", "https://app.example.test%2Fcb@evil.example.test/", "https://app.example.test。evil.example.test/cb", "https://аpp.example.test/cb",
  "https://app.example.test/a/../../cb", "https://app.example.test/%2e%2e/cb", "https://app.example.test/./cb", "HTTPS://app.example.test/cb", "https://APP.example.test/cb", "https://app.example.test:443/cb", "https://app.example.test:/cb", "https://app.example.test?x=1", "https://app.example.test./cb/../x",
];

describe("a redirect", () => {
  test("the list of apps' own schemes is empty: a scheme goes on it in a reviewed change, with the app's documentation", () => {
    expect(APP_SCHEMES).toEqual([]);
  });

  test("https and this computer's own addresses are taken; nothing else, however it is written", () => {
    for (const ok of ["https://app.example.test/cb", "https://app.example.test:8443/cb?app=1", "https://app.example.test", "http://127.0.0.1:33418/", "http://localhost:8787/callback", "http://[::1]:5000/cb?x=1"]) {
      expect([ok, redirectProblem(ok), returnProblem(ok)]).toEqual([ok, null, null]);
    }
    for (const no of NEVER) expect([no, redirectProblem(no) === null, returnProblem(no) === null]).toEqual([no, false, false]);
  });

  test("https is taken as a browser writes it and no other way: no credentials however many slashes, no other spelling of its host", () => {
    for (const no of DISGUISED) expect([no, redirectProblem(no) === null, returnProblem(no) === null, mayOpen(no)]).toEqual([no, false, false, false]);
  });

  // The third review's L5: one of a client's written some other way refused its whole registration.
  test("one of a client's that is written another way is left out, and named; one with credentials refuses them all", () => {
    const https = "https://app.example.test/cb";
    for (const no of DISGUISED) {
      const credentials = no.includes("@");
      expect([no, redirectsKept([https, no])]).toEqual([no, credentials ? { kept: [], left: [], problem: redirectProblem(no) } : { kept: [https], left: [no], problem: null }]);
      expect([no, redirectsKept([no])]).toEqual([no, { kept: [], left: credentials ? [] : [no], problem: redirectProblem(no) }]);
    }
    expect(redirectsKept([https, DISGUISED[2]!, "cursor://h/cb", "javascript:alert(1)"])).toEqual({ kept: [], left: [], problem: redirectProblem("javascript:alert(1)") });
    expect(redirectsKept([https, "https://*.example.test/cb"]).kept).toEqual([]);
    expect(redirectsKept([https, "https://APP.example.test/cb#f"]).kept).toEqual([]);
  });

  test("a native app's document may leave its port out (RFC 8252 §7.3); where it returns names one", () => {
    for (const uri of ["http://127.0.0.1/callback", "http://localhost/", "http://[::1]/cb"]) {
      expect([uri, redirectProblem(uri)]).toEqual([uri, null]);
      expect([uri, returnProblem(uri)]).toEqual([uri, "it names no port on this computer: an app returns to the port it listens on"]);
    }
  });

  test("a scheme that isn't on the list is told what to use instead", () => {
    expect(redirectProblem("cursor://anysphere.cursor-mcp/oauth/callback")).toBe("its scheme (cursor:) isn't one this node returns to: an app uses https, or an address on this computer (http://127.0.0.1 with its port)");
  });

  test("a scheme on the list is taken in one form alone: scheme://host/path, as it is written back", () => {
    for (const ok of ["example-app://host/cb", "example-app://vendor.host-name/oauth/callback", "example-app://host/cb?from=mcp"]) expect([ok, redirectProblem(ok, ONE), returnProblem(ok, ONE)]).toEqual([ok, null, null]);
    for (const no of [
      "example-app:opaque", "example-app:/cb", "example-app:///cb", "example-app://host", "example-app://host/", "example-app://host:99/cb", "example-app://u@host/cb", "example-app://u:p@host/cb",
      "example-app://host/../x", "example-app://host/./x", "example-app://host/a/..", "example-app://host/%2e%2e/x", "example-app://host/a//b", "example-app://host/a/", "example-app://host/%41", "example-app://host/cb?x=%41",
      "example-app://*/cb", "example-app://host/*", "example-app://host/cb?x=*", "example-app://host/cb#f", "example-app://host/cb#", "example-app://host/cb?", "example-app:?x=1",
      "EXAMPLE-APP://host/cb", "example-app://HOST/cb", "example-app://../cb", "example-app://.host/cb", "example-app://host./cb", "example-app://-host/cb", "example-app://ho%73t/cb", "example-app://[::1]/cb", "example-app://host/cé", "example-app://host/a;b", "example-app://host/a:b", "example-app://host/a@b",
      "example-apps://host/cb", "example://host/cb",
    ]) expect([no, redirectProblem(no, ONE) === null]).toEqual([no, false]);
  });
});

describe("what a client's redirects come to", () => {
  const https = "https://app.example.test/cb";
  test("an app's own scheme that isn't on the list is left out, and what is usable is kept", () => {
    // (The three Cursor's staff say it registers at once.)
    expect(redirectsKept(["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.example.test/agents/mcp/oauth/callback", "http://localhost:8787/callback"])).toEqual({
      kept: ["https://www.cursor.example.test/agents/mcp/oauth/callback", "http://localhost:8787/callback"],
      left: ["cursor://anysphere.cursor-mcp/oauth/callback"],
      problem: null,
    });
    for (const left of ["facetime:x", "shell:x", "ssh://h", "ms-settings:x", "x-apple.systempreferences:x", "cursor:opaque"]) expect([left, redirectsKept([left, https])]).toEqual([left, { kept: [https], left: [left], problem: null }]);
  });

  test("with nothing usable left, it is refused", () => {
    for (const uri of ["cursor://anysphere.cursor-mcp/oauth/callback", "cursor:opaque", "facetime:x", "shell:x"]) expect([uri, redirectsKept([uri]).kept, redirectsKept([uri]).problem]).toEqual([uri, [], redirectProblem(uri)]);
  });

  test("what no app returns to refuses them all: a scheme that is no app's, or an address badly written", () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "intent://h/x", "file:///x", "vbscript:x", "blob:https://a.example.test/x", "http://app.example.test/cb", "https://*.example.test/cb", "https://app.example.test/cb#f", "https://u:p@app.example.test/cb", "not an address", "/cb"]) {
      expect([bad, redirectsKept([https, bad])]).toEqual([bad, { kept: [], left: [], problem: redirectProblem(bad)! }]);
    }
    // One on the list, in another form than its one, too.
    expect(redirectsKept([https, "example-app:opaque"], ONE)).toEqual({ kept: [], left: [], problem: redirectProblem("example-app:opaque", ONE)! });
    expect(redirectsKept([https, "example-app://host/cb"], ONE)).toEqual({ kept: [https, "example-app://host/cb"], left: [], problem: null });
  });
});

test("what a page may open at the end: https, this computer, a listed scheme; with the code beside it", () => {
  for (const ok of ["https://app.example.test/cb?code=apc_x&iss=https%3A%2F%2Fnode.example.test", "http://127.0.0.1:5000/cb?code=x", "http://localhost:5000/cb?error=access_denied"]) expect([ok, mayOpen(ok)]).toEqual([ok, true]);
  for (const no of ["javascript:alert(1)//?code=x", "data:text/html,x", "cursor://h/cb?code=x", "http://app.example.test/cb?code=x", "facetime:x", "https://u:p@app.example.test/cb?code=x", "https://u@app.example.test/cb?code=x", "", "/relative"]) expect([no, mayOpen(no)]).toEqual([no, false]);
  expect([mayOpen("example-app://host/cb?code=x", ONE), mayOpen("example-app:opaque?code=x", ONE)]).toEqual([true, false]);
});
