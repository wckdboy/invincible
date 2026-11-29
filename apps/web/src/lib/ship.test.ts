import { describe, expect, test } from "bun:test";
import { shipAnswered, shipOffered, shipOutcome, shipRefused, shipUnderWay } from "./ship";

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

  test("a receipt that names none is said as sent: the node keeps the task unshipped, so no pull request is claimed", () => {
    expect(shipOutcome({ receipt: "Pushed invincible/fix-sync-1a2b; the pull request wasn't opened", url: null, pr: null })).toEqual({
      shipped: null,
      said: "Sent. Its receipt: Pushed invincible/fix-sync-1a2b; the pull request wasn't opened",
    });
    expect(shipOutcome({ receipt: "  ", url: null, pr: null })).toEqual({ shipped: null, said: "Sent. Its receipt names no pull request." });
  });

  test("where it asked first, it waits on your word", () => {
    expect(shipOutcome({ asked: "act-1" })).toEqual({ shipped: null, said: "It waits for your word in Needs you." });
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
