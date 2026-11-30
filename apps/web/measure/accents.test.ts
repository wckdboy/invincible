import { describe, expect, test } from "bun:test";
import { primaryActionsShown } from "./accents.ts";

/** A page as primaryActionsShown reads it: its buttons (where each is, and whether a modal sheet holds it) and its sheets. */
function page(buttons: { words: string; top?: number; in?: "modal" | "sheet" }[], sheets: ("modal" | "open")[] = []) {
  const button = (one: (typeof buttons)[number]) => ({
    getBoundingClientRect: () => ({ width: 120, height: 36, top: one.top ?? 100, bottom: (one.top ?? 100) + 36 }),
    getAttribute: () => null,
    textContent: one.words,
    in: one.in ?? null,
  });
  const all = buttons.map(button);
  const dialogs = sheets.map((kind) => ({
    matches: (selector: string) => selector === ":modal" && kind === "modal",
    querySelectorAll: () => all.filter((one) => one.in === (kind === "modal" ? "modal" : "sheet")),
  }));
  const doc = { querySelectorAll: (selector: string) => (selector === "dialog[open]" ? dialogs : all) } as unknown as Document;
  const win = { innerHeight: 844, getComputedStyle: () => ({ visibility: "visible" }) } as unknown as Window;
  return { doc, win };
}

describe("one accent a screen, as the measure counts it", () => {
  test("counts each enabled primary action on screen, by its words", () => {
    const { doc, win } = page([{ words: "Ship it…" }, { words: "Give a task" }, { words: "Below", top: 900 }]);
    expect(primaryActionsShown(doc, win)).toEqual(["Ship it…", "Give a task"]);
  });

  test("while a modal sheet is open, counts only what it holds: the page under it is inert and covered", () => {
    // A phone's Proof sheet over its thread: the sheet's Ship it… and the thread's own under it (30 November 2026).
    const { doc, win } = page([{ words: "Ship it…" }, { words: "Ship it…", in: "modal" }], ["modal"]);
    expect(primaryActionsShown(doc, win)).toEqual(["Ship it…"]);
  });

  test("a sheet open but not modal covers nothing: the page's still count", () => {
    const { doc, win } = page([{ words: "Give a task" }], ["open"]);
    expect(primaryActionsShown(doc, win)).toEqual(["Give a task"]);
  });
});
