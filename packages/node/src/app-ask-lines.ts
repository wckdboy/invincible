import { connectedApp, plainLine, taskAppAsk, type TeamSnapshot, type TeamTask, visibleText } from "@invincible/core";

/*
 * A connected app's task at a terminal, whole, before a yes to it (core's app-ask.ts; invincible agents, inv): the app
 * first and marked, then every line of what it asks, each in from the edge so none can pass for a line of the CLI's own.
 */

/** Each line of words an app wrote: what can't be seen shown, in from the edge. */
const within = (words: string): string[] => visibleText(words).text.split("\n").map((line) => `  ${line}`);

/** The whole of what an app asks, or null (no app's). */
export function appAskLines(task: TeamTask, snapshot: Pick<TeamSnapshot, "agents">): string[] | null {
  const ask = taskAppAsk(task, (id) => snapshot.agents.find((one) => one.id === id)?.name ?? id);
  if (!ask) return null;
  return [
    `${plainLine(ask.line)}: ${plainLine(task.title)}`,
    plainLine(ask.note),
    ...within(task.goal),
    ...(task.gates.length ? ["Done when these pass:", ...task.gates.flatMap(within)] : []),
    ...(task.budgetUsd !== undefined ? [`It may spend $${task.budgetUsd} at your prices.`] : []),
  ];
}

/** What is said as an app's work is taken up, or given again: all of it, where you haven't approved it; whose it is, where you have. */
export function appYesLines(task: TeamTask, snapshot: Pick<TeamSnapshot, "agents">, yes: "resume" | "again"): string[] {
  if (!task.app) return [];
  const kept = yes === "again" ? " It stays the app's work." : "";
  if (task.app.approved === undefined) return [...appAskLines(task, snapshot)!, `${yes === "again" ? "Giving it again" : "Resuming it"} approves it.${kept}`];
  return yes === "again" ? [`${plainLine(connectedApp(task.app.name))} asked for this.${kept}`] : [];
}
