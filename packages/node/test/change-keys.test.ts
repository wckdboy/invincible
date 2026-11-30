import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { CHANGE_KEPT_MS, newChangeKey } from "@invincible/core";
import { ChangeKeyError, ChangeKeys, CHANGES_KEPT } from "../src/change-keys.ts";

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
  const outcome = (who: string, key: string, route: string, input: unknown, work: () => unknown, keep?: (value: unknown) => unknown) => kept.once({ who, key, route, input }, work, said, keep);
  const keys = { once: (who: string, key: string, route: string, input: unknown, work: () => unknown) => outcome(who, key, route, input, work).then(({ value }) => value) };
  return { db, kept, keys, outcome, pass: (ms: number) => (now += ms) };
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
    // (Nobody knows: never taken for a refusal, which a steer's composer would send on as a new message.)
    expect(answer).toMatchObject({ status: 409, unknown: true });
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

  test("a repeat is marked as one, with when the first ended; the first, and one that waited for it, aren't", async () => {
    const { outcome, pass } = fixture();
    const key = newChangeKey();
    let end: (v: unknown) => void = () => {};
    const work = () => new Promise((resolve) => (end = resolve));
    const both = Promise.all([outcome("client:d1", key, "run", {}, work), outcome("client:d1", key, "run", {}, work)]);
    await Bun.sleep(2);
    pass(5_000);
    end({ run: "r1" });
    expect(await both).toEqual([{ value: { run: "r1" }, at: null }, { value: { run: "r1" }, at: null }]);
    pass(60_000);
    expect(await outcome("client:d1", key, "run", {}, work)).toEqual({ value: { run: "r1" }, at: 1_005_000 });
  });

  test("what is kept may be less than what was answered: a repeat has only that", async () => {
    const { outcome, db } = fixture();
    const key = newChangeKey();
    const first = await outcome("client:d1", key, "call", {}, async () => ({ body: "a private line", status: 200 }), () => ({ status: 200 }));
    expect(first.value).toEqual({ body: "a private line", status: 200 });
    expect((await outcome("client:d1", key, "call", {}, async () => "never")).value).toEqual({ status: 200 });
    expect(JSON.stringify(db.query("SELECT * FROM change_keys").all())).not.toContain("private line");
  });

  test("one device's are so many at most, the oldest going first; one under way stays, and another's are its own", async () => {
    const { keys, db, pass } = fixture();
    const rows = (who: string) => (db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM change_keys WHERE who = ?").get(who) as { n: number }).n;
    const first = newChangeKey();
    const held = newChangeKey();
    void keys.once("client:d1", held, "call", {}, () => new Promise(() => {}));
    let done = 0;
    await keys.once("client:d1", first, "call", {}, async () => ++done);
    await keys.once("client:d2", newChangeKey(), "call", {}, async () => 0);
    for (let n = 0; n < CHANGES_KEPT + 5; n++) {
      pass(1);
      await keys.once("client:d1", newChangeKey(), "call", {}, async () => n);
    }
    expect([rows("client:d1") <= CHANGES_KEPT + 2, rows("client:d2")]).toEqual([true, 1]);
    expect(db.query<{ state: string }, [string]>("SELECT state FROM change_keys WHERE key = ?").get(held)?.state).toBe("begun");
    expect(db.query("SELECT 1 FROM change_keys WHERE key = ?").get(first)).toBeNull();
  });

  test("a day later it is gone by itself, with no other change asked: as the node starts, and as it goes on", async () => {
    const { kept, keys, db, pass } = fixture();
    const rows = () => (db.query("SELECT count(*) AS n FROM change_keys").get() as { n: number }).n;
    await keys.once("client:d1", newChangeKey(), "call", {}, async () => ({ body: "kept for a day" }));
    pass(CHANGE_KEPT_MS + 1);
    expect(rows()).toBe(1);
    kept.sweep();
    expect(rows()).toBe(0);
    await keys.once("client:d1", newChangeKey(), "call", {}, async () => ({ body: "kept for a day" }));
    const at = 1_000_000 + 2 * CHANGE_KEPT_MS + 10;
    const again = new ChangeKeys(db, { now: () => at });
    expect(rows()).toBe(0);
    again.stop();
    kept.stop();
    // (And on a timer of its own, which holds no process open.)
    let t = 0;
    const timed = new ChangeKeys(new Database(":memory:"), { now: () => t, everyMs: 5 });
    await timed.once({ who: "client:d1", key: newChangeKey(), route: "call", input: {} }, async () => 1, said);
    t = CHANGE_KEPT_MS + 1;
    for (let n = 0; n < 400 && timed.size() > 0; n++) await Bun.sleep(5);
    expect(timed.size()).toBe(0);
    timed.stop();
  });

  test("a plain value's work and an answer of nothing are kept as well", async () => {
    const { keys } = fixture();
    const key = newChangeKey();
    expect(await keys.once("admin:d1", key, "post", {}, () => undefined)).toBeUndefined();
    expect(await keys.once("admin:d1", key, "post", {}, () => "never")).toBeUndefined();
  });
});
