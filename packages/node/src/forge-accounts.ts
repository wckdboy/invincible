import { type ForgeKind, ForgeLogin, type ForgeRepositoryView, ForgeScope, parseRemote } from "@invincible/core";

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

/** A forge's answer, read within its bound: its status, its headers, its JSON (null when it isn't). */
async function asked(fetchFn: typeof fetch, kind: ForgeKind, url: string, token: string): Promise<{ status: number; headers: Headers; body: unknown }> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { authorization: kind === "github" ? `Bearer ${token}` : `token ${token}`, accept: kind === "github" ? "application/vnd.github+json" : "application/json", "user-agent": "Invincible" },
      // (Never on to another address: a token goes to its forge's API alone.)
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new ForgeError(502, `${FORGE_NAMES[kind]} couldn't be reached (${(error as Error)?.name === "TimeoutError" ? "it didn't answer in time" : "no answer"})`);
  }
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_ANSWER) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered more than this node reads`);
  const text = await response.text();
  if (text.length > MAX_ANSWER) throw new ForgeError(502, `${FORGE_NAMES[kind]} answered more than this node reads`);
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

const text = (value: unknown, max = 300): string | null => (typeof value === "string" && value.length > 0 && value.length <= max ? value : null);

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
  const repositories = list
    .slice(0, PAGE)
    .map(repositoryOf)
    .filter((one): one is ForgeRepositoryView => one !== null && (!query || one.fullName.toLowerCase().includes(query)));
  const more = kind === "github" ? /rel="next"/.test(answer.headers.get("link") ?? "") : list.length >= PAGE;
  return { repositories, more };
}
