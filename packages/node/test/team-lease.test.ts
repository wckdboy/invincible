import { describe, expect, test } from "bun:test";
import { stoppedThenLeased } from "../src/team-lease.ts";

/*
 * An agent's VM leased for its task, its previous run stopped first where it was running (team-lease.ts): one call where
 * the VM's node knows `stopFirst`, the stop and the lease one command there; the two calls of before where a node of an
 * older release refuses that field. A stop that fails blocks new credentials either way.
 */

const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
/** What a node of an older release says to the field, forwarded: its strict input refuses a key it doesn't know. */
const OLDER = refusal(400, 'older-node: invalid input: input: Unrecognized key: "stopFirst"');
const NOT_STOPPED = refusal(424, "the agent's previous run could not be safely stopped; inspect its VM before resuming");

/** The calls asked, in order: each lease (with its stop first, or alone) and each stop; what each comes to as given. */
function asked(o: { prepare?: (stopFirst: boolean) => Error | void; stop?: () => Error | void } = {}) {
  const said: string[] = [];
  const prepare = async (stopFirst: boolean) => {
    said.push(stopFirst ? "lease, its stop first" : "lease");
    const failed = o.prepare?.(stopFirst);
    if (failed) throw failed;
  };
  const stop = async () => {
    said.push("stop");
    const failed = o.stop?.();
    if (failed) throw failed;
  };
  return { said, prepare, stop };
}

describe("an agent's VM leased for its task, its previous run stopped first", () => {
  test("a VM that wasn't running is leased alone: there is nothing to stop", async () => {
    const a = asked();
    await stoppedThenLeased(false, a.prepare, a.stop);
    expect(a.said).toEqual(["lease"]);
  });

  test("one that was is one call, its stop first in the same command as its lease", async () => {
    const a = asked();
    await stoppedThenLeased(true, a.prepare, a.stop);
    expect(a.said).toEqual(["lease, its stop first"]);
  });

  test("a node of an older release refuses stopFirst before doing anything: the stop is asked first, then the lease alone, as before", async () => {
    const a = asked({ prepare: (stopFirst) => (stopFirst ? OLDER : undefined) });
    await stoppedThenLeased(true, a.prepare, a.stop);
    expect(a.said).toEqual(["lease, its stop first", "stop", "lease"]);
  });

  test("a stop that fails blocks new credentials: in the one command, and in the two", async () => {
    const one = asked({ prepare: () => NOT_STOPPED });
    await expect(stoppedThenLeased(true, one.prepare, one.stop)).rejects.toBe(NOT_STOPPED);
    expect(one.said).toEqual(["lease, its stop first"]);
    const two = asked({ prepare: (stopFirst) => (stopFirst ? OLDER : undefined), stop: () => NOT_STOPPED });
    await expect(stoppedThenLeased(true, two.prepare, two.stop)).rejects.toBe(NOT_STOPPED);
    expect(two.said).toEqual(["lease, its stop first", "stop"]);
  });

  test("any other refusal is the call's: nothing more is asked", async () => {
    const other = refusal(400, "invalid input: models: Too small: expected array to have >=1 items");
    const a = asked({ prepare: () => other });
    await expect(stoppedThenLeased(true, a.prepare, a.stop)).rejects.toBe(other);
    expect(a.said).toEqual(["lease, its stop first"]);
  });
});
