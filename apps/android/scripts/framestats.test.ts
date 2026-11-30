import { describe, expect, test } from "bun:test";
import { frames, window } from "./framestats.ts";

/*
 * A framestats dump as an Android 16 emulator writes one, made up: its columns as HWUI lists them, a caret blinking before
 * and after (a frame alone each 500 ms), and an answer's words between (a frame every 67 ms, the first two in a run).
 */
const COLUMNS =
  "Flags,FrameTimelineVsyncId,IntendedVsync,Vsync,InputEventId,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,FrameDeadline,FrameStartTime,FrameInterval,WorkloadTarget,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,DequeueBufferDuration,QueueBufferDuration,GpuCompleted,SwapBuffersCompleted,DisplayPresentTime,CommandSubmissionCompleted,";
const MS = 1e6;
const INTERVAL = 16_666_667;
/** One frame's row: at [at] ms, the UI thread [ui] ms, the GPU [gpu] ms after issuing, a deadline of [deadline] vsyncs. */
const row = (at: number, { ui = 2, gpu = 15, deadline = 1, flags = 0 } = {}) => {
  const v = Math.round(at * MS);
  const queued = v + ui * MS;
  const issue = queued + 0.1 * MS;
  const swap = issue + 0.5 * MS;
  const swapped = swap + 0.7 * MS;
  const gpuDone = issue + gpu * MS;
  const done = Math.max(swapped, gpuDone) + 0.1 * MS;
  const cells = [flags, 1, v, v, 0, v, v, v, v, v + deadline * INTERVAL, v, INTERVAL, 0, queued, queued, issue, swap, done, 0, 100_000, gpuDone, swapped, 0, issue];
  return `${cells.join(",")},`;
};
const at = (ms: number) => Math.round(ms * MS);
const dump = (rows: string[]) => ["Applications Graphics Acceleration Info:", "---PROFILEDATA---", COLUMNS, ...rows, "---PROFILEDATA---", "View hierarchy:"].join("\n");

// Blinks at 0, 500, 1000; words at 1500 (a run of two: 1500, 1516.67), then 1583, 1650, 1717; blinks at 2217, 2717.
const blinks = [0, 500, 1000];
const words = [1500, 1500 + 16.667, 1583.33, 1650, 1716.67];
const after = [2216.67, 2716.67];
const all = [
  ...blinks.map((t) => row(t)),
  row(words[0]!),
  row(words[1]!, { deadline: 2 }),
  ...words.slice(2).map((t) => row(t)),
  ...after.map((t) => row(t)),
];

describe("the frames gfxinfo keeps", () => {
  test("each frame is read with its stages, in order", () => {
    const got = frames(dump(all));
    expect(got).toHaveLength(10);
    expect(got[3]!.vsync).toBe(at(1500));
    expect(got[3]!.frameDeadline - got[3]!.intendedVsync).toBe(INTERVAL);
  });

  test("a flagged frame is left out, as gfxinfo's own counts leave it out", () => {
    expect(frames(dump([row(0), row(16.67, { flags: 1 }), row(33.33)]))).toHaveLength(2);
  });

  test("a dump without framestats' columns has no frames", () => {
    expect(frames("Total frames rendered: 93\nJanky frames: 59 (63.44%)")).toEqual([]);
  });
});

describe("the frames between two marks", () => {
  // (Each mark is the frame time of the frame after the one it marks.)
  const first = at(words[0]! + 16.667);
  const last = at(words[4]! + 16.667);
  const w = window(frames(dump(all)), first, last);

  test("only the words' frames are counted: the caret's blinks before and after are out", () => {
    expect(w.frames).toBe(5);
    expect(w.cut).toBe(false);
  });

  test("a frame alone misses its one vsync where the GPU takes 15 ms; a frame in a run, given two, doesn't", () => {
    expect(w.janky).toBe(80);
    expect(w.afterIdle).toBe(4);
  });

  test("the app's own part of a frame is said apart from the GPU's", () => {
    // (Its UI thread 2 ms, the issue 0.5 and the swap 0.7: 3.2; the frame, to its GPU's end, about 17.2.)
    expect(w.appP90Ms).toBe(3.2);
    expect(w.p50).toBeCloseTo(17.2, 1);
  });

  test("a window whose start framestats let go of says so", () => {
    const kept = frames(dump(all)).slice(5);
    expect(window(kept, first, last).cut).toBe(true);
  });

  test("a slow app is seen in its own part", () => {
    const slow = frames(dump(words.map((t) => row(t, { ui: 12, gpu: 3 }))));
    expect(window(slow, first, last).appP90Ms).toBe(13.2);
  });
});
