import type { ConversationSummary } from "@invincible/core";
import type { Api } from "../api.ts";
import { errorMessage } from "../context.ts";
import { badge, button, callout, field, list, listRow, type Tone } from "../ui/controls.ts";
import { openSheet } from "../ui/dialog.ts";
import { h, replace } from "../ui/dom.ts";
import { toast } from "../ui/toast.ts";

/*
 * A chat's pull requests (the projects page of 28 November 2026, approved): the one found from its own branch through
 * your account, read again every 3 minutes, and those you link by their page. Each opens its page on its forge. The
 * node reads a linked one there first, so it's one your account can see; it never says a refused address back.
 */

type ChatPull = NonNullable<ConversationSummary["pulls"]>[number];

/** Open, it stands out; merged or closed, it ended, and is quiet as what ended is (the page's tones: ink, grey, red). */
const TONE: Readonly<Record<ChatPull["state"], Tone>> = { open: "ok", merged: "neutral", closed: "neutral" };

/** A pull request's row: its number and title, how it stands, how the chat has it; its page a tap away. */
export function pullRow(pull: ChatPull, unlink?: () => void): HTMLElement {
  return listRow({
    lead: "review",
    leadTone: TONE[pull.state],
    title: h("a", { href: pull.url, target: "_blank", rel: "noopener noreferrer" }, `#${pull.number}`, pull.title ? ` ${pull.title}` : ""),
    sub: pull.source === "branch" ? "Found from its own branch" : "Linked by you",
    meta: [badge(pull.state, TONE[pull.state])],
    trail: unlink ? button("Unlink", { size: "sm", variant: "ghost", onClick: unlink }) : undefined,
    wrap: true,
  });
}

/** The sheet: its pull requests, and a page to link. `changed` is told what the node keeps after each change. */
export function openChatPulls(api: Api, chat: { id: string; pulls: readonly ChatPull[] }, changed: (pulls: ChatPull[]) => void): void {
  let pulls = [...chat.pulls];
  const rows = h("div", { class: "group-rows" });
  const problem = h("div");
  const page = h("input", { class: "input mono", type: "url", maxlength: 500, autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", placeholder: "https://github.com/you/project/pull/12" });
  const ask = async (url: string, remove: boolean): Promise<void> => {
    replace(problem);
    try {
      pulls = (await api.post<{ pulls: ChatPull[] }>("/api/conversations/pull-requests", { chat: chat.id, url, ...(remove ? { remove: true } : {}) })).pulls;
      if (!remove) page.value = "";
      changed(pulls);
      draw();
      toast(remove ? "Unlinked" : "Linked", { tone: "info" });
    } catch (error) {
      replace(problem, callout("danger", errorMessage(error), { title: remove ? "Not unlinked" : "Not linked" }));
    }
  };
  const draw = (): void => {
    replace(rows, list(pulls.map((pull) => pullRow(pull, pull.source === "linked" ? () => void ask(pull.url, true) : undefined)), { empty: { icon: "review", title: "None yet", body: "One opened from its own branch shows here on its own, within 3 minutes. Or link one by its page.", compact: true } }));
  };
  draw();
  const link = (): void => {
    const url = page.value.trim();
    if (!url) return replace(problem, callout("warn", "Give its page, as your browser shows it."));
    void ask(url, false);
  };
  const sheet = openSheet({
    title: "Its pull requests",
    description: "Read on their forges: through your account where the repository is one of this chat's project's remotes, set from a device that can use your accounts; any other as anyone reads it. Your tokens stay sealed on the node.",
    size: "wide",
    body: h(
      "div",
      { class: "stack" },
      rows,
      h("form", { class: "stack tight", onsubmit: (e: Event) => { e.preventDefault(); link(); } }, field("Link one by its page", page, { hint: "On GitHub or a Forgejo an account of yours is on." }), problem),
    ),
    footer: [button("Done", { onClick: () => sheet.close() }), button("Link it", { variant: "primary", onClick: link })],
    initialFocus: () => page,
  });
}
