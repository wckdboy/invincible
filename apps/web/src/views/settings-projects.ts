import type { AccountsView, EnvironmentView, ForgeRepositoryView, ProjectView } from "@invincible/core";
import { type Ctx, errorMessage } from "../context.ts";
import { projectIdFrom } from "../lib/chats.ts";
import { badge, button, callout, field, linkButton, list, listRow, section, skeletonRows } from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { h, replace, type Scope } from "../ui/dom.ts";
import { toast } from "../ui/toast.ts";
import { addAccount, FORGE_NAMES } from "./accounts.ts";
import { editProject } from "./project-edit.ts";

/*
 * Settings' Projects and Environments (the projects page of 28 November 2026, approved). A project as T3 Code holds one:
 * its repository as every surface shows it (its identity, from its remotes), how its chats work, where it's checked
 * out, pinned and archived. Add one from an account's repositories, or by its address. Environments are where a
 * checkout lives and work runs: the fleet's full nodes and the VMs on them, nothing of their own. What each group reads
 * comes last, all of it at once, so an answer that comes late adds below what is there and moves nothing.
 */

const PROVIDERS: Readonly<Record<string, string>> = { ...FORGE_NAMES, gitlab: "GitLab", git: "git" };

/** A project's line, as its row says it: its repository, its forge, and how its chats work. */
export function projectLine(project: Pick<ProjectView, "identity" | "repo" | "mode">): string {
  const where = project.identity ? `${project.identity.displayName} · ${PROVIDERS[project.identity.provider] ?? project.identity.provider}` : project.repo ? project.repo : "No repository";
  return `${where} · ${project.mode === "worktree" ? "a worktree a chat" : "one checkout its chats share"}`;
}

/**
 * What a project says where its remote won't clone through your account although one of yours is on its forge: its
 * remote was set by a device that can't use your accounts (the lead's call of 29 November 2026, F9), and how to have it.
 */
export function projectNote(project: Pick<ProjectView, "cloneWithoutAccount">): string | null {
  return project.cloneWithoutAccount ? "Cloned at its own address, a public repository's alone: its remote was set by a device that can't use your accounts. Save it here to clone it through yours." : null;
}

/** Projects as Settings lists them: pinned first, then the rest in the node's order; archived ones apart, after. */
export function projectsInOrder(projects: readonly ProjectView[]): { shown: ProjectView[]; archived: ProjectView[] } {
  const live = projects.filter((p) => !p.archivedAt);
  return { shown: [...live.filter((p) => p.pinnedAt).sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0)), ...live.filter((p) => !p.pinnedAt)], archived: projects.filter((p) => p.archivedAt) };
}

