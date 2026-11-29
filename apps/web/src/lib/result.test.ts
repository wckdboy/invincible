import { describe, expect, test } from "bun:test";
import { firstSentence, resultOf } from "./result.ts";

describe("a task's result, as a headline, a line of detail and the rest a tap away", () => {
  test("its first sentence is the headline, its second the line of detail, and the rest waits under More", () => {
    expect(resultOf("Polykrom now opens your previous workspace. If the file has moved, it starts with an empty canvas. All 18 tests passed.")).toEqual({
      headline: "Polykrom now opens your previous workspace.",
      detail: "If the file has moved, it starts with an empty canvas.",
      rest: "All 18 tests passed.",
    });
  });

  test("one sentence is a headline alone", () => {
    expect(resultOf("The importer reads ISO 8601 dates and the old day-first form; four new tests cover both, and the gate passes.")).toEqual({
      headline: "The importer reads ISO 8601 dates and the old day-first form; four new tests cover both, and the gate passes.",
      detail: null,
      rest: null,
    });
  });

  test("Markdown's marks go from the headline and the detail; what follows the first paragraph stays Markdown, under More", () => {
    expect(resultOf("The gate needs a Postgres: `bun test db/` exits 1. Nothing in the **workspace** can start one.\n\n- bring the database up first\n- then run it again")).toEqual({
      headline: "The gate needs a Postgres: bun test db/ exits 1.",
      detail: "Nothing in the workspace can start one.",
      rest: "- bring the database up first\n- then run it again",
    });
  });

  test("an abbreviation, a version or a file's name never ends a sentence: only a stop followed by a new sentence does", () => {
    expect(resultOf("It reads e.g. 2026-11-29 and v1.2 dates from importer.ts now. Then it writes them back.").headline).toBe("It reads e.g. 2026-11-29 and v1.2 dates from importer.ts now.");
    expect(firstSentence("Done! It ships.")).toBe("Done!");
  });

  test("a first sentence too long for a headline, or nothing said, leaves it as it was said: no headline", () => {
    const long = `${"It changed the importer so that ".repeat(6)}every date reads.`;
    expect(resultOf(long)).toEqual({ headline: null, detail: null, rest: long });
    expect(resultOf("")).toEqual({ headline: null, detail: null, rest: null });
    expect(resultOf("  \n ")).toEqual({ headline: null, detail: null, rest: null });
  });

  test("a heading or a list first is not a sentence to lead with: it is left as said", () => {
    expect(resultOf("## Summary\nIt works.")).toEqual({ headline: null, detail: null, rest: "## Summary\nIt works." });
    expect(resultOf("- one\n- two")).toEqual({ headline: null, detail: null, rest: "- one\n- two" });
  });
});
