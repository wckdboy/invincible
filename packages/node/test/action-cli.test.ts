import { expect, spyOn, test } from "bun:test";
import type { ActionView, RouteName } from "@invincible/core";
import { actionCommand } from "../src/loop-cli.ts";

/* `invincible action ls` at a terminal, against what the node would answer: what it lists without --all, and how each stands. */

const action = (over: Partial<ActionView>): ActionView => ({
  id: "a_AAAAAAAAAAAAAAAAAAAAAA", connector: "forge", tool: "post", args: {}, class: "outward", target: "POST /posts", by: "loop:x", why: null, node: "n_x" as never,
  requestedAt: `${Date.now().toString(16).padStart(12, "0")}`, expires: Date.now() + 3_600_000, state: "failed", sendBy: null, decidedVia: null, order: null, receipt: null, note: null, self: false, ...over,
});
async function listed(actions: ActionView[], flags: Record<string, string> = {}): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => void lines.push(parts.join(" ")));
  try {
    await actionCommand({ call: async <T,>(_name: RouteName) => ({ actions }) as T } as never, "ls", [], flags as never);
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
}

test("one whose outcome is unknown is listed as that, beside what waits; one that failed isn't", async () => {
  const unknown = action({ id: "a_unknown0000000000000000", outcome: "unknown", receipt: "outcome unknown: no answer came in time (POST /posts). It may have gone through: nothing is sent again by itself" });
  const text = await listed([unknown, action({ id: "a_failed00000000000000000", receipt: "422 no" })]);
  expect(text).toContain("a_unknown0000000000000000");
  expect(text).toMatch(/a_unknown0000000000000000\S*\s+unknown/);
  expect(text).toContain("it may have gone through: look in forge before you send it again");
  expect(text).not.toContain("a_failed");
  expect(await listed([action({ receipt: "422 no" })])).toContain("Nothing is waiting for you");
});
