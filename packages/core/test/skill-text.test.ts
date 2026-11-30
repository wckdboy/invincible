import { describe, expect, test } from "bun:test";
import { plainLine, plainText } from "../src/plain.ts";
import { cleanSkillBody, readAgentSkill, SKILL_LIMITS, SKILL_READ } from "../src/skills.ts";

/*
 * A skill's instructions are read in time in step with their length, whatever they say, and as they were read before: each
 * rule is held to the pattern it took the place of (written out here, for tests alone), on tens of thousands of texts.
 */

const cleanBefore = (text: string): string => plainText(text).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
const headingBefore = (body: string): string | undefined => /^#[ \t]+(.+?)[ \t#]*$/m.exec(body)?.[1];

const PIECES = [" ", "  ", "\t", "\n", "\n\n", "\n\n\n\n", "\r", "\r\n", "\u0085", "\u2028", "\u2029", "\u00a0", "\u200b", "\ufeff", "\v", "\f", "#", "# ", "#\t", "##", " #", "\n# ", "\n#", "a", "word", "é", "𝒳", "---", "- ", "x  ", "\ud800"];
function* made(seed: number, texts: number): Generator<string> {
  let state = seed;
  const next = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), Math.floor((state / 2 ** 32) * n));
  for (let i = 0; i < texts; i++) yield Array.from({ length: next(24) }, () => PIECES[next(PIECES.length)]).join("");
}
/** The processor's time a piece of work takes, in ms, whatever else the machine does. */
const cost = (work: () => unknown): number => {
  const from = process.cpuUsage();
  work();
  const spent = process.cpuUsage(from);
  return (spent.user + spent.system) / 1000;
};

describe("a skill's instructions", () => {
  test("are cleaned as they were, on 60,000 made texts", () => {
    for (const text of made(20261130, 60_000)) if (cleanSkillBody(text) !== cleanBefore(text)) expect({ text, got: cleanSkillBody(text) }).toEqual({ text, got: cleanBefore(text) });
  });

  test("have the heading they had, on 60,000 made texts", () => {
    let headed = 0;
    for (const text of made(7, 60_000)) {
      const body = cleanBefore(text);
      if (!body) continue;
      const read = readAgentSkill(`---\nname: n\ndescription: d\n---\n${text}`, "here");
      // (Its name, "n", is its title where it has no heading; each is cut at a title's length.)
      const heading = headingBefore(body);
      if (heading) headed++;
      const title = read.ok ? read.doc.title : null;
      const line = plainLine(heading ?? "N");
      const expected = line.length > SKILL_LIMITS.title ? `${line.slice(0, SKILL_LIMITS.title - 1)}…` : line;
      if (title !== expected) expect({ text, title }).toEqual({ text, title: expected });
    }
    expect(headed).toBeGreaterThan(5_000);
  });

  test("take time in step with their length, whatever they say: a run of spaces, of tabs, a heading of #s that never ends", () => {
    const n = 250_000;
    for (const text of [`x${" ".repeat(n)}x`, `x${"\t".repeat(n)}x`, `${" ".repeat(50)}x`.repeat(n / 51), `# a${" #".repeat(n / 2)}x`, `# ${"#".repeat(n)}x`, "\n ".repeat(n / 2), `a${"\n".repeat(n)}b`]) {
      expect({ text: text.slice(0, 20), slow: cost(() => readAgentSkill(`---\nname: n\ndescription: d\n---\n${text}`, "here")) > 800 }).toEqual({ text: text.slice(0, 20), slow: false });
    }
  }, 120_000);

  test("past a megabyte aren't read: what is kept is far shorter, and says it was cut", () => {
    expect(cleanSkillBody(`${"a".repeat(SKILL_READ)}b`)).toBe("a".repeat(SKILL_READ));
    const read = readAgentSkill(`---\nname: n\ndescription: d\n---\n${"word ".repeat(SKILL_READ / 4)}`, "here");
    expect(read.ok && read.shortened && read.doc.body!.endsWith("(Cut here: the rest is at here.)")).toBe(true);
    // Cut where little is left of what was read: said all the same.
    const blank = readAgentSkill(`---\nname: n\ndescription: d\n---\nwords${"\n".repeat(SKILL_READ)}more`, "here");
    expect(blank.ok && [blank.shortened, blank.doc.body]).toEqual([true, "words\n\n(Cut here: the rest is at here.)"]);
    const whole = readAgentSkill(`---\nname: n\ndescription: d\n---\nwords${"\n".repeat(1000)}more`, "here");
    expect(whole.ok && [whole.shortened, whole.doc.body]).toEqual([false, "words\n\nmore"]);
  });
});
