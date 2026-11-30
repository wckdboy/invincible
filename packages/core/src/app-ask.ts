/*
 * An ask that comes from a connected app (docs/CONNECTED-APPS.md), as every surface says it: the app first, by the name
 * you consented to and marked as an outside app, then what it asks and whom or what it would reach. It is never said as
 * your agent's or an agent's of yours, and your yes names the app back (`app`: its grant), which the node checks. No
 * runtime imports: the web's bundle takes it as it is. Held by the vectors' appAsks.
 */

/** A connected app, by its grant and the name you consented to. */
export interface AskingApp {
  id: string;
  name: string;
}

/** What an app asks: a task of an agent (`passedOn`: an agent passed it on, as it worked for the app), or a call of a connected service. */
export type AppAskOf = { kind: "task"; agent: string; passedOn?: string | null } | { kind: "call"; service: string };

/** The mark beside an app's name, wherever it asks. */
export const OUTSIDE_APP = "Outside app";

export interface AppAsk {
  /** The app's name, quoted, as it is shown (at most 60 characters of it). */
  app: string;
  /** "Outside app". */
  mark: string;
  /** Its row's line: "“Claude” (outside app) asks Ada for a task". */
  line: string;
  /** Beside its answer: "From an app you connected, not your agent. It reaches Ada only if you approve it." */
  note: string;
  /** What your yes says back: the app's grant. */
  echo: string;
}

/** An app's name as it is shown: quoted, on one line, at most 60 characters. */
export function appName(name: string): string {
  const plain = [...name.replace(/\s+/g, " ").trim()];
  return `“${plain.length > 60 ? `${plain.slice(0, 59).join("")}…` : plain.join("") || "an app"}”`;
}

/** An ask of a connected app's, in words. */
export function appAsk(app: AskingApp, of: AppAskOf): AppAsk {
  const name = appName(app.name);
  const reaches = of.kind === "task" ? of.agent : of.service;
  const asks = of.kind === "task" ? (of.passedOn ? `asks ${of.agent} for a task, passed on by ${of.passedOn}` : `asks ${of.agent} for a task`) : `asks to use ${of.service}`;
  return {
    app: name,
    mark: OUTSIDE_APP,
    line: `${name} (outside app) ${asks}`,
    note: `From an app you connected, not your agent. It reaches ${reaches} only if you approve it.`,
    echo: app.id,
  };
}