export function projectsGroup(panel: HTMLElement, ctx: Ctx, scope: Scope): void {
  const maySet = ctx.can("brain:write");
  const rows = h("div", { class: "group-rows" }, skeletonRows(3, { avatar: true }));
  let projects: ProjectView[] = [];
  replace(
    panel,
    section(
      "Projects",
      {
        note: "Each repository your agents work in: its remotes, the one that stands for it, how its chats work and where it's checked out. Every node knows them.",
        actions: maySet
          ? h(
              "div",
              { class: "row" },
              button("Add from an account", { size: "sm", variant: "ghost", icon: "plug", onClick: () => void fromAccount(ctx).then((made) => made && void read()) }),
              button("New project", { size: "sm", icon: "plus", onClick: () => void editProject(ctx, projects).then((made) => made && void read()) }),
            )
          : undefined,
      },
      rows,
    ),
  );
  const set = async (project: ProjectView, change: Record<string, unknown>, said: string): Promise<void> => {
    try {
      await ctx.api.post("/api/projects", { id: project.id, name: project.name, ...change });
      toast(said, { tone: "info" });
      void read();
    } catch (error) {
      toast(errorMessage(error), { tone: "error" });
    }
  };
  const clone = async (project: ProjectView): Promise<void> => {
    toast(`Cloning ${project.name} on your agent's computer…`, { tone: "info" });
    try {
      await ctx.api.post("/api/projects/checkout", { id: project.id });
      toast(`${project.name} is checked out on your agent's computer`, { tone: "info" });
      void read();
    } catch (error) {
      toast(errorMessage(error), { tone: "error" });
    }
  };
  const remove = async (project: ProjectView): Promise<void> => {
    const ok = await confirmAction({ title: `Remove ${project.name}?`, body: [h("p", {}, "Its chats stay, outside any project. Its checkouts stay where they are.")], confirmLabel: "Remove it" });
    if (!ok) return;
    try {
      await ctx.api.post("/api/projects/remove", { id: project.id });
      toast("Project removed", { tone: "info" });
    } catch (error) {
      toast(errorMessage(error), { tone: "error" });
    }
    void read();
  };
  const rowOf = (project: ProjectView) =>
    listRow({
      lead: "folder",
      title: project.name,
      sub: projectLine(project),
      meta: [
        project.pinnedAt ? badge("Pinned", "neutral", "pin") : null,
        project.archivedAt ? badge("Archived", "neutral", "archive") : null,
        project.checkouts.length ? badge(`Checked out on ${project.checkouts.length}`, "ok") : null,
      ].filter((one): one is HTMLElement => one !== null),
      ...(projectNote(project) ? { body: h("p", { class: "tiny subtle" }, projectNote(project)) } : {}),
      trail: maySet
        ? h(
            "div",
            { class: "row tight" },
            project.identity && !project.checkouts.length ? button("Clone", { size: "sm", variant: "ghost", icon: "download", onClick: () => void clone(project) }) : null,
            button(project.pinnedAt ? "Unpin" : "Pin", { size: "sm", variant: "ghost", iconOnly: true, icon: "pin", onClick: () => void set(project, { pinned: !project.pinnedAt }, project.pinnedAt ? "No longer pinned" : "Pinned") }),
            button(project.archivedAt ? "Back from the archive" : "Archive", { size: "sm", variant: "ghost", iconOnly: true, icon: "archive", onClick: () => void set(project, { archived: !project.archivedAt }, project.archivedAt ? "Back from the archive" : "Archived") }),
            button("Remove", { size: "sm", variant: "ghost", iconOnly: true, icon: "trash", onClick: () => void remove(project) }),
            button("Edit", { size: "sm", variant: "ghost", icon: "edit", onClick: () => void editProject(ctx, projects, project).then((saved) => saved && void read()) }),
          )
        : undefined,
      wrap: true,
    });
  const read = async (): Promise<void> => {
    try {
      projects = (await ctx.api.get<{ projects: ProjectView[] }>("/api/projects", scope.signal)).projects;
      const { shown, archived } = projectsInOrder(projects);
      replace(
        rows,
        list(shown.map(rowOf), { empty: { icon: "folder", title: "No projects yet", body: "A project is a repository your agents work in: add one from an account, or by its address.", compact: true } }),
        archived.length ? h("h3", { class: "group-subhead" }, "Archived") : null,
        archived.length ? list(archived.map(rowOf)) : null,
      );
    } catch (error) {
      if (!scope.signal.aborted) replace(rows, callout("danger", errorMessage(error), { title: "Couldn't read your projects" }));
    }
  };
  void read();
}

/** A project made from one of an account's repositories: its name and its origin remote, the repository's own address. */
export function projectFromRepository(repository: ForgeRepositoryView, taken: readonly string[]): { id: string; name: string; remotes: { name: string; url: string }[] } {
  return { id: projectIdFrom(repository.name, [...taken]), name: repository.name, remotes: [{ name: "origin", url: repository.cloneUrl }] };
}

