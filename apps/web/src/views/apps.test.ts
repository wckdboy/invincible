import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppRequestView } from "@invincible/core";
import { consentOf, keepConsent, leave, returnsWords, scopeWords, takeConsent } from "./apps.ts";

/*
 * The consent page's helpers (views/apps.ts): the address the node sends your browser to, the request kept while you sign
 * in (its id alone, for as long as the node keeps it waiting), and the words that say where an app returns and what each
 * scope gives away. The ids here are obviously fake.
 */

const ID = `ar_${"A".repeat(32)}`;
const kept = new Map<string, string>();
const holder = globalThis as { localStorage?: unknown };
const real = holder.localStorage;
beforeEach(() => {
  holder.localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
});
afterEach(() => {
  kept.clear();
  holder.localStorage = real;
});

describe("the consent page's address", () => {
  test("only the node's own form of it opens the page", () => {
    expect(consentOf(`#/apps/allow/${ID}`)).toBe(ID);
    for (const hash of [`#/apps/allow/${ID}x`, `#/apps/allow/ar_short`, `#/apps/allow/${ID}?then=x`, "#/apps", `#/settings/apps/allow/${ID}`]) expect(consentOf(hash)).toBeNull();
  });
});

describe("kept while you sign in", () => {
  test("taken once, and only while the node keeps it waiting", () => {
    keepConsent(ID);
    expect(takeConsent()).toBe(ID);
    expect(takeConsent()).toBeNull();
    keepConsent(ID);
    expect(takeConsent(Date.now() + 10 * 60_000 + 1)).toBeNull();
    kept.set("invincible.app-consent", JSON.stringify({ request: "javascript:alert(1)", at: Date.now() }));
    expect(takeConsent()).toBeNull();
  });
});

describe("where the page goes at the end", () => {
  test("to the app's own return, if it is one this node returns to; nothing else is ever opened", () => {
    const opened: string[] = [];
    let refused = 0;
    const page = { go: (to: string) => void opened.push(to), refuse: () => void refused++ };
    const goes = ["https://app.example.test/cb?code=x", "http://127.0.0.1:5000/cb?error=access_denied", "/#/settings/permissions"];
    for (const to of goes) leave(to, page);
    const never = ["javascript:alert(1)", "data:text/html,x", "cursor://h/cb?code=x", "facetime:x", "//app.example.test", "/\\app.example.test", "http://app.example.test/cb"];
    for (const to of never) leave(to, page);
    expect({ opened, refused }).toEqual({ opened: goes, refused: never.length });
  });
});

describe("its words", () => {
  const client = (over: Partial<AppRequestView["client"]>): AppRequestView["client"] => ({ id: "https://app.example.test/c.json", kind: "metadata", name: "Example", idHost: "app.example.test", redirect: "https://app.example.test/cb", returnsTo: "app.example.test", returns: "web", ...over });
  test("a site's return is said plainly; this computer's and an app's own are said loudly", () => {
    expect(returnsWords(client({}))).toEqual({ line: "app.example.test", warn: null });
    expect(returnsWords(client({ returns: "this-computer", returnsTo: "127.0.0.1:47011" })).warn).toContain("on this computer (127.0.0.1:47011), not a website");
    expect(returnsWords(client({ returns: "app", returnsTo: "cursor://anysphere.cursor-mcp" })).warn).toContain("an app on your device (cursor://anysphere.cursor-mcp)");
  });
  test("reading says what goes to the app's company, and names it", () => {
    expect(scopeWords("mind:read", "Example")).toContain("What it reads goes to the company behind “Example”");
    expect(scopeWords("mind:read", "Example")).toContain("anything private already noted there");
  });
});
