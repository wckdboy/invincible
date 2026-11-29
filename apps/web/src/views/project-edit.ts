import type { ProjectView } from "@invincible/core";
import { ApiError, type Issue } from "../api.ts";
import { type Ctx, errorMessage } from "../context.ts";
import { projectIdFrom } from "../lib/chats.ts";
import { button, callout, field } from "../ui/controls.ts";
import { openSheet } from "../ui/dialog.ts";
import { h, replace } from "../ui/dom.ts";
import { icon } from "../ui/icons.ts";
import { toast } from "../ui/toast.ts";

/*
 * A project as T3 Code holds one (the projects page of 28 November 2026, approved): its name, its instructions, its
 * remotes (all of them, in your order: the one that stands for it marked, else upstream, then origin), how its chats
 * work (a worktree a chat where it has a remote, unless you choose one checkout), and the model its chats begin on.
 * The node says what it refuses an address for, and the field it was in: shown there, never the address said back.
 */

export type ChatMode = "auto" | "worktree" | "local";

/** What the sheet holds, read as the node takes it: remotes left blank are none; a mode of auto is unchosen. */
export interface ProjectForm {
  id: string;
  name: string;
  instructions: string;
  remotes: { name: string; url: string }[];
  /** The remote you marked as standing for it (null: T3 Code's order chooses). */
  canonical: string | null;
  mode: ChatMode;
  model: string;
}

/** The node's input for what the sheet holds (setProject). */
export function projectInputOf(form: ProjectForm): Record<string, unknown> {
  const remotes = form.remotes.map((r) => ({ name: r.name.trim(), url: r.url.trim() })).filter((r) => r.name || r.url);
  return {
    id: form.id,
    name: form.name.trim(),
    instructions: form.instructions,
    remotes,
    canonical: form.canonical && remotes.some((r) => r.name === form.canonical) ? form.canonical : null,
    mode: form.mode === "auto" ? null : form.mode,
    model: form.model.trim() || null,
  };
}

/** The node's words as a sentence: its first letter a capital (a reason says why, from where it begins). */
const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** What the node refused, by where in the sheet: a remote's address or name (by its row), else the sheet as a whole. */
export function issuesByField(issues: readonly Issue[]): { remotes: Map<number, { name?: string; url?: string }>; rest: string[] } {
  const remotes = new Map<number, { name?: string; url?: string }>();
  const rest: string[] = [];
  for (const issue of issues) {
    const at = /^remotes\.(\d+)\.(name|url)$/.exec(issue.path);
    if (at) remotes.set(Number(at[1]), { ...remotes.get(Number(at[1])), [at[2]!]: issue.message });
    else rest.push(issue.path === "repo" || issue.path === "" ? issue.message : `${issue.path}: ${issue.message}`);
  }
  return { remotes, rest };
}

