import type { QuestionPage, QuestionView } from "@invincible/core";

/*
 * A page an MCP server asks you to open, mid-call (its URL mode; core's questions.ts): what its card and its row in
 * Needs you say. Its host is said apart and first, since that's where the page is; the whole address under it, so
 * nothing in it is hidden; a host in punycode is warned of, since it can look like another site's. It opens only from
 * your press, in a page of its own.
 */

export interface PageAsk {
  /** The row's and the card's title: who asks, and that it's a page. */
  title: string;
  /** Where it is, said before anything else. */
  where: string;
  /** The button that opens it (yours alone to press). */
  open: string;
  /** Said when its host is in punycode. */
  warning: string | null;
}

export function pageAsk(q: Pick<QuestionView, "label">, page: QuestionPage): PageAsk {
  return {
    title: `${q.label} asks you to open a page`,
    where: `Opens a page at ${page.host}`,
    open: `Open ${page.host}`,
    warning: page.punycode ? `${page.host} is written in punycode: it can look like another site's address. Open it only if you expected ${q.label} to send you there.` : null,
  };
}
