import { outsideInWords, type OutsideTaskView } from "@invincible/core/a2a";
import { actionAppAsk, type ActionView, againStays, answerGoesBack, beforeLine, connectedApp, outsideAppAsk, plainLine, shownExactly, taskAppAsk, type TeamSnapshot, type TeamTask, visibleText } from "@invincible/core";

/*
 * What a connected app asks at a terminal, whole, before a yes to it (core's app-ask.ts; invincible agents, a2a and action,
 * inv): the app first and marked, then every line of what it asks, each in from the edge so none can pass for a line of
 * the CLI's own.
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

/** The whole of what would go to an outside agent in an app's words, or null (no app's). */
export function outsideAskLines(task: OutsideTaskView): string[] | null {
  const ask = outsideAppAsk(task, outsideInWords(task.agentName));
  return ask && [`${plainLine(ask.line)}: ${plainLine(task.title)}`, plainLine(ask.note), ...within(shownExactly(task.goal)), ...(task.skill ? [`And the skill it asks for, by its card's id for it: ${shownExactly(task.skill)}`] : [])];
}

/** The whole of an app's call that waits, or null (no app's): what it would call, and everything it would send. */
export function appCallLines(action: ActionView): string[] | null {
  const ask = actionAppAsk(action, action.connector);
  if (!ask) return null;
  return [
    plainLine(ask.line),
    plainLine(ask.note),
    ...(action.before ? [plainLine(beforeLine(action.before))] : []),
    plainLine(`${action.connector}.${action.tool} (${action.class}), ${action.target}`),
    ...Object.entries(action.args).flatMap(([name, value]) => within(`${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`)),
    ...(action.why ? ["Why, it says:", ...within(action.why)] : []),
  ];
}

/** What is said as an app's work is taken up, or given again: all of it, where you haven't approved it; whose it is, where you have. */
export function appYesLines(task: TeamTask, snapshot: Pick<TeamSnapshot, "agents">, yes: "resume" | "again"): string[] {
  if (!task.app) return [];
  const kept = yes === "again" ? " It stays the app's work." : "";
  if (task.app.approved === undefined) return [...appAskLines(task, snapshot)!, `${yes === "again" ? "Giving it again" : "Resuming it"} approves it.${kept}`, ...(yes === "again" && task.app.answered ? [plainLine(againStays(task.app)!)] : [])];
  if (yes === "again") return [`${plainLine(connectedApp(task.app.name))} asked for this.${kept}${task.app.answered ? ` ${plainLine(againStays(task.app)!)}` : ""}`];
  return task.app.answered ? [plainLine(answerGoesBack(task.app)!)] : [];
}
