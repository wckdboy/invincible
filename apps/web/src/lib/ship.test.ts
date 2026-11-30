import { describe, expect, test } from "bun:test";
import { shipAnswered, shipOffered, shipOutcome, shipRefused, shipUnderWay } from "./ship";
import { shippedLine, taskActions } from "./task-card";
import { threadChips } from "./threads";

// The speed agent's find (29 November 2026): Ship it said "Pull request opened" whatever the node answered, and offered
// itself again after an answer that left the task unshipped, so a second tap would send the work twice (inv's ce0b86a8).
describe("what came of Ship it, as the node says it", () => {
  test("a receipt that names a pull request is its receipt, with its link", () => {
    expect(shipOutcome({ receipt: "Opened pull request #12: https://github.com/example/app/pull/12", url: "https://github.com/example/app/pull/12", pr: 12 })).toEqual({
      shipped: { url: "https://github.com/example/app/pull/12", pr: 12 },
      said: "Pull request #12 opened",
    });
    expect(shipOutcome({ receipt: "https://github.com/example/app/pull/7", url: "https://github.com/example/app/pull/7", pr: null })).toEqual({
      shipped: { url: "https://github.com/example/app/pull/7", pr: null },
      said: "Pull request opened",
    });
  });

  test("a receipt that names none is said as sent: no pull request is claimed (the node marks it sent onto its branch)", () => {
    expect(shipOutcome({ receipt: "Pushed invincible/fix-sync-1a2b; the pull request wasn't opened", url: null, pr: null })).toEqual({
      shipped: null,
      said: "Sent. Its receipt: Pushed invincible/fix-sync-1a2b; the pull request wasn't opened",
    });
    expect(shipOutcome({ receipt: "  ", url: null, pr: null })).toEqual({ shipped: null, said: "Sent. Its receipt names no pull request." });
  });

  test("where it asked first, it waits on your word", () => {
    expect(shipOutcome({ asked: "act-1" })).toEqual({ shipped: null, said: "It waits for your word in Needs you." });
  });

  test("one whose outcome is unknown, or that may have gone before it: never said not to have been opened", () => {
    expect(shipRefused("it may have been shipped: outcome unknown: no answer came in time. Look on GitHub before you ship it again")).toBe("It may have been shipped: outcome unknown: no answer came in time. Look on GitHub before you ship it again");
    expect(shipRefused("it may have been shipped already. The same call was sent at 2026-12-01 09:00 UTC")).toBe("It may have been shipped already. The same call was sent at 2026-12-01 09:00 UTC");
  });

  test("refused, the node's own words: nothing was sent", () => {
    expect(shipRefused("not shipped: the connector's key was refused")).toBe("Not opened: not shipped: the connector's key was refused");
  });
});

describe("Ship it is offered once on this device", () => {
  test("never while one is under way, nor again once it was answered; refused, it may be asked again", () => {
    expect(shipOffered("task-a")).toBe(true);
    shipUnderWay("task-a");
    expect(shipOffered("task-a")).toBe(false);
    shipAnswered("task-a", false);
    expect(shipOffered("task-a")).toBe(true);
    shipUnderWay("task-a");
    shipAnswered("task-a", true);
    expect(shipOffered("task-a")).toBe(false);
    expect(shipOffered("task-b")).toBe(true);
  });
});

// The node's mark (the lead's word, 29 November 2026): a ship that went is kept on its task, when, by whom, with or without
// a pull request; its address is always one (the iPhone's apps from before decode it so). Every reader, every shape.
describe("a task's shipped mark, as each kept it", () => {
  const done = { status: "done", verified: true, changes: { artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", files: 2, base: "0000000000000000000000000000000000000000" } } as const;
  const old = { url: "https://github.com/example/app/pull/3", pr: 3 };
  const pulled = { url: "https://github.com/example/app/pull/7", pr: 7, pull: true, at: 1_800_000_000_000, by: "you" as const, device: "dev_phone", receipt: "pull request #7: https://github.com/example/app/pull/7" };
  const sent = { url: "https://github.com/example/app/tree/invincible/units-a1b2c3d4", pr: null, pull: false, at: 1_800_000_000_000, by: "primary" as const, receipt: "pushed invincible/units-a1b2c3d4" };

  test("none: Ship it is offered, and nothing is said of it", () => {
    expect(shippedLine({})).toBeNull();
    expect(taskActions({ ...done })).toEqual(["ship"]);
  });

  test("one kept before the mark (its address and number alone) is a pull request's", () => {
    expect(shippedLine({ shipped: old })).toEqual({ text: "Pull request #3", url: old.url });
    expect(threadChips({ shipped: old }, null).pr).toEqual({ number: 3, url: old.url });
    expect(taskActions({ ...done, shipped: old })).toEqual([]);
  });

  test("a pull request's, marked: the same, its when and who beside", () => {
    expect(shippedLine({ shipped: pulled })).toEqual({ text: "Pull request #7", url: pulled.url });
    expect(threadChips({ shipped: pulled }, null).pr).toEqual({ number: 7, url: pulled.url });
    expect(taskActions({ ...done, shipped: pulled })).toEqual([]);
  });

  test("sent with no pull request named: said as sent, its branch for its address, no pull request's chip, not offered again", () => {
    expect(shippedLine({ shipped: sent })).toEqual({ text: "Sent: its branch", url: sent.url });
    expect(threadChips({ shipped: sent }, null).pr).toBeNull();
    expect(taskActions({ ...done, shipped: sent })).toEqual([]);
  });
});
