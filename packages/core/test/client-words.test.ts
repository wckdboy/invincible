import { describe, expect, test } from "bun:test";
import { appName, clientWords } from "@invincible/core";

/* What a stranger calls its app, as a page for people may say it (the re-review's N8): one line of what can be seen, and nothing that only looks like an ending. */
describe("a client's own words", () => {
  test("what can't be seen is nothing: blanks that are letters, marks or fillers, joiners and directions", () => {
    for (const blank of ["\u3164\u3164", "\u2800\u2800", "\u115f\u1160\uffa0", "\u17b4\u17b5", "\u180e", "\u00ad\u200b\u200d\u2060\ufeff", "\u202e\u2066", "\ufe0f", "\u{e0061}\u{e007f}", "\u034f", "\u0301\u0302", "\u3000 \u2003"]) {
      expect([blank.codePointAt(0)!.toString(16), clientWords(blank)]).toEqual([blank.codePointAt(0)!.toString(16), ""]);
      expect(appName(clientWords(blank))).toBe("“an app”");
    }
    expect(clientWords("Cl\u3164au\u2800de\u200d")).toBe("Cl au de");
    // Inside a name, too; a mark stands on a letter, and what no font has a shape for is nothing to see.
    expect(clientWords("Cl\ufe0fau\u034fde\u17b4")).toBe("Claude");
    expect([clientWords("\u0301Claude"), clientWords("My \u0301Claude")]).toEqual(["Claude", "My Claude"]);
    expect(clientWords("\ue000\ue001")).toBe("");
  });

  test("a name of any script stays as it is, its accents too", () => {
    for (const name of ["Claude", "Клод", "克劳德", "クロード", "클로드", "ຄລອດ", "कृष्ण", "Nguyễn", "Crème brûlée", "😀 Notes", "C++", "Ω"]) expect(clientWords(name)).toBe(name.normalize("NFC"));
  });

  test("marks piled on a letter are cut to the few a script puts there", () => {
    expect(clientWords(`a${"\u0335".repeat(40)}b`)).toBe(`a${"\u0335".repeat(3)}b`);
  });
});

test("a name is quoted with no quote of its own, in any script's form, nor anything read as one", () => {
  for (const quote of ['"', "\u201c", "\u201d", "\u201e", "\u201f", "\u275d", "\u275e", "\u301d", "\u301e", "\u301f", "\uff02", "\u00ab", "\u00bb", "\u2033", "\u02ba", "\u{1f676}", "\u{1f677}"]) expect(appName(`Claude${quote} asks Ada`)).toBe("“Claude' asks Ada”");
  expect(appName("x".repeat(130), 120)).toBe(`“${"x".repeat(119)}…”`);
});
