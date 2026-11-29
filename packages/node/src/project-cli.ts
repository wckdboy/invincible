import { type AccountSignInView, type AccountsView, type ChatPull, type ConversationSummary, type EnvironmentView, type ForgeRepositoryView, mainPull, type ProjectInput, type ProjectView, type RouteName } from "@invincible/core";

/*
 * Projects as T3 Code structures them, your forge accounts and where checkouts live, at a terminal (the projects page of
 * 28 November 2026, approved). Thin: every rule lives in the node; this only shapes input and prints. A token is typed
 * into a hidden prompt, never a flag, and never printed: the node checks it on its forge, seals it in the vault and
 * sends it to that forge alone.
 */

export interface Api {
  call<T = any>(name: RouteName, input?: unknown): Promise<T>;
}

type Flags = Record<string, string | boolean | (string | boolean)[] | undefined>;

const tty = process.stdout.isTTY;
const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const str = (flags: Flags, key: string) => (typeof flags[key] === "string" ? (flags[key] as string) : undefined);
const list = (flags: Flags, key: string): string[] => {
  const value = flags[key];
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter((v): v is string => typeof v === "string");
};

/** What the CLI refuses before it sends anything, said as its usage. */
export class CliUsage extends Error {}
const usage = (line: string): never => {
  throw new CliUsage(line);
};

const FORGES: Record<string, string> = { github: "GitHub", forgejo: "Forgejo" };
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** `invincible account …`: your accounts on the forges. */
export async function accountCommand(api: Api, sub: string | undefined, rest: string[], flags: Flags, readHidden?: (prompt: string) => Promise<string>, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<void> {
  switch (sub) {
    case undefined:
    case "ls": {
      const view = await api.call<AccountsView>("accounts");
      if (flags.json) return void console.log(JSON.stringify(view, null, 2));
      if (!view.accounts.length && !view.unknown.length) console.log("No accounts yet. invincible account add github, or invincible account add forgejo <its address>.");
      for (const a of view.accounts) {
        const how = a.via === "app" ? "GitHub's own sign-in" : `a token${a.scopes.length ? `: ${a.scopes.join(", ")}` : ""}`;
        console.log(`  ${bold(a.id)}  ${FORGES[a.kind] ?? a.kind}  ${a.login} on ${a.host}  ${dim(`(${how})`)}`);
      }
      for (const u of view.unknown) console.log(dim(`  ${u.id}  ${u.kind}, a later release's: kept, used for nothing  ${u.login} on ${hostOf(u.url)}`));
      if (!view.githubApp) console.log(dim("\n  GitHub's own sign-in is off until its App is given: invincible account app github <client-id>. A token works meanwhile."));
      return;
    }
    case "add": {
      const kind = rest[0];
      if (kind !== "github" && kind !== "forgejo") return usage("usage: invincible account add github [--url https://…] · invincible account add forgejo <its address, https://…>");
      // (Never a flag: a command line is kept in your shell's history and shown to anyone who lists processes.)
      if (flags.token !== undefined) return usage("a token is typed into its hidden prompt, never a flag: invincible account add " + kind);
      const url = kind === "forgejo" ? (rest[1] ?? usage("usage: invincible account add forgejo <its address, https://…>")) : str(flags, "url");
      if (!readHidden) return usage("a token needs a terminal to type it into");
      const token = (await readHidden(`Paste the token you made on ${url ? hostOf(url) : "github.com"} (hidden): `)).trim();
      if (!token) return usage("no token typed: nothing was added");
      const { account } = await api.call<{ account: AccountsView["accounts"][number] }>("addAccount", { kind, ...(url ? { url } : {}), token });
      console.log(`Added ${account.login} on ${account.host} (${account.id}).`);
      return;
    }
    case "rm": {
      const id = rest[0] ?? usage("usage: invincible account rm <id> [--yes]");
      if (!flags.yes) return usage(`taking an account away ends every use of its token here: invincible account rm ${id} --yes`);
      await api.call("removeAccount", { id });
      console.log("Taken away: its token is out of the vault.");
      return;
    }
    case "repos": {
      const id = rest[0] ?? usage("usage: invincible account repos <id> [<words in its name>] [--page n]");
      const page = str(flags, "page") ? Number(str(flags, "page")) : undefined;
      if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > 100)) return usage("--page takes a page's number, 1 to 100");
      const { repositories, more } = await api.call<{ repositories: ForgeRepositoryView[]; more: boolean }>("accountRepositories", { id, ...(rest[1] ? { query: rest[1] } : {}), ...(page ? { page } : {}) });
      if (flags.json) return void console.log(JSON.stringify({ repositories, more }, null, 2));
      if (!repositories.length) console.log("None on this page.");
      for (const r of repositories) console.log(`  ${bold(r.fullName)}  ${dim(`${r.private ? "private" : "public"}${r.defaultBranch ? ` · ${r.defaultBranch}` : ""}`)}  ${r.cloneUrl}`);
      if (more) console.log(dim(`  More: --page ${(page ?? 1) + 1}`));
      console.log(dim(`\n  Add one: invincible project set <id> --name "…" --remote origin=<its address>`));
      return;
    }
    case "app": {
      if (rest[0] !== "github") return usage("usage: invincible account app github <its client id> · invincible account app github --off");
      const clientId = flags.off ? null : (rest[1] ?? usage("usage: invincible account app github <its client id> · invincible account app github --off"));
      const { githubApp } = await api.call<{ githubApp: boolean }>("setAccountApp", { kind: "github", clientId });
      console.log(githubApp ? "GitHub's own sign-in is on: invincible account sign-in github." : "GitHub's own sign-in is off: a token works (invincible account add github).");
      return;
    }
    case "sign-in": {
      if (rest[0] !== "github") return usage("usage: invincible account sign-in github");
      let view = await api.call<AccountSignInView>("accountSignIn", { kind: "github" });
      if (view.state === "needs-app") return void console.log(view.why ?? "GitHub's own sign-in needs its App first: invincible account app github <client-id>");
      if (view.state === "waiting") console.log(`Enter ${bold(view.code ?? "?")} at ${view.page ?? "GitHub's page"}. Waiting…`);
      while (view.state === "waiting" && view.id) {
        await sleep(3000);
        view = await api.call<AccountSignInView>("accountSignInState", { id: view.id });
      }
      if (view.state === "added" && view.account) console.log(`Signed in: ${view.account.login} on ${view.account.host} (${view.account.id}).`);
      else console.log(`Not signed in: ${view.why ?? view.state}`);
      return;
    }
    default:
      return usage("usage: invincible account [ls] · add github|forgejo <address> · rm <id> · repos <id> [words] · app github <client-id> · sign-in github");
  }
}

