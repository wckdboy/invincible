/*
 * An ask that comes from a connected app (docs/CONNECTED-APPS.md), as every surface says it: the app first, by the name
 * you consented to, marked as a connected app before that name (so no name can push the mark out of sight, where a line is
 * cut, or be read past it), then what it asks and whom or what it would reach. It is never said as
 * your agent's or an agent's of yours, and your yes names the app back (`app`: its grant), which the node checks. No
 * runtime imports but the quotes a name is put in: the web's bundle takes it as it is. Held by the vectors' appAsks.
 */
import { inQuotes } from "./quotes.ts";

/** A connected app, by its grant and the name you consented to. */
export interface AskingApp {
  id: string;
  name: string;
  /** What the agent it asks says at the end goes back to it (TeamTaskApp.answered). */
  answered?: true;
}

/** What an app asks: a task of an agent (`passedOn`: an agent passed it on, as it worked for the app), or a call of a connected service. */
export type AppAskOf = { kind: "task"; agent: string; passedOn?: string | null } | { kind: "call"; service: string };

/** The mark beside an app's name, wherever it asks. */
export const CONNECTED_APP = "Connected app";

export interface AppAsk {
  /** The app's name, quoted, as it is shown (at most 60 characters of it). */
  app: string;
  /** "Connected app". */
  mark: string;
  /** Its row's line: "Connected app “Claude” asks Ada for a task". Where it stands beside an answer it is never cut. */
  line: string;
  /** Beside its answer: "From an app you connected, not your agent. It reaches Ada only if you approve it", and where what
   * she says goes back to the app, that too: your yes is asked for both. */
  note: string;
  /** What your yes says back: the app's grant. */
  echo: string;
}

/** An app's name as it is shown: quoted (with no quote of its own: quotes.ts), on one line, at most 60 characters (or `max`). */
export function appName(name: string, max = 60): string {
  const plain = [...inQuotes(name).replace(/\s+/g, " ").trim()];
  return `“${plain.length > max ? `${plain.slice(0, max - 1).join("")}…` : plain.join("") || "an app"}”`;
}

/** An app where it isn't asking just now: "connected app “Claude”". */
export const connectedApp = (name: string): string => `connected app ${appName(name)}`;

/** An ask of a connected app's, in words. */
export function appAsk(app: AskingApp, of: AppAskOf): AppAsk {
  const name = appName(app.name);
  const reaches = of.kind === "task" ? of.agent : of.service;
  const answers = app.answered && of.kind === "task" && !of.passedOn ? `, and what ${of.agent} says at the end goes back to the app` : "";
  const asks = of.kind === "task" ? (of.passedOn ? `asks ${of.agent} for a task, passed on by ${of.passedOn}` : `asks ${of.agent} for a task`) : `asks to use ${of.service}`;
  return {
    app: name,
    mark: CONNECTED_APP,
    line: `${CONNECTED_APP} ${name} ${asks}`,
    note: `From an app you connected, not your agent. It reaches ${reaches} only if you approve it${answers}.`,
    echo: app.id,
  };
}

/** What is said wherever a task of an app's is had go on (resumed, steered), where what its agent says goes back to the app: "Its answer goes back to “Claude”." Null: it doesn't. */
export const answerGoesBack = (app: AskingApp | undefined): string | null => (app?.answered ? `Its answer goes back to ${appName(app.name)}.` : null);

/** What is said where a task of an app's is given again, where what its agent said went back to the app: the new one's doesn't. Null: none did. */
export const againStays = (app: AskingApp | undefined): string | null => (app?.answered ? `What comes of giving it again stays with you: it doesn't go back to ${appName(app.name)}.` : null);

/** A task of a connected app's, as it asks, or null (no app's). `nameOf`: an agent's name by its id. */
export function taskAppAsk(task: { app?: AskingApp; assignee: string; proposedBy?: string }, nameOf: (id: string) => string): AppAsk | null {
  if (!task.app) return null;
  // Its own ask is proposed by `app:<grant>`; one that an agent wrote as it worked for the app, by that agent.
  const passedOn = task.proposedBy && !task.proposedBy.startsWith("app:") && task.proposedBy !== "primary" ? nameOf(task.proposedBy) : null;
  return appAsk(task.app, { kind: "task", agent: nameOf(task.assignee), passedOn });
}

/** A task for an outside agent in a connected app's words, as it asks you, or null (no app's). `agent`: the outside agent, called so in a sentence. */
export const outsideAppAsk = (task: { app?: AskingApp }, agent: string): AppAsk | null => (task.app ? appAsk(task.app, { kind: "task", agent, passedOn: "your agent" }) : null);

/** Whose words something is made of, where they came through a device others speak through, or an agent you connected, by its name: said beside it wherever it is shown to you. */
export const cameThrough = (name: string): string => `The words came through ${name}.`;
/** The same, of a task; null: none's. */
export const taskCameThrough = (task: { through?: string; throughName?: string }): string | null => (task.through === undefined ? null : cameThrough(task.throughName ?? "a device others speak through"));
/** Whether an approval's reason says they did (Invincible says it first: a reason that says so itself only holds it closer). */
export const saysCameThrough = (why: string | null | undefined): boolean => /(?:^|[.!?)] )The words came through /.test(why ?? "");
/** Whose a task is, in a sentence, where its words aren't yours: an app's, and what they came through; null: they are yours. */
export const taskWhose = (task: { app?: AskingApp; through?: string; throughName?: string }): string | null =>
  [task.app && `Asked by ${connectedApp(task.app.name)}.`, taskCameThrough(task)].filter(Boolean).join(" ") || null;

/** An approval a connected app asked for, or null (no app's). `service`: the connector as it is shown. */
export const actionAppAsk = (action: { app?: AskingApp }, service: string): AppAsk | null => (action.app ? appAsk(action.app, { kind: "call", service }) : null);
