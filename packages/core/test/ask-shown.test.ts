import { expect, test } from "bun:test";
import { type ActionView, askShown, type ShownAsk } from "../src/index.ts";

const ask: ShownAsk = { id: `a_${"k".repeat(22)}`, connector: "forge", tool: "post", class: "outward", target: "POST /posts", args: { text: "0.4 is out — “héllo” \u2028 😀", n: 1.5, deep: { b: [null, true], a: "" } }, by: "arm:threads", why: null, expires: 1_796_100_000_000 };

test("the digest of an ask as it was shown: pinned, whatever order its fields came in", () => {
  // Another program works it out too (the app's own, against this very line): a change here is a change of the contract.
  expect(askShown(ask)).toBe("PC-Yw8OB6mT3__N6z3ZLIzDzxRN0kt9gBvI_-sp3nhA");
  expect(askShown(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(ask).reverse()))) as ShownAsk)).toBe(askShown(ask));
});

test("every part of it that is shown is in it, and nothing that moves by itself", () => {
  const changes: Partial<ActionView>[] = [{ id: `a_${"j".repeat(22)}` }, { connector: "other" }, { tool: "read" }, { class: "read" }, { target: "GET /posts" }, { args: { ...ask.args, text: "0.4 is out" } }, { args: { ...ask.args, deep: { a: "", b: [true, null] } } }, { by: "arm:primary" }, { why: "" }, { expires: ask.expires + 1 }, { app: { id: "ag_x", name: "An app" } }, { app: { id: "ag_x", name: "Another" } }, { before: "one like it may have gone through" }];
  const all = [ask, ...changes.map((change) => ({ ...ask, ...change }))].map(askShown);
  expect(new Set(all).size).toBe(all.length);
  expect(askShown({ ...ask, state: "approved", requestedAt: "9", node: "n_x", receipt: "x" } as unknown as ShownAsk)).toBe(askShown(ask));
});
