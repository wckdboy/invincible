import { expect, test } from "bun:test";
import { beforeLine, sameCallLost, sameCallSending, toolCallLost, whyAlone, whyShown } from "../src/index.ts";

/* What Invincible itself says over an ask, where a call like it may have gone through, and what is left of why it was asked. */

const ID = "a_ABCDEFGHIJKLMNOPQRST-_";
const AT = "at 2026-12-01 09:00 UTC";
const SAID = [sameCallSending(ID), sameCallLost(AT, ID), toolCallLost(AT, ID)];

test("it is said as Invincible's own line", () => {
  expect(SAID.map(beforeLine)).toEqual([
    `Invincible: the same call is being sent now (${ID}): see what comes of it before you approve this one.`,
    `Invincible: the same call was sent ${AT} and nobody knows what came of it (${ID}): look before you approve it.`,
    `Invincible: a call of the same tool was sent ${AT} and nobody knows what came of it (${ID}): look before you approve this one.`,
  ]);
});

test("where it is said, an agent's why is shown without it, whichever it was as it was asked; where it isn't, whole", () => {
  for (const before of SAID) {
    for (const kept of SAID) {
      expect(whyShown({ why: `${kept} It's nine.`, before })).toBe("It's nine.");
      expect(whyShown({ why: kept, before })).toBeNull();
      expect(whyShown({ why: `${kept} It's nine.` })).toBe(`${kept} It's nine.`);
      expect([whyAlone(`${kept} It's nine.`), whyAlone(kept), whyAlone(null), whyAlone("It's nine.")]).toEqual(["It's nine.", null, null, "It's nine."]);
    }
    expect(whyShown({ why: "It's nine.", before })).toBe("It's nine.");
    expect(whyShown({ why: null, before })).toBeNull();
    // (Only as it begins, and once: what an agent says of one later is its own words.)
    expect(whyShown({ why: `It's nine. ${before}`, before })).toBe(`It's nine. ${before}`);
    expect(whyShown({ why: `${before} ${before}`, before })).toBe(before);
  }
});

test("a connected app's why is its own words, whole, whatever they say", () => {
  const app = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
  for (const before of SAID) expect(whyShown({ why: `${before} It's nine.`, before, app })).toBe(`${before} It's nine.`);
});
