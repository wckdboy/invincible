import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyScope } from "../types.ts";
import { rank } from "./fuzzy.ts";
import { ALIASES, asksOverChat, goToOf, hashOf, homeOf, keyedOf, landingOf, moreIndex, PLACES, placesFor, placesIndex, primaryOf, routeOf, taskOf, teamPace } from "./nav.ts";

/* Every address the app had before it was a roster and More, with the scope each asked for (and Sandboxes'
 * second one): an address is a contract, and what a device may see follows its scopes as it did. */
const BEFORE: Record<string, [scope: AnyScope | null, alsoFor?: AnyScope]> = {
  overview: [null], inbox: [null], chat: ["chat"], team: ["chat"], projects: ["mind:read"], memory: ["mind:read"], skills: ["mind:read"],
  activity: ["mind:read"], loops: ["mind:read"], artifacts: ["mind:read"], archive: ["mind:read"], findings: ["mind:read"], evals: ["mind:read"],
  fleet: ["mind:read"], sandboxes: ["sandbox", "fleet:admin"], vault: ["vault:read"], models: ["mind:read"], seats: ["mind:read"],
  connectors: ["mind:read"], settings: [null],
};
/** Places added since, each for any device that may chat (More for any). */
const ADDED = ["more", "home", "task", "list"];
const OWNER: AnyScope[] = ["chat", "mind:read", "mind:write", "vault:read", "vault:write", "brain:write", "fleet:admin", "sandbox"];
const device = (...scopes: AnyScope[]) => placesFor((scope) => scopes.includes(scope));
const ids = (places: readonly { id: string }[]) => places.map((place) => place.id);
const TASK = "task-abcdef012345";

