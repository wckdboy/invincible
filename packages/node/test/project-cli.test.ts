import { expect, spyOn, test } from "bun:test";
import type { AccountFacts, AccountSignInView, EnvironmentView, ForgeRepositoryView, ProjectView, RouteName } from "@invincible/core";
import { accountCommand, chatBranchLines, chatBranchWords, chatLinkCommand, environmentsCommand, projectSetInput, projectsCommand } from "../src/project-cli.ts";

/*
 * Projects as T3 Code structures them, your forge accounts and where checkouts live, at a terminal (the projects page of
 * 28 November 2026, approved), against what the node would answer. A token is typed into a hidden prompt, never a flag,
 * and never printed; the node checks it on its forge. Every token here is obviously fake.
 */

const SOVWARE: AccountFacts = { id: `ac_${"S".repeat(22)}`, kind: "forgejo", url: "https://sovware.io", host: "sovware.io", login: "wckdboy", scopes: ["read:user", "write:repository"], via: "token", addedAt: 1_795_100_000_000 };
const GITHUB: AccountFacts = { id: `ac_${"G".repeat(22)}`, kind: "github", url: "https://github.com", host: "github.com", login: "wckdboy", scopes: [], via: "app", addedAt: 1_795_100_001_000 };
const PROJECT = {
  id: "invincible",
  name: "Invincible",
  instructions: "",
  repo: "https://sovware.io/wckdboy/invincible.git",
  remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }, { name: "github", url: "https://github.com/wckdboy/invincible.git" }],
  canonical: null,
  identity: { canonicalKey: "sovware.io/wckdboy/invincible", provider: "forgejo", host: "sovware.io", owner: "wckdboy", name: "invincible", displayName: "wckdboy/invincible", webUrl: "https://sovware.io/wckdboy/invincible", remote: "origin", others: [{ remote: "github", canonicalKey: "github.com/wckdboy/invincible" }] },
  mode: "worktree",
  modeChosen: false,
  model: null,
  icon: null,
  pinnedAt: null,
  archivedAt: null,
  checkouts: [{ environment: `vm:n_${"u".repeat(43)}:0123456789`, path: "/work/projects/invincible", at: 1 }],
} as unknown as ProjectView;

function node(answers: Partial<Record<RouteName, unknown | ((input: unknown) => unknown)>> = {}) {
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      const answer = answers[name];
      if (answer === undefined) throw new Error(`${name}: not in this test`);
      return (typeof answer === "function" ? (answer as (input: unknown) => unknown)(input) : answer) as T;
    },
  };
  return { api, asked };
}

async function printed(run: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => void lines.push(parts.join(" ")));
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
}

test("accounts: each by its forge, its login and what its token may do; GitHub's own sign-in said to be off until its App is given", async () => {
  const { api } = node({ accounts: { accounts: [SOVWARE, GITHUB], unknown: [{ id: `ac_${"U".repeat(22)}`, kind: "gitlab", url: "https://gitlab.com", login: "me", addedAt: 1 }], githubApp: false } });
  const text = await printed(() => accountCommand(api, "ls", [], {}));
  expect(text).toContain(`${SOVWARE.id}  Forgejo  wckdboy on sovware.io  (a token: read:user, write:repository)`);
  expect(text).toContain(`${GITHUB.id}  GitHub  wckdboy on github.com  (GitHub's own sign-in)`);
  expect(text).toContain("gitlab, a later release's: kept, used for nothing");
  expect(text).toContain("GitHub's own sign-in is off until its App is given: invincible account app github <client-id>");
});

test("adding one: its token typed hidden, never a flag, never printed; GitHub's address is its own, a Forgejo's yours to give", async () => {
  const hidden: string[] = [];
  const { api, asked } = node({ addAccount: { account: SOVWARE } });
  const text = await printed(() => accountCommand(api, "add", ["forgejo", "https://sovware.io"], {}, async (prompt) => (hidden.push(prompt), "test-only-forgejo-token-0001")));
  expect(hidden).toEqual(["Paste the token you made on sovware.io (hidden): "]);
  expect(asked.at(-1)).toEqual({ name: "addAccount", input: { kind: "forgejo", url: "https://sovware.io", token: "test-only-forgejo-token-0001" } });
  expect(text).toBe(`Added wckdboy on sovware.io (${SOVWARE.id}).`);
  const github = node({ addAccount: { account: GITHUB } });
  await printed(() => accountCommand(github.api, "add", ["github"], {}, async () => "test-only-github-token-0001"));
  expect(github.asked.at(-1)?.input).toEqual({ kind: "github", token: "test-only-github-token-0001" });
  // A Forgejo's address is yours to give; a token on the command line is refused before anything is sent.
  await expect(accountCommand(node().api, "add", ["forgejo"], {}, async () => "x")).rejects.toThrow("usage: invincible account add forgejo <its address, https://…>");
  await expect(accountCommand(node().api, "add", ["github"], { token: "test-only-0002" }, async () => "x")).rejects.toThrow("a token is typed into its hidden prompt, never a flag");
});

