import type { ActionView, TeamTask } from "@invincible/core";
import { appName } from "@invincible/core/app-ask";

export { actionAppAsk, taskAppAsk } from "@invincible/core/app-ask";

/*
 * A connected app's asks as the web says them (core's app-ask.ts): the app first and marked, never as your agent's. A
 * proposal (its own, or one an agent passed on as it worked for the app), and a call of a connected service that waits.
 */

type Snapshot = { agents: readonly { id: string; name: string }[] };

/** What your yes to a task says back: its app, where it is one's. */
export const taskEcho = (task: Pick<TeamTask, "app">): { app?: string } => (task.app ? { app: task.app.id } : {});

/** What your yes to an approval says back: its app, where it is one's. */
export const actionEcho = (action: Pick<ActionView, "app">): { app?: string } => (action.app ? { app: action.app.id } : {});

/** A name by an agent's id, from what the web holds. */
export const namesIn = (snapshot: Snapshot | null | undefined) => (id: string): string => snapshot?.agents.find((agent) => agent.id === id)?.name ?? id;

/** Who a task came from, where an app asked: "Asked by “Claude” (outside app)". Null: none did. */
export const askedByApp = (task: Pick<TeamTask, "app">): string | null => (task.app ? `Asked by ${appName(task.app.name)} (outside app)` : null);
