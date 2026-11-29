import type { AccountFacts } from "@invincible/core";
import { authFor, type GatewayTokens, installedConnector } from "@invincible/models";
import type { LedgerStore, Vault } from "@invincible/ledger";
import type { LedgerEntryInput } from "@invincible/sandbox";
import { bytesWithin } from "./bounded.ts";

/*
 * The git read gateway: how a sandbox clones a private repository without ever
 * holding a GitHub key. It speaks git's smart HTTP, fetch only:
 *
 *   GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0="Authorization: Bearer gw_…" \
 *     git clone http://<gateway>/git/<connector>/<owner>/<repo>.git
 *
 * (Its header in git's environment, never a -c on its command line, which anyone in the VM reads in ps: every clone
 * and fetch of the node's own gives it so, the lead's ask of 29 November 2026. `invincible run --repo` still puts it on
 * one, from a terminal, which can give a VM nothing but a command: to go next.)
 *
 * The token is minted for one repository through one connector (provider
 * `git:<connector>:<owner>:<repo>`), for the run's lifetime, only through gateway:mint
 * (a sandbox's providers can't name one: the contract reserves git:…); the node adds the
 * connector's key on the way to github.com. Pushing is refused: changes leave as a
 * shipment, through approvals (github.ship).
 *
 * Your accounts' repositories the same way (the projects page of 28 November 2026): `/git/@<account>/<owner>/<repo>.git`,
 * a token minted for that one repository through that one account (`git:@<account>:<owner>:<repo>`), sent to the
 * account's own forge address and nowhere else, its token added on the way as that forge takes one. Fetch only.
 */

/** Where each connector origin's repositories are served over git (fixed in code: a manifest can't point a key elsewhere). */
export const GIT_HOSTS: Record<string, string> = { "https://api.github.com": "https://github.com" };

const PATH = /^\/git\/([a-z][a-z0-9-]{0,39})\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\.git\/(info\/refs|git-upload-pack)$/;
/** An account's: `@` and its id where a connector's name would be (no connector's name begins with one). */
const ACCOUNT_PATH = /^\/git\/@(ac_[A-Za-z0-9_-]{22})\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\.git\/(info\/refs|git-upload-pack)$/;

export const gitScope = (connector: string, owner: string, repo: string) => `git:${connector}:${owner}:${repo}`;
/**
 * The most a request to git-upload-pack carries here (the lead's call of 29 November 2026): what git sends for one,
 * with room. Measured with git 2.55 against git's own http-backend: each ref a clone wants and each commit a fetch offers
 * is about 50 bytes; a clone wanting 20,000 refs sent 1,000,174 bytes, and a fetch whose 100,000 commits share nothing
 * with the remote sent 1,090,465 at most in one request. 4 MB holds some 80,000 such lines: four times either.
 */
export const UPLOAD_PACK_BODY_MAX = 4 * 1024 * 1024;

/**
 * What a request may ask the forge, as git asks it: the advertisement (GET info/refs) with its one service,
 * git-upload-pack, or the upload-pack itself (POST) with nothing. The node says the query it asks with itself, never the
 * VM: any other parameter, or the same one again, is refused (the security review of 29 November 2026, F4).
 */
function askedOf(req: Request, url: URL, rest: string): { query: string; refused?: undefined } | { refused: Response } {
  if (rest === "info/refs") {
    if (req.method !== "GET" || url.search !== "?service=git-upload-pack") return { refused: text(400, "only git-upload-pack, and nothing else asked") };
    return { query: "?service=git-upload-pack" };
  }
  if (req.method !== "POST") return { refused: text(405, "POST") };
  if (url.search !== "") return { refused: text(400, "only git-upload-pack, and nothing else asked") };
  return { query: "" };
}

/** A request's body, read as it comes up to `max` bytes, whether its length was said or it comes in chunks; null past it. */
export const bodyWithin = (req: Request, max: number): Promise<Uint8Array<ArrayBuffer> | null> => bytesWithin(req.body, req.headers.get("content-length"), max);

/** A token's one repository through one account of yours. */
export const accountGitScope = (account: string, owner: string, repo: string) => `git:@${account}:${owner}:${repo}`;
/** A name in a path that only climbs, or stands still: never a repository's. */
const dotted = (name: string) => name === "." || name === "..";

export interface GitGatewayContext {
  store: LedgerStore;
  vault: Vault;
  tokens: GatewayTokens;
  ledger?: (entry: LedgerEntryInput) => void;
  fetch?: typeof fetch;
  /** Your accounts: one by its id (null: none, or taken away), and its token for a call (renewed first where it must be). */
  accounts?: { account(id: string): AccountFacts | null; token(account: AccountFacts): Promise<string> };
}

const text = (status: number, message: string) => new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

