import { expect, test } from "bun:test";
import { ChatFeel, feelLines, feelRow, partTokens, rank } from "../src/index.ts";

/* A turn's times and sizes (chat-feel.ts): the row it reads as, its tokens by part, and the table the doctor prints. */

const chars = (over: Partial<ChatFeel["calls"][number]["chars"]> = {}) => ({ system: 1000, tools: 6000, memory: 1000, context: 500, history: 1000, turn: 500, ...over });
const turn = (over: Partial<ChatFeel> = {}): ChatFeel => ({
  at: Date.UTC(2026, 11, 1, 1, 13),
  how: "asked",
  role: "planner",
  calls: [
    { model: "stand-in/m", sent: 120, byte: 600, word: null, end: 1400, chars: chars(), usage: { input: 10_000, output: 100, cached: 8000, reasoning: 60 }, ended: "calls" },
    { model: "stand-in/m", sent: 1600, byte: 2100, word: 2500, end: 6000, chars: chars({ turn: 4000 }), usage: { input: 14_000, output: 300, cached: 10_000, reasoning: 40 }, ended: "words" },
  ],
  tools: [{ name: "team", call: 0, at: 1400, ms: 180, ok: true, chars: 2900 }],
  waits: { archive: 90, slot: 0 },
  word: 2500,
  end: 6010,
  state: "done",
  ...over,
});

test("a turn reads as one row: when its first call left, the first byte, the first word whichever call said it, its tokens and its tools", () => {
  expect(feelRow(turn())).toEqual({
    at: Date.UTC(2026, 11, 1, 1, 13),
    how: "asked",
    state: "done",
    model: "stand-in/m",
    sent: 120,
    byte: 600,
    word: 2500,
    end: 6010,
    rounds: 2,
    firstInput: 10_000,
    mostInput: 14_000,
    cached: 18_000 / 24_000,
    output: 400,
    reasoning: 100,
    tools: [{ name: "team", ms: 180, ok: true }],
  });
  // A quick model's that handed over names both.
  expect(feelRow(turn({ calls: [{ ...turn().calls[0]!, model: "stand-in/quick" }, turn().calls[1]!] })).model).toBe("stand-in/quick → stand-in/m");
  // One that never reached a model, and one whose provider counted nothing: unknown, never 0.
  expect(feelRow(turn({ calls: [], tools: [], word: null, state: "error" }))).toMatchObject({ model: null, sent: null, byte: null, word: null, rounds: 0, firstInput: null, mostInput: null, cached: null });
  expect(feelRow(turn({ calls: [{ ...turn().calls[0]!, usage: null }] }))).toMatchObject({ rounds: 1, firstInput: null, mostInput: null, cached: null, output: 0 });
});

test("a call's tokens by part: its provider's count shared as the characters are; unknown when it counted none", () => {
  const call = turn().calls[0]!;
  expect(partTokens(call)).toEqual({ system: 1000, tools: 6000, memory: 1000, context: 500, history: 1000, turn: 500 });
  expect(partTokens({ ...call, usage: null })).toBeNull();
});

test("a rank is one of the values: p50 the lower middle, p95 of twenty the nineteenth, none of none", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
  expect([rank(twenty, 0.5), rank(twenty, 0.95), rank(twenty, 1), rank([7], 0.95), rank([], 0.5)]).toEqual([10, 19, 20, 7, null]);
});

test("the table: a row a turn, what is typical against the targets, what was waited for, and the tokens by part", () => {
  const lines = feelLines({ node: "ultra", turns: [turn(), turn({ how: "look", state: "stopped", calls: [], tools: [{ name: "connectors", call: 0, at: 5, ms: 12, ok: false, chars: 1 }], word: null, end: 900, waits: {} })] });
  const text = lines.join("\n");
  expect(lines[0]).toBe("Your last 2 turns on ultra, the newest first. Times are from your message.");
  expect(text).toContain("12-01 01:13");
  const row = lines.find((l) => l.includes("stand-in/m"))!;
  for (const said of ["0.12 s", "0.60 s", "2.50 s", "6.01 s", "10.0k", "14.0k", "75 %", "team 0.18 s"]) expect(row).toContain(said);
  const stopped = lines.find((l) => l.includes("look, stopped"))!;
  expect(stopped).toContain("none");
  expect(stopped).toContain("connectors 0.01 s failed");
  expect(text).toMatch(/first word +2\.50 s +2\.50 s +2\.50 s +1\.50 s at p50, 3\.00 s at p95/);
  // (A turn that was stopped says nothing of how long an answer takes.)
  expect(text).toMatch(/\nend +6\.01 s +6\.01 s +6\.01 s +5\.00 s for a simple answer/);
  expect(text).toContain("Waited before a model was asked, at p50: archive 0.09 s (most 0.09 s, 1 turn).");
  expect(text).toContain("10.0k (the target: under 8.0k): system 1.0k, tools 6.0k, memory 1.0k, context 500, history 1.0k, turn 500.");
  // A line is as wide as it has to be and no more, and none ends in blanks.
  for (const line of lines) expect(line).toBe(line.trimEnd());
  expect(feelLines({ node: "ultra", turns: [] })).toEqual(["ultra has answered no chat of yours since it began to count (a turn is counted as it ends)."]);
  expect(feelLines({ node: "ultra", turns: [turn({ calls: [{ ...turn().calls[0]!, usage: null }] })] }).at(-1)).toBe("No provider said what its calls came to in tokens.");
});

test("a kept turn is read strictly: an unknown state, a negative time or a tool's name that is words is refused", () => {
  expect(ChatFeel.safeParse(turn()).success).toBe(true);
  expect(ChatFeel.safeParse({ ...turn(), state: "fine" }).success).toBe(false);
  expect(ChatFeel.safeParse({ ...turn(), end: -1 }).success).toBe(false);
  expect(ChatFeel.safeParse(turn({ tools: [{ name: "Tell me a secret", call: 0, at: 0, ms: 0, ok: true, chars: 0 }] })).success).toBe(false);
});