/**
 * What `invincible project set <id> …` asks of the node: its remotes (`--remote name=address`, each, in your order: all
 * of them), the one you mark (`--canonical`; none, T3 Code's order), how its chats work (`--mode worktree|local`, or
 * auto), the model its chats begin on (`--model`; none, the role's), an older app's `--repo`. What you leave out stays.
 */
export function projectSetInput(id: string, flags: Flags, existing: ProjectView | undefined): ProjectInput {
  const name = str(flags, "name") ?? existing?.name ?? usage("a new project needs --name");
  const instructions = str(flags, "instructions");
  const remotes = list(flags, "remote").map((said) => {
    const at = said.indexOf("=");
    if (at <= 0 || at === said.length - 1) return usage("--remote takes <name>=<address>, e.g. --remote origin=https://sovware.io/you/app.git");
    return { name: said.slice(0, at), url: said.slice(at + 1) };
  });
  const mode = str(flags, "mode");
  if (mode !== undefined && mode !== "worktree" && mode !== "local" && mode !== "auto") usage("--mode takes worktree, local or auto (a worktree a chat where it has a remote)");
  const none = (value: string | undefined) => (value === undefined ? undefined : value === "none" ? null : value);
  const canonical = none(str(flags, "canonical"));
  const model = none(str(flags, "model"));
  const repo = str(flags, "repo");
  return {
    id,
    name,
    ...(instructions !== undefined ? { instructions } : {}),
    ...(remotes.length ? { remotes } : {}),
    ...(repo !== undefined ? { repo: repo || null } : {}),
    ...(canonical !== undefined ? { canonical } : {}),
    ...(mode !== undefined ? { mode: mode === "auto" ? null : mode } : {}),
    ...(model !== undefined ? { model } : {}),
  } as ProjectInput;
}

