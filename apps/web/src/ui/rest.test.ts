import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REST_MS, type RestingBox, restWhenIdle } from "./rest.ts";

/*
 * A message box at rest (ui/rest.ts): empty and left alone, it lets go of the keys, so its caret isn't drawn; the next
 * key that types gives them back to it; a press, or another box taking the keys, ends the rest. On a page and a clock in
 * hand.
 */

function page(empty = () => true) {
  const events = new EventTarget();
  const body = { name: "body" };
  let focused: unknown = body;
  const box: RestingBox & { name: string } = {
    name: "box",
    dataset: {},
    focus() {
      focused = box;
      events.dispatchEvent(new Event("focusin"));
    },
    blur() {
      if (focused !== box) return;
      focused = body;
      events.dispatchEvent(new Event("focusout"));
    },
  };
  let now = 0;
  let timers: { at: number; run: () => void; off: boolean }[] = [];
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.off = true;
      now = due.at;
      due.run();
    }
    now = end;
    timers = timers.filter((t) => !t.off);
  };
  const key = (key: string, mods: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {}) =>
    events.dispatchEvent(Object.assign(new Event("keydown"), { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods }));
  const focusOther = (other: object) => {
    focused = other;
    events.dispatchEvent(new Event("focusin"));
  };
  box.focus();
  const stop = restWhenIdle(box, empty, {
    focused: () => focused,
    events,
    after: (ms, run) => {
      const timer = { at: now + ms, run, off: false };
      timers.push(timer);
      return () => {
        timer.off = true;
      };
    },
  });
  return { box, body, events, advance, key, focusOther, stop, focused: () => focused, pending: () => timers.filter((t) => !t.off).length };
}

describe("a message box at rest", () => {
  test("empty and left alone, it lets go of the keys after a while, marked so it looks as it did", () => {
    const { box, body, advance, focused } = page();
    advance(REST_MS - 1);
    expect(focused()).toBe(box);
    expect(box.dataset.resting).toBeUndefined();
    advance(1);
    expect(focused()).toBe(body);
    expect(box.dataset.resting).toBe("");
  });

  test("with something in it (a draft, a file), it keeps the keys", () => {
    const { box, advance, focused } = page(() => false);
    advance(REST_MS * 3);
    expect(focused()).toBe(box);
    expect(box.dataset.resting).toBeUndefined();
  });

  test("the next key that types gives the keys back, as that key comes, so what it types goes into the box", () => {
    for (const typed of ["a", "Z", " ", "Enter", "Backspace", "ArrowUp", "Tab", "é"]) {
      const { box, advance, key, focused } = page();
      advance(REST_MS);
      key(typed, typed === "Z" ? { shiftKey: true } : typed === "é" ? { altKey: true } : {});
      expect(focused(), typed).toBe(box);
      expect(box.dataset.resting, typed).toBeUndefined();
    }
  });

  test("a shortcut, or a modifier alone, leaves it resting", () => {
    const { box, body, advance, key, focused } = page();
    advance(REST_MS);
    key("k", { metaKey: true });
    key("c", { ctrlKey: true });
    for (const alone of ["Shift", "Meta", "Control", "Alt", "CapsLock"]) key(alone);
    expect(focused()).toBe(body);
    expect(box.dataset.resting).toBe("");
  });

  test("a press anywhere ends the rest: a key after it types where the keys are, never back in the box", () => {
    const { box, body, events, advance, key, focused } = page();
    advance(REST_MS);
    events.dispatchEvent(new Event("pointerdown"));
    expect(box.dataset.resting).toBeUndefined();
    key("a");
    expect(focused()).toBe(body);
  });

  test("another box taking the keys ends the rest, and keeps them", () => {
    const { box, advance, key, focusOther, focused } = page();
    advance(REST_MS);
    const other = { name: "search" };
    focusOther(other);
    expect(box.dataset.resting).toBeUndefined();
    key("a");
    expect(focused()).toBe(other);
    advance(REST_MS * 2);
    expect(focused()).toBe(other);
  });

  test("typing keeps it awake: the rest counts from the last key, and only one is ever pending", () => {
    const { box, advance, key, focused, pending } = page();
    advance(REST_MS - 1_000);
    for (let i = 0; i < 20; i++) key("a");
    expect(pending()).toBe(1);
    advance(REST_MS - 1);
    expect(focused()).toBe(box);
    advance(1);
    expect(box.dataset.resting).toBe("");
  });

  test("stopped, it listens to nothing, asks for no rest, and leaves the box unmarked", () => {
    const { box, body, advance, key, stop, focused, pending } = page();
    advance(REST_MS);
    stop();
    expect(box.dataset.resting).toBeUndefined();
    expect(pending()).toBe(0);
    key("a");
    expect(focused()).toBe(body);
  });

  test("the composer keeps its focused look while its box rests", () => {
    const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
    expect(html).toContain(".composer:focus-within, .composer:has(textarea[data-resting]) {");
  });
});
