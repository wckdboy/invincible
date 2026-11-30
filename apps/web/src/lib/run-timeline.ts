import type { Agent, TeamTask } from "@invincible/core/team";
import { factsOfRecord, verdictOf } from "./steps.ts";
import { primaryName } from "./primary.ts";

/*
 * A run's timeline: the tasks one answer of your agent gave, as a bar for each agent over the run's own time, and the
 * run's events with their times (the owner's mockups, as inspiration, 29 November 2026). Opened from the card of the tasks
 * it gave (lib/given.ts). Pure (no DOM), held by the vectors' `runTimelines`. Nothing in it moves: work in hand runs to
 * the moment it was drawn, and is drawn again as the team moves on.
 */

export interface TimelineBar {
  id: string;
  assignee: string;
  name: string;
  avatar: Agent["avatar"];
  /** Where it begins and ends along the run, 0 to 1: from when its run began (else when it was given) to when it ended
   * (else now). Queued work is a mark where it was given. */
  x0: number;
  x1: number;
  /** How long its run took ("42s"), or how it stands ("Working", "Queued"). */
  label: string;
  tone: "passed" | "failed" | "work" | "waiting";
}

export interface TimelineEvent {
  at: number;
  /** Its time on the clock ("09:40:23"), in the device's zone or the one given. */
  time: string;
  who: string;
  text: string;
  tone: "neutral" | "passed" | "failed";
}

export interface RunTimeline {
  from: number;
  to: number;
  /** The run's length in words ("6m 12s"). */
  span: string;
  /** Five marks along it, at each quarter, saying the time since it began. */
  ticks: { x: number; label: string }[];
  bars: TimelineBar[];
  events: TimelineEvent[];
}

/** A length of time as the timeline's marks say it: "0s", "15s", "1m 30s", "1h 30m". */
export function spanWords(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 60)}m`;
  const m = Math.floor(s / 60) % 60;
  return m ? `${Math.floor(s / 3600)}h ${m}m` : `${Math.floor(s / 3600)}h`;
}

const IN_HAND: Partial<Record<TeamTask["status"], { label: string; tone: TimelineBar["tone"] }>> = {
  running: { label: "Working", tone: "work" },
  queued: { label: "Queued", tone: "waiting" },
  proposed: { label: "Asks you", tone: "waiting" },
};

export function runTimeline(ids: readonly string[], team: { tasks: readonly TeamTask[]; agents: readonly Pick<Agent, "id" | "name" | "avatar">[] }, now: number, zone?: string): RunTimeline {
  const tasks = ids.flatMap((id) => team.tasks.filter((task) => task.id === id));
  const name = (id: string) => team.agents.find((agent) => agent.id === id)?.name ?? id;
  const begun = (task: TeamTask) => task.record?.startedAt ?? task.createdAt;
  const ended = (task: TeamTask) => (IN_HAND[task.status]?.tone === "waiting" ? task.createdAt : (task.record?.endedAt ?? (task.status === "running" ? now : task.updatedAt)));
  const from = tasks.length ? Math.min(...tasks.map((task) => task.createdAt)) : now;
  const to = tasks.length ? Math.max(from, ...tasks.map((task) => (task.status === "running" || IN_HAND[task.status]?.tone === "waiting" ? now : ended(task)))) : now;
  const span = Math.max(1, to - from);
  const along = (at: number) => Math.min(1, Math.max(0, (at - from) / span));
  const bars: TimelineBar[] = tasks.map((task) => {
    const hand = IN_HAND[task.status];
    const passed = task.status === "done" && task.verified;
    const start = hand?.tone === "waiting" ? task.createdAt : begun(task);
    return {
      id: task.id,
      assignee: task.assignee,
      name: name(task.assignee),
      avatar: team.agents.find((agent) => agent.id === task.assignee)?.avatar,
      x0: along(start),
      x1: along(ended(task)),
      label: hand ? hand.label : task.record ? spanWords(task.record.endedAt - task.record.startedAt) : "",
      tone: hand ? hand.tone : passed ? "passed" : "failed",
    };
  });
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", ...(zone ? { timeZone: zone } : {}) });
  const events: TimelineEvent[] = [];
  for (const task of tasks) {
    const who = name(task.assignee);
    events.push({ at: task.createdAt, time: "", who, text: `Given “${task.title}”`, tone: "neutral" });
    if (task.record) events.push({ at: task.record.startedAt, time: "", who, text: "Began", tone: "neutral" });
    for (const steer of task.steers ?? []) events.push({ at: steer.at, time: "", who, text: `${steer.by === "owner" ? "You" : primaryName()}: ${steer.text.split("\n")[0]!.slice(0, 160)}`, tone: "neutral" });
    if (task.record && !IN_HAND[task.status]) {
      const passed = task.status === "done" && task.verified;
      events.push({ at: task.record.endedAt, time: "", who, text: `Ended · ${verdictOf(task, factsOfRecord(task.record))?.word ?? (passed ? "Reviewed" : "Not verified")}`, tone: passed ? "passed" : "failed" });
    }
  }
  // (A stable sort: at the same moment, in the order each task's own events came.)
  events.sort((a, b) => a.at - b.at);
  for (const event of events) event.time = clock.format(event.at);
  return { from, to, span: spanWords(to - from), ticks: [0, 0.25, 0.5, 0.75, 1].map((x) => ({ x, label: spanWords(span * x) })), bars, events };
}
