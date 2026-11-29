import type { Receipt } from "../lib/receipt.ts";
import { h } from "./dom.ts";
import { icon } from "./icons.ts";

/**
 * A receipt (lib/receipt.ts), as one card: what was done with its mark, what it was in a line, then each fact on its own
 * row (its label an eyebrow; its value a machine value in mono, else the sans with tabular figures), and its link. Filled one step off the page, never outlined; red
 * only where it failed. Still: nothing in it moves.
 */
export function receiptCard(receipt: Receipt, more?: HTMLElement | null): HTMLElement {
  return h(
    "section",
    { class: "receipt", "data-passed": String(receipt.passed), "aria-label": receipt.line ? `${receipt.title}: ${receipt.line}` : receipt.title },
    h("div", { class: "receipt-head" }, h("span", { class: "receipt-mark", "aria-hidden": "true" }, icon(receipt.passed ? "check" : "x", { size: 12 })), h("strong", {}, receipt.title)),
    receipt.line ? h("p", { class: "receipt-line" }, receipt.line) : null,
    receipt.rows.length ? h("dl", { class: "receipt-rows" }, ...receipt.rows.flatMap((row) => [h("dt", { class: "eyebrow" }, row.label), h("dd", { class: row.tech ? "tech" : "tnum" }, row.value)])) : null,
    more ?? null,
    receipt.link ? h("a", { class: "btn sm receipt-link", href: receipt.link.url, target: "_blank", rel: "noopener noreferrer" }, icon("external", { size: 14 }), h("span", {}, receipt.link.text)) : null,
  );
}
