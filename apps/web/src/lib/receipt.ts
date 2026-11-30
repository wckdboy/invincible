import { appName } from "@invincible/core/app-ask";
import type { ActionView } from "@invincible/core";
import { boundWord, costOf, type Prices, spendTotal, type UsageLine } from "@invincible/core/spend";
import type { TeamTask } from "@invincible/core/team";
import { agentOfCaller } from "./roster.ts";
import { proofLine, workedFor } from "./steps.ts";
import { shippedLine } from "./task-card.ts";
import { moneyWords } from "./usage.ts";

/*
 * A receipt: after an approval or a ship, one card saying what was done, by whom, with what proof and at what cost (the
 * owner's mockups, as inspiration, 29 November 2026). Pure (no DOM), held by the vectors' `receipts`, so the apps say
 * the same. Drawn by ui/receipt.ts: in a task's thread and under the card of the tasks a chat gave (a ship), and in Needs
 * you's recent decisions (an approval that was sent, or failed).
 */

export interface ReceiptRow {
  label: string;
  value: string;
  /** A machine value (a repository, a machine's status line): the mono face (DESIGN.md, Type). */
  tech: boolean;
}

export interface Receipt {
  /** What was done: "Pull request opened", "Sent", "Failed". */
  title: string;
  passed: boolean;
  /** What it was, in a line: "#128 · Restore the last workspace", "github.create_pull_request → acme/polykrom". */
  line: string | null;
  rows: ReceiptRow[];
  link: { url: string; text: string } | null;
}

/** owner/repo from a pull request's or a branch's address on GitHub (null: elsewhere). */
const repoOf = (url: string): string | null => /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)\/(pull\/\d+|tree\/)/.exec(url)?.[1] ?? null;


/** What a shipped task cost, as its receipt says it: the figure at your prices against its budget where its calls'
 * spend is known; else what isn't known yet, beside its budget ("not counted yet · budget $3.00"; "no price yet" for a
 * model you have no price for), never "spend unknown of $3.00"; then how long it ran. */
export function receiptCost(task: Pick<TeamTask, "record" | "budgetUsd">, prices: Prices): string {
  const budget = task.budgetUsd !== undefined ? moneyWords(task.budgetUsd) : null;
  const record = task.record;
  if (!record) return ["not counted yet", budget ? `budget ${budget}` : null].filter(Boolean).join(" · ");
  const spent = record.spent as readonly UsageLine[];
  const total = spendTotal(spent);
  const cost = costOf(spent, prices);
  const known = total.calls > 0 && total.unknown < total.calls && !cost.unpriced.length;
  const money = !total.calls ? "no model calls" : total.unknown === total.calls ? "not counted yet" : cost.unpriced.length ? "no price yet" : `${boundWord(!cost.complete, cost.atMost)}${moneyWords(cost.usd)}${budget ? ` of ${budget}` : ""}`;
  const ran = record.endedAt - record.startedAt;
  return [money, !known && budget ? `budget ${budget}` : null, ran >= 500 ? workedFor(ran) : null].filter(Boolean).join(" · ");
}

/** A task's work shipped as a pull request: its number and title, whose work it was, its proof, what it cost (where
 * your prices are known: null, not yet) and its repository. Null: not shipped. */
export function shipReceipt(task: Pick<TeamTask, "title" | "shipped" | "status" | "verified" | "record" | "error" | "budgetUsd">, agent: string, prices: Prices | null): Receipt | null {
  const shipped = task.shipped;
  if (!shipped) return null;
  const proof = proofLine(task);
  const cost = prices ? receiptCost(task, prices) : "";
  const repo = repoOf(shipped.url);
  // Where it went, in the ship mark's own words (lib/task-card.ts shippedLine, held by the vectors' ship.marks): its pull
  // request where the node's mark names one ("Pull request #128"), else its branch, sent ("Sent: its branch").
  const went = shippedLine(task)!;
  return {
    title: went.text,
    passed: true,
    line: task.title,
    rows: [
      { label: "Work", value: `${agent}'s`, tech: false },
      ...(proof ? [{ label: "Proof", value: proof, tech: false }] : []),
      // (Money and a time: the sans, with tabular figures. Its repository is the machine value here.)
      ...(cost ? [{ label: "Cost", value: cost, tech: false }] : []),
      ...(repo ? [{ label: "Where", value: repo, tech: true }] : []),
    ],
    link: { url: went.url, text: shipped.pull === false ? "Open its branch" : "Open pull request" },
  };
}

/** Who asked for an action, as a person says it: an agent by its name, a loop, a run, an arm or a node of yours by
 * theirs, else your agent. */
function askedBy(by: string, agent: (id: string) => string | null): string {
  const own = agentOfCaller(by);
  if (own) return agent(own) ?? own;
  const [kind, ...rest] = by.split(":");
  const who = rest.join(":");
  const words: Record<string, string> = { loop: "the loop", run: "the run", arm: "the arm", node: "the node" };
  return words[kind!] && who ? `${words[kind!]} ${who}` : "your agent";
}

/** An approval that was sent (or failed, or may have gone through): what it did and to what, who asked, who approved it, and
 * the first line of its receipt as proof, or why nobody knows. Null: not sent (waiting, declined, expired, lapsed, or
 * approved and on its way). */
export function actionReceipt(action: ActionView, names: { device: (id: string) => string | null; agent: (id: string) => string | null }): Receipt | null {
  if (action.state !== "done" && action.state !== "failed") return null;
  const approved = action.order
    ? `by your standing order “${action.order.label}”`
    : action.self
      ? "by your agent itself, as its to approve"
      : action.decidedVia && names.device(action.decidedVia)
        ? `by you, from ${names.device(action.decidedVia)}`
        : "by you";
  const proof = (action.receipt ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const unknown = action.outcome === "unknown";
  return {
    title: action.state === "done" ? "Sent" : unknown ? "It may have gone through" : "Failed",
    passed: action.state === "done",
    line: `${action.connector}.${action.tool} → ${action.target}`,
    rows: [
      { label: "Asked by", value: action.app ? `${appName(action.app.name)} (outside app)` : askedBy(action.by, names.agent), tech: false },
      { label: "Approved", value: approved, tech: false },
      ...(proof ? [unknown ? { label: "Why", value: proof.replace(/^outcome unknown: /, "").slice(0, 200), tech: false } : { label: "Proof", value: proof.slice(0, 200), tech: true }] : []),
      // What you said with your answer; for one you edited, which it was sent as; for one it approved itself, why.
      ...(action.note ? [{ label: "Said", value: action.note, tech: false }] : []),
    ],
    link: null,
  };
}