test("its repositories, to add one as a project: each with its address a remote takes; taken away with your yes", async () => {
  const repos: ForgeRepositoryView[] = [{ fullName: "wckdboy/invincible", owner: "wckdboy", name: "invincible", private: true, defaultBranch: "main", cloneUrl: "https://sovware.io/wckdboy/invincible.git", webUrl: "https://sovware.io/wckdboy/invincible", description: null }];
  const { api, asked } = node({ accountRepositories: { repositories: repos, more: true }, removeAccount: { removed: SOVWARE.id } });
  const text = await printed(() => accountCommand(api, "repos", [SOVWARE.id, "inv"], { page: "2" }));
  expect(asked.at(-1)).toEqual({ name: "accountRepositories", input: { id: SOVWARE.id, query: "inv", page: 2 } });
  expect(text).toContain("wckdboy/invincible  private · main  https://sovware.io/wckdboy/invincible.git");
  expect(text).toContain("More: --page 3");
  expect(text).toContain("invincible project set <id> --name \"…\" --remote origin=<its address>");
  await printed(() => accountCommand(api, "rm", [SOVWARE.id], { yes: true }));
  expect(asked.at(-1)).toEqual({ name: "removeAccount", input: { id: SOVWARE.id } });
});

test("GitHub's own sign-in: what it needs before its App is given; with it, the code to enter, waited for, then the account", async () => {
  const off = node({ accountSignIn: { id: null, state: "needs-app", why: "register a GitHub App with Device Flow on, then give its client id: invincible account app github <client-id>" } satisfies AccountSignInView });
  expect(await printed(() => accountCommand(off.api, "sign-in", ["github"], {}))).toContain("register a GitHub App with Device Flow on");
  const app = node({ setAccountApp: { githubApp: true } });
  await printed(() => accountCommand(app.api, "app", ["github", "Iv1.0123456789abcdef"], {}));
  expect(app.asked.at(-1)).toEqual({ name: "setAccountApp", input: { kind: "github", clientId: "Iv1.0123456789abcdef" } });
  const states: AccountSignInView[] = [
    { id: `si_${"A".repeat(22)}`, state: "waiting", code: "WDJB-MJHT", page: "https://github.com/login/device", expiresAt: 2 },
    { id: `si_${"A".repeat(22)}`, state: "added", account: GITHUB },
  ];
  const on = node({ accountSignIn: states[0], accountSignInState: () => states[1] });
  const text = await printed(() => accountCommand(on.api, "sign-in", ["github"], {}, undefined, async () => {}));
  expect(text).toContain("Enter WDJB-MJHT at https://github.com/login/device");
  expect(text.split("\n").at(-1)).toBe(`Signed in: wckdboy on github.com (${GITHUB.id}).`);
});

test("a project set at a terminal: its remotes, the one you mark, how its chats work, its model; what you leave out stays", () => {
  expect(projectSetInput("invincible", { remote: ["origin=https://sovware.io/wckdboy/invincible.git", "github=https://github.com/wckdboy/invincible.git"], canonical: "origin", mode: "worktree", model: "opencode-go/glm-5.3" }, PROJECT)).toEqual({
    id: "invincible",
    name: "Invincible",
    remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }, { name: "github", url: "https://github.com/wckdboy/invincible.git" }],
    canonical: "origin",
    mode: "worktree",
    model: "opencode-go/glm-5.3",
  });
  // none clears a mark, a mode chosen, a model; an older app's --repo still works; a new project needs its name.
  expect(projectSetInput("invincible", { canonical: "none", mode: "auto", model: "none" }, PROJECT)).toEqual({ id: "invincible", name: "Invincible", canonical: null, mode: null, model: null });
  expect(projectSetInput("site", { name: "Site", repo: "https://github.com/wckdboy/site.git" }, undefined)).toEqual({ id: "site", name: "Site", repo: "https://github.com/wckdboy/site.git" });
  expect(() => projectSetInput("site", {}, undefined)).toThrow("a new project needs --name");
  expect(() => projectSetInput("site", { name: "Site", remote: ["origin"] }, undefined)).toThrow("--remote takes <name>=<address>");
  expect(() => projectSetInput("site", { name: "Site", mode: "sometimes" }, undefined)).toThrow("--mode takes worktree, local or auto");
});