describe("the app's places", () => {
  test("every address the app had still opens: a place, or a second name of one (#/work is Home's, #/agents the agents')", () => {
    expect(ids(PLACES).filter((id) => !ADDED.includes(id)).sort()).toEqual(Object.keys(BEFORE).sort());
    for (const id of ADDED.filter((id) => id !== "more")) expect([id, PLACES.find((place) => place.id === id)?.scope]).toEqual([id, "chat"]);
    expect(ALIASES).toEqual({ agents: "team", work: "home" });
    const all = device(...OWNER);
    for (const hash of ["#/work", "#/work?project=x", "#/home"]) expect([hash, routeOf(hash, all)]).toEqual([hash, "home"]);
  });

  test("what a device may see follows its scopes as it did", () => {
    const sets: AnyScope[][] = [OWNER, [], ["chat"], ["mind:read"], ["chat", "mind:read"], ["fleet:admin"], ["sandbox"], ["vault:read"], ["chat", "mind:read", "vault:read"]];
    for (const scopes of sets) {
      const before = Object.entries(BEFORE).filter(([, [scope, alsoFor]]) => scope === null || scopes.includes(scope) || (alsoFor !== undefined && scopes.includes(alsoFor))).map(([id]) => id);
      expect([scopes, ids(device(...scopes)).filter((id) => !ADDED.includes(id)).sort()]).toEqual([scopes, before.sort()]);
    }
  });

  test("every address comes to a page on every screen, whatever a device may see: one that may not chat has Needs you as its page", () => {
    // (As the shell draws one: shell.ts render. A device with no chat had no page at #/chat, where a phone's and a tablet's
    // Needs you went, and so went to Needs you again, for ever: the app opened on nothing, at any address.)
    const page = (hash: string, visible: ReturnType<typeof device>, screen: { narrow: boolean; listFirst: boolean }): string => {
      for (let turns = 0; turns < 5; turns++) {
        const route = routeOf(hash, visible) ?? homeOf(visible, screen);
        if ((route === "inbox" && asksOverChat(visible, screen.listFirst)) || (route === "list" && !screen.narrow)) hash = "#/chat";
        else return route;
      }
      return "never";
    };
    const sets: AnyScope[][] = [OWNER, [], ["chat"], ["mind:read"], ["fleet:admin"], ["sandbox"], ["vault:read"], ["mind:read", "fleet:admin"]];
    for (const scopes of sets) {
      const visible = device(...scopes);
      const chats = scopes.includes("chat");
      for (const [narrow, listFirst] of [[true, true], [false, true], [false, false]] as const) {
        for (const hash of ["", ...PLACES.map((place) => `#/${place.id}`), "#/nowhere"]) expect([scopes, narrow, listFirst, hash, page(hash, visible, { narrow, listFirst })]).not.toContain("never");
        expect([scopes, narrow, listFirst, page("#/inbox", visible, { narrow, listFirst })]).toEqual([scopes, narrow, listFirst, chats && listFirst ? "chat" : "inbox"]);
      }
    }
  });

  test("the team is read on every page of every screen, once the page is up: what needs you, a chat's tasks and the count are drawn from it", () => {
    for (const { id } of PLACES)
      for (const narrow of [true, false]) {
        const pace = teamPace(id, { narrow, up: true });
        expect([id, narrow, pace === null]).toEqual([id, narrow, false]);
        // (Two seconds where the work is the page, or a chat; slower, and no closer together, on a phone's other pages.)
        const work = ["home", "list", "task", "team"].includes(id);
        expect([id, narrow, pace]).toEqual([id, narrow, work ? { every: 2_000, gap: 2_000 } : narrow && id !== "chat" ? { every: 30_000, gap: 10_000 } : { every: 6_000, gap: 2_000 }]);
      }
    // On a phone, a page that isn't the work reads it only once it is up (its first render is its own).
    expect(teamPace("chat", { narrow: true, up: false })).toBeNull();
    expect(teamPace("list", { narrow: true, up: false })).not.toBeNull();
    expect(teamPace("chat", { narrow: false, up: false })).not.toBeNull();
  });

  test("your agent's own conversation comes first, then the work (Home's address, called Work), then the agents", () => {
    expect(ids(primaryOf(device(...OWNER)))).toEqual(["chat", "home", "team"]);
    expect(primaryOf(device(...OWNER)).map((place) => place.label)).toEqual(["Invincible", "Work", "Agents"]);
  });

  test("#/agents is the agents' address as well as #/team; nothing else has a second name but #/work", () => {
    const all = device(...OWNER);
    for (const hash of ["#/agents", "#/agents?room=forge", "#/team", "#/team?room=forge&tab=workspace"]) expect([hash, routeOf(hash, all)]).toEqual([hash, "team"]);
    expect(routeOf("#/fleet", all)).toBe("fleet");
    expect(routeOf("#/chat?c=cv_abc", all)).toBe("chat");
    for (const hash of ["", "#/", "#/nowhere", "#/agentss", "#/works", "#pair=abc"]) expect([hash, routeOf(hash, all)]).toEqual([hash, null]);
    // A device that may not see the agents (or Home) doesn't reach it by its other name either.
    expect(routeOf("#/agents", device("mind:read"))).toBeNull();
    expect(routeOf("#/work", device("mind:read"))).toBeNull();
  });

  test("a task has an address of its own, #/task/<id>, and the app settles on it as it is", () => {
    const all = device(...OWNER);
    expect(routeOf(`#/task/${TASK}`, all)).toBe("task");
    expect(routeOf("#/task", all)).toBe("task");
    expect(taskOf(`#/task/${TASK}`)).toBe(TASK);
    for (const hash of ["#/task", "#/task/", "#/task/nope", `#/task/${TASK}/x`, `#/task/${TASK}?x=1`, `#/team?task=${TASK}`, `#/task/TASK-ABCDEF012345`]) expect([hash, taskOf(hash)]).toEqual([hash, null]);
    expect(hashOf("task", { task: TASK })).toBe(`#/task/${TASK}`);
    expect(hashOf("task", { task: "../fleet" })).toBe("#/task");
    expect(hashOf("task")).toBe("#/task");
    expect(hashOf("team", { room: "forge", task: TASK })).toBe(`#/team?room=forge&task=${TASK}`);
    expect(hashOf("fleet")).toBe("#/fleet");
    expect(landingOf("task", `#/task/${TASK}`)).toBe(`#/task/${TASK}`);
    expect(landingOf("task", "#/task/nope")).toBe("#/task");
    expect(landingOf("team", "#/agents?room=forge&tab=work")).toBe("#/team?room=forge");
    // Settings keeps the group it names (the projects page of 28 November 2026: ten groups, each at its own address).
    expect(landingOf("settings", "#/settings/accounts")).toBe("#/settings/accounts");
    expect(landingOf("settings", "#/settings/accounts?x=1")).toBe("#/settings/accounts");
    expect(landingOf("settings", "#/settings/../fleet")).toBe("#/settings");
    expect(landingOf("settings", "#/settings")).toBe("#/settings");
    expect(landingOf("home", "#/work")).toBe("#/home");
    expect(landingOf("chat", "#/chat?c=cv_abc")).toBe("#/chat");
  });

  test("everything else is reached from More, the Inbox first, each under exactly one heading", () => {
    const index = moreIndex(device(...OWNER));
    const listed = index.flatMap((group) => ids(group.places));
    expect(listed.sort()).toEqual(Object.keys(BEFORE).filter((id) => !["chat", "team"].includes(id)).sort());
    expect(new Set(listed).size).toBe(listed.length);
    expect(index[0]!.places[0]!.id).toBe("inbox");
    // A few plain headings, and each place says what's there in a line.
    expect(index.length).toBeGreaterThanOrEqual(3);
    expect(index.length).toBeLessThanOrEqual(5);
    for (const group of index) for (const place of group.places) expect([place.id, place.about.length > 8 && place.about.length <= 60]).toEqual([place.id, true]);
  });

  test("More lists only what this device may see, and a heading with nothing under it is left out", () => {
    const index = moreIndex(device("chat"));
    expect(index.flatMap((group) => ids(group.places)).sort()).toEqual(["inbox", "overview", "settings"]);
    expect(index.every((group) => group.places.length > 0)).toBe(true);
  });

  test("an approval has an address of its own, kept when the app opens at it: its card first in the Inbox", () => {
    const id = "a_0123456789abcdefghijkl";
    expect(hashOf("inbox", { approval: id })).toBe(`#/inbox?a=${id}`);
    expect(hashOf("inbox", { approval: "<script>" })).toBe("#/inbox");
    expect(landingOf("inbox", `#/inbox?a=${id}`)).toBe(`#/inbox?a=${id}`);
    expect(landingOf("inbox", "#/inbox?a=nope")).toBe("#/inbox");
    expect(routeOf(`#/inbox?a=${id}`, PLACES as never)).toBe("inbox");
  });

  // The owner's word, 27 November 2026: "something like t3code on desktop, and openmausbot/grokbot on mobile": a wide screen
  // opens on your agent's conversation, as T3 Code opens on a thread, with the roster beside it; and of 28 November 2026,
  // for phones, list-first as Grok Bot: home is the list (the lead's word of 30 November 2026, the web as the apps).
  test("a phone opens on its list, a wider screen on your agent's conversation; a device that may not chat opens on its Inbox", () => {
    // (The owner's word of 28 November 2026, list-first phones as Grok Bot's: home is the list, each row opening its chat.
    // A wider screen has the list as its sidebar, and opens on the conversation as T3 Code opens on a thread.)
    expect(homeOf(device(...OWNER), { narrow: true })).toBe("list");
    expect(homeOf(device(...OWNER), { narrow: false })).toBe("chat");
    // The list is an address of its own, #/list, and listed nowhere: no key, not in More, not among the palette's pages.
    expect(routeOf("#/list", device(...OWNER))).toBe("list");
    expect(PLACES.find((place) => place.id === "list")).toMatchObject({ scope: "chat", key: "" });
    expect(ids(goToOf(device(...OWNER)))).not.toContain("list");
    expect(moreIndex(device(...OWNER)).flatMap((group) => ids(group.places))).not.toContain("list");
    for (const narrow of [true, false]) {
      expect(homeOf(device("mind:read"), { narrow })).toBe("inbox");
      expect(homeOf(device(), { narrow })).toBe("inbox");
    }
  });

  test("an app installed on a Home Screen starts where the app opens: at no address of its own, so the shell takes it home", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../manifest.webmanifest"), "utf8")) as { start_url: string; shortcuts: { url: string }[] };
    expect(manifest.start_url).toBe("/");
    // Its shortcuts are addresses the app still has.
    for (const shortcut of manifest.shortcuts) expect([shortcut.url, routeOf(shortcut.url.replace(/^\//, ""), device(...OWNER))]).not.toEqual([shortcut.url, null]);
  });

  test("the index under “…” has every place but Home, your agent and a task's thread: the agents first, then More's headings", () => {
    const index = placesIndex(device(...OWNER));
    expect(index[0]).toEqual({ heading: null, places: PLACES.filter((place) => place.id === "team") });
    expect(index.slice(1)).toEqual(moreIndex(device(...OWNER)));
    const listed = index.flatMap((group) => ids(group.places));
    expect(new Set(listed).size).toBe(listed.length);
    // Nothing this device may see is out of reach: what isn't listed is a tap away anywhere (Home, the primary, a phone's
    // list, which back comes home to), or a row's.
    expect(ids(device(...OWNER)).filter((id) => !listed.includes(id)).sort()).toEqual(["chat", "home", "list", "more", "task"]);
    // A device that may only read sees only what it may open, and no Agents.
    expect(placesIndex(device("mind:read")).every((group) => group.heading !== null)).toBe(true);
  });

  test("every place has its own key after G, and none is G itself; a task's thread and a phone's list have none, and the palette offers neither", () => {
    const keyed = keyedOf(PLACES as typeof PLACES & import("./nav.ts").Place[]);
    const keys = keyed.map((place) => place.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("g");
    expect(ids(PLACES.filter((place) => !keyed.includes(place)))).toEqual(["list", "task"]);
    expect(ids(goToOf(device(...OWNER)))).not.toContain("task");
    expect(goToOf(device(...OWNER))).toHaveLength(device(...OWNER).length - 2);
    // The keys people already know still go where they went (Work's, J, to Home, where the work is now).
    const key = (id: string) => PLACES.find((place) => place.id === id)!.key;
    expect([key("overview"), key("inbox"), key("chat"), key("team"), key("fleet"), key("settings"), key("home")]).toEqual(["o", "i", "c", "h", "f", ",", "j"]);
  });

  test("Needs you was the Inbox until 27 November 2026: the palette's “inbox” still finds it first, by any device", () => {
    // (As the shell's palette offers the places: each by its label and its keywords.)
    const found = (query: string, ...scopes: AnyScope[]) => rank(query, goToOf(device(...scopes)).map((place) => ({ id: place.id, label: place.label, keywords: [...place.keywords] })))[0]?.item.id;
    expect(PLACES.find((place) => place.id === "inbox")!.label).toBe("Needs you");
    for (const query of ["inbox", "Inbox", "needs you"]) {
      expect(found(query, ...OWNER)).toBe("inbox");
      expect(found(query)).toBe("inbox");
    }
  });
});
