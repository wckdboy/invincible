import { describe, expect, test } from "bun:test";
import { cleanSkillText, codePointLabel, plainLine, plainStream, plainText, visibleText } from "../src/index.ts";

/* Words as written, with nothing in them that hides, reorders or steers (plain.ts). */

describe("plain text", () => {
  test("what a terminal would act on is taken out: escapes, carriage returns, bells, the one-character CSI", () => {
    expect(plainText("a\u001b[31mred\u001b[0m b\u0007\u0008 \u009b2Jc\u007f")).toBe("a[31mred[0m b 2Jc");
    expect(plainLine("a\u001b[31mred\u001b[0m b\u0007\u0008 \u009b2Jc\u007f")).toBe("a[31mred[0m b 2Jc");
    for (let code = 0; code < 0xa0; code++) {
      const shown = plainText(`x${String.fromCharCode(code)}y`);
      const kept = code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : code === 0x09 ? "\t" : code === 0x0a || code === 0x0d || code === 0x85 ? "\n" : "";
      expect(shown).toBe(`x${kept}y`);
    }
  });

  test("what hides or reorders is taken out: bidirectional overrides and isolates, zero-width characters, the byte-order mark", () => {
    const hidden = ["\u061c", "\u200b", "\u200c", "\u200d", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2060", "\u2066", "\u2067", "\u2068", "\u2069", "\ufeff"];
    for (const mark of hidden) {
      expect(plainText(`ab${mark}cd`)).toBe("abcd");
      expect(plainLine(`ab${mark}cd`)).toBe("abcd");
    }
  });

  test("what is never drawn is taken out too: a soft hyphen, fillers, deprecated format characters, tags", () => {
    for (const point of [0xad, 0x115f, 0x1160, 0x180e, 0x206a, 0x206f, 0x3164, 0xffa0, 0xe0001, 0xe0041, 0xe007f]) {
      const mark = String.fromCodePoint(point);
      expect([point.toString(16), plainText(`ab${mark}cd`), plainLine(`ab${mark}cd`)]).toEqual([point.toString(16), "abcd", "abcd"]);
    }
    // The joiners go with the rest, which costs joined emoji their joining and Persian its half-space: the price of nothing hidden.
    expect(plainLine("\u{1f468}\u200d\u{1f469}\u200d\u{1f467}")).toBe("\u{1f468}\u{1f469}\u{1f467}");
    expect(plainLine("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645")).toBe("\u0645\u06cc\u062e\u0648\u0627\u0647\u0645");
  });

  test("what is hidden is decided by what Unicode says each character is, every one of them: not by a list of those met so far", () => {
    // Never drawn (Default_Ignorable_Code_Point: zero-widths, fillers, tags, variation selectors), reordering (Bidi_Control),
    // and what only formats or controls (Cf, Cc), but for what is drawn (Arabic's and the like's number signs, which are Cf),
    // the tab and the newline. And two that are drawn as nothing: the braille blank and the null notehead.
    const drawn = /[\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}]/u;
    const hidden = (char: string) => char !== "\t" && char !== "\n" && (/[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cf}\p{Cc}]/u.test(char) ? !drawn.test(char) : char === "\u2800" || char === "\u{1d159}");
    const wrong: string[] = [];
    for (let point = 0; point <= 0x10ffff; point++) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const char = String.fromCodePoint(point);
      // (The breaks are lines' ends, in plain text.)
      const want = char === "\r" || char === "\u0085" ? "x\ny" : hidden(char) ? "xy" : char === "\u2028" || char === "\u2029" ? "x\ny" : `x${char}y`;
      if (plainText(`x${char}y`) !== want) wrong.push(point.toString(16));
      const shown = visibleText(`x${char}y`).text;
      // (And where it must be seen exactly, each is shown as its code point, with every space that isn't a plain one.)
      if (hidden(char) || /[\t\p{Zl}\p{Zp}]/u.test(char) || (/\p{Zs}/u.test(char) && char !== " ") ? shown !== `x${codePointLabel(char)}y` : shown !== `x${char}y`) wrong.push(`seen ${point.toString(16)}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  test("what a review carried past it is taken out: variation selectors of every kind, fillers, blanks, annotations (H1)", () => {
    for (const point of [0x34f, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x2800, 0xfe00, 0xfe0e, 0xfff0, 0xfff9, 0xfffb, 0x1bca0, 0x1d173, 0xe0100, 0xe01ef, 0xe0fff]) {
      const mark = String.fromCodePoint(point);
      expect([point.toString(16), plainText(`ab${mark}cd`), visibleText(`ab${mark}cd`).hidden]).toEqual([point.toString(16), "abcd", [mark]]);
    }
  });

  test("the emoji variation selector is kept in an emoji, where it is what makes it one, and nowhere else", () => {
    for (const emoji of ["\u2764\ufe0f", "\u{1f3f3}\ufe0f", "\u00a9\ufe0f", "1\ufe0f\u20e3", "#\ufe0f\u20e3", "\u{1f1f5}\u{1f1f9}", "\u{1f44d}\u{1f3fd}"]) {
      expect([plainText(`a ${emoji} b`), visibleText(`a ${emoji} b`)]).toEqual([`a ${emoji} b`, { text: `a ${emoji} b`, hidden: [] }]);
    }
    for (const stray of ["a\ufe0f", "1\ufe0f", "\ufe0f", "\u2764\ufe0f\ufe0f", "\u2764\u200b\ufe0f", "\u{1f44d}\u{1f3fd}\ufe0f"]) {
      const kept = stray.startsWith("\u2764\ufe0f") ? 1 : 0;
      expect([stray, [...plainText(stray)].filter((c) => c === "\ufe0f").length, visibleText(stray).text.split("\ufe0f").length - 1]).toEqual([stray, kept, kept]);
    }
    expect(visibleText("a\ufe0f").text).toBe("a⟨U+FE0F⟩");
    // (Taken out once, nothing more is.)
    for (const words of ["\u2764\u200b\ufe0f", "1\u200b\ufe0f\u20e3", "\u2764\ufe0f\u200d\u{1f525}"]) expect(plainText(plainText(words))).toBe(plainText(words));
  });

  test("words that arrive in pieces come out as they would whole: an emoji and its selector apart", () => {
    for (const pieces of [["\u2764", "\ufe0f b"], ["a \u{1f3f3}", "\ufe0f"], ["a", "\ufe0f b"], ["\u2764\r", "\ufe0f"], ["\u2764", "b", "\ufe0f"], ["\u2764", "", "\ufe0f"]]) {
      const plain = plainStream();
      expect([pieces, pieces.map(plain).join("")]).toEqual([pieces, plainText(pieces.join(""))]);
    }
  });

  test("words that arrive in pieces come out as they would whole: a line break split between two pieces is one line break", () => {
    const whole = "one\r\ntwo\rthree\r\n\r\nfour\u001b[2J";
    for (const pieces of [[whole], ["one\r", "\ntwo\r", "three\r\n\r", "\nfour\u001b", "[2J"], [...whole], ["one\r", "", "\ntwo\rthree\r\n\r\nfour\u001b[2J"]]) {
      const plain = plainStream();
      expect(pieces.map(plain).join("")).toBe("one\ntwo\nthree\n\nfour[2J");
    }
  });

  test("text keeps its lines, every kind of line break as a newline; a line is one line", () => {
    expect(plainText("one\r\ntwo\rthree\u2028four\u2029five\u0085six\n\tseven")).toBe("one\ntwo\nthree\nfour\nfive\nsix\n\tseven");
    expect(plainLine("  one\r\ntwo\rthree\u2028four\u2029five\u0085six\n\tseven  ")).toBe("one two three four five six seven");
  });

  test("words in any script are left as they are", () => {
    for (const words of ["Åse D'Arcy", "研究員 は 調べる", "Ελληνικά και Кириллица", "naïve café 🙂", "a < b && c > d"]) {
      expect(plainText(words)).toBe(words);
      expect(plainLine(words)).toBe(words);
    }
  });

  test("a skill's text is kept by the same rule", () => {
    expect(cleanSkillText).toBe(plainLine);
  });
});

/* What a person must see exactly (an operation that waits for their approval): what can't be seen is shown, never taken out. */
describe("visible text", () => {
  test("everything plain text takes out or changes is shown in its place as its code point, and nothing else is", () => {
    const points = [...Array.from({ length: 0x3200 }, (_, i) => i), 0xfeff, 0xffa0, 0xe0001, 0xe0041, 0xe007f];
    for (const point of points) {
      const char = String.fromCodePoint(point);
      if (char === "\n" || (point >= 0xd800 && point <= 0xdfff)) continue;
      const line = `x${char}y`;
      if (plainText(line) !== line) expect([point.toString(16), visibleText(line).text]).toEqual([point.toString(16), `x${codePointLabel(char)}y`]);
    }
    expect(visibleText("a b\nc").text).toBe("a b\nc");
  });

  test("a space that isn't a plain one is shown too: a tab, a no-break space, the other widths", () => {
    for (const point of [0x09, 0xa0, 0x1680, 0x2000, 0x2007, 0x200a, 0x202f, 0x205f, 0x3000]) {
      const char = String.fromCodePoint(point);
      expect(visibleText(`a${char}b`)).toEqual({ text: `a${codePointLabel(char)}b`, hidden: [char] });
    }
    expect(codePointLabel("\u202e")).toBe("⟨U+202E⟩");
    expect(codePointLabel("\u{e0041}")).toBe("⟨U+E0041⟩");
  });

  test("what it shows can't be acted on or misread: no character of it is hidden, each hidden one is named once, in order", () => {
    const shown = visibleText("rm -rf /tmp/old\u202e /\u200b\u001b[2J\u202e\r\n");
    expect(shown.text).toBe("rm -rf /tmp/old⟨U+202E⟩ /⟨U+200B⟩⟨U+001B⟩[2J⟨U+202E⟩⟨U+000D⟩\n");
    expect(shown.hidden).toEqual(["\u202e", "\u200b", "\u001b", "\r"]);
    expect(plainText(shown.text)).toBe(shown.text);
    for (const words of ["Åse D'Arcy", "研究員 は 調べる", "naïve café 🙂", "a < b && c > d"]) expect(visibleText(words)).toEqual({ text: words, hidden: [] });
  });
});
