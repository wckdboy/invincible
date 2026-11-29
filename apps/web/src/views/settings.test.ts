import { describe, expect, test } from "bun:test";
import type { AccountFacts, EnvironmentView, ForgeRepositoryView, ProjectView } from "@invincible/core";
import { ApiError } from "../api.ts";
import { accountLine } from "./accounts.ts";
import { issuesByField, projectInputOf } from "./project-edit.ts";
import { groupOf, groupsFor, SETTINGS_GROUPS } from "./settings.ts";
import { environmentLine, projectFromRepository, projectLine, projectNote, projectsInOrder } from "./settings-projects.ts";

/*
 * Settings in ten groups, and what its new ones hold (the projects page of 28 November 2026, approved): the groups and
 * their addresses, a project's sheet as the node takes it and its refusals put where they belong, the order projects
 * are listed in, and each row's words. Tokens here are obviously fake.
 */

describe("Settings' ten groups", () => {
  test("in their order, each with its address; a device sees those its scopes allow", () => {
    expect(SETTINGS_GROUPS.map((group) => group.label)).toEqual(["Projects", "Accounts and connectors", "Environments", "Keys", "Providers", "Permissions", "Notifications", "Appearance", "This device", "About"]);
    expect(groupOf("#/settings/accounts")).toBe("accounts");
    expect(groupOf("#/settings")).toBeNull();
    expect(groupOf("#/settings/nowhere")).toBeNull();
    // A device that may only chat: no projects, accounts, environments, keys, providers or notifications to open.
    expect(groupsFor((scope) => scope === "chat").map((group) => group.id)).toEqual(["permissions", "appearance", "device", "about"]);
    expect(groupsFor(() => true)).toHaveLength(10);
  });
});

describe("a project's sheet", () => {
  test("its remotes as you wrote them, blank ones none; your mark only if one of them; auto is unchosen", () => {
    expect(
      projectInputOf({
        id: "invincible",
        name: " Invincible ",
        instructions: "Small steps.",
        remotes: [
          { name: "origin", url: " https://sovware.io/wckdboy/invincible.git " },
          { name: "", url: "" },
          { name: "github", url: "git@github.com:wckdboy/invincible.git" },
        ],
        canonical: "origin",
        mode: "auto",
        model: "",
      }),
    ).toEqual({
      id: "invincible",
      name: "Invincible",
      instructions: "Small steps.",
      remotes: [
        { name: "origin", url: "https://sovware.io/wckdboy/invincible.git" },
        { name: "github", url: "git@github.com:wckdboy/invincible.git" },
      ],
      canonical: "origin",
      mode: null,
      model: null,
    });
    expect(projectInputOf({ id: "x", name: "X", instructions: "", remotes: [], canonical: "gone", mode: "local", model: "opencode-go/glm-5.3" })).toMatchObject({ remotes: [], canonical: null, mode: "local", model: "opencode-go/glm-5.3" });
  });

  test("what the node refused is put where it was: a remote's address or name by its row, the rest on the sheet", () => {
    const refused = new ApiError(400, "a password or token in it", null, [
      { path: "remotes.1.url", message: "a password or token in it: a project's address is kept in the log every replica holds" },
      { path: "remotes.0.name", message: "a remote's name as git takes one" },
      { path: "canonical", message: "the remote it names isn't one of its remotes" },
    ]);
    const said = issuesByField(refused.issues);
    expect([...said.remotes]).toEqual([
      [1, { url: "a password or token in it: a project's address is kept in the log every replica holds" }],
      [0, { name: "a remote's name as git takes one" }],
    ]);
    expect(said.rest).toEqual(["canonical: the remote it names isn't one of its remotes"]);
  });
});

const project = (over: Partial<ProjectView>): ProjectView =>
  ({ id: "p", name: "P", instructions: "", repo: null, checkout: "/work/projects/p", updatedAt: 1, remotes: [], canonical: null, identity: null, mode: "local", modeChosen: false, model: null, icon: null, pinnedAt: null, archivedAt: null, checkouts: [], ...over }) as ProjectView;

describe("projects, as Settings lists them", () => {
  test("pinned first, in the order they were pinned; then the rest as the node lists them; archived apart", () => {
    const listed = [project({ id: "a" }), project({ id: "b", pinnedAt: 20 }), project({ id: "c", archivedAt: 5 }), project({ id: "d", pinnedAt: 10 }), project({ id: "e" })];
    const { shown, archived } = projectsInOrder(listed);
    expect([shown.map((p) => p.id), archived.map((p) => p.id)]).toEqual([["d", "b", "a", "e"], ["c"]]);
  });

  test("each by its repository as every surface shows it, its forge, and how its chats work", () => {
    const identity = { canonicalKey: "sovware.io/wckdboy/invincible", provider: "forgejo", host: "sovware.io", owner: "wckdboy", name: "invincible", displayName: "wckdboy/invincible", webUrl: "https://sovware.io/wckdboy/invincible", remote: "origin", others: [] };
    expect(projectLine(project({ identity: identity as ProjectView["identity"], mode: "worktree" }))).toBe("wckdboy/invincible · Forgejo · a worktree a chat");
    expect(projectLine(project({}))).toBe("No repository · one checkout its chats share");
  });

  test("one added from an account's repositories: its name, and its origin the repository's own address", () => {
    const repository: ForgeRepositoryView = { fullName: "wckdboy/invincible", owner: "wckdboy", name: "invincible", private: true, defaultBranch: "main", cloneUrl: "https://sovware.io/wckdboy/invincible.git", webUrl: "https://sovware.io/wckdboy/invincible", description: null };
    expect(projectFromRepository(repository, ["invincible"])).toEqual({ id: "invincible-2", name: "invincible", remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }] });
  });
});

describe("accounts and environments, as their rows say them", () => {
  test("an account by how it was added; an environment by what it is and where", () => {
    const token = { via: "token", scopes: ["read:user", "write:repository"] } as Pick<AccountFacts, "via" | "scopes">;
    expect(accountLine(token)).toBe("A token: read:user, write:repository");
    expect(accountLine({ via: "app", scopes: [] })).toBe("GitHub's own sign-in, renewed on its own");
    const ultra: EnvironmentView = { id: `n_${"u".repeat(43)}`, kind: "node", label: "ultra", node: `n_${"u".repeat(43)}`, os: "linux", arch: "x64", here: true };
    const computer: EnvironmentView = { id: `vm:n_${"u".repeat(43)}:0123456789`, kind: "vm", label: "Your agent's computer", node: `n_${"u".repeat(43)}`, os: "linux", arch: null, here: true };
    const names = new Map([[ultra.node, "ultra"]]);
    expect(environmentLine(ultra, names)).toBe("A node · linux x64 · the one you're talking to");
    expect(environmentLine(computer, names)).toBe("A VM on ultra · linux");
  });
});

describe("a project whose remote won't clone through your account (the lead's call, 29 November 2026, F9)", () => {
  test("says so, and how to have it: saved here, by a device that may use your accounts", () => {
    expect(projectNote({ cloneWithoutAccount: true })).toBe("Cloned at its own address, a public repository's alone: its remote was set by a device that can't use your accounts. Save it here to clone it through yours.");
    expect(projectNote({ cloneWithoutAccount: false })).toBeNull();
  });
});
