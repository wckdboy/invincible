/*
 * A message box at rest (the Mac app's slice 4, nothing drawn at rest; 28 November 2026). The chat's message box takes
 * the keys as it opens on a device with a fine pointer, and WebKit (Safari, the Mac app's window) draws a focused box's
 * caret, fading in and out, on every frame for as long as the box has them. Measured on the Mac mini, a chat left alone in
 * a window in front cost 26 to 40 ms of the processor a second and some 300 MB with its box holding the keys, against 4 to
 * 7 ms and some 210 MB with the box at rest; a caret made transparent cost the same as one shown. So once the box is empty
 * and nothing has been typed or pressed for a few seconds, it lets go of the keys and the page draws nothing. It looks as
 * it did, and the next key that isn't a shortcut gives the keys back to it, typed into it as if it had kept them; a press
 * anywhere, or a focus elsewhere, ends the rest, as either would have taken the keys from it anyway. Only in the Mac app,
 * and never while VoiceOver is on (the app says: lib/mac-app.ts macVoiceOver), whose place a focus that moves by itself
 * would move (the lead's word of 28 November 2026); a browser can't say, so there the box keeps the keys.
 */

/** How long an empty box waits, with nothing typed or pressed, before it lets go of the keys. */
export const REST_MS = 5_000;

/** The box: what it is to the page's focus, and how it is marked while it rests (data-resting, which keeps its look). */
export interface RestingBox {
  dataset: Record<string, string | undefined>;
  focus(options?: FocusOptions): void;
  blur(): void;
}

/** What it needs of the page: which element has the keys, what it listens to, and a clock. */
export interface RestPage {
  focused(): unknown;
  events: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  /** Runs `run` after `ms`; returns how to call it off. */
  after(ms: number, run: () => void): () => void;
}

/** Keys that are only a modifier: they type nothing, so they wake nothing. */
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "FnLock", "Hyper", "Super", "Symbol", "SymbolLock", "OS", "AltGraph"]);

/** Lets `box` go of the keys once nothing has been typed or pressed for `restMs`, if `may()` then (its caller's word: the
 * box empty, VoiceOver off), and gives them back at the next key that isn't a shortcut (with ⌘ or Ctrl) or a modifier
 * alone. Returns how to stop. */
export function restWhenIdle(box: RestingBox, may: () => boolean, page: RestPage = pageHere(), restMs = REST_MS): () => void {
  let cancel = (): void => {};
  let resting = false;
  const unmark = (): void => {
    resting = false;
    if (box.dataset.resting !== undefined) delete box.dataset.resting;
  };
  const arm = (): void => {
    cancel();
    cancel = page.after(restMs, () => {
      if (page.focused() !== box || !may()) return;
      resting = true;
      box.dataset.resting = "";
      box.blur();
    });
  };
  const onKey = (event: Event): void => {
    const key = event as KeyboardEvent;
    if (resting && !key.metaKey && !key.ctrlKey && !MODIFIERS.has(key.key)) {
      // (Given back before the key does anything: what it types goes into the box.)
      unmark();
      box.focus({ preventScroll: true });
    }
    arm();
  };
  const onPress = (): void => {
    unmark();
    arm();
  };
  const onFocus = (): void => {
    unmark();
    arm();
  };
  const listeners: [string, (event: Event) => void][] = [
    ["keydown", onKey],
    ["pointerdown", onPress],
    ["focusin", onFocus],
    ["input", arm],
    ["compositionstart", arm],
  ];
  for (const [name, listener] of listeners) page.events.addEventListener(name, listener, { capture: true });
  arm();
  return () => {
    cancel();
    for (const [name, listener] of listeners) page.events.removeEventListener(name, listener, { capture: true });
    unmark();
  };
}

function pageHere(): RestPage {
  return {
    focused: () => document.activeElement,
    events: document,
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
}