test("projects: each by its repository as every surface shows it, how its chats work, where it's checked out; --json as the node says", async () => {
  const { api } = node({ projects: { projects: [PROJECT] } });
  const text = await printed(() => projectsCommand(api, {}));
  expect(text).toContain("invincible           Invincible  wckdboy/invincible (Forgejo) · a worktree a chat · checked out on 1 environment");
  expect(text).toContain("remotes: origin (stands for it), github");
  expect(JSON.parse(await printed(() => projectsCommand(api, { json: true })))).toEqual([PROJECT]);
});

test("environments: the fleet's full nodes and the VMs on them, the one that answered marked", async () => {
  const environments: EnvironmentView[] = [
    { id: `n_${"u".repeat(43)}`, kind: "node", label: "ultra", node: `n_${"u".repeat(43)}`, os: "linux", arch: "x64", here: true },
    { id: `vm:n_${"u".repeat(43)}:0123456789`, kind: "vm", label: "Your agent's computer", node: `n_${"u".repeat(43)}`, os: "linux", arch: null, here: true },
  ];
  const { api } = node({ environments: { environments } });
  const text = await printed(() => environmentsCommand(api, {}));
  expect(text).toContain("ultra  a node · linux x64 · this one");
  expect(text).toContain("Your agent's computer  a VM on ultra");
});

test("a chat's own branch and its pull requests: under its title, and the one its chip says in the list; none, nothing said", () => {
  const worktree = { environment: `vm:n_${"u".repeat(43)}:0123456789`, path: "/work/worktrees/invincible/k3j9x2mq7wte", branch: "invincible/k3j9x2mq7wte", base: "origin/main", at: 1 };
  const pulls = [
    { number: 12, state: "merged" as const, url: "https://sovware.io/wckdboy/invincible/pulls/12", title: "Make sync quicker", source: "branch" as const, at: 2 },
    { number: 7, state: "open" as const, url: "https://github.com/wckdboy/site/pull/7", title: "Its page too", source: "linked" as const, at: 2 },
  ];
  expect(chatBranchLines({ worktree, pulls })).toEqual([
    "On its own branch, invincible/k3j9x2mq7wte, in /work/worktrees/invincible/k3j9x2mq7wte on your agent's computer (begun from origin/main)",
    "Its pull request #12, merged (from its branch): Make sync quicker  https://sovware.io/wckdboy/invincible/pulls/12",
    "Its pull request #7, open (linked): Its page too  https://github.com/wckdboy/site/pull/7",
  ]);
  // (The chip says the first open one, else the first.)
  expect(chatBranchWords({ worktree, pulls })).toBe(" · invincible/k3j9x2mq7wte · PR #7 open");
  expect(chatBranchWords({ worktree: null, pulls: [pulls[0]!] })).toBe(" · PR #12 merged");
  expect(chatBranchLines({ worktree: null, pulls: [] })).toEqual([]);
  expect(chatBranchWords({ worktree: null })).toBe("");
});

test("a pull request linked to a chat by its page, and unlinked: the node reads it on its forge; the address is the one thing sent", async () => {
  const linked = { number: 7, state: "open" as const, url: "https://github.com/wckdboy/site/pull/7", title: "Its page too", source: "linked" as const, at: 2 };
  const { api, asked } = node({ chatPullRequests: (input: unknown) => ({ pulls: (input as { remove?: boolean }).remove ? [] : [linked] }) });
  const text = await printed(() => chatLinkCommand(api, "link", ["c_1", "https://github.com/wckdboy/site/pull/7"]));
  expect(text).toContain("Linked.");
  expect(text).toContain("Its pull request #7, open (linked): Its page too  https://github.com/wckdboy/site/pull/7");
  expect(await printed(() => chatLinkCommand(api, "unlink", ["c_1", "https://github.com/wckdboy/site/pull/7"]))).toBe("Unlinked.");
  expect(asked).toEqual([
    { name: "chatPullRequests", input: { chat: "c_1", url: "https://github.com/wckdboy/site/pull/7" } },
    { name: "chatPullRequests", input: { chat: "c_1", url: "https://github.com/wckdboy/site/pull/7", remove: true } },
  ]);
  // (Its usage, before anything is sent.)
  await expect(chatLinkCommand(api, "link", ["c_1"])).rejects.toThrow("usage: invincible chat link <chat id> <its page");
  expect(asked).toHaveLength(2);
});

test("projects: one whose remote won't clone through your account says so, and how to have it (F9)", async () => {
  const { api } = node({ projects: { projects: [{ ...PROJECT, cloneWithoutAccount: true, withAccount: [] }] } });
  const text = await printed(() => projectsCommand(api, {}));
  expect(text).toContain("cloned without your account: its remote was set by a device that can't use your accounts; set it again from one that can (invincible project set invincible --name …)");
});
