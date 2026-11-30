/*
 * The frames `dumpsys gfxinfo <package> framestats` keeps (its last 120 or so), each with the times of its stages, and what
 * perf.ts says of those between two of the app's marks. A frame's stages, as HWUI records them (ns, CLOCK_MONOTONIC):
 * IntendedVsync, the vsync it was meant for; Vsync, the frame time Choreographer handed the app (Compose's withFrameNanos
 * gets the same); SyncQueued, the UI thread done (input, animation, layout, draw); IssueDrawCommandsStart, SwapBuffers and
 * SwapBuffersCompleted, the render thread's; GpuCompleted; FrameCompleted; and FrameDeadline. A frame is janky where it
 * completed after its deadline, as gfxinfo's own "Janky frames" counts.
 */

export interface Frame {
  intendedVsync: number;
  vsync: number;
  syncQueued: number;
  issueDrawCommandsStart: number;
  swapBuffers: number;
  swapBuffersCompleted: number;
  gpuCompleted: number;
  frameCompleted: number;
  frameDeadline: number;
  frameInterval: number;
}

const COLUMNS: Record<keyof Frame, string> = {
  intendedVsync: "IntendedVsync",
  vsync: "Vsync",
  syncQueued: "SyncQueued",
  issueDrawCommandsStart: "IssueDrawCommandsStart",
  swapBuffers: "SwapBuffers",
  swapBuffersCompleted: "SwapBuffersCompleted",
  gpuCompleted: "GpuCompleted",
  frameCompleted: "FrameCompleted",
  frameDeadline: "FrameDeadline",
  frameInterval: "FrameInterval",
};

/** The frames framestats lists, in their order, those it flags (a window's first, a frame drawn for no vsync) left out, as
 * gfxinfo's own counts leave them out. None where it lists none, or lacks a column (an Android before 12's). */
export function frames(dump: string): Frame[] {
  let header: string[] | null = null;
  const out: Frame[] = [];
  for (const line of dump.split("\n")) {
    const cells = line.trim().replace(/,$/, "").split(",");
    if (cells[0] === "Flags") {
      header = cells;
      continue;
    }
    if (!header || !/^\d+$/.test(cells[0] ?? "") || cells.length < header.length) continue;
    if (Number(cells[0]) !== 0) continue;
    const at = (name: string) => Number(cells[header!.indexOf(name)]);
    const frame = Object.fromEntries(Object.entries(COLUMNS).map(([key, name]) => [key, at(name)])) as unknown as Frame;
    if (Object.values(frame).some((n) => !Number.isFinite(n))) return [];
    out.push(frame);
  }
  return out;
}

const p = (xs: number[], q: number) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]! : NaN;
};
const ms = (ns: number) => Math.round(ns / 1e4) / 100;

export interface Window {
  /** Frames in the window. */
  frames: number;
  /** Of them, the share completed after its deadline, in %. */
  janky: number;
  /** Each frame from its vsync to completed, ms, p50 and p90. */
  p50: number;
  p90: number;
  /** The app's own part of each frame, ms, p90: its UI thread (vsync to SyncQueued), its render thread issuing the draw
   * (IssueDrawCommandsStart to SwapBuffers) and the swap (to SwapBuffersCompleted). What is left of a frame is the GPU's and
   * the system's: on an emulator the host's. */
  appP90Ms: number;
  /** Of them, those after an idle gap (more than one and a half frame intervals since the frame before, inside the window
   * or not): a frame drawn alone, which the system gives one vsync to complete in, where a frame in a run is given two. */
  afterIdle: number;
  /** Whether framestats had already let go of the window's start (it keeps its last 120 or so): its numbers are then of
   * the window's end alone. */
  cut: boolean;
}

/**
 * The frames of [all] from the one whose Choreographer frame time [from] names to the one [to] names, both a mark's
 * frame time (withFrameNanos) taken a frame after the frame it marks: a LaunchedEffect started in the frame that drew it
 * waits on the next. So the window starts a frame interval before [from], with half an interval's slack each way.
 */
export function window(all: Frame[], from: number, to: number): Window {
  const interval = p(all.map((f) => f.frameInterval), 0.5) || 16_666_667;
  const start = from - 1.5 * interval;
  const end = to + 0.5 * interval;
  const inside = all.map((f, i) => ({ f, before: all[i - 1] })).filter(({ f }) => f.vsync >= start && f.vsync <= end);
  const total = inside.map(({ f }) => f.frameCompleted - f.intendedVsync);
  const app = inside.map(({ f }) => f.syncQueued - f.intendedVsync + (f.swapBuffers - f.issueDrawCommandsStart) + (f.swapBuffersCompleted - f.swapBuffers));
  const janky = inside.filter(({ f }) => f.frameCompleted > f.frameDeadline).length;
  return {
    frames: inside.length,
    janky: inside.length ? Math.round((janky / inside.length) * 1e4) / 100 : NaN,
    p50: ms(p(total, 0.5)),
    p90: ms(p(total, 0.9)),
    appP90Ms: ms(p(app, 0.9)),
    afterIdle: inside.filter(({ f, before }) => !before || f.intendedVsync - before.intendedVsync > 1.5 * interval).length,
    cut: !all.length || all[0]!.vsync > start,
  };
}
