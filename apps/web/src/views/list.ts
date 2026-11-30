import type { View } from "../context.ts";
import { h, replace } from "../ui/dom.ts";
import { headGear, placesHave, rosterNav } from "./sidebar.ts";

/*
 * A phone's home: the list (#/list; the owner's word of 28 November 2026, list-first phones as Grok Bot's: "like a chat
 * app, with the primary at the top, the other agents, and a settings menu"; the iPhone's HomeList.swift and Android's
 * HomeList.kt the same, the web after them at the lead's word of 30 November 2026). Its head: Settings, the gear, at its
 * top left, then Invincible. Then the list a tablet's sidebar is (views/sidebar.ts rosterNav, as a list): your agent
 * pinned, then every agent and room by when each last did something, each its face, its name and when, its line and its
 * dot; Everything else and your node's line at its foot; search and + at its bottom right, within a thumb's reach. A row
 * opens its chat over it, and back comes home to it (views/sidebar.ts backToList: a thread's arrow, a page's top bar's,
 * a swipe from the left edge); there is no drawer. A wider screen has it as its sidebar, and opens on your agent's
 * conversation (shell.ts sends #/list there).
 */
/** How far down the list was left, kept for when you come back to it, as a chat app's is (this visit's only). */
let left = 0;

export const listView: View = (root, ctx, { scope }) => {
  const roster = rosterNav(ctx, () => {}, { list: true });
  const body = roster.el.querySelector<HTMLElement>(".roster-body");
  scope.add(() => {
    left = body?.scrollTop ?? 0;
    roster.dispose();
  });
  // (Nothing beside it to mark: the list is the screen.)
  roster.at({ route: "list" });
  replace(
    root,
    h(
      "section",
      { class: "list-page", "aria-labelledby": "list-title" },
      h("header", { class: "list-head" }, placesHave(ctx, "settings") ? headGear(() => ctx.navigate("settings")) : null, h("h1", { id: "list-title" }, "Invincible")),
      roster.el,
    ),
  );
  // (Its rows are there already, from the table the app has: it is put where it was before its first frame.)
  if (body && left) body.scrollTop = left;
  void ctx.live.refreshTeam();
};
