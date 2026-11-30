import { describe, expect, test } from "bun:test";
import type { ActionView } from "@invincible/core";
import type { Prices } from "@invincible/core/spend";
import type { TeamTask } from "@invincible/core/team";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actionReceipt, shipReceipt } from "./receipt.ts";
import { givenRows } from "./given.ts";
import { proofSummary } from "./proof.ts";
import { proofOf } from "./steps.ts";

const T0 = 1_764_000_000_000;
const task = (over: Partial<TeamTask> = {}): TeamTask =>
  ({ id: "task-aaaaaaaaaaaa", room: "r", assignee: "ada", title: "Restore the last workspace", goal: "", dependsOn: [], gates: ["bun test"], status: "done", verified: true, progress: "", output: "", error: null, chainId: "c", createdAt: T0, updatedAt: T0, ...over }) as TeamTask;
const record = { startedAt: T0, endedAt: T0 + 372_000, ended: "done" as const, commands: 4, revisions: 0, spent: [{ role: "engineer", model: "stand-in/engineer", calls: 3, unknown: 0, input: 1000, output: 200, cached: 0, reasoning: 0 }], proof: { before: [1], after: [0], review: "pass" as const, sameModel: false } } as unknown as NonNullable<TeamTask["record"]>;
const NONE = { device: () => null, agent: () => null };
const PRICES = { "stand-in/engineer": { input: 3, output: 15 } };

describe("a receipt: what was done, by whom, with what proof and at what cost, in one card", () => {
  test("shipped work: its pull request, whose work it was, its proof and what it cost", () => {
    const shipped = task({ record, budgetUsd: 3, shipped: { url: "https://github.com/acme/polykrom/pull/128", pr: 128 } });
    expect(shipReceipt(shipped, "Ada", PRICES)).toEqual({
      title: "Pull request #128",
      passed: true,
      line: "Restore the last workspace",
      rows: [
        { label: "Work", value: "Ada's", tech: false },
        { label: "Proof", value: "Proven · 1 of 1 gate passed", tech: false },
        // (Money and a time in the sans, with tabular figures: mono is for machine values alone, its repository here.)
        { label: "Cost", value: "$0.0060 of $3.00 · 6m 12s", tech: false },
        { label: "Where", value: "acme/polykrom", tech: true },
      ],
      link: { url: "https://github.com/acme/polykrom/pull/128", text: "Open pull request" },
    });
  });

  test("its cost says what is known: not counted yet beside its budget while its calls' spend isn't, no price yet for a model without one, else the figure", () => {
    const unknown = { ...record, spent: [{ role: "engineer", model: "stand-in/engineer", calls: 3, unknown: 3, input: 0, output: 0, cached: 0, reasoning: 0 }] } as unknown as NonNullable<TeamTask["record"]>;
    const cost = (over: Partial<TeamTask>, prices: Prices = PRICES) => shipReceipt(task({ shipped: { url: "https://github.com/acme/polykrom/pull/128", pr: 128 }, ...over }), "Ada", prices)!.rows.find((row) => row.label === "Cost")?.value;
    expect(cost({ record: unknown, budgetUsd: 3 })).toBe("not counted yet · budget $3.00 · 6m 12s");
    expect(cost({ record, budgetUsd: 3 }, {})).toBe("no price yet · budget $3.00 · 6m 12s");
    expect(cost({ record: { ...record, spent: [] }, budgetUsd: 3 })).toBe("no model calls · budget $3.00 · 6m 12s");
    expect(cost({ record, budgetUsd: 3 })).toBe("$0.0060 of $3.00 · 6m 12s");
    expect(cost({ record })).toBe("$0.0060 · 6m 12s");
  });

  test("a pull request only where the node's shipped mark names one: work sent as a branch (pull false) says so, and absent means a pull request", () => {
    const BRANCH = "https://github.com/acme/polykrom/tree/invincible/restore-last-workspace-x1";
    const branch = shipReceipt(task({ record, shipped: { url: BRANCH, pr: null, pull: false } as TeamTask["shipped"] }), "Ada", PRICES)!;
    expect([branch.title, branch.line, branch.link]).toEqual(["Sent: its branch", "Restore the last workspace", { url: BRANCH, text: "Open its branch" }]);
    expect(branch.rows.find((row) => row.label === "Where")?.value).toBe("acme/polykrom");
    for (const pull of [true, undefined]) {
      const opened = shipReceipt(task({ record, shipped: { url: "https://github.com/acme/polykrom/pull/128", pr: 128, ...(pull === undefined ? {} : { pull }) } as TeamTask["shipped"] }), "Ada", PRICES)!;
      expect([opened.title, opened.line, opened.link?.text]).toEqual(["Pull request #128", "Restore the last workspace", "Open pull request"]);
    }
  });

  test("not shipped: no receipt; prices not known yet: no cost said; a pull request whose number isn't known says its title alone", () => {
    expect(shipReceipt(task(), "Ada", PRICES)).toBeNull();
    const shipped = shipReceipt(task({ record, shipped: { url: "https://example.test/merge/9", pr: null } }), "Ada", null)!;
    expect(shipped.line).toBe("Restore the last workspace");
    expect(shipped.rows.map((row) => row.label)).toEqual(["Work", "Proof"]);
  });

  const action = (over: Partial<ActionView> = {}): ActionView => ({
    id: "a_AAAAAAAAAAAAAAAAAAAAAA", connector: "github", tool: "create_pull_request", args: {}, class: "outward", target: "acme/polykrom", by: "run:task-aaaaaaaaaaaa", why: null, node: "n_x", requestedAt: "", expires: T0, state: "done", sendBy: null, decidedVia: null, order: null,
    receipt: "201 Created\nhttps://github.com/acme/polykrom/pull/128", note: null, self: false, ...over,
  });

  test("an approval that was sent: what it did and to what, who asked, who approved it, and its receipt's first line as proof", () => {
    expect(actionReceipt(action({ decidedVia: "c_phone" }), { device: (id) => (id === "c_phone" ? "Ada's iPhone" : null), agent: () => null })).toEqual({
      title: "Sent",
      passed: true,
      line: "github.create_pull_request → acme/polykrom",
      rows: [
        { label: "Asked by", value: "the run task-aaaaaaaaaaaa", tech: false },
        { label: "Approved", value: "by you, from Ada's iPhone", tech: false },
        { label: "Proof", value: "201 Created", tech: true },
      ],
      link: null,
    });
  });

  test("approved by a standing order, or by your agent itself; failed says so; one not yet sent has no receipt", () => {
    expect(actionReceipt(action({ order: { id: "o", label: "Draft PRs on polykrom" } }), NONE)!.rows[1]).toEqual({ label: "Approved", value: "by your standing order “Draft PRs on polykrom”", tech: false });
    expect(actionReceipt(action({ self: true, by: "primary" }), NONE)!.rows.slice(0, 2)).toEqual([
      { label: "Asked by", value: "your agent", tech: false },
      { label: "Approved", value: "by your agent itself, as its to approve", tech: false },
    ]);
    const failed = actionReceipt(action({ state: "failed", receipt: "422 Unprocessable Entity: a pull request already exists" }), NONE)!;
    expect([failed.title, failed.passed, failed.rows.at(-1)]).toEqual(["Failed", false, { label: "Proof", value: "422 Unprocessable Entity: a pull request already exists", tech: true }]);
    // One whose outcome is unknown is neither sent nor failed: it may have gone through, and says why nobody knows.
    const lost = actionReceipt(action({ state: "failed", outcome: "unknown", receipt: "outcome unknown: no answer came in time (POST /posts). It may have gone through: nothing is sent again by itself" }), NONE)!;
    expect([lost.title, lost.passed, lost.rows.at(-1)]).toEqual(["It may have gone through", false, { label: "Why", value: "no answer came in time (POST /posts). It may have gone through: nothing is sent again by itself", tech: false }]);
    for (const state of ["waiting", "approved", "denied", "expired", "lapsed"] as const) expect(actionReceipt(action({ state }), NONE)).toBeNull();
    // What you said with your answer (or, for one it approved itself, why) is kept on it.
    expect(actionReceipt(action({ note: "Draft only, please." }), NONE)!.rows.at(-1)).toEqual({ label: "Said", value: "Draft only, please.", tech: false });
    // An agent's own call says its name; a loop of yours, its name too.
    expect(actionReceipt(action({ by: "arm:team.0123456789.ada" }), { device: () => null, agent: (id) => (id === "ada" ? "Ada" : null) })!.rows[0]!.value).toBe("Ada");
    expect(actionReceipt(action({ by: "loop:morning" }), NONE)!.rows[0]!.value).toBe("the loop morning");
  });
});

