import { type ForgeKind, ForgeLogin, type ForgeRepositoryView, ForgeScope, parseRemote } from "@invincible/core";
import { plainly } from "@invincible/models";
import { bytesWithin } from "./bounded.ts";

/*
 * Your accounts on the forges, from the node's side (the projects page of 28 November 2026, approved): the few calls it
 * makes with an account's token, to its forge's own API alone. GitHub's at api.github.com; a Forgejo's (or a Gitea's)
 * at its address's /api/v1. A token goes nowhere else (the vault pins it there), never on a redirect, and never into an
 * answer, an error or a log line. What the forge answers is read within a bound and held to its shape.
 */

/** GitHub's API and its web (where its sign-in is), fixed here: a test reaches stand-ins through the node's fetch. */
export const GITHUB_API = "https://api.github.com";
export const GITHUB_WEB = "https://github.com";

/** An account's forge's API: where its token is sent, and only there. */
export const apiOf = (kind: ForgeKind, url: string): string => (kind === "github" ? GITHUB_API : `${url}/api/v1`);
/** The origin the vault pins an account's token to. */
export const tokenOrigin = (kind: ForgeKind, url: string): string => new URL(apiOf(kind, url)).origin;
/** Each forge's name, as you'd say it. */
export const FORGE_NAMES: Readonly<Record<ForgeKind, string>> = { github: "GitHub", forgejo: "Forgejo" };

/** What a forge said, in your words: the status to answer with, and why (never a token). */
export class ForgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 4 * 1024 * 1024;
const PAGE = 50;

/**
 * A forge's answer, read within its bound: its status, its headers, its JSON (null when it isn't). Asked with an
 * account's token, or with none (null), as anyone would ask.
 */
