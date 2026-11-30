import type { ActionView } from "./api.ts";

/*
 * What is said of an ask where a call like it may have gone through, or is being sent (connectors.ts lostBefore): as
 * Invincible's own line, over why whoever asks says they do, on every surface. An app's or an agent's words are never in
 * it, nor it in an app's.
 *
 * Pure, no zod: the pages read this.
 */

/** The same call is being sent as it is asked. */
export const sameCallSending = (id: string): string => `The same call is being sent now (${id}): see what comes of it before you approve this one.`;
/** The same call was sent (`at`, in words) and its answer was lost. */
export const sameCallLost = (at: string, id: string): string => `The same call was sent ${at} and nobody knows what came of it (${id}): look before you approve it.`;
/** Another call of its tool's was, where something of yours would have answered this one. */
export const toolCallLost = (at: string, id: string): string => `A call of the same tool was sent ${at} and nobody knows what came of it (${id}): look before you approve this one.`;

/** As it is shown, Invincible's own. */
export const beforeLine = (before: string): string => `Invincible: ${before.charAt(0).toLowerCase()}${before.slice(1)}`;

/** Each of those, as an agent's `why` begins with it (kept there as it was asked, for apps from before `before`). */
const SAID = /^(?:The same call is being sent now \(a_[\w-]+\): see what comes of it before you approve this one\.|The same call was sent at [\d-]+ [\d:]+ UTC and nobody knows what came of it \(a_[\w-]+\): look before you approve it\.|A call of the same tool was sent at [\d-]+ [\d:]+ UTC and nobody knows what came of it \(a_[\w-]+\): look before you approve this one\.) ?/;

/** An agent's `why` without it, wherever it is read by one who isn't told of other calls (a connected app). */
export const whyAlone = (why: string | null): string | null => why?.replace(SAID, "") || null;

/** Why they ask, as it is shown beside that line: an agent's without it, where the line says it. An app's is its own words, whole. */
export const whyShown = (action: Pick<ActionView, "why"> & Partial<Pick<ActionView, "before" | "app">>): string | null =>
  action.app || !action.before ? action.why : whyAlone(action.why);
