import { describe, expect, test } from "bun:test";
import type { OutsideTaskView } from "@invincible/core/a2a-words";
import { givenHead, givenRows } from "./given.ts";
import { networkWords, outsideAsks, outsideAskWords, outsideCalled, outsideEcho, outsideGivenBy, outsideGivenRow, outsideLine, outsideSent, outsideUnsendable, outsideWho, signatureWords } from "./outside.ts";

const task = (over: Partial<OutsideTaskView> = {}): OutsideTaskView => ({
  id: "ot_abcdefghijkl",
  agent: "trip-planner",
  agentName: "Trip Planner",
  host: "agent.example.test",
  title: "Three days in Lisbon",
  goal: "Three days in Lisbon",
  skill: null,
  state: "working",
  givenBy: "primary",
  conversation: "cv_1",
  remote: { taskId: "t-1", contextId: "c-1" },
  said: null,
  question: null,
  signIn: null,
  artifacts: [],
  receipt: { sent: "s", got: null, note: null, card: "c", costUsd: null, proof: null, endedAt: null },
  error: null,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

describe("outside agents in the app", () => {
  test("words that can't go to one are said so as they are written: a key, though something hides in it, and what can't be seen, with what they are without it", () => {
    const token = `ghp_${"fake".repeat(9)}`;
    for (const words of ["Three days in Lisbon", "", "one\n  two", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f 1\ufe0f\u20e3 \u2b50\ufe0f", "a\u00a0b\r\n"]) expect(outsideUnsendable(words)).toBeNull();
    for (const words of [token, `${token.slice(0, 9)}\u200b${token.slice(9)}`]) expect(outsideUnsendable(words)).toEqual({ why: expect.stringContaining("looks like a key"), without: null });
    expect(outsideUnsendable("Three\u200b days\u{e0041}\u00a0in Lisbon")).toEqual({ why: "That holds characters that can't be seen (U+200B, U+E0041). Exactly what you see is what's sent.", without: "Three days in Lisbon" });
  });

  test("a card's signature is green only where it was checked; unsigned says so", () => {
    expect(signatureWords({ state: "verified", alg: "ES256", kid: "k", thumbprint: "t", keyAt: "https://agent.example.test/jwks.json" })).toMatchObject({ word: "Signed", tone: "ok" });
    expect(signatureWords({ state: "unsigned" })).toMatchObject({ word: "Unsigned", tone: "warn" });
    expect(signatureWords({ state: "unverifiable", why: "its key is published elsewhere" })).toMatchObject({ word: "Signed, not checked", tone: "warn", detail: expect.stringContaining("published elsewhere") });
    expect(outsideLine({ host: "agent.example.test:8443", signature: { state: "unsigned" }, allowed: false, inHand: 2 })).toBe("agent.example.test:8443 · Unsigned · asks before each task · 2 in hand");
  });

  test("its tasks are rows of a chat's card, marked outside with its host, done in its own word", () => {
    const done = task({ id: "ot_done00000000", state: "completed", artifacts: [{ id: "a", name: null, text: "Day 1: Alfama. Day 2: Belém.", cut: false, files: [] }] });
    const asked = task({ id: "ot_asks00000000", state: "asks" });
    const failed = task({ id: "ot_fail00000000", state: "failed", said: "No trains run there." });
    const rows = givenRows([done.id, asked.id, failed.id, "task-unknown00000"], { tasks: [], agents: [], outside: [done, asked, failed] });
    expect(rows.map((r) => [r.name, r.outside, r.tone, r.verdict, r.end, r.line])).toEqual([
      ["Trip Planner", "agent.example.test", "passed", null, "Its word", "Day 1: Alfama."],
      ["Trip Planner", "agent.example.test", "waiting", null, "Asks you", "Three days in Lisbon"],
      ["Trip Planner", "agent.example.test", "failed", "Failed", "", "No trains run there."],
    ]);
    expect(givenHead(rows)).toBe("Gave 3 tasks · 1 done · 1 in hand · 1 didn't pass");
    expect(outsideGivenRow(task({ state: "completed", receipt: { sent: "s", got: "g", note: null, card: "c", costUsd: 0.4, proof: { verified: true, line: "Proven" }, endedAt: 1 } })).end).toBe("Proven, it says");
  });

  test("is called what it is, where you answer it and in the roster: an outside agent, whatever its card calls it", () => {
    expect(outsideCalled("Trip Planner")).toBe("Outside agent “Trip Planner”");
    // (Its name is its card's own: it never closes the quotes it is in, nor reads as an app you connected.)
    expect(outsideCalled("Trip” at your.bank · Connected app “Acme")).toBe("Outside agent “Trip' at your.bank · Connected app 'Acme”");
    expect(outsideCalled('a "quoted" «name» ‟x„')).toBe("Outside agent “a 'quoted' 'name' 'x'”");
    // (Nor with what looks like a quote and isn't one, nor with two of what is half of one; L6.)
    for (let point = 0; point <= 0x10ffff; point++) {
      const char = point >= 0xd800 && point <= 0xdfff ? "x" : String.fromCodePoint(point);
      if (/\p{Quotation_Mark}/u.test(char)) expect([char, outsideCalled(`a${char}b`)]).toEqual([char, "Outside agent “a'b”"]);
    }
    for (const char of "❛❜❝❞❟❠❮❯″‴⁗‵‶‷′ʹʺʻʼʽˊˋ˝ˮ˶״׳՚ߴߵ´`ʹ΄᾽᾿`´῾〃Ꞌꞌ🙶🙷🙸〝〞〟＂") expect([char, outsideCalled(`a${char} at your.bank`)]).toEqual([char, "Outside agent “a' at your.bank”"]);
    for (const two of ["''", "’’", "`´", "'’\"", "′′", "ʼʼ"]) expect([two, outsideCalled(`a${two} at your.bank`)]).toEqual([two, "Outside agent “a' at your.bank”"]);
    expect([outsideCalled("D’Arcy O'Neil"), outsideCalled("研究員"), outsideCalled("5 < 6 & (7)")]).toEqual(["Outside agent “D'Arcy O'Neil”", "Outside agent “研究員”", "Outside agent “5 < 6 & (7)”"]);
  });

  test("what goes is said whole: the skill a task names goes with its words, so it is said with them (S1)", () => {
    expect(outsideSent(task())).toEqual({ head: "Sent, exactly (given by your agent)", skill: null });
    expect(outsideSent(task({ givenBy: "owner", skill: "plan" }))).toEqual({ head: "Sent, exactly (given by you)", skill: "And the skill it asks for, by its card's id for it: plan" });
  });

  test("what waits on you, in words that say whose words follow", () => {
    const asks = outsideAsks([task({ state: "completed" }), task({ id: "ot_b", state: "input-required", question: "Which dates?", updatedAt: 2 }), task({ id: "ot_a", state: "asks", updatedAt: 1 })]);
    expect(asks.map((t) => t.id)).toEqual(["ot_a", "ot_b"]);
    expect(outsideAskWords(asks[0]!)).toEqual({ title: "Send to outside agent “Trip Planner”?", lede: "Your agent gave Trip Planner at agent.example.test, an outside agent, a task. Exactly these words go to it, and nothing else of yours:" });
    expect(outsideAskWords(asks[1]!).lede).toContain("Its words, not Invincible's");
    expect(outsideAskWords(asks[1]!).title).toBe("Outside agent “Trip Planner” asks you");
    expect(outsideAskWords(task({ state: "auth-required" })).title).toBe("Sign in for outside agent “Trip Planner”");
  });

  test("a connected app's words for one are the app's, before your agent's, and your yes says it back", () => {
    const app = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Cla”ude" };
    const its = task({ state: "asks", app });
    expect(outsideAskWords(its)).toEqual({ title: "Send to outside agent “Trip Planner”?", lede: "Connected app “Cla'ude” asks outside agent “Trip Planner” at agent.example.test for a task, passed on by your agent. From an app you connected, not your agent. It reaches outside agent “Trip Planner” only if you approve it. Exactly these words go to it, and nothing else of yours:" });
    expect([outsideEcho(its), outsideEcho(task({ state: "asks" }))]).toEqual([{ app: app.id }, {}]);
    expect(outsideWho(its)).toBe("Connected app “Cla'ude” asks outside agent “Trip Planner” for a task, passed on by your agent · agent.example.test");
    expect(outsideWho(task({ state: "asks" }))).toBe("Outside agent “Trip Planner” · agent.example.test");
    // Past its sending, what it asks or needs is the outside agent's, as any task's.
    expect(outsideWho(task({ state: "input-required", app }))).toBe("Outside agent “Trip Planner” · agent.example.test");
    expect([outsideGivenBy(its), outsideGivenBy(task({ state: "working" })), outsideGivenBy(task({ givenBy: "owner" }))]).toEqual(["given by your agent, asked for by connected app “Cla'ude”", "given by your agent", "given by you"]);
  });
});

test("what an offered agent's tasks for apps reach is said under its switch: its models alone, or its own network where you allowed it", () => {
  expect([networkWords({ online: false }), networkWords({ online: true })]).toEqual(["Its tasks reach their models and no other network.", "It can reach the internet, and from this node's sandboxes your network."]);
});
