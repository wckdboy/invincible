import type { ActionView, NoticeView, TeamTask } from "@invincible/core";
import { againStays, answerGoesBack, appName, CONNECTED_APP, connectedApp } from "@invincible/core/app-ask";

export { actionAppAsk, answerGoesBack, taskAppAsk, taskCameThrough } from "@invincible/core/app-ask";

/*
 * A connected app's asks as the web says them (core's app-ask.ts): the app first and marked, never as your agent's. A
 * proposal (its own, or one an agent passed on as it worked for the app), and a call of a connected service that waits.
 */

type Snapshot = { agents: readonly { id: string; name: string }[] };

/** What your yes to a task says back: its app, where it is one's. */
export const taskEcho = (task: Pick<TeamTask, "app">): { app?: string } => (task.app ? { app: task.app.id } : {});

/** Whether a yes to a task opens the whole of what it asks first: a connected app's you never approved, whose row shows its title alone, or one whose answer goes back to it. */
export const wholeFirst = (task: Pick<TeamTask, "app"> | undefined, yes: "approve" | "resume"): boolean => Boolean(task?.app && (yes === "approve" || task.app.approved === undefined || task.app.answered));

/** What your words to a task at work say back: its app, where its answer goes back to it (an older node takes no name there). */
export const steerEcho = (task: Pick<TeamTask, "app">): { app?: string } => (task.app?.answered ? { app: task.app.id } : {});

/** A yes as its button says it: "Review…" where the whole of it opens first. */
export const yesLabel = (task: Pick<TeamTask, "app"> | undefined, yes: "approve" | "resume"): string => (wholeFirst(task, yes) ? "Review…" : yes === "approve" ? "Approve" : "Resume");

/** What is said where an app's work is given again, or null (no app's). */
export const againWords = (task: Pick<TeamTask, "app"> | undefined): string | null =>
  task?.app ? `${CONNECTED_APP} ${appName(task.app.name)} asked for this${task.app.approved === undefined ? ", and you haven't approved it: giving it again approves it" : ""}. It stays the app's work.${task.app.answered ? ` ${againStays(task.app)}` : ""}` : null;

/** What is said where a task of yours could be given to wait for an app's, or null (none here is one's). */
export const afterApps = (tasks: readonly Pick<TeamTask, "app">[]): string | null =>
  tasks.some((task) => task.app) ? "One that waits for a connected app's task becomes the app's work: it gets none of your keys, and its goal is read as the app's words." : null;

/** What your yes to an approval says back: its app, where it is one's. */
export const actionEcho = (action: Pick<ActionView, "app">): { app?: string } => (action.app ? { app: action.app.id } : {});

/** A name by an agent's id, from what the web holds. */
export const namesIn = (snapshot: Snapshot | null | undefined) => (id: string): string => snapshot?.agents.find((agent) => agent.id === id)?.name ?? id;

/** Who a task came from, where an app asked: "Asked by connected app “Claude”". Null: none did. */
export const askedByApp = (task: Pick<TeamTask, "app">): string | null => (task.app ? `Asked by ${connectedApp(task.app.name)}` : null);

/** core's appWaitingNotice, said again here: a value from @invincible/core's index would bring every schema into the app. */
const APP_WAITING = "app-waiting:";

/**
 * An app that waits for your approval of more than it was given at once (docs/CONNECTED-APPS.md: its wider scopes), from
 * the notice its node keeps of it: a decision of yours, listed and counted as one, never news. The mark first, then its
 * name as the node quotes it. Null: another notice, or one you put away.
 */
export const appWaits = (notice: Pick<NoticeView, "key" | "title" | "body" | "dismissed">): { line: string; what: string } | null =>
  notice.key.startsWith(APP_WAITING) && !notice.dismissed ? { line: `${CONNECTED_APP} ${notice.title}`, what: notice.body.split(". ")[0]! } : null;