describe("one answer everywhere for where shipped work went (the vectors' ship.marks, core's TeamTaskShipped)", () => {
  // Each mark a node keeps, and what the ship mark's own line says of it (lib/task-card.ts shippedLine), as the vectors hold them.
  const marks = (JSON.parse(readFileSync(join(import.meta.dir, "../../../apple/InvincibleTests/Fixtures/core-vectors.json"), "utf8")) as { ship: { marks: { shipped: TeamTask["shipped"] | null; line: { text: string; url: string } | null }[] } }).ship.marks;

  test("the receipt, the card of the tasks a chat gave and the proof summary each say what the mark's own line says, in every shape", () => {
    expect(marks.length).toBeGreaterThanOrEqual(4);
    for (const { shipped, line } of marks) {
      const shippedTask = task({ record, ...(shipped ? { shipped } : {}) });
      const receipt = shipReceipt(shippedTask, "Ada", PRICES);
      const [row] = givenRows([shippedTask.id], { tasks: [shippedTask], agents: [{ id: "ada", name: "Ada" }] as never[] });
      const summary = proofSummary(shippedTask, proofOf(shippedTask, []));
      if (!line) {
        expect([receipt, row!.shipped, summary.shipped]).toEqual([null, null, null]);
        continue;
      }
      expect([receipt!.title, receipt!.link?.url]).toEqual([line.text, line.url]);
      expect(row!.shipped).toBe(line.text);
      expect(summary.shipped).toEqual(line);
      expect(summary.next).toBe("shipped");
    }
  });
});
