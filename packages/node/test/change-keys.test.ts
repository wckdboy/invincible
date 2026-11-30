import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CHANGE_KEPT_MS, newChangeKey } from "@invincible/core";
import { ChangeKeyError, ChangeKeys } from "../src/change-keys.ts";

/* What a node remembers of the changes it was asked for with a key (change-keys.ts). */

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const said = (error: unknown) => (error instanceof Refused ? { status: error.status, error: error.message } : { status: 500, error: "internal error" });

function fixture(db = new Database(":memory:")) {
  let now = 1_000_000;
  const kept = new ChangeKeys(db, { now: () => now });
  const keys = { once: (who: string, key: string, route: string, input: unknown, work: () => unknown) => kept.once({ who, key, route, input }, work, said) };
  return { db, keys, pass: (ms: number) => (now += ms) };
}

describe("the node's memory of keyed changes", () => {
  test("answers a repeat with the first one's result and never does the work again, for a day", async () => {
    const { keys, pass } = fixture();
    const key = newChangeKey();
    let done = 0;
    const work = async () => ({ n: ++done });
    expect(await keys.once("client:d1", key, "give", { goal: "a" }, work)).toEqual({ n: 1 });
    pass(CHANGE_KEPT_MS - 1);
    expect(await keys.once("client:d1", key, "give", { goal: "a" }, work)).toEqual({ n: 1 });
    pass(2);
    expect(await keys.once("client:d1", key, "give", { goal: "a" }, work)).toEqual({ n: 2 });
  });

  test("a repeat while the first still runs waits for it", async () => {
    const { keys } = fixture();
    const key = newChangeKey();
    let done = 0;
    let end: (v: unknown) => void = () => {};
    const work = () => (done++, new Promise((resolve) => (end = resolve)));
    const both = Promise.all([keys.once("client:d1", key, "give", {}, work), keys.once("client:d1", key, "give", {}, work)]);
    await Bun.sleep(5);
    end({ id: "t1" });
    expect(await both).toEqual([{ id: "t1" }, { id: "t1" }]);
    expect(done).toBe(1);
  });

  test("a refusal is kept with its status and words, an unexpected failure without its inside", async () => {
    const { keys, db } = fixture();
    const [a, b] = [newChangeKey(), newChangeKey()];
    let done = 0;
    const no = async () => {
      done++;
      throw new Refused(409, "the room is closed");
    };
    for (let n = 0; n < 2; n++) expect(await keys.once("client:d1", a, "post", {}, no).catch((e: ChangeKeyError) => [e.status, e.message])).toEqual([409, "the room is closed"]);
    expect(done).toBe(1);
    const broke = async () => {
      throw new Error("SQLITE_FULL: an inside word");
    };
    expect(await keys.once("client:d1", b, "post", {}, broke).catch((e: Error) => e.message)).toBe("SQLITE_FULL: an inside word");
    expect(await keys.once("client:d1", b, "post", {}, broke).catch((e: ChangeKeyError) => [e.status, e.message])).toEqual([500, "internal error"]);
    expect(JSON.stringify(db.query("SELECT * FROM change_keys").all())).not.toContain("inside word");
  });

  test("a change under way as the node stopped isn't done again: its repeat is told it may have gone through", async () => {
    const { keys, db } = fixture();
    const key = newChangeKey();
    void keys.once("client:d1", key, "call", {}, () => new Promise(() => {}));
    const again = fixture(db).keys;
    let done = 0;
    const answer = await again.once("client:d1", key, "call", {}, async () => ++done).catch((e: ChangeKeyError) => e);
    expect(answer).toMatchObject({ status: 409 });
    expect((answer as Error).message).toContain("may have gone through");
    expect(done).toBe(0);
  });

  test("a key is one caller's, for one change", async () => {
    const { keys } = fixture();
    const key = newChangeKey();
    let done = 0;
    const work = async () => ++done;
    await keys.once("client:d1", key, "post", { text: "a" }, work);
    expect(await keys.once("client:d2", key, "post", { text: "a" }, work)).toBe(2);
    for (const [route, input] of [["post", { text: "b" }], ["give", { text: "a" }]] as const) expect(await keys.once("client:d1", key, route, input, work).catch((e: ChangeKeyError) => e.status)).toBe(409);
    // (The same change, its fields in another order, is the same change.)
    const two = newChangeKey();
    await keys.once("client:d1", two, "post", { room: "r", text: "a" }, work);
    expect(await keys.once("client:d1", two, "post", { text: "a", room: "r" }, work)).toBe(3);
    expect(done).toBe(3);
  });

  test("a plain value's work and an answer of nothing are kept as well", async () => {
    const { keys } = fixture();
    const key = newChangeKey();
    expect(await keys.once("admin:d1", key, "post", {}, () => undefined)).toBeUndefined();
    expect(await keys.once("admin:d1", key, "post", {}, () => "never")).toBeUndefined();
  });
});
