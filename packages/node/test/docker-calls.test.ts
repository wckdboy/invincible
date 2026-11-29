import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawned } from "../../../bench/spawned.ts";
import { callsSince, dockerCalls, placer, WRAPPER_NOW_MS } from "./docker-calls.ts";

/*
 * The real-VM suite places each of a node's calls to Docker by the labels its container was made with (docker-calls.ts):
 * Ultra refused main 6263884a on a placement that said "other", read from whether a round's making was logged within its
 * task's window, and nothing could say which call it was. A call in any container that isn't this task's (her VM, another
 * task's round, one made with no such labels, one never seen made) is still never a round's.
 */
const L = "dev.invincible";
const line = (at: number, kind: string, target: string, labels: string[] = []) => `${at}\t${kind}\t${target || "-"}\t${labels.length ? labels.join(",") : "-"}\t${kind} …`;
const log = [
  // Her VM, made long before; a round of task A made just before its window opened, by the clock its wrapper read.
  line(100, "run", "e2e-x-sbx-her0000001", [`${L}.run=arm.team.t.ada`, `${L}.node=n_b`]),
  line(990, "run-gate", "e2e-x-sbx-round0000a", [`${L}.run=own.task-a`, `${L}.node=n_b`, `${L}.task=task-a`, `${L}.gate=1`, `${L}.beside=her0000001`]),
  // Task B's round, its own VM (a handed task's) and a container made with neither label.
  line(1001, "run-gate", "e2e-x-sbx-round0000b", [`${L}.task=task-b`, `${L}.gate=1`]),
  line(1002, "run-task", "e2e-x-sbx-taskvm000a", [`${L}.task=task-a`]),
  line(1003, "run", "e2e-x-sbx-plain00000", [`${L}.run=adhoc`]),
  // Task A's calls in its window, from 1000.
  line(1010, "copy", "e2e-x-sbx-round0000a"),
  line(1011, "gate", "e2e-x-sbx-round0000a"),
  line(1012, "gate", "e2e-x-sbx-her0000001"),
  line(1013, "sweep", "e2e-x-sbx-round0000b"),
  line(1014, "count", "e2e-x-sbx-plain00000"),
  line(1015, "count", "e2e-x-sbx-never00000"),
  line(1016, "store", ""),
  line(1017, "work", "e2e-x-sbx-taskvm000a"),
].join("\n");

describe("where a node's call to Docker ran, by its container's labels", () => {
  test("its wrapper's lines read back as calls: when, kind, container, and the labels of one it made", () => {
    const calls = dockerCalls(`${log}\n`);
    expect(calls).toHaveLength(13);
    expect(calls[1]).toMatchObject({ at: 990, kind: "run-gate", target: "e2e-x-sbx-round0000a" });
    expect(calls[1]!.labels).toContain(`${L}.gate=1`);
    expect(calls[11]).toMatchObject({ kind: "store", target: "", labels: [] });
  });

  test("a round of this task's is its round's whenever its making was logged; her VM is hers; the task's VM its own; anything else another's", () => {
    const calls = dockerCalls(log);
    const place = placer(calls, { task: "task-a", her: "e2e-x-sbx-her0000001", label: L });
    const inWindow = calls.filter((c) => c.at >= 1000 && !c.kind.startsWith("run"));
    expect(inWindow.map((c) => `${c.kind} ${place(c)}`)).toEqual([
      // (Its round, made before the window by its wrapper's clock: a round's, as the old placement didn't say.)
      "copy round's",
      "gate round's",
      // A gate in her VM, in another task's round, in a container made with no such label, in one never seen made, and a
      // call that names none: never a round's.
      "gate hers",
      "sweep other",
      "count other",
      "count other",
      "store other",
      // (A handed task's own VM, for its work.)
      "work task's",
    ]);
  });

  test("the wrapper's millisecond clock keeps leading zeros and never uses date +%s%3N (uutils coreutils 0.10.0 shifts sub-100ms up to +899 ms into the future)", async () => {
    const src = readFileSync(join(import.meta.dir, "handed-real.integration.test.ts"), "utf8");
    expect(src).not.toContain("%3N");
    const run = await spawned([
      "bash",
      "-c",
      `${WRAPPER_NOW_MS}\nfor t in 1700000000.000000 1700000000.005123 1700000000.090600 1700000000.102000 1700000000.999999; do ms_of "$t"; printf '\\n'; done; now_ms; printf '\\n'; now_ms; printf '\\n'`,
    ]);
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString("utf8").trim().split("\n");
    expect(out.slice(0, 5)).toEqual([
      "1700000000000",
      "1700000000005",
      "1700000000090",
      "1700000000102",
      "1700000000999",
    ]);
    const t1 = Number(out[5]);
    const t2 = Number(out[6]);
    expect(Math.abs(t1 - Date.now())).toBeLessThan(5_000);
    expect(t2).toBeGreaterThanOrEqual(t1);
  });

  test("slicing by starting line count excludes an earlier task's call even if its logged timestamp is ahead of the next task's start", () => {
    const before = [
      line(100, "run", "e2e-x-sbx-her0000001", [`${L}.run=arm.team.t.ada`, `${L}.node=n_b`]),
      line(900, "run-gate", "e2e-x-sbx-round0000a", [`${L}.task=task-a`, `${L}.gate=1`]),
      // Logged before task-b started, but stamped +5 ms past task-b's start (1000) by a skewed clock.
      line(1005, "count", "e2e-x-sbx-round0000a"),
    ];
    const after = [
      ...before,
      line(1010, "run-gate", "e2e-x-sbx-round0000b", [`${L}.task=task-b`, `${L}.gate=1`]),
      line(1020, "count", "e2e-x-sbx-round0000b"),
    ];
    const all = dockerCalls(after.join("\n"));
    const place = placer(all, { task: "task-b", her: "e2e-x-sbx-her0000001", label: L });
    const mine = callsSince(all, before.length);
    expect(mine.filter((c) => c.kind === "count").map(place)).toEqual(["round's"]);
  });
});
