import { fitting, slashQuery } from "../lib/mcp-offers.ts";
import { h, nextId, replace } from "./dom.ts";
import { spinner } from "./controls.ts";
import { icon, type IconName } from "./icons.ts";

/*
 * The message box's / menu: a / at the start of an empty box offers what you can do from it (a side question, and what
 * your MCP servers offer: their prompts under each server's name, their resources to attach), narrowed by what you type
 * after the /. The box keeps the keys the whole time (a combobox: ↑ and ↓ choose, Enter or Tab takes, Esc closes), so
 * typing on ("/btw …") is never interrupted, and a press on a line takes it. It lies over what's above the box, so
 * nothing moves when it opens, and it's drawn only while it's open.
 */

export interface SlashItem {
  id: string;
  label: string;
  group: string;
  detail?: string | null;
  icon: IconName;
  keywords?: string[];
  /** A line that only says something (a server that isn't signed in): shown, never taken. */
  inert?: boolean;
  run(): void;
}

export interface SlashMenu {
  el: HTMLElement;
  /** Whether it's open now. */
  open(): boolean;
  close(): void;
  /** What it offers is asked for again the next time it opens. */
  stale(): void;
}

/** The menu for `input`, inside `form` (which holds it in place over what's above the box). */
export function slashMenu(input: HTMLTextAreaElement, form: HTMLElement, load: () => Promise<SlashItem[]>): SlashMenu {
  const id = nextId("slash");
  const list = h("div", { class: "slash-list", role: "listbox", id, "aria-label": "Commands and what your MCP servers offer" });
  const foot = h("div", { class: "slash-foot", "aria-hidden": "true" }, "↑ ↓ to choose · Enter to take · Esc to close");
  const el = h("div", { class: "slash-menu", hidden: true }, list, foot);
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", id);

  let items: SlashItem[] | null = null;
  let loadedAt = 0;
  let loading: Promise<void> | null = null;
  let shown: SlashItem[] = [];
  let active = 0;
  let dismissed: string | null = null;

  const isOpen = () => !el.hidden;
  function close(): void {
    if (!isOpen()) return;
    el.hidden = true;
      input.removeAttribute("aria-activedescendant");
  }

  function draw(query: string): void {
    const takeable = (items ?? []).filter((i) => !i.inert);
    shown = fitting(query, takeable);
    // (What only says something comes last, unnarrowed, while nothing is typed.)
    const notes = query ? [] : (items ?? []).filter((i) => i.inert);
    active = Math.min(active, Math.max(0, shown.length - 1));
    const rows: HTMLElement[] = [];
    let group: string | null = null;
    [...shown, ...notes].forEach((item, n) => {
      if (item.group !== group) {
        group = item.group;
        rows.push(h("div", { class: "slash-group", role: "presentation" }, group));
      }
      const taken = n < shown.length;
      const row = h(
        "div",
        { class: `slash-item${taken ? "" : " inert"}`, id: `${id}-${n}`, role: "option", "aria-selected": String(taken && n === active), ...(taken ? {} : { "aria-disabled": "true" }) },
        icon(item.icon, { size: 16 }),
        h("span", { class: "slash-text" }, h("span", { class: "slash-label" }, item.label), item.detail ? h("span", { class: "slash-detail" }, item.detail) : null),
      );
      if (taken) {
        // (A press takes it without the box losing the keys.)
        row.addEventListener("pointerdown", (event) => event.preventDefault());
        row.addEventListener("click", () => take(n));
        row.addEventListener("pointermove", () => {
          if (active !== n) select(n);
        });
      }
      rows.push(row);
    });
    if (!items) rows.push(h("div", { class: "slash-note" }, spinner("xs"), "Asking your MCP servers what they offer…"));
    else if (!shown.length && !notes.length) rows.push(h("div", { class: "slash-note" }, "Nothing fits. Esc closes this; a / with other words is sent as you wrote it."));
    replace(list, ...rows);
    select(active);
  }

  function select(n: number): void {
    active = n;
    for (const row of list.querySelectorAll<HTMLElement>(".slash-item")) row.setAttribute("aria-selected", String(row.id === `${id}-${n}` && !row.classList.contains("inert")));
    const row = shown.length ? list.querySelector<HTMLElement>(`#${CSS.escape(`${id}-${n}`)}`) : null;
    if (row) {
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }

  function take(n: number): void {
    const item = shown[n];
    if (!item) return;
    close();
    item.run();
  }

  function sync(): void {
    const query = slashQuery(input.value);
    if (query === null) {
      dismissed = null;
      return close();
    }
    // (Closed with Esc for these very words: it stays closed until they change.)
    if (input.value === dismissed) return;
    if (!isOpen()) {
      el.hidden = false;
      active = 0;
      // (What the servers offer is asked for again once a minute has passed since it was.)
      if (items && Date.now() - loadedAt > 60_000) items = null;
    }
    if (!items && !loading) {
      loading = load()
        .then((got) => void ((items = got), (loadedAt = Date.now())))
        .catch(() => void (items = []))
        .finally(() => {
          loading = null;
          if (isOpen()) draw(slashQuery(input.value) ?? "");
        });
    }
    draw(query);
  }

  input.addEventListener("input", sync);
  // The box let go of the keys: closed, unless they came straight back (a tap on a line, on a touch screen, moves them first).
  input.addEventListener("blur", () => void setTimeout(() => document.activeElement !== input && close(), 200));
  // Its keys first, before the box's own (Enter sends; Esc stops a turn): held at the form, on their way in.
  form.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (!isOpen() || event.target !== input || event.isComposing) return;
      const keys: Record<string, () => void> = {
        ArrowDown: () => shown.length && select((active + 1) % shown.length),
        ArrowUp: () => shown.length && select((active - 1 + shown.length) % shown.length),
        Enter: () => (shown.length ? take(active) : close()),
        Tab: () => shown.length && take(active),
        Escape: () => ((dismissed = input.value), close()),
      };
      const run = keys[event.key];
      if (!run || (event.key === "Enter" && event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      run();
    },
    { capture: true },
  );

  return {
    el,
    open: isOpen,
    close,
    stale: () => void (items = null),
  };
}
