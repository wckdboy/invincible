/*
 * The words for a change whose outcome nobody knows: it was sent, its answer was lost, and it may have gone through
 * (api.ts failedChange). A place says why its change failed in its own words ("Message wasn't sent", "Couldn't remove
 * it"), which here would say what nobody knows; so wherever a failure is shown (a toast, a callout), a title over these
 * words gives way to them, by the words themselves: no place has to remember to ask.
 */

/** What every such failure says. */
export const MAY_HAVE = "so it may have gone through";

/** A failure as it is shown: its title, its words, and whether it is one nobody knows the outcome of (a warning, not a failure). */
export function titled(title: string | undefined, said: unknown): { title: string | undefined; said: unknown; unknown: boolean } {
  if (typeof said !== "string" || !said.includes(`, ${MAY_HAVE}`)) return { title, said, unknown: false };
  if (title === undefined) return { title, said, unknown: true };
  return { title: "It may have gone through", said: said.replace(`, ${MAY_HAVE}`, ""), unknown: true };
}

/** A failure in one sentence: the place's own words and why, or the failure's alone where they would say what nobody knows. */
export const because = (words: string, said: string): string => (titled(undefined, said).unknown ? said : `${words}: ${said}`);
