import { expect, test } from "bun:test";
import { perAction, RunTimes, spreadOf, timingOf } from "./timing.ts";

/*
 * A run's time per action (timing.ts), from its timeline: each model call as asked, sent past the pacer and ended; each
 * command the loop ran, with the model's actions in it (none: the loop's own picture or tree).
 */

/** A clock the test moves. */
function clock() {
  let now = 0;
  return { now: () => now, to: (ms: number) => void (now = ms) };
}

test("each action's share of its turn, end to end and past the pacer's wait; a command's own run over its actions; a model call; a look apart", () => {
  const c = clock();
  const times = new RunTimes(c.now);
  // Turn 1: asked at 0, sent at 1000 (the pacer's second), answered at 3000; the loop's picture, the model's command
  // with two actions, the loop's picture after it.
  let ended = times.asked();
  times.sending((async () => new Response("")) as unknown as typeof fetch)("http://192.0.2.10/x");
  c.to(3000);
  ended();
  let done = times.command(0, false);
  c.to(3100);
  done();
  done = times.command(2, false);
  c.to(3600);
  done();
  done = times.command(0, false);
  c.to(3700);
  done();
  // Turn 2: asked at 3700 and sent at once, answered at 5700; a look of its own, 6 s.
  ended = times.asked();
  void times.sending((async () => new Response("")) as unknown as typeof fetch)("http://192.0.2.10/x");
  c.to(5700);
  ended();
  done = times.command(1, true);
  c.to(11_700);
  done();
  // Turn 3: the reviewer, asked of no model (nothing sent): no call, and nothing of the turns.
  ended = times.asked();
  ended();
  // (The first call was sent at 0, as the pacer let it: its wait is shown with the clock moved before it is sent.)
  times.calls[0]!.sent = 1000;
  const each = perAction(times.timeline());
  expect(each).toEqual({
    action: [3700 / 2, 3700 / 2, 8000],
    unpaced: [2700 / 2, 2700 / 2, 8000],
    own: [250, 250],
    call: [2000, 2000],
    pacer: [1000, 0],
    look: [6000],
  });
  expect(timingOf(each)).toEqual({
    action: { median: 1850, p90: 6770, n: 3 },
    unpaced: { median: 1350, p90: 6670, n: 3 },
    own: { median: 250, p90: 250, n: 2 },
    call: { median: 2000, p90: 2000, n: 2 },
    pacer: { median: 500, p90: 900, n: 2 },
    look: { median: 6000, p90: 6000, n: 1 },
  });
});

test("a spread is its median and its 90th percentile, between the samples where it falls; none for no samples", () => {
  expect(spreadOf([5, 1, 4, 2, 3])).toEqual({ median: 3, p90: 5, n: 5 });
  expect(spreadOf([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({ median: 6, p90: 9, n: 10 });
  expect(spreadOf([])).toBeNull();
  expect(timingOf(perAction({ calls: [], commands: [] }))).toEqual({ action: null, unpaced: null, own: null, call: null, pacer: null, look: null });
});
