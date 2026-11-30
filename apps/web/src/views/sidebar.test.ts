import { describe, expect, test } from "bun:test";

/*
 * A phone's list (views/list.ts, its home since list-first phones; the rows views/sidebar.ts rosterNav's), held to the
 * owner's rules and the iPhone's and Android's lists (the lead's word, 30 November 2026): the gear at its top left, your
 * node's quiet status at its foot, each row's line as wide as the row allows, and back coming home to it. The page has
 * no DOM here, so what it is made of is read from its source; the pictures (apps/web/measure/first-load.ts --shots,
 * list) show it drawn.
 */

const source = (name: string) => Bun.file(new URL(name, import.meta.url)).text();

describe("a phone's list", () => {
  test("is a page, its home: its head the gear at its top left, then Invincible, as the iPhone's and Android's", async () => {
    const list = await source("./list.ts");
    // (Its head, in order: the gear (Settings), then the title; its rows the list a tablet's sidebar is.)
    expect(list).toMatch(/h\("header", \{ class: "list-head" \}, [^\n]*headGear\([^\n]*h\("h1", \{ id: "list-title" \}, "Invincible"\)\)/);
    expect(list).toMatch(/rosterNav\(ctx, .*\{ list: true \}\)/);
  });

  test("is where back comes home to on a phone, by the way the app came where it came from there: no drawer", async () => {
    const [sidebar, shell, dialog] = await Promise.all([source("./sidebar.ts"), source("../shell.ts"), source("../ui/dialog.ts")]);
    // The arrow at a thread's start, the top bar's, and a swipe from the left edge.
    expect(sidebar).toMatch(/class: "btn ghost sm icon-only pane-back"[^\n]*onclick: \(\) => backToList\(ctx\)/);
    expect(shell).toMatch(/icon: "chevron-left", onClick: \(\) => backToList\(ctx\)/);
    expect(shell).toMatch(/if \(decided\) backToList\(ctx\);/);
    // (Popped to the list it came from, lib/back.ts, whose tests walk it; else the list opened.)
    expect(sidebar).toMatch(/const steps = backSteps\(stampOf\(history\.state\)\);\s*if \(steps < 0\) history\.go\(steps\);\s*else ctx\.navigate\("list"\);/);
    expect(shell).toMatch(/entry = stampedAs\(own, entry, route === "list"\);/);
    // The drawer is gone, and with it a sheet from the left edge.
    for (const text of [sidebar, shell]) expect(text).not.toContain("openRoster");
    expect(dialog).not.toContain('side?: "left"');
  });
});

describe("a phone's list, at its foot", () => {
  test("says your node quietly, with its rows (so its coming moves nothing)", async () => {
    const sidebar = await source("./sidebar.ts");
    // (Everything else and the node's line come in with the rows: one replace, once the team is known.)
    expect(sidebar).toMatch(/replace\(moreSlot, place\("more", "more", "Everything else"\), nodeLine\)/);
  });
});

describe("a row of a phone's list", () => {
  test("says when on its name's line and puts its dot on its line's, as the iPhone's, so its line runs to the dot and not to a column of times", async () => {
    const sidebar = await source("./sidebar.ts");
    expect(sidebar).toMatch(/h\("span", \{ class: "roster-top" \}, name, [^\n]*roster-time/);
    expect(sidebar).toMatch(/h\("span", \{ class: "roster-bottom" \}, line, [^\n]*roster-mark/);
    expect(sidebar).not.toContain('class: "roster-end"');
    const css = (await source("../index.html")).replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ");
    // (The line takes what the row has but the dot; the dot keeps its place at the end whether or not it shows.)
    expect(css).toMatch(/\.roster-bottom > \.roster-line \{[^}]*flex: 1;/);
    expect(css).toMatch(/\.roster-bottom > \.roster-mark \{[^}]*margin-left: auto;/);
  });
});

describe("a tablet's list (its sidebar)", () => {
  test("has its gear at its top left too, before the name, as an iPad's sidebar has it", async () => {
    const sidebar = await source("./sidebar.ts");
    expect(sidebar).toMatch(/const head = h\("div", \{ class: "side-head" \}, settings, mark,/);
  });
});