/** `invincible projects [--json]`: each by its repository as every surface shows it, how its chats work, where it lives. */
export async function projectsCommand(api: Api, flags: Flags): Promise<void> {
  const { projects } = await api.call<{ projects: ProjectView[] }>("projects");
  if (flags.json) return void console.log(JSON.stringify(projects, null, 2));
  if (!projects.length) console.log('No projects yet. `invincible project set <id> --name "…" --remote origin=<its address>` starts one.');
  for (const p of projects) {
    const where = p.identity ? `${p.identity.displayName} (${({ github: "GitHub", forgejo: "Forgejo", gitlab: "GitLab", git: "git" } as Record<string, string>)[p.identity.provider] ?? p.identity.provider})` : (p.repo ?? "no repository");
    const mode = p.mode === "worktree" ? "a worktree a chat" : "one checkout its chats share";
    const out = p.checkouts.length ? ` · checked out on ${p.checkouts.length} environment${p.checkouts.length === 1 ? "" : "s"}` : "";
    const marks = [p.pinnedAt ? "pinned" : null, p.archivedAt ? "archived" : null].filter(Boolean).join(", ");
    console.log(`  ${p.id.padEnd(20)} ${p.name}  ${dim(`${where} · ${mode}${out}${marks ? ` · ${marks}` : ""}`)}`);
    if (p.remotes.length > 1 || (p.remotes.length === 1 && p.canonical)) console.log(dim(`  ${"".padEnd(20)} remotes: ${p.remotes.map((r) => (r.name === p.identity?.remote ? `${r.name} (stands for it)` : r.name)).join(", ")}`));
    // (Its remote set by a device that can't use your accounts: cloned at its own address, until set again, F9.)
    if (p.cloneWithoutAccount) console.log(dim(`  ${"".padEnd(20)} cloned without your account: its remote was set by a device that can't use your accounts; set it again from one that can (invincible project set ${p.id} --name …)`));
  }
}

/** `invincible environments [--json]`: the fleet's full nodes, and the VMs on them, where checkouts live and work runs. */
export async function environmentsCommand(api: Api, flags: Flags): Promise<void> {
  const { environments } = await api.call<{ environments: EnvironmentView[] }>("environments");
  if (flags.json) return void console.log(JSON.stringify(environments, null, 2));
  const names = new Map(environments.filter((e) => e.kind === "node").map((e) => [e.node, e.label]));
  for (const e of environments) {
    const system = [e.os, e.arch].filter(Boolean).join(" ");
    const said = e.kind === "node" ? `a node${system ? ` · ${system}` : ""}${e.here ? " · this one" : ""}` : `a VM on ${names.get(e.node) ?? e.node.slice(0, 12)}`;
    console.log(`  ${bold(e.label)}  ${dim(said)}`);
  }
}

type ChatBranch = Pick<ConversationSummary, "worktree" | "pulls">;

const pullLine = (p: ChatPull): string => `Its pull request #${p.number}, ${p.state} (${p.source === "branch" ? "from its branch" : "linked"}): ${p.title}  ${p.url}`;

/** A chat's own branch, where its project gives it a worktree, and its pull requests: as `invincible chat` says them. */
export function chatBranchLines(chat: ChatBranch): string[] {
  return [...(chat.worktree ? [`On its own branch, ${chat.worktree.branch}, in ${chat.worktree.path} on your agent's computer${chat.worktree.base ? ` (begun from ${chat.worktree.base})` : ""}`] : []), ...(chat.pulls ?? []).map(pullLine)];
}

/** The same in a few words, as `invincible chats` lists them: its branch, and the pull request its chip says. */
export function chatBranchWords(chat: ChatBranch): string {
  const main = mainPull(chat.pulls);
  return `${chat.worktree ? ` · ${chat.worktree.branch}` : ""}${main ? ` · PR #${main.number} ${main.state}` : ""}`;
}

/**
 * `invincible chat link <id> <url>` and `chat unlink <id> <url>`: a pull request linked to a chat by its page, as your
 * browser shows it (read on its forge first: through your account where its repository is a remote of the chat's
 * project set from a device that can use your accounts, else as anyone reads it), or one you linked unlinked. Those
 * found from a chat's own branch need nothing: the node reads them every 3 minutes.
 */
export async function chatLinkCommand(api: Api, sub: "link" | "unlink", rest: string[]): Promise<void> {
  const [chat, url] = rest;
  if (!chat || !url) usage(`usage: invincible chat ${sub} <chat id> <its page, e.g. https://github.com/you/project/pull/12>`);
  const { pulls } = await api.call<{ pulls: ChatPull[] }>("chatPullRequests", { chat, url, ...(sub === "unlink" ? { remove: true } : {}) });
  console.log(sub === "link" ? "Linked." : "Unlinked.");
  for (const line of pulls.map(pullLine)) console.log(`  ${dim(line)}`);
}
