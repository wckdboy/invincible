/*
 * One accent a screen (DESIGN.md): the primary actions a place shows at once, as first-load.ts --shots counts them, by
 * their words: each enabled `.btn.primary` on screen and seen (a disabled one is drawn muted, no accent). While a modal
 * sheet is open, only what the top one holds: the page under it is inert and covered (a phone's Proof sheet over its
 * thread's own Ship it… was counted as a second, 30 November 2026). It runs in the page (first-load.ts sends its source
 * there), so it names nothing outside itself.
 */
export function primaryActionsShown(doc: Document, win: Pick<Window, "innerHeight" | "getComputedStyle">): string[] {
  const modal = [...doc.querySelectorAll<HTMLDialogElement>("dialog[open]")].filter((dialog) => dialog.matches(":modal")).at(-1);
  return [...(modal ?? doc).querySelectorAll<HTMLElement>(".btn.primary:not(:disabled)")]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < win.innerHeight && win.getComputedStyle(el).visibility !== "hidden";
    })
    .map((el) => (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40));
}
