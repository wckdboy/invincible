import { describe, expect, test } from "bun:test";
import { pageAsk } from "./page-ask.ts";

/* A page a server asks you to open: where it is, said first; a host in punycode warned of. */

describe("a page to open, as its card says it", () => {
  test("who asks, where it is, and the one button that opens it", () => {
    expect(pageAsk({ label: "Billing" }, { address: "https://billing.example.test/upgrade?plan=team", origin: "https://billing.example.test", host: "billing.example.test", punycode: false })).toEqual({
      title: "Billing asks you to open a page",
      where: "Opens a page at billing.example.test",
      open: "Open billing.example.test",
      warning: null,
    });
  });

  test("a host in punycode is warned of", () => {
    expect(pageAsk({ label: "Pay" }, { address: "https://xn--pypal-4ve.example.test/", origin: "https://xn--pypal-4ve.example.test", host: "xn--pypal-4ve.example.test", punycode: true }).warning).toBe(
      "xn--pypal-4ve.example.test is written in punycode: it can look like another site's address. Open it only if you expected Pay to send you there.",
    );
  });
});
