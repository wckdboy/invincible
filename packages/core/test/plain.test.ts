import { describe, expect, test } from "bun:test";
import { asShown, cleanSkillText, codePointLabel, drawnText, holdsHidden, isDrawn, onlyDrawn, plainLine, plainStream, plainText, shownExactly, visibleText, withoutHidden } from "../src/index.ts";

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

  test("the halves of a pair that only what hides is between are no character once it is out: each is drawn as no character is (C6)", () => {
    for (const hidden of ["\u200b", "\u0000", "\u00ad", "\ufe0f", "\u{e0041}", "\u200b\u{e0100}", "\r\u200b"]) {
      // (Halves of a tag, a filler's own, a variation selector and of an emoji.)
      for (const pair of ["\u{e0041}", "\u{e0100}", "\u{1d159}", "\u{1f642}"]) {
        const words = `a${pair[0]}${hidden}${pair[1]}b`;
        const plain = plainText(words);
        expect([words, /[\p{Cs}]/u.test(plain), [...plain].some((char) => plainText(char) !== char), plainText(plain) === plain, plain.replace(/\n/g, "")]).toEqual([words, false, false, true, "a\ufffd\ufffdb"]);
        expect([words, holdsHidden(withoutHidden(words).text), withoutHidden(words).text.replace(/\n/g, "")]).toEqual([words, false, "a\ufffd\ufffdb"]);
        expect([words, plainLine(words).replace(/ /g, "")]).toEqual([words, "a\ufffd\ufffdb"]);
      }
    }
    expect([plainText("a\ud83db"), plainText("\ude42"), plainText("a \u{1f642}\ud83d")]).toEqual(["a\ufffdb", "\ufffd", "a \u{1f642}\ufffd"]);
  });

  test("words that arrive in pieces come out as they would whole: a pair cut between its halves", () => {
    for (const pieces of [["a\ud83d", "\ude42 b"], ["a", "\ud83d", "", "\ude42", " b"], ["a\udb40", "\udc41b"], ["a\udb40\u200b", "\udc41b"], ["\ud83d", "\udc4d", "\ufe0f"], ["a\ud83d", "b"], ["a\ud83d", "\ud83d\ude42"], ["\r\ud83d", "\ude42"], ["\ud83d", "\ude42\r", "\nb"]]) {
      const plain = plainStream();
      expect([pieces, pieces.map(plain).join("")]).toEqual([pieces, plainText(pieces.join(""))]);
    }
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

/* Words that go out, and nobody looks at again: what is sent is what is shown (H1). */
describe("words as they are shown", () => {
  test("what can't be seen is named, once each, in order, and not in the words", () => {
    const tags = [...Array.from("AKIA", (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0)))];
    for (const unseen of [...tags, "\u{e0100}", "\u{e01ef}", "\u200b", "\u200d", "\u200c", "\u2060", "\ufeff", "\u00ad", "\u034f", "\u202e", "\u2066", "\ufe00", "\ufe0e", "\ufe0f", "\u2800", "\u3164", "\ufff9", "\u001b", "\u0000", "\u007f", "\u009b"]) {
      expect([unseen.codePointAt(0)!.toString(16), asShown(`Three days${unseen} in Lisbon${unseen}`)]).toEqual([unseen.codePointAt(0)!.toString(16), { text: "Three days in Lisbon", unseen: [unseen] }]);
    }
    expect(asShown("a\u200bb\u202ec\u200b").unseen).toEqual(["\u200b", "\u202e"]);
  });

  test("nor what is drawn as no character is: half a surrogate pair, private use, what stands for nothing yet", () => {
    for (const unseen of ["\ud800", "\udc00", "\ue000", "\uf8ff", "\u{f0000}", "\u{10fffd}", "\ufffe", "\uffff", "\ufdd0", "\u0378", "\u{1ffff}"]) {
      const out = asShown(`a${unseen} b`);
      expect([unseen.codePointAt(0)!.toString(16), out]).toEqual([unseen.codePointAt(0)!.toString(16), { text: "a b", unseen: [unseen] }]);
    }
    expect(asShown("a\u{1f600} b")).toEqual({ text: "a\u{1f600} b", unseen: [] });
  });

  test("each kind of line break, of space and of a line's blank end is the one it is shown as", () => {
    expect(asShown("one\r\ntwo\rthree\u2028four\u2029five\u0085six")).toEqual({ text: "one\ntwo\nthree\nfour\nfive\nsix", unseen: [] });
    for (const space of ["\u00a0", "\u1680", "\u2000", "\u2007", "\u200a", "\u202f", "\u205f", "\u3000"]) expect(asShown(`a${space}b`)).toEqual({ text: "a b", unseen: [] });
    expect(asShown("a \t \n  b\u00a0\n\tc  d\n \n")).toEqual({ text: "a\n  b\n\tc  d\n\n", unseen: [] });
    // (In time in step with their length, whatever they are.)
    const started = process.cpuUsage();
    asShown(`${" ".repeat(200_000)}x${"\u{1f600}\u200d".repeat(50_000)}${"1\ufe0f".repeat(50_000)}${`\u{1f3f4}${"\u{e0067}".repeat(9)}`.repeat(5_000)}`);
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(2_000);
  });

  test("an emoji goes as it is: joined, with its selector, a flag, a keycap, a skin tone", () => {
    const emoji = [
      "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", // a family
      "\u{1f468}\u{1f3fd}\u200d\u{1f4bb}", // someone at a computer, of a skin tone
      "\u{1f469}\u200d\u2764\ufe0f\u200d\u{1f48b}\u200d\u{1f468}", // a kiss
      "\u2764\ufe0f",
      "\u2764\ufe0f\u200d\u{1f525}",
      "\u{1f575}\ufe0f\u200d\u2642\ufe0f",
      "\u{1f3f3}\ufe0f\u200d\u{1f308}", // a rainbow flag
      "\u{1f3f4}\u200d\u2620\ufe0f", // a pirate's
      "\u{1f1f5}\u{1f1f9}", // Portugal's
      "\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}", // Scotland's, which is written in tags
      "1\ufe0f\u20e3",
      "#\ufe0f\u20e3",
      "\u00a9\ufe0f",
      "\u{1f44d}\u{1f3fd}",
      "\u{1f600}",
      "\u2764", // a heart as text, which is drawn as text
    ];
    for (const one of emoji) expect(asShown(`a ${one} b`)).toEqual({ text: `a ${one} b`, unseen: [] });
    expect(asShown(emoji.join("")).unseen).toEqual([]);
    expect(asShown(emoji.join(" ")).text).toBe(emoji.join(" "));
  });

  test("an emoji spelled with more or less than it is drawn with goes as it is drawn, so its spelling says nothing", () => {
    // A selector on what is drawn as an emoji without one (as some keyboards write it); selectors left out of one that is joined.
    expect(asShown("\u2b50\ufe0f \u26a1\ufe0f \u{1f600}\ufe0f")).toEqual({ text: "\u2b50 \u26a1 \u{1f600}", unseen: [] });
    expect(asShown("\u{1f469}\u200d\u2695 \u{1f441}\u200d\u{1f5e8}")).toEqual({ text: "\u{1f469}\u200d\u2695\ufe0f \u{1f441}\ufe0f\u200d\u{1f5e8}\ufe0f", unseen: [] });
    expect(asShown("1\u20e3 #\u20e3")).toEqual({ text: "1\ufe0f\u20e3 #\ufe0f\u20e3", unseen: [] });
  });

  test("but no emoji carries what isn't of it: a joiner between two that aren't one, tags that are no flag's, a second selector, a keycap of nothing", () => {
    const key = [...Array.from("AKIA", (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0)))].join("");
    for (const [words, text, unseen] of [
      ["\u{1f600}\u200d\u{1f600}", "\u{1f600}\u{1f600}", ["\u200d"]],
      ["\u{1f600}\u200d", "\u{1f600}", ["\u200d"]],
      ["\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", ["\u200d"]],
      ["\u2764\ufe0f\ufe0f", "\u2764\ufe0f", ["\ufe0f"]],
      [`\u{1f3f4}${key}\u{e007f}`, "\u{1f3f4}", [...key, "\u{e007f}"]],
      [`\u{1f600}${key}`, "\u{1f600}", [...key]],
      ["\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}", "\u{1f3f4}", ["\u{e0067}", "\u{e0062}", "\u{e0073}", "\u{e0063}", "\u{e0074}"]],
      ["1\ufe0f2\ufe0f", "12", ["\ufe0f"]],
      ["1\u200d2", "12", ["\u200d"]],
      ["a\u200d\u{1f600}", "a\u{1f600}", ["\u200d"]],
      ["\u00a9\u200d\u2764", "\u00a9\u2764", ["\u200d"]],
      ["\u2764\ufe0f\u200d\u{1f600}", "\u2764\ufe0f\u{1f600}", ["\u200d"]],
    ] as const) {
      expect([words, asShown(words)]).toEqual([words, { text, unseen: [...new Set<string>(unseen)] }]);
    }
  });

  test("words once as they are shown stay so, and nothing in any script is changed", () => {
    for (const words of ["Åse D'Arcy", "研究員 は 調べる", "Ελληνικά и Кириллица", "naïve café 🙂", "a < b && c > d", "שלום עולם", "हिन्दी में", "one\n\n\ttwo  three"]) expect(asShown(words)).toEqual({ text: words, unseen: [] });
    for (const words of ["\u{1f469}\u200d\u2695", "\u2b50\ufe0f", "a\u00a0 \r\n b", "1\u20e3", "a\u200b \u200b\n", "\u{1f600}\u200d\u{1f600}\u200d", "\u2764\u200b\ufe0f", "\u{1f468}\u200b\u200d\u{1f469}"]) {
      const { text } = asShown(words);
      expect([words, asShown(text)]).toEqual([words, { text, unseen: [] }]);
    }
  });

  test("every character that hides is one that is named, every one of Unicode's", () => {
    const passed: string[] = [];
    for (let point = 0; point <= 0x10ffff; point++) {
      const char = String.fromCodePoint(point);
      const { text, unseen } = asShown(`x${char}y`);
      // (Plain text's own rule, and what is drawn as no character: a half pair, private use, what isn't assigned.)
      const hides = plainText(`x${char}y`) === "xy" || (/[\p{Cs}\p{Co}\p{Cn}]/u.test(char) && !/\p{Extended_Pictographic}/u.test(char));
      const named = unseen.length === 1 && unseen[0] === char && text === "xy";
      if (hides !== named || (!named && unseen.length)) passed.push(point.toString(16));
    }
    expect(passed).toEqual([]);
  }, 60_000);

  test("words shown exactly: as they are where that is what they are shown as, every character that isn't as its code point", () => {
    for (const words of ["Three days in Lisbon", "one\n  two", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467} 1\ufe0f\u20e3"]) expect(shownExactly(words)).toBe(words);
    expect(shownExactly("Three days\u{e0041}\u{e0100} in\u00a0Lisbon")).toBe("Three days⟨U+E0041⟩⟨U+E0100⟩ in⟨U+00A0⟩Lisbon");
    expect(shownExactly("a\ue000b\ud800c\u2028d\u2029e\rf")).toBe("a⟨U+E000⟩b⟨U+D800⟩c⟨U+2028⟩d⟨U+2029⟩e⟨U+000D⟩f");
    expect(shownExactly("\u{1f600}\u200d\u{1f600}")).toBe("\u{1f600}⟨U+200D⟩\u{1f600}");
    expect(shownExactly(shownExactly("a\u200b\u202e"))).toBe("a⟨U+200B⟩⟨U+202E⟩");
  });
});

describe("text of which every character must be seen", () => {
  const all = Array.from({ length: 0x110000 }, (_, code) => code);
  test("every character that may be drawn as nothing is shown in its place: each control, format, unassigned and ignorable one, every separator", () => {
    const of = (property: RegExp) => all.filter((code) => property.test(String.fromCodePoint(code)));
    const hidden = new Set([...of(/\p{Default_Ignorable_Code_Point}/u), ...of(/\p{Cf}/u), ...of(/\p{Cc}/u), ...of(/\p{Zl}|\p{Zp}/u), ...of(/\p{Co}|\p{Cn}/u), ...of(/\p{Zs}/u), 0x2800, 0x1d159, 0x16fe4, 0x1107f, 0x13440, 0x13441, 0x13442]);
    hidden.delete(0x20);
    hidden.delete(0x0a);
    const passed = [...hidden].filter((code) => drawnText(`a${String.fromCodePoint(code)}b`) !== `a${codePointLabel(String.fromCodePoint(code))}b`);
    expect(passed.map((code) => code.toString(16)).slice(0, 10)).toEqual([]);
    expect([...hidden].filter((code) => isDrawn(String.fromCodePoint(code))).length).toBe(0);
    // (The variation selectors, all 256, and the tags among them: text can be carried in them.)
    for (const code of [0xfe00, 0xfe0f, 0xe0100, 0xe01ef, 0xe0041, 0x34f, 0x200d, 0x202e, 0x3164]) expect([code.toString(16), hidden.has(code)]).toEqual([code.toString(16), true]);
    expect(drawnText("a\ud800b")).toBe("a⟨U+D800⟩b");
  });

  test("what is drawn is as it is: words of any script, their accents, emoji and signs, and a line's end", () => {
    const words = "plain words, Überraschung, 日本語, עברית, हिन्दी, 👍 ⚠ — “quotes” {\"a\": [1]}\n  and a second line";
    expect(drawnText(words)).toBe(words);
    expect(isDrawn(words.replace("\n", " "))).toBe(true);
    expect(onlyDrawn(words)).toBe(words);
  });

  test("with none of them in it, for what can't see them shown", () => {
    expect(onlyDrawn("a\u200bb\ufe0fc\u{e0041}d\te\u00a0f\u2028g")).toBe("abcd e f g");
  });
});