export async function handleGitGateway(req: Request, ctx: GitGatewayContext): Promise<Response> {
  const url = new URL(req.url);
  if (/receive-pack/.test(url.pathname) || url.searchParams.get("service") === "git-receive-pack") {
    return text(403, "this gateway only reads: changes leave as a shipment, through your approval (github.ship)");
  }
  const ofAccount = url.pathname.match(ACCOUNT_PATH);
  if (ofAccount) return accountGit(req, url, ofAccount as unknown as [string, string, string, string, string], ctx);
  const match = url.pathname.match(PATH);
  if (!match) return text(404, "use /git/<connector>/<owner>/<repo>.git");
  const [, connector, owner, repo, rest] = match as unknown as [string, string, string, string, string];
  const asks = askedOf(req, url, rest);
  if (asks.refused) return asks.refused;

  const token = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
  const verdict = ctx.tokens.consume(token, gitScope(connector, owner, repo));
  if (!verdict.ok) return text(401, verdict.reason);

  const manifest = installedConnector(ctx.store, connector);
  const host = manifest ? GIT_HOSTS[new URL(manifest.origin).origin] : undefined;
  if (!manifest || !host) return text(404, `no git host for the connector ${connector}`);
  let key: string | null;
  try {
    key = authFor(ctx.vault, manifest).key;
  } catch (error) {
    return text(424, (error as Error).message);
  }

  const headers = new Headers({ "user-agent": "git/2 (invincible)" });
  for (const name of ["accept", "content-type", "content-encoding", "git-protocol"]) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (key) headers.set("authorization", `Basic ${Buffer.from(`x-access-token:${key}`).toString("base64")}`);
  if (rest === "info/refs") {
    ctx.ledger?.({ class: "read", resource: `connector.${connector}`, target: `git fetch ${owner}/${repo}`, verdict: "allow", reason: "a sandbox reads a repository through the git gateway" });
  }
  // (At most what git sends for one request, as through your accounts: past it, refused before anything reaches the host.)
  const body = req.method === "POST" ? await bodyWithin(req, UPLOAD_PACK_BODY_MAX) : undefined;
  if (body === null) return text(413, `a request to git-upload-pack is at most ${UPLOAD_PACK_BODY_MAX / 1024 / 1024} MB`);
  const upstream = await (ctx.fetch ?? fetch)(`${host}/${owner}/${repo}.git/${rest}${asks.query}`, {
    method: req.method,
    headers,
    body,
    redirect: "manual",
  });
  const out = new Headers();
  for (const name of ["content-type", "cache-control", "expires", "pragma"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (!upstream.ok) return text(upstream.status === 401 || upstream.status === 403 ? 403 : upstream.status, `${owner}/${repo}: ${upstream.status} from ${host} (does the token for ${connector} read this repository?)`);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

/** One repository through one account of yours: on its forge's own address alone, its token added as that forge takes one. */
async function accountGit(req: Request, url: URL, match: [string, string, string, string, string], ctx: GitGatewayContext): Promise<Response> {
  const [, id, owner, repo, rest] = match;
  if (dotted(owner) || dotted(repo)) return text(404, "use /git/@<account>/<owner>/<repo>.git");
  const asks = askedOf(req, url, rest);
  if (asks.refused) return asks.refused;
  const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
  const verdict = ctx.tokens.consume(bearer, accountGitScope(id, owner, repo));
  if (!verdict.ok) return text(401, verdict.reason);
  const account = ctx.accounts?.account(id) ?? null;
  if (!account) return text(404, `no account ${id}`);
  let key: string;
  try {
    key = await ctx.accounts!.token(account);
  } catch (error) {
    return text(424, (error as Error).message);
  }
  const headers = new Headers({ "user-agent": "git/2 (invincible)" });
  for (const name of ["accept", "content-type", "content-encoding", "git-protocol"]) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  // (GitHub takes a token as x-access-token's password; a Forgejo, as its login's.)
  headers.set("authorization", `Basic ${Buffer.from(`${account.kind === "github" ? "x-access-token" : account.login}:${key}`).toString("base64")}`);
  if (rest === "info/refs") ctx.ledger?.({ class: "read", resource: `account.${id}`, target: `git fetch ${owner}/${repo}`, verdict: "allow", reason: "a VM reads a repository of your account's through the git gateway" });
  // (At most what git sends for one request: past it, refused before anything reaches the forge.)
  const body = req.method === "POST" ? await bodyWithin(req, UPLOAD_PACK_BODY_MAX) : undefined;
  if (body === null) return text(413, `a request to git-upload-pack is at most ${UPLOAD_PACK_BODY_MAX / 1024 / 1024} MB`);
  const upstream = await (ctx.fetch ?? fetch)(`${account.url}/${owner}/${repo}.git/${rest}${asks.query}`, {
    method: req.method,
    headers,
    body,
    redirect: "manual",
  });
  const out = new Headers();
  for (const name of ["content-type", "cache-control", "expires", "pragma"]) {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  }
  if (!upstream.ok) return text(upstream.status === 401 || upstream.status === 403 ? 403 : upstream.status, `${owner}/${repo}: ${upstream.status} from ${account.url} (does your account ${account.login} there read this repository?)`);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
