import { describe, expect, test } from "bun:test";
import { events } from "../src/a2a/net.ts";

/** A response whose body comes in these pieces, and how many were asked for. */
function pieces(next: (i: number) => string | null) {
  let asked = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = next(asked++);
      if (piece === null) return controller.close();
      controller.enqueue(new TextEncoder().encode(piece));
    },
  });
  return { response: new Response(body), asked: () => asked };
}
const OPTS = { eventCap: 1024 * 1024, totalCap: 16 * 1024 * 1024, idleMs: 10_000 };
const all = async (response: Response) => {
  const out: string[] = [];
  for await (const event of events(response, OPTS)) out.push(event);
  return out;
};

describe("a stream of server-sent events", () => {
  test("is read as they come, however its lines are cut and ended, comments passed over", async () => {
    const said = ": beat\n\ndata: one\r\n\r\nevent: x\ndata: two\ndata: lines\n\ndata:three\n";
    for (const at of [1, 2, 3, 7, 1000]) {
      expect([at, await all(pieces((i) => said.slice(i * at, (i + 1) * at) || null).response)]).toEqual([at, ["one", "two\nlines", "three"]]);
    }
  });

  test("an event's lines are bounded together, not one by one: past its cap it is refused, the rest unread", async () => {
    const line = `data: ${"x".repeat(1018)}\n`;
    const p = pieces((i) => (i < 8 * 1024 ? line : null));
    await expect(all(p.response)).rejects.toThrow("larger than one may be");
    expect(p.asked()).toBeLessThan(1100);
  });

  test("a line that never ends is refused at the same cap", async () => {
    const p = pieces((i) => (i < 8 * 1024 ? "x".repeat(1024) : null));
    await expect(all(p.response)).rejects.toThrow("larger than one may be");
    expect(p.asked()).toBeLessThan(1100);
  });
});
