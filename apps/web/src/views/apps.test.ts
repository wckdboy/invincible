import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppRequestView } from "@invincible/core";
import { agentWords, answersWords, consentOf, endsWords, Held, keepConsent, keptConsent, leave, mayRead, preselected, returnsWords, scopeWords, takeConsent } from "./apps.ts";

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
    // (Looked at, as the page you sign in at does to say an app waits, it is still there to take.)
    expect([keptConsent(), keptConsent(), takeConsent()]).toEqual([ID, ID, ID]);
    expect([keptConsent(), takeConsent()]).toEqual([null, null]);
    keepConsent(ID);
    expect([keptConsent(Date.now() + 10 * 60_000 + 1), takeConsent(Date.now() + 10 * 60_000 + 1), keptConsent()]).toEqual([null, null, null]);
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
  test("where it returns is said whole; what isn't https is said loudly", () => {
    expect(returnsWords(client({ returnsTo: "https://app.example.test/cb?from=mcp" }))).toEqual({ line: "https://app.example.test/cb?from=mcp", warn: null });
    expect(returnsWords(client({ returns: "this-computer", returnsTo: "http://127.0.0.1:47011/cb" }))).toEqual({ line: "http://127.0.0.1:47011/cb", warn: "It returns to this computer, and it isn't https: another app on this device could receive it. Allow it only if you started this yourself just now, from an app on this computer." });
    expect(returnsWords(client({ returns: "app", returnsTo: "example-app://host/cb" }))).toEqual({ line: "example-app://host/cb", warn: "It returns to an app's own address, and it isn't https: another app on this device could receive it. Allow it only if you started this yourself just now, from that app." });
  });
  test("what it may do starts unchosen where it is memory, its own or the archive's: you choose it", () => {
    expect(preselected({ asked: ["mind:read", "chat", "mind:write", "connect"], offered: ["mind:read", "chat", "mind:write", "connect", "sandbox"], waits: ["mind:write", "connect", "sandbox"], holds: ["mind:read", "chat", "connect"] })).toEqual({ chosen: ["chat"], waits: ["connect"] });
    expect(preselected({ asked: ["mind:read"], offered: ["mind:read"], waits: [], holds: ["mind:read"] })).toEqual({ chosen: [], waits: [] });
    expect(preselected({ asked: ["chat"], offered: ["mind:read", "chat"], waits: [], holds: ["mind:read"] })).toEqual({ chosen: [], waits: [] });
  });
  test("what it reads is asked only where it may read, and an app that is answered is said to be where you name its agents", () => {
    const mcp = { offered: ["mind:read", "chat"] as ("mind:read" | "chat")[], resource: { path: "/mcp", label: "MCP" } };
    const a2a = { offered: ["chat"] as "chat"[], resource: { path: "/a2a", label: "A2A", answered: true as const } };
    expect([mayRead(mcp), mayRead(a2a)]).toEqual([true, false]);
    expect([agentWords({ id: "ada", name: "Ada" }), agentWords({ id: "ada", name: "Ada", online: true })]).toEqual(["@ada", "@ada · Asked by this app, it can reach the internet, and from this node's sandboxes your network."]);
    expect([answersWords(mcp.resource, "Planner"), answersWords(a2a.resource, 'Plan"ner')]).toEqual([null, "What an agent says at the end of a task “Plan'ner” asked for, and you approved, goes back to it. Its task sees what the app asked, its agent's name and own instructions, the models it runs on, the VM it is given, and the repository you gave that agent, if any. Your memory, your agents' notes and skills, your archive, your rules' words, what it costs and other work's files never go into it. It reaches its models and no other network, unless you allow that agent's. Name none whose instructions or repository you keep private."]);
  });
  test("when a grant ends is said with the device it ends with", () => {
    expect(endsWords("Ada's phone")).toBe("Ends if Ada's phone is removed.");
    expect(endsWords(null)).toBe("Ends if the device that allowed it is removed.");
  });
});

describe("Allow", () => {
  test("is held a second after the page comes into view, again each time it does", () => {
    const clock = { now: 0 };
    const hold = new Held(1000, () => clock.now);
    expect(hold.left()).toBe(1000);
    clock.now = 999;
    expect(hold.left()).toBe(1);
    clock.now = 1000;
    expect(hold.left()).toBe(0);
    clock.now = 5000;
    hold.again();
    expect(hold.left()).toBe(1000);
    clock.now = 6000;
    expect(hold.left()).toBe(0);
  });
  test("reading says what goes to the app's company, and names it", () => {
    expect(scopeWords("mind:read", "Example")).toContain("What it reads goes to the company behind “Example”");
    expect(scopeWords("mind:read", "Example")).toContain("anything private already noted there");
  });
});
