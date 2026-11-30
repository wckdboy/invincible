import { describe, expect, test } from "bun:test";
import { AT_ONCE, Slots } from "./slots.ts";

describe("the requests a page has with its node at once", () => {
  const never = () => new Error("late");

  test("are as many as fit, the rest in turn as each is given back, once each", async () => {
    expect(AT_ONCE).toBe(5);
    const slots = new Slots(2);
    const [a, b] = [await slots.take(undefined, null, never), await slots.take(undefined, null, never)];
    const order: string[] = [];
    const c = slots.take(undefined, null, never).then((give) => (order.push("c"), give));
    const d = slots.take(undefined, null, never).then((give) => (order.push("d"), give));
    await Bun.sleep(5);
    expect(order).toEqual([]);
    a();
    a();
    await c;
    await Bun.sleep(5);
    expect(order).toEqual(["c"]);
    b();
    (await c)();
    (await d)();
    expect(order).toEqual(["c", "d"]);
  });

  test("one that waits too long, or is called off, fails and takes nobody's turn", async () => {
    const slots = new Slots(1);
    const a = await slots.take(undefined, null, never);
    const stop = new AbortController();
    const off = slots.take(stop.signal, null, never).catch((e: DOMException) => e.name);
    const late = slots.take(undefined, 10, () => new Error("not sent")).catch((e: Error) => e.message);
    const next = slots.take(undefined, null, never);
    stop.abort();
    expect(await off).toBe("AbortError");
    expect(await late).toBe("not sent");
    a();
    (await next)();
    expect(await slots.take(undefined, 10, never)).toBeFunction();
    const gone = new AbortController();
    gone.abort();
    expect(await slots.take(gone.signal, null, never).catch((e: DOMException) => e.name)).toBe("AbortError");
  });
});