async function asked(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string | null): Promise<{ status: number; headers: Headers; body: unknown }> {
  let response: Response;
  try {
    response = await plainly(fetchFn, (why) => new ForgeError(502, `${FORGE_NAMES[kind]}: ${why}`))(url, {
      headers: { ...(token === null ? {} : { authorization: kind === "github" ? `Bearer ${token}` : `token ${token}` }), accept: kind === "github" ? "application/vnd.github+json" : "application/json", "user-agent": "Invincible" },
      // (Never on to another address: a token goes to its forge's API alone.)
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError(502, `${FORGE_NAMES[kind]} couldn't be reached (${(error as Error)?.name === "TimeoutError" ? "it didn't answer in time" : "no answer"})`);
  }
  // (Read as it comes, cut the byte it passes the bound: never read whole first. Its timeout holds over the read too.)
  let bytes: Uint8Array | null;
  try {
    bytes = await bytesWithin(response.body, response.headers.get("content-length"), MAX_ANSWER);
  } catch (error) {
    throw new ForgeError(502, `${FORGE_NAMES[kind]} ${(error as Error)?.name === "TimeoutError" ? "didn't finish its answer in time" : "broke off its answer"}`);
  }
  if (!bytes) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered more than this node reads`);
  const text = new TextDecoder().decode(bytes);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON: its status says what there is to say */
  }
  return { status: response.status, headers: response.headers, body };
}

const refused = (kind: ForgeKind): ForgeError =>
  new ForgeError(400, `${FORGE_NAMES[kind]} refused the token: it isn't one, it has run out, or it may not read your account (${kind === "github" ? "a fine-grained token with Contents and Pull requests, or a classic one with repo" : "a token with read:user and write:repository, or read:repository to read alone"})`);
/** Its limit on reads reached: GitHub's is 60 an hour from one address without an account, 5,000 with one. */
const limited = (kind: ForgeKind, token: string | null): ForgeError =>
  new ForgeError(503, `${FORGE_NAMES[kind]} limits how often it's read${token === null ? " without an account" : ""}, and this node has reached that for now: it's read again when ${FORGE_NAMES[kind]} lets it`);

/** Whose a token is on its forge, and what it may do where the forge says (GitHub's classic tokens' X-OAuth-Scopes). */
export async function whoAmI(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string): Promise<{ login: string; scopes: string[] }> {
  const answer = await asked(fetchFn, kind, `${apiOf(kind, url)}/user`, token);
  if (answer.status === 401 || answer.status === 403) throw refused(kind);
  if (answer.status !== 200) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered ${answer.status} when asked whose the token is`);
  const login = ForgeLogin.safeParse((answer.body as { login?: unknown } | null)?.login);
  if (!login.success) throw new ForgeError(502, `${FORGE_NAMES[kind]} named no login this node can read`);
  const scopes = (answer.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => ForgeScope.safeParse(scope).success)
    .slice(0, 32);
  return { login: login.data, scopes };
}

/** What a terminal or a page would take for more than text: controls, and the marks that turn text's direction or hide it. */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
/**
 * A forge's text, held to its shape and shown as text alone (a title, a description, a name, an address): each
 * character that isn't text a space, a run of space one. A forge's answer is anyone's words: a collaborator's
 * repository, a pull request's title, may carry a terminal's escapes (`invincible account repos` and `chat` print it).
 */
const text = (value: unknown, max = 300): string | null => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return null;
  return value.replace(HIDDEN, " ").replace(/\s+/g, " ").trim() || null;
};

/** One repository as a forge says it, held to its shape; null when it isn't one (no https address a remote can take). */
function repositoryOf(raw: unknown): ForgeRepositoryView | null {
  const one = (raw ?? {}) as Record<string, unknown>;
  const fullName = text(one.full_name, 200);
  const cloneUrl = text(one.clone_url);
  const webUrl = text(one.html_url);
  const at = cloneUrl ? parseRemote(cloneUrl) : null;
  if (!fullName || !cloneUrl || !cloneUrl.startsWith("https://") || !at || !webUrl?.startsWith("https://")) return null;
  return { fullName, owner: at.owner, name: at.name, private: one.private === true, defaultBranch: text(one.default_branch, 200), cloneUrl, webUrl, description: text(one.description, 1000) };
}

/** A pull request as its forge says it: its number, how it stands, its page (on the forge's own web alone), its title. */
export interface ForgePull {
  number: number;
  state: "open" | "closed" | "merged";
  url: string;
  title: string;
}

/** Whose a pull request's head is: its repository's owner, as GitHub and a Forgejo say it (lowercased; null: none said). */
function headOwner(head: Record<string, unknown>): string | null {
  const repo = (head.repo ?? null) as Record<string, unknown> | null;
  if (!repo) return null;
  const login = ((repo.owner ?? {}) as Record<string, unknown>).login;
  if (typeof login === "string" && login) return login.toLowerCase();
  const full = typeof repo.full_name === "string" ? repo.full_name : "";
  return full.includes("/") ? full.slice(0, full.indexOf("/")).toLowerCase() : null;
}

/**
 * One pull request as its forge says it, where its page is on the forge's own web; else null. Given a branch, its head
 * must be that branch, in a repository of one of `owners` (the repository's owner, or you: your fork of it), never a
 * stranger's fork of the same branch's name (the security review of 29 November 2026, F6).
 */
function pullFrom(raw: unknown, branch: string | null, web: string, owners: readonly string[] = []): ForgePull | null {
  const one = (raw ?? {}) as Record<string, unknown>;
  const head = (one.head ?? {}) as Record<string, unknown>;
  if (branch !== null) {
    if (head.ref !== branch) return null;
    const owner = headOwner(head);
    if (!owner || !owners.some((one) => one.toLowerCase() === owner)) return null;
  }
  const number = typeof one.number === "number" && Number.isSafeInteger(one.number) && one.number > 0 ? one.number : null;
  const page = text(one.html_url, 500);
  if (!number || !page?.startsWith(`${web}/`)) return null;
  // (GitHub's list says merged_at alone; its one pull request, and a Forgejo's, say merged too.)
  const state = typeof one.merged_at === "string" || one.merged === true ? "merged" : one.state === "open" ? "open" : "closed";
  return { number, state, url: page, title: text(one.title, 300) ?? "" };
}

/**
 * The newest pull request whose head is `branch` (a chat's own) in a repository, from the repository itself or a fork
 * of `owners` (its owner's, or yours), or null: none, or none whose page is on the forge's own web (an answer that points
 * elsewhere is no pull request of this repository's). GitHub is asked by head, each owner's branch in turn (a small
 * answer, whatever else the repository holds); a Forgejo, its newest fifty, each's head read. `known`: the one said last,
 * asked again by its number first: open or merged, it is the chat's; closed, a newer one from the same branch is looked
 * for, else it stays.
 */
export async function pullOf(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string, repository: { owner: string; name: string }, branch: string, known: number | null = null, owners: readonly string[] = [repository.owner]): Promise<ForgePull | null> {
  const { pulls, web, ask } = pullsOf(fetchFn, kind, url, token, repository);
  let kept: ForgePull | null = null;
  if (known !== null && Number.isSafeInteger(known) && known > 0) {
    const answer = await ask(`${pulls}/${known}`);
    if (answer.status === 200) kept = pullFrom(answer.body, branch, web, owners);
    if (kept && kept.state !== "closed") return kept;
  }
  const lists = kind === "github" ? [...new Set(owners.map((owner) => owner.toLowerCase()))].map((owner) => `${pulls}?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&sort=created&direction=desc&per_page=10`) : [`${pulls}?state=all&sort=recentupdate&limit=50`];
  for (const address of lists) {
    const answer = await ask(address);
    if (answer.status === 404) continue;
    if (!Array.isArray(answer.body)) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered with no list of pull requests`);
    for (const raw of answer.body.slice(0, 50)) {
      const one = pullFrom(raw, branch, web, owners);
      if (one) return one;
    }
  }
  return kept;
}

/**
 * One pull request of a repository's, by its number, as its forge says it now (null: none, or none your token sees).
 * With no token (null), as anyone would read it: a public repository's alone.
 */
export async function pullAt(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string | null, repository: { owner: string; name: string }, number: number): Promise<ForgePull | null> {
  const { pulls, web, ask } = pullsOf(fetchFn, kind, url, token, repository);
  const answer = await ask(`${pulls}/${number}`);
  return answer.status === 200 ? pullFrom(answer.body, null, web) : null;
}

/**
 * Where a repository's pull requests are on its forge's API, its web, and how they're asked: with your account's token,
 * or with none (null). Refused said as refused, and a limit reached as that; to a read with no token, a forge that
 * shows its repositories to a signed-in account alone shows none of these.
 */
function pullsOf(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string | null, repository: { owner: string; name: string }) {
  const pulls = `${kind === "github" ? GITHUB_API : apiOf(kind, url)}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/pulls`;
  const ask = async (address: string): Promise<{ status: number; body: unknown }> => {
    const answer = await asked(fetchFn, kind, address, token);
    if (answer.status === 429 || ((answer.status === 401 || answer.status === 403) && answer.headers.get("x-ratelimit-remaining") === "0")) throw limited(kind, token);
    if ((answer.status === 401 || answer.status === 403) && token === null) return { status: 404, body: null };
    if (answer.status === 401 || answer.status === 403) throw refused(kind);
    if (answer.status !== 200 && answer.status !== 404) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered ${answer.status} when asked for a pull request`);
    return answer;
  };
  return { pulls, web: kind === "github" ? GITHUB_WEB : url, ask };
}

/**
 * A page of an account's repositories, those whose name holds `query`: GitHub's (yours, and those you work on or your
 * organizations hold), a Forgejo's (those its search shows your token). `more`: a next page.
 */
export async function repositoriesOf(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string, opts: { query?: string; page?: number }): Promise<{ repositories: ForgeRepositoryView[]; more: boolean }> {
  const page = opts.page ?? 1;
  const query = opts.query?.toLowerCase() ?? "";
  const address =
    kind === "github"
      ? `${GITHUB_API}/user/repos?per_page=${PAGE}&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`
      : `${apiOf(kind, url)}/repos/search?q=${encodeURIComponent(query)}&limit=${PAGE}&page=${page}`;
  const answer = await asked(fetchFn, kind, address, token);
  if (answer.status === 401 || answer.status === 403) throw refused(kind);
  if (answer.status !== 200) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered ${answer.status} when asked for your repositories`);
  const list = kind === "github" ? answer.body : (answer.body as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered with no list of repositories`);
  // (Its own alone: a repository whose addresses are on another host than the account's forge is none of its, so
  // "Add it" never points a project of yours somewhere its forge only named.)
  const own = (one: ForgeRepositoryView): boolean => one.cloneUrl.startsWith(`${url}/`) && one.webUrl.startsWith(`${url}/`);
  const repositories = list
    .slice(0, PAGE)
    .map(repositoryOf)
    .filter((one): one is ForgeRepositoryView => one !== null && own(one) && (!query || one.fullName.toLowerCase().includes(query)));
  const more = kind === "github" ? /rel="next"/.test(answer.headers.get("link") ?? "") : list.length >= PAGE;
  return { repositories, more };
}