/** The sheet that adds a project from an account's repositories: an account, words in its name, one picked. */
function fromAccount(ctx: Ctx): Promise<boolean> {
  return new Promise((resolve) => {
    let made = false;
    const body = h("div", { class: "stack" }, skeletonRows(2));
    const problem = h("div");
    const sheet = openSheet({
      title: "Add a project from an account",
      description: "One of the repositories an account of yours holds, its origin remote its own address. Its token stays sealed on the node.",
      size: "wide",
      body: h("div", { class: "stack" }, body, problem),
      footer: [button("Cancel", { onClick: () => sheet.close() })],
      onClose: () => resolve(made),
    });
    void (async () => {
      try {
        const [{ accounts }, { projects }] = await Promise.all([ctx.api.get<AccountsView>("/api/accounts"), ctx.api.get<{ projects: ProjectView[] }>("/api/projects")]);
        if (!accounts.length) {
          replace(body, callout("quiet", "Add your GitHub account, or a Forgejo's, to pick from its repositories.", { title: "No accounts yet", actions: button("Add an account", { size: "sm", icon: "plus", onClick: () => void addAccount(ctx).then((added) => added && (sheet.close(), void fromAccount(ctx).then(resolve))) }) }));
          return;
        }
        const pick = h("select", { class: "input" }, ...accounts.map((a) => h("option", { value: a.id }, `${a.login} on ${a.host}`)));
        const words = h("input", { class: "input", type: "search", maxlength: 100, placeholder: "Words in its name", autocomplete: "off" });
        const found = h("div", { class: "group-rows" });
        const search = async (): Promise<void> => {
          replace(found, skeletonRows(3));
          try {
            const { repositories } = await ctx.api.post<{ repositories: ForgeRepositoryView[]; more: boolean }>("/api/accounts/repositories", { id: pick.value, ...(words.value.trim() ? { query: words.value.trim() } : {}) });
            replace(
              found,
              list(
                repositories.map((repository) =>
                  listRow({
                    lead: "folder",
                    title: repository.fullName,
                    sub: `${repository.private ? "Private" : "Public"}${repository.defaultBranch ? ` · ${repository.defaultBranch}` : ""}${repository.description ? ` · ${repository.description}` : ""}`,
                    trail: button("Add it", {
                      size: "sm",
                      onClick: async () => {
                        try {
                          const input = projectFromRepository(repository, projects.map((p) => p.id));
                          await ctx.api.post("/api/projects", input);
                          made = true;
                          toast(`${input.name} added`, { tone: "info" });
                          sheet.close();
                        } catch (error) {
                          replace(problem, callout("danger", errorMessage(error), { title: "Not added" }));
                        }
                      },
                    }),
                    wrap: true,
                  }),
                ),
                { empty: { icon: "folder", title: "None of its repositories has those words", compact: true } },
              ),
            );
          } catch (error) {
            replace(found, callout("danger", errorMessage(error), { title: "Couldn't read its repositories" }));
          }
        };
        pick.addEventListener("change", () => void search());
        let typing = 0;
        words.addEventListener("input", () => {
          clearTimeout(typing);
          typing = window.setTimeout(() => void search(), 300);
        });
        replace(body, field("Account", pick), field("Find it", words), found);
        void search();
      } catch (error) {
        replace(body, callout("danger", errorMessage(error), { title: "Couldn't read your accounts" }));
      }
    })();
  });
}

/** An environment's line: what it is, and its system where it says one. */
export function environmentLine(environment: EnvironmentView, nodes: ReadonlyMap<string, string>): string {
  const system = [environment.os, environment.arch].filter(Boolean).join(" ");
  if (environment.kind === "node") return [`A node${system ? ` · ${system}` : ""}`, environment.here ? "the one you're talking to" : null].filter(Boolean).join(" · ");
  return `A VM on ${nodes.get(environment.node) ?? "another node"}${system ? ` · ${system}` : ""}`;
}

export function environmentsGroup(panel: HTMLElement, ctx: Ctx, scope: Scope): void {
  const rows = h("div", { class: "group-rows" }, skeletonRows(2, { avatar: true }));
  replace(
    panel,
    section(
      "Environments",
      {
        note: "Where checkouts live and work runs: the fleet's full nodes, and the VMs on them (your agent's computer, each agent's own). A project's checkout is on your agent's computer; a chat's worktree beside it.",
        actions: ctx.can("mind:read") ? linkButton("Add a machine", "#/fleet", { size: "sm", icon: "plus" }) : undefined,
      },
      rows,
    ),
  );
  void (async () => {
    try {
      const { environments } = await ctx.api.get<{ environments: EnvironmentView[] }>("/api/environments", scope.signal);
      const nodes = new Map(environments.filter((e) => e.kind === "node").map((e) => [e.node, e.label]));
      replace(rows, list(environments.map((environment) => listRow({ lead: environment.kind === "node" ? "server" : "sandbox", title: environment.label, sub: environmentLine(environment, nodes) }))));
    } catch (error) {
      if (!scope.signal.aborted) replace(rows, callout("danger", errorMessage(error), { title: "Couldn't read where work runs" }));
    }
  })();
}
