/*
 * What the view on screen does for a key the shell hands it (lib/keys.ts): ⌘D a task's details or an agent's side panel,
 * ⌘J a task's terminal, ⌘. what is running there stopped, Esc an answer being written stopped. One view at a time: each says what it does while it shows, and stops as it goes. A view that can't
 * do it now (no VM for a terminal, a screen too narrow) says no, and the key stays the browser's.
 */

export type ViewKey = "panel" | "terminal" | "stop" | "escape";

const doers = new Map<ViewKey, () => boolean>();

/** `run` does it, and says whether it did; the returned function stops it (a view's scope ending). */
export function onViewKey(key: ViewKey, run: () => boolean): () => void {
  doers.set(key, run);
  return () => {
    if (doers.get(key) === run) doers.delete(key);
  };
}

/** Whether the view on screen may do it (it says whether it can as it is asked). */
export const hasViewKey = (key: ViewKey): boolean => doers.has(key);

/** Whether the view on screen did it. */
export function viewKey(key: ViewKey): boolean {
  return doers.get(key)?.() ?? false;
}
