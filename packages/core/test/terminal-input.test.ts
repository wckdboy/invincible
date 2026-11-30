import { expect, test } from "bun:test";
import { CHANGE_KEY } from "../src/change-key.ts";
import { inputQueue, type TerminalInput } from "../src/terminal-input.ts";

/* What is typed into a terminal reaches it in order: one request at a time, what comes meanwhile next, together. */

function node() {
  const sent: TerminalInput[] = [];
  const waiting: (() => void)[] = [];
  return {
    sent,
    send: (input: TerminalInput) => {
      sent.push(input);
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
    answer: async () => {
      waiting.shift()?.();
      await Bun.sleep(0);
    },
  };
}

test("one request at a time; keys and a size given meanwhile go next, together, the latest size only", async () => {
  const n = node();
  const queue = inputQueue(n.send, () => {});
  queue.type("l");
  queue.type("s");
  queue.resize({ cols: 90, rows: 30 });
  queue.type(" -la\r");
  queue.resize({ cols: 100, rows: 31 });
  expect(n.sent).toEqual([{ data: "l" }]);
  await n.answer();
  expect(n.sent).toEqual([{ data: "l" }, { data: "s -la\r", size: { cols: 100, rows: 31 } }]);
  await n.answer();
  await queue.idle();
  expect(n.sent).toHaveLength(2);
});

test("a paste larger than one request goes in pieces, in order", async () => {
  const n = node();
  const queue = inputQueue(n.send, () => {});
  queue.type("x");
  queue.type("y".repeat(70_000));
  await n.answer();
  await n.answer();
  await n.answer();
  expect(n.sent.map((s) => s.data?.length)).toEqual([1, 65_536, 70_000 - 65_536]);
});

test("a request that fails is told, and nothing more is sent after it", async () => {
  const failures: unknown[] = [];
  let calls = 0;
  const queue = inputQueue(async () => {
    calls++;
    throw new Error("the terminal's shell has ended");
  }, (error) => failures.push(error));
  queue.type("a");
  await queue.idle();
  queue.type("b");
  await queue.idle();
  expect(calls).toBe(1);
  expect(failures).toHaveLength(1);
});

/* A request whose answer was lost: numbered by its typist, it is sent again as it was, and what comes meanwhile waits. */

/** A node that answers as told (`true`: answered, `"lost"`, `"refused"`), and a clock and waits in hand. */
function line(...answers: (true | "lost" | "refused")[]) {
  let now = 0;
  const sent: TerminalInput[] = [];
  const waits: number[] = [];
  const failures: unknown[] = [];
  const during: ((nth: number) => void)[] = [];
  const queue = inputQueue(
    async (input) => {
      sent.push(input);
      during.forEach((what) => what(sent.length));
      await Bun.sleep(0);
      const answer = answers.shift() ?? "lost";
      if (answer !== true) throw new Error(answer);
    },
    (error) => failures.push((error as Error).message),
    {
      lost: (error) => (error as Error).message === "lost",
      now: () => now,
      wait: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    },
  );
  return { queue, sent, waits, failures, during };
}

test("one whose answer was lost is sent again as it was, its number and all; what was typed meanwhile goes after it", async () => {
  const at = line("lost", "lost", true, true);
  at.during.push((nth) => nth === 2 && at.queue.type("s\r"));
  at.queue.type("l");
  at.queue.resize({ cols: 90, rows: 30 });
  await at.queue.idle();
  expect(at.sent.map(({ data }) => data)).toEqual(["l", "l", "l", "s\r"]);
  expect(at.sent.map(({ sent }) => sent?.nth)).toEqual([1, 1, 1, 2]);
  const by = new Set(at.sent.map(({ sent }) => sent?.by));
  expect([by.size, CHANGE_KEY.test([...by][0]!)]).toEqual([1, true]);
  // (The size given meanwhile went with what was typed meanwhile, never into one already sent.)
  expect(at.sent.map(({ size }) => size ?? null)).toEqual([null, null, null, { cols: 90, rows: 30 }]);
  expect([at.waits, at.failures]).toEqual([[500, 1000], []]);
});

test("one that was refused isn't sent again, nor what comes after it", async () => {
  const at = line(true, "lost", "refused");
  at.queue.type("a");
  await at.queue.idle();
  at.queue.type("b");
  await at.queue.idle();
  at.queue.type("c");
  await at.queue.idle();
  expect(at.sent.map(({ data }) => data)).toEqual(["a", "b", "b"]);
  expect(at.failures).toEqual(["refused"]);
});

test("after a minute of no answer it is said, and nothing more is sent", async () => {
  const at = line();
  at.queue.type("a");
  await at.queue.idle();
  at.queue.type("b");
  await at.queue.idle();
  expect(new Set(at.sent.map(({ data }) => data))).toEqual(new Set(["a"]));
  expect(at.waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(60_000);
  expect(at.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(70_000);
  expect(at.failures).toEqual(["lost"]);
});

test("a queue that isn't told which answers are lost numbers nothing and sends nothing twice, as ever", async () => {
  const sent: TerminalInput[] = [];
  const queue = inputQueue(async (input) => (sent.push(input), Promise.reject(new Error("lost"))), () => {});
  queue.type("a");
  await queue.idle();
  expect(sent).toEqual([{ data: "a" }]);
});