/** Make or change a project. Resolves with its id when saved. */
export function editProject(ctx: Ctx, all: ProjectView[], existing?: ProjectView): Promise<string | null> {
  return new Promise((resolve) => {
    const name = h("input", { class: "input", type: "text", maxlength: 80, value: existing?.name ?? "", autocomplete: "off", placeholder: "e.g. Rocket engine" });
    const instructions = h("textarea", { class: "input", rows: 6, maxlength: 8000, placeholder: "What your agent should know and do in this project: goals, conventions, units, what to avoid…" }, existing?.instructions ?? "");
    const model = h("input", { class: "input mono", type: "text", maxlength: 256, value: existing?.model ?? "", autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", placeholder: "the role's own (provider/model to choose one)" });
    const idHint = h("span", { class: "mono" });
    const problem = h("div");
    const idOf = () => existing?.id ?? projectIdFrom(name.value, all.map((p) => p.id));
    const syncId = () => (idHint.textContent = idOf());
    name.addEventListener("input", syncId);
    syncId();

    // ---- its remotes: one row each, the one that stands for it marked ----
    type Row = { el: HTMLElement; name: HTMLInputElement; url: HTMLInputElement; stands: HTMLInputElement; nameWhy: HTMLElement; urlWhy: HTMLElement };
    const rows: Row[] = [];
    const remotesList = h("div", { class: "remote-rows", role: "list" });
    const group = `stands-${Math.random().toString(36).slice(2, 8)}`;
    const addRow = (remote: { name: string; url: string }, marked: boolean): Row => {
      const rowName = h("input", { class: "input mono remote-name", type: "text", maxlength: 64, value: remote.name, autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", "aria-label": "Its name", placeholder: "origin" });
      const rowUrl = h("input", { class: "input mono remote-url", type: "text", maxlength: 300, value: remote.url, autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", "aria-label": "Its address", placeholder: "https://github.com/you/project.git or git@host:you/project.git" });
      const stands = h("input", { type: "radio", name: group, checked: marked, "aria-label": "Stands for the project" });
      const nameWhy = h("div", { class: "field-error", role: "alert" });
      const urlWhy = h("div", { class: "field-error", role: "alert" });
      const row: Row = {
        el: h(
          "div",
          { class: "remote-row", role: "listitem" },
          h("label", { class: "remote-stands", title: "The remote that stands for the project: its identity, its forge, where its chats' worktrees begin" }, stands, h("span", { class: "tiny subtle" }, "Stands for it")),
          h("div", { class: "remote-fields" }, h("div", { class: "remote-name-wrap" }, rowName, nameWhy), h("div", { class: "remote-url-wrap" }, rowUrl, urlWhy)),
          button("Remove this remote", {
            size: "sm",
            variant: "ghost",
            iconOnly: true,
            icon: "trash",
            onClick: () => {
              rows.splice(rows.indexOf(row), 1);
              row.el.remove();
            },
          }),
        ),
        name: rowName,
        url: rowUrl,
        stands,
        nameWhy,
        urlWhy,
      };
      rows.push(row);
      remotesList.append(row.el);
      return row;
    };
    const given = existing?.remotes ?? [];
    const marked = existing?.canonical ?? existing?.identity?.remote ?? null;
    if (given.length) for (const remote of given) addRow(remote, remote.name === marked);
    else addRow({ name: "origin", url: existing?.repo ?? "" }, true);
    const addRemote = button("Add a remote", { size: "sm", variant: "ghost", icon: "plus", onClick: () => addRow({ name: rows.length ? "" : "origin", url: "" }, !rows.length).name.focus() });

    // ---- how its chats work: a choice of three, said in full at any width (side by side, a phone's cut them short) ----
    let mode: ChatMode = existing?.modeChosen ? (existing.mode as ChatMode) : "auto";
    const MODES: [ChatMode, string][] = [
      ["auto", "As its remotes say"],
      ["worktree", "A worktree a chat"],
      ["local", "One checkout"],
    ];
    const modes = h("select", { class: "input" }, ...MODES.map(([value, label]) => h("option", { value }, label)));
    modes.value = mode;
    modes.addEventListener("change", () => (mode = modes.value as ChatMode));

    const formOf = (): ProjectForm => ({
      id: idOf(),
      name: name.value,
      instructions: instructions.value,
      remotes: rows.map((row) => ({ name: row.name.value, url: row.url.value })),
      canonical: rows.find((row) => row.stands.checked)?.name.value.trim() || null,
      mode,
      model: model.value,
    });

    let done = false;
    const save = async () => {
      for (const row of rows) {
        replace(row.nameWhy);
        replace(row.urlWhy);
      }
      replace(problem);
      if (!name.value.trim()) return replace(problem, callout("warn", "Give it a name."));
      try {
        const form = formOf();
        await ctx.api.post("/api/projects", projectInputOf(form));
        done = true;
        resolve(form.id);
        sheet.close();
        toast(existing ? "Project saved" : "Project made", { tone: "info" });
      } catch (error) {
        // (What the node refused, said where it is: a remote's own row, its address or its name; else the sheet's.)
        const said = error instanceof ApiError ? issuesByField(error.issues) : { remotes: new Map(), rest: [] };
        const kept = rows.filter((row) => row.name.value.trim() || row.url.value.trim());
        for (const [at, why] of said.remotes) {
          const row = kept[at];
          if (!row) continue;
          if (why.name) replace(row.nameWhy, icon("alert", { size: 13 }), h("span", {}, sentence(why.name)));
          if (why.url) replace(row.urlWhy, icon("alert", { size: 13 }), h("span", {}, sentence(why.url)));
        }
        const rest = said.rest.length ? sentence(said.rest.join("; ")) : said.remotes.size ? null : errorMessage(error);
        if (rest) replace(problem, callout("danger", rest, { title: "Couldn't save it" }));
        (kept.find((_, at) => said.remotes.has(at))?.url ?? name).focus();
      }
    };
    const sheet = openSheet({
      title: existing ? `Edit ${existing.name}` : "New project",
      description: "Your agent follows its instructions in every chat in it. Every node knows it.",
      size: "wide",
      body: h(
        "form",
        { class: "stack", onsubmit: (e: Event) => { e.preventDefault(); void save(); } },
        field("Name", name, { hint: existing ? null : h("span", {}, "Its id: ", idHint) }),
        h(
          "div",
          { class: "field" },
          h("div", { class: "label" }, "Remotes"),
          h("div", { class: "hint" }, "Every address it lives at, as git names them: the one that stands for it gives it its identity and its forge. Its token, where it needs one, is your account's, never in an address."),
          remotesList,
          h("div", { class: "row" }, addRemote),
        ),
        field("How its chats work", modes, { hint: "A worktree a chat, from its remote's default branch, where it has a remote: chats working at once never share a checkout. One checkout: every chat works in the project's own." }),
        field("Model its chats begin on", model),
        field("Instructions", instructions, { hint: "Plain words or Markdown. No keys or passwords: they belong in the vault." }),
        problem,
      ),
      footer: [button("Cancel", { onClick: () => sheet.close() }), button(existing ? "Save" : "Make project", { variant: "primary", onClick: () => void save() })],
      initialFocus: () => name,
      onClose: () => {
        if (!done) resolve(null);
      },
    });
  });
}
