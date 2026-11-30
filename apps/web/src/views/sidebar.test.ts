import { describe, expect, test } from "bun:test";

/*
 * A phone's list (the drawer, views/sidebar.ts openRoster), held to the owner's rules and the iPhone's list (the lead's
 * word, 30 November 2026): the gear at its top left, your node's quiet status at its foot, and each row's line as wide as
 * the row allows. The page has no DOM here, so what it is made of is read from its source; the pictures
 * (apps/web/measure/first-load.ts --shots, sheet-roster) show it drawn.
 */

const source = (name: string) => Bun.file(new URL(name, import.meta.url)).text();
/** openRoster's openSheet({ ... }) call, as written. */
const listSheet = async () => /export function openRoster[^]*?openSheet\(\{([^]*?)\n {2}\}\);/.exec(await source("./sidebar.ts"))![1]!;

describe("a phone's list", () => {
  test("has its gear at its top left, before its title, as the iPhone's: a sheet's head takes what starts it before the title", async () => {
    const sheet = await listSheet();
    expect(sheet).toMatch(/\bstart: [^\n]*headGear\(/);
    expect(sheet).not.toMatch(/\bactions:/);
    // (Its first row is your agent's I-beam: the head doesn't draw it again beside the title.)
    expect(sheet).not.toMatch(/\blead:/);
    const dialog = await source("../ui/dialog.ts");
    const head = /const head = h\(\n\s*"header",[^]*?\n {2}\);/.exec(dialog)![0];
    expect(head.indexOf("options.start")).toBeGreaterThan(0);
    expect(head.indexOf("options.start")).toBeLessThan(head.indexOf("options.title"));
  });
});

describe("a phone's list, at its foot", () => {
  test("says your node quietly, with its rows (so its coming moves nothing), and its head says only Invincible", async () => {
    const sidebar = await source("./sidebar.ts");
    // (Everything else and the node's line come in with the rows: one replace, once the team is known.)
    expect(sidebar).toMatch(/replace\(moreSlot, place\("more", "more", "Everything else"\), nodeLine\)/);
    expect(await listSheet()).not.toMatch(/\bdescription:/);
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
