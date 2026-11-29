import { z } from "zod";
import { findSecrets, redact } from "./secret-scan.ts";

/*
 * Forges and the repositories on them (the projects page of 28 November 2026, approved): what Invincible takes from T3
 * Code's own reading of a repository (its RepositoryIdentityResolver and shared/git.ts), held in core so the node, the
 * CLI and every app read a remote the same way.
 *
 *   - A remote's address, read as T3 Code reads one: https, ssh:// and user@host:path, to a host, an owner and a name.
 *     Never one with a password or a token in it: a project's remotes are in the mind, which every replica keeps.
 *   - The key a repository is known by whatever its address's form: host/owner/name, lowercased, without .git.
 *   - The forge a host is: one where you have an account is that account's kind; else T3 Code's rules by name.
 *   - The remote that stands for a project: your mark, then upstream, then origin, then the first by name.
 *   - Its identity, a pure function of its remotes and your accounts: the same on every replica, never stored.
 *   - Your accounts on the forges, as the mind holds them: their kind, address and login, never their token (the
 *     vault's, under `account:<id>`, pinned to the forge's address).
 *   - An environment: where a checkout lives and work runs, a node of the fleet or a VM on one.
 */

/** No space, no control character, anywhere in an address. */
const PLAIN = /^[^\s\x00-\x1f\x7f]+$/;
/** A host as a forge's DNS name: labels of letters, digits and -, lowercased. */
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** user@host:path, the form ssh and git take (scp's): a path that doesn't begin at the root. */
const SCP = /^(?:([A-Za-z0-9._~-]{1,64})@)?([A-Za-z0-9.-]{1,253}):(?!\/)(.+)$/;

export interface ParsedRemote {
  protocol: "https" | "ssh" | "git";
  /** Lowercased, without its port. */
  host: string;
  /**
   * As it was written: its case kept (a group within a group is its path, GitLab's). Empty for a repository at its host's
   * root (as cgit or git's own http-backend serve one): an older app could name such an address, and main took it.
   */
  owner: string;
  name: string;
}

/** The path's segments read: its escapes decoded, no climbing, none blank, no @ or :; the last without .git; a name at least. */
function segments(path: string): { owner: string; name: string } | null {
  const parts: string[] = [];
  for (const raw of path.split("/")) {
    if (raw === "") continue;
    let part: string;
    try {
      part = decodeURIComponent(raw);
    } catch {
      return null;
    }
    // (No @ or : in a repository's path: user:password@host:path would read as a host "user" and a token in the owner.
    // None begins with -, which git reads as one of its options: the security review of 29 November 2026, F7.)
    if (part === "." || part === ".." || !PLAIN.test(part) || /[/\\@:]/.test(part) || part.startsWith("-")) return null;
    parts.push(part);
  }
  if (parts.length === 0) return null;
  const name = parts.at(-1)!.replace(/\.git$/i, "");
  if (!name) return null;
  return { owner: parts.slice(0, -1).join("/"), name };
}

/** A path's part that climbs, escaped or not: . or .. */
const dotted = (part: string): boolean => {
  let read = part;
  try {
    read = decodeURIComponent(part);
  } catch {
    /* not an escape: as written */
  }
  return read === "." || read === "..";
};

/** A remote's address read as T3 Code reads one, or null: an address no forge serves a repository at, or a secret in it. */
export function parseRemote(url: string): ParsedRemote | null {
  if (url.length === 0 || url.length > 300 || !PLAIN.test(url)) return null;
  // (Never one with a credential in it, in whatever form: every replica keeps a project's remotes.)
  if (credentialsIn(url)) return null;
  // (A URL resolves . and .. itself, escaped or not, so an address that climbs is refused as written, before it is read.)
  if (url.split(/[/:]/).some(dotted)) return null;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
  if (scheme) {
    if (scheme !== "https" && scheme !== "ssh" && scheme !== "git") return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    // (A password, or a user on https, is a credential: never in a project's remotes. ssh's git@ is no secret.)
    if (parsed.password || (scheme !== "ssh" && parsed.username) || parsed.search || parsed.hash) return null;
    // (ssh's login is no secret, but one that begins with - is a word git would take for an option: F7.)
    if (decodeURIComponent(parsed.username).startsWith("-")) return null;
    const host = parsed.hostname.toLowerCase();
    if (!HOST.test(host)) return null;
    const at = segments(parsed.pathname);
    return at ? { protocol: scheme, host, ...at } : null;
  }
  const scp = SCP.exec(url);
  // (A one-letter prefix with no user is a Windows drive, not a host: T3 Code's rule. A user that begins with - is none.)
  if (!scp || (scp[2]!.length === 1 && !url.includes("@")) || scp[1]?.startsWith("-")) return null;
  const host = scp[2]!.toLowerCase();
  if (!HOST.test(host)) return null;
  const at = segments(scp[3]!);
  return at ? { protocol: "ssh", host, ...at } : null;
}

/** host/owner/name, lowercased (host/name at its host's root). */
const keyOf = (at: Pick<ParsedRemote, "host" | "owner" | "name">): string => (at.owner ? `${at.host}/${at.owner}/${at.name}` : `${at.host}/${at.name}`).toLowerCase();

/**
 * A user's part of an address no URL reader reads, as git's would: its scheme, then everything before the last @ ahead
 * of its first / (the security review of 29 November 2026, F5: a password with an @ in it splits at its last, as WHATWG
 * splits it, never its first).
 */
const USERINFO = /^\s*([A-Za-z][A-Za-z0-9+.-]*):[/\\]+([^/\\?#]*)@/;
/** user:password@host:path, scp's form with a password. */
const SCP_PASSWORD = /^\s*[^/@\s:]+:[^/@\s]*@/;

/** An address as WHATWG (a browser, zod's url()) reads it, its spaces trimmed as that reading trims them; null where none. */
function urlOf(address: string): URL | null {
  try {
    return new URL(address.trim());
  } catch {
    return null;
  }
}

/** Whether a user's part is a credential: a password, or a user on anything but ssh (where git@ is a login, no secret). */
const secretUser = (scheme: string, user: string, password: string): boolean => password !== "" || (user !== "" && scheme.toLowerCase() !== "ssh");

/**
 * Whether an address carries a credential: a password, a user on anything but ssh (where git@ is a login, no secret),
 * or anything shaped like a secret (core's secret scan). Never re-served, whatever else it is (the lead's ruling of 29
 * November 2026): a project's address is in the log, which every replica keeps. Read as WHATWG reads it, then as git
 * would read one it doesn't (the security review's F5).
 */
export function credentialsIn(url: string): boolean {
  const read = urlOf(url);
  if (read && secretUser(read.protocol.slice(0, -1), read.username, read.password)) return true;
  const user = USERINFO.exec(url);
  if (user && secretUser(user[1]!, user[2]!.split(":")[0]!, user[2]!.includes(":") ? user[2]!.slice(user[2]!.indexOf(":") + 1) || ":" : "")) return true;
  return SCP_PASSWORD.test(url) || findSecrets(url).length > 0;
}

/**
 * An address as a view shows it: its user and password taken out (ssh's login kept), and anything shaped like a secret.
 * One WHATWG reads with a credential is said again from its parts, its scheme, host and path; one it doesn't, with
 * everything before the last @ ahead of its first / taken out.
 */
export function shownAddress(url: string): string {
  const read = urlOf(url);
  if (read && secretUser(read.protocol.slice(0, -1), read.username, read.password)) return redact(`${read.protocol}//…@${read.host}${read.pathname}`);
  const out = url
    .trim()
    .replace(USERINFO, (whole, scheme: string, user: string) => (scheme.toLowerCase() === "ssh" && !user.includes(":") ? whole.trim() : `${scheme}://…@`))
    .replace(SCP_PASSWORD, "…@");
  return redact(out);
}

/**
 * Why an address can't be one of a project's remotes, in your words, or null where it can (parseRemote reads it). It
 * never says the address back, nor any part of it: one with a password or token in it is refused without repeating it,
 * in an answer or a log line.
 */
export function whyNotARemote(url: string): string | null {
  if (parseRemote(url)) return null;
  if (credentialsIn(url)) return "a password or token in it: a project's address is kept in the log every replica holds. Give it without them: an account of yours on its forge carries the token";
  if (url.length > 300) return "longer than an address is (300 characters at most)";
  if (!PLAIN.test(url)) return "a space or a control character in it: one address, as it is written";
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
  if (scheme === "http") return "plain http: give its https:// address";
  if ((scheme && scheme !== "https" && scheme !== "ssh" && scheme !== "git") || (!scheme && !SCP.test(url))) return "an https://, ssh:// or user@host:path address, not a local path or another kind";
  if (scheme && /[?#]/.test(url)) return "a query or a fragment in it: a remote is the repository's address alone";
  if (url.split(/[/:]/).some(dotted)) return "a path that climbs (. or ..)";
  return "no repository in its path: an address names the repository it is (owner/name, or a name at its host's root)";
}

/** An address a project's remote may have, or an issue saying why not (whyNotARemote: never the address itself). */
const remoteAddress = z
  .string()
  .max(300)
  .superRefine((url, ctx) => {
    const why = whyNotARemote(url);
    if (why) ctx.addIssue({ code: "custom", message: why });
  });

/** The key a repository is known by, whatever its address's form: host/owner/name, lowercased (T3 Code's canonicalKey). */
export function canonicalKeyOf(url: string): string | null {
  const at = parseRemote(url);
  return at ? keyOf(at) : null;
}

/** A remote's name as git takes one. */
export const RemoteName = z
  .string()
  .regex(/^(?![-.])[A-Za-z0-9._-]{1,64}$/, "letters, digits and . _ -, not starting with . or -")
  .refine((name) => !name.includes("..") && !name.endsWith(".lock"), "a remote's name as git takes one");

/** One of a project's remotes: its name, and an address a forge serves a repository at, with no secret in it. */
export const Remote = z.strictObject({
  name: RemoteName,
  url: remoteAddress,
});
export type Remote = z.infer<typeof Remote>;

/** The forge a repository is on: one of yours with an account, by T3 Code's rules by name, or plain git (no forge known). */
export type RepositoryProvider = "github" | "forgejo" | "gitlab" | "git";

/**
 * The forge a host is by its name alone (T3 Code's source-control registry, in its order): GitHub's (github.com,
 * *.ghe.com, a `github` label), GitLab's (gitlab.com, a `gitlab` label), Forgejo's (codeberg.org, a `forgejo` or `gitea`
 * label), else plain git. Any other host is a forge only where an account of yours there says so (repositoryIdentity).
 */
export function providerByHost(host: string): RepositoryProvider {
  const labels = host.split(".");
  if (host === "github.com" || host.endsWith(".ghe.com") || labels.includes("github")) return "github";
  if (host === "gitlab.com" || labels.includes("gitlab")) return "gitlab";
  if (host === "codeberg.org" || labels.includes("forgejo") || labels.includes("gitea")) return "forgejo";
  return "git";
}

/** The forges an account of yours may be on, in this release (GitLab follows). Gitea speaks Forgejo's API. */
export const FORGE_KINDS = ["github", "forgejo"] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];
/** An account's kind as the log says it: a word, so a later release's kind is kept and used for nothing (readForgeKind). */
export const ForgeKindWord = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "a forge's kind, in one word");
/** The kind a word names, or null: a kind this release doesn't know. */
export const readForgeKind = (word: string): ForgeKind | null => ((FORGE_KINDS as readonly string[]).includes(word) ? (word as ForgeKind) : null);

/**
 * A forge's address as it is reached, or null: https, no credentials, query or fragment, no trailing slash, a path kept
 * (a forge served under one). Its token is sent there alone (the vault's origin pin).
 */
export function forgeUrl(url: string): string | null {
  if (!PLAIN.test(url) || url.length > 200) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (!HOST.test(parsed.hostname)) return null;
  return `https://${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** A forge's address, held as forgeUrl writes it. */
export const ForgeUrl = z.string().max(200).refine((url) => forgeUrl(url) === url, "an https:// address of a forge, as it is reached: no password, query or fragment, no trailing slash");
/** A login on a forge: letters, digits and . _ -, as GitHub's and Forgejo's are. */
export const ForgeLogin = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "a forge login");
/** What a token of yours may do, as its forge names it (read:repository, contents:write, repo). */
export const ForgeScope = z.string().regex(/^[A-Za-z0-9:._-]{1,60}$/);
/** How an account was signed in, as the log says it: `token` (one you entered) or `app` (a forge's own sign-in). */
export const ForgeVia = z.string().regex(/^[a-z]{1,20}$/);
export const AccountId = z.string().regex(/^ac_[A-Za-z0-9_-]{22}$/, "an account's id");

/** An account of yours as the mind holds it (account.set): never its token. */
export interface AccountFacts {
  id: string;
  kind: ForgeKind;
  /** The forge's address (forgeUrl). */
  url: string;
  /** Its host, lowercased: the forge a repository on it is (repositoryIdentity). */
  host: string;
  login: string;
  scopes: string[];
  via: string;
  addedAt: number;
}

/** An account of a kind this release doesn't know: a later release's, kept as it was said, shown, used for nothing. */
export interface UnknownAccount {
  id: string;
  kind: string;
  url: string;
  login: string;
  addedAt: number;
}

/** Your accounts as `GET /api/accounts` answers: metadata alone, never a token. */
export interface AccountsView {
  accounts: AccountFacts[];
  unknown: UnknownAccount[];
  /** Whether GitHub's own sign-in is on: its App's client id given (setAccountApp). Off, a token works. */
  githubApp: boolean;
}

/** GitHub's own sign-in for an account: the device flow on the GitHub App you registered (its client id given). */
export const AccountSignInInput = z.strictObject({ kind: z.literal("github") });
export const SignInId = z.string().regex(/^si_[A-Za-z0-9_-]{22}$/, "a sign-in's id");
export const AccountSignInStateInput = z.strictObject({ id: SignInId });
/** The GitHub App its sign-in runs on: its client id, not a secret (null: none, and GitHub's sign-in is off). */
export const AccountAppInput = z.strictObject({ kind: z.literal("github"), clientId: z.string().regex(/^[A-Za-z0-9._-]{8,64}$/, "a GitHub App's client id").nullable() });

/**
 * A sign-in as it stands. `needs-app`: GitHub's own sign-in has no App yet (what's needed is said, and that a token
 * works); `waiting`: for you to enter `code` at `page` before `expiresAt`; then `added` (with its account), or
 * `expired`, `denied` or `failed` (why, in your words).
 */
export interface AccountSignInView {
  id: string | null;
  state: "needs-app" | "waiting" | "added" | "expired" | "denied" | "failed";
  code?: string;
  page?: string;
  expiresAt?: number;
  account?: AccountFacts;
  why?: string;
}

/** An account added with a token you made on its forge (yours alone: vault:write, from a device of yours). */
export const AddAccountInput = z.strictObject({
  kind: z.enum(FORGE_KINDS),
  /** Its forge's address, where you open it (a Forgejo's: https://sovware.io); GitHub's is github.com, left out. */
  url: z.string().max(200).optional(),
  /** The token: checked on its forge (whose it is), sealed in the vault, sent to that forge alone, never shown again. */
  token: z.string().min(8).max(1000).regex(/^[\x21-\x7e]+$/, "a token, as its forge gave it"),
});
export type AddAccountInput = z.infer<typeof AddAccountInput>;

/** An account's repositories, to add one as a project: a page of them, those whose name holds `query`. */
export const AccountRepositoriesInput = z.strictObject({ id: AccountId, query: z.string().trim().max(100).optional(), page: z.number().int().min(1).max(100).optional() });

/** One of an account's repositories, as its forge says it. */
export interface ForgeRepositoryView {
  /** owner/name. */
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string | null;
  /** Its https address: a project's remote. */
  cloneUrl: string;
  webUrl: string;
  description: string | null;
}

/** What a repository's identity needs of an account: its forge's kind and address, and its host. */
export type AccountHost = Pick<AccountFacts, "kind" | "url" | "host">;

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The remote that stands for a project, or null when none it has is a repository's address: your mark first, then
 * `upstream`, then `origin` (T3 Code's order, so both apps give a repository the same key), then the first by name, in
 * code units (never a locale's order, which differs between machines).
 */
export function canonicalRemote<R extends { name: string; url: string }>(remotes: readonly R[], mark?: string | null): R | null {
  const usable = remotes.filter((remote) => parseRemote(remote.url) !== null);
  if (mark) {
    const marked = usable.find((remote) => remote.name === mark);
    if (marked) return marked;
  }
  for (const name of ["upstream", "origin"]) {
    const named = usable.find((remote) => remote.name === name);
    if (named) return named;
  }
  return [...usable].sort((a, b) => byCodeUnits(a.name, b.name))[0] ?? null;
}

/** A repository as every surface shows it: computed, never stored, the same on every replica. */
export interface RepositoryIdentity {
  /** host/owner/name, lowercased (host/name at its host's root). */
  canonicalKey: string;
  provider: RepositoryProvider;
  host: string;
  owner: string;
  name: string;
  /** owner/name, as written (its name alone at its host's root). */
  displayName: string;
  /** Its page on its forge; null on plain git, or at its host's root (a forge's root path is a person's page). */
  webUrl: string | null;
  /** The remote that stands for it. */
  remote: string;
  /** Its other remotes, in its order, each with its key: its mirrors (or the fork it came from). */
  others: { remote: string; canonicalKey: string }[];
}

/** A project's repository identity from its remotes, your mark and your accounts, or null when it has none. */
export function repositoryIdentity(remotes: readonly { name: string; url: string }[], mark: string | null, accounts: readonly AccountHost[]): RepositoryIdentity | null {
  const standing = canonicalRemote(remotes, mark);
  if (!standing) return null;
  const at = parseRemote(standing.url)!;
  // (Your account there says which forge a host is; else its name, by T3 Code's rules; else none.)
  const account = accounts.find((one) => one.host === at.host);
  const provider: RepositoryProvider = account ? account.kind : providerByHost(at.host);
  const web = account ? account.url : provider === "git" ? null : `https://${at.host}`;
  return {
    canonicalKey: keyOf(at),
    provider,
    host: at.host,
    owner: at.owner,
    name: at.name,
    displayName: at.owner ? `${at.owner}/${at.name}` : at.name,
    webUrl: web && at.owner ? `${web}/${at.owner}/${at.name}` : null,
    remote: standing.name,
    others: remotes.flatMap((remote) => {
      const key = remote.name === standing.name ? null : canonicalKeyOf(remote.url);
      return key ? [{ remote: remote.name, canonicalKey: key }] : [];
    }),
  };
}

/**
 * An environment as the apps show one (`GET /api/environments`): no entity of its own, but what the fleet records already.
 * A full node (its name, and its system as its profile says it), or a VM on one: your agent's computer, an agent's VM.
 */
export interface EnvironmentView {
  /** A node's id, or vm:<node>:<workspace>. */
  id: string;
  kind: "node" | "vm";
  label: string;
  /** The node it is, or is on. */
  node: string;
  os: string | null;
  arch: string | null;
  /** On the node that answered. */
  here: boolean;
}

/** An environment: a node of the fleet by its id, or a VM on one (`vm:<node>:<workspace>`: your agent's computer, an agent's). */
export const EnvironmentId = z.string().regex(/^(?:n_[A-Za-z0-9_-]{43}|vm:n_[A-Za-z0-9_-]{43}:[a-f0-9]{10})$/, "a node's id, or vm:<node>:<workspace>");

/** Where a checkout is on its environment: an absolute path, nothing that climbs. */
export const CheckoutPath = z
  .string()
  .min(2)
  .max(400)
  .regex(/^\/[^\x00-\x1f\x7f]*$/, "an absolute path")
  .refine((path) => !path.split("/").includes(".."), "a path that doesn't climb");
