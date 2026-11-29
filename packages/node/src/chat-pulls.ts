import { type AccountFacts, CHAT_LINKED_PULLS_MAX, type ChatPull, type ConversationSummary, canonicalKeyOf, type ProjectView } from "@invincible/core";
import { FORGE_NAMES, type ForgePull, pullAt, pullOf } from "./forge-accounts.ts";

/*
 * A chat's pull requests (the projects page of 28 November 2026, approved): "Its PRs are links it made (when the node
 * ships it), links you add, or ones found from its branch through your account (polled every 3 minutes, as the GitHub
 * wakes are)". Each is read on its forge, with your account's token there (which never leaves the node) only where its
 * repository is a remote of the chat's project set by one who may use your accounts (F9, the lead's call for links
 * too); else with none, as anyone reads it, so a public repository's alone. Kept beside the chat (chats.db), so every
 * device sees the same. The node doesn't ship a chat's work yet: none is "made" so far.
 */

/** How often the chats' pull requests are read again: every 3 minutes, as the GitHub wakes are. */
export const PULL_WATCH_MS = 3 * 60_000;
/** A chat is read again while it moved in the last fortnight, or while a pull request of its is open. */
const ACTIVE_MS = 14 * 24 * 60 * 60_000;
/** At most this many chats a round, the most recently active first: what a round asks its forges stays bounded. */
const PER_ROUND = 30;
/**
 * A link read with no token (outside the chat's project's repositories) is read again every 15 minutes at most, and never
 * once closed or merged: GitHub answers 60 an hour from one address to reads without an account, and each such link
 * costs 4 of them (the lead's call, 29 November 2026).
 */
export const UNSIGNED_EVERY_MS = 15 * 60_000;

/** What's refused about a link, said as the node says it (never the address back: it may hold what it shouldn't). */
export class PullRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface PullDeps {
  /** The chats, as the node keeps them. */
  chats: { list(): ConversationSummary[]; summary(id: string): ConversationSummary | null; setPulls(id: string, pulls: readonly ChatPull[]): void };
  projects: () => ProjectView[];
  /** Your accounts whose token the vault holds. */
  accounts: () => AccountFacts[];
  /** An account's token, renewed where its sign-in renews (it throws where it can't be had). */
  token: (account: AccountFacts) => Promise<string>;
  fetch: typeof fetch;
  log: (line: string) => void;
  now?: () => number;
}

/**
 * A pull request's page, as you'd paste it from your browser: on a forge an account of yours is on, its repository (and
 * that repository's address on the forge's web) and number.
 */
export function pullPage(url: string, accounts: readonly AccountFacts[]): { account: AccountFacts; owner: string; name: string; number: number; url: string; repository: string } | { why: string } {
  let page: URL;
  try {
    page = new URL(url.trim());
  } catch {
    return { why: "that isn't a page's address: give a pull request's, as your browser shows it" };
  }
  if (page.protocol !== "https:") return { why: "a pull request's page is an https:// one" };
  if (page.username || page.password) return { why: "an address with a name or token in it is never kept: give the page as your browser shows it" };
  for (const account of accounts) {
    const base = new URL(account.url);
    if (page.host !== base.host) continue;
    const prefix = base.pathname.replace(/\/+$/, "");
    if (prefix && !page.pathname.startsWith(`${prefix}/`)) continue;
    const parts = page.pathname.slice(prefix.length).split("/").filter(Boolean);
    const word = account.kind === "github" ? "pull" : "pulls";
    if (parts.length < 4 || parts[2] !== word || !/^[1-9]\d{0,9}$/.test(parts[3]!)) continue;
    const [owner, name] = [parts[0]!, parts[1]!];
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name)) continue;
    const number = Number(parts[3]);
    return { account, owner, name, number, url: `${base.origin}${prefix}/${owner}/${name}/${word}/${number}`, repository: `${base.origin}${prefix}/${owner}/${name}` };
  }
  const hosts = [...new Set(accounts.map((a) => a.host))];
  return { why: hosts.length ? `it isn't a pull request's page on ${hosts.join(" or ")}, where your accounts are: add the account of its forge first` : "no account of yours is on a forge yet: add one, then link its pull requests" };
}

/** The same page, in any case: a forge's owners and repositories are the same whatever their case. */
const samePage = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
/** The same pull requests, as far as a chip says them (their times aside). */
const same = (a: readonly ChatPull[], b: readonly ChatPull[]): boolean => JSON.stringify(a.map(({ at: _, ...p }) => p)) === JSON.stringify(b.map(({ at: _, ...p }) => p));
const kept = (found: ForgePull, source: ChatPull["source"], at: number): ChatPull => ({ ...found, source, at });
/** A link read with no token, by its chat and its page. */
const unsignedKey = (chat: ConversationSummary, page: { url: string }): string => `${chat.id} ${page.url.toLowerCase()}`;

export class ChatPullWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastFailure = "";
  /** When each link read with no token was last asked: in memory, so a restart asks each once more at most. */
  private readonly unsignedAt = new Map<string, number>();

  constructor(private readonly deps: PullDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Whether a page you link is read through your account: only where its repository is a remote of the chat's project
   * set by one who may use your accounts (F9, as the project's clone and its branch's pull request are; whatever form
   * the remote's address takes, the same repository by its key). Else it's read with no token, as anyone reads it.
   */
  private throughAccount(chat: ConversationSummary, page: { repository: string }): boolean {
    const project = chat.project ? this.deps.projects().find((p) => p.id === chat.project) : undefined;
    const key = canonicalKeyOf(page.repository);
    return Boolean(project && key && project.remotes.some((remote) => project.withAccount.includes(remote.name) && canonicalKeyOf(remote.url) === key));
  }

  /** An account's token where the page is read through it, else none. */
  private async tokenFor(chat: ConversationSummary, page: { account: AccountFacts; repository: string }): Promise<string | null> {
    return this.throughAccount(chat, page) ? await this.deps.token(page.account) : null;
  }

  /**
   * A linked one read this round, its page and whether through your account; null where it's kept as it was, unasked:
   * merged, its account taken away since, or read with no token and closed, or asked in the last 15 minutes.
   */
  private linkDue(chat: ConversationSummary, one: ChatPull, at: number, accounts: readonly AccountFacts[]) {
    if (one.source !== "linked" || one.state === "merged") return null;
    const page = pullPage(one.url, accounts);
    if ("why" in page) return null;
    const yours = this.throughAccount(chat, page);
    if (!yours && (one.state !== "open" || at - (this.unsignedAt.get(unsignedKey(chat, page)) ?? Number.NEGATIVE_INFINITY) < UNSIGNED_EVERY_MS)) return null;
    return { page, yours };
  }

  /**
   * A chat's pull requests as their forges say them now: the newest from its own branch (where its project has a
   * repository on a forge an account of yours is on), then those you linked. A merged one is as it stays. Kept where it
   * changed, so the live stream is told no more than that. A linked one read with no token is read every 15 minutes at
   * most, never once closed (linkDue). A linked one that can't be read now is kept as it was and the rest read still (one
   * read with no token meets a forge's limit sooner): why it couldn't is thrown after, for the round to say.
   */
  async refresh(chat: ConversationSummary): Promise<ChatPull[]> {
    const at = this.now();
    const had = chat.pulls ?? [];
    const accounts = this.deps.accounts();
    let branch = had.find((p) => p.source === "branch") ?? null;
    // (Its forge read through your account only where the remote that stands for it was set by one who may use your
    // accounts: F9, as its clone.)
    const project = chat.worktree && chat.project ? this.deps.projects().find((p) => p.id === chat.project) : undefined;
    const identity = project?.identity && project.withAccount.includes(project.identity.remote) ? project.identity : null;
    const account = identity?.owner ? accounts.find((a) => a.host === identity.host) : undefined;
    if (chat.worktree && identity?.owner && account && branch?.state !== "merged") {
      // (Its branch's, from the repository's owner or your fork: never a stranger's fork of the same branch's name, F6.)
      const found = await pullOf(this.deps.fetch, account.kind, account.url, await this.deps.token(account), identity, chat.worktree.branch, branch?.number ?? null, [identity.owner, account.login]);
      branch = found ? kept(found, "branch", at) : null;
    }
    const linked: ChatPull[] = [];
    const failed: unknown[] = [];
    for (const one of had.filter((p) => p.source === "linked")) {
      const due = this.linkDue(chat, one, at, accounts);
      if (!due) {
        linked.push(one);
        continue;
      }
      const { page, yours } = due;
      if (!yours) this.unsignedAt.set(unsignedKey(chat, page), at);
      let now: ForgePull | null = null;
      try {
        now = await pullAt(this.deps.fetch, page.account.kind, page.account.url, yours ? await this.deps.token(page.account) : null, page, page.number);
      } catch (error) {
        failed.push(error);
      }
      linked.push(now ? kept(now, "linked", at) : one);
    }
    const pulls = [...(branch ? [branch] : []), ...linked.filter((p) => !branch || !samePage(p.url, branch.url))];
    if (!same(had, pulls)) this.deps.chats.setPulls(chat.id, pulls);
    if (failed.length) throw failed[0];
    return pulls;
  }

  /**
   * Link one to a chat by its page: read on its forge first, so it's one there, through your account where its
   * repository is a remote of the chat's project set by one who may use your accounts; else as anyone reads it.
   */
  async link(chat: ConversationSummary, url: string): Promise<ChatPull[]> {
    const page = pullPage(url, this.deps.accounts());
    if ("why" in page) throw new PullRefusal(400, page.why);
    const had = chat.pulls ?? [];
    const token = await this.tokenFor(chat, page);
    const found = await pullAt(this.deps.fetch, page.account.kind, page.account.url, token, page, page.number);
    const forge = FORGE_NAMES[page.account.kind];
    if (!found && token !== null) throw new PullRefusal(404, `${forge} has no pull request #${page.number} in ${page.owner}/${page.name} that your account ${page.account.login} can see`);
    if (!found) throw new PullRefusal(404, `${forge} shows no pull request #${page.number} in ${page.owner}/${page.name} to a read without your account: one is read through it only where its repository is a remote of the chat's project, set from a device that can use your accounts`);
    // (Read with no token: asked again in 15 minutes, not at the next round.)
    if (token === null) this.unsignedAt.set(unsignedKey(chat, page), this.now());
    const branch = had.filter((p) => p.source === "branch");
    const linked = had.filter((p) => p.source === "linked" && !samePage(p.url, found.url));
    if (linked.length >= CHAT_LINKED_PULLS_MAX) throw new PullRefusal(409, `a chat links at most ${CHAT_LINKED_PULLS_MAX} pull requests: unlink one first`);
    const pulls = [...branch, ...(branch.some((p) => samePage(p.url, found.url)) ? [] : [kept(found, "linked", this.now())]), ...linked];
    if (!same(had, pulls)) this.deps.chats.setPulls(chat.id, pulls);
    return pulls;
  }

  /** Unlink one you linked. One found from its own branch goes when its branch has none, not by your word. */
  unlink(chat: ConversationSummary, url: string): ChatPull[] {
    const had = chat.pulls ?? [];
    const page = pullPage(url, this.deps.accounts());
    const address = "why" in page ? url.trim() : page.url;
    const one = had.find((p) => samePage(p.url, address));
    if (!one) throw new PullRefusal(404, "no pull request at that page is linked to this chat");
    if (one.source === "branch") throw new PullRefusal(409, "that one is found from the chat's own branch: it goes when its branch has none");
    const pulls = had.filter((p) => p !== one);
    this.deps.chats.setPulls(chat.id, pulls);
    return pulls;
  }

  /**
   * The chats read again this round, those it can ask about alone (so one it can't never takes another's place): a branch
   * of its own in a project on a forge an account of yours is on, its pull request there not merged; or a link of yours
   * on such a forge due this round (linkDue: not merged; one read with no token open, and not asked in the last 15
   * minutes). Active this fortnight, or with one still open; the most recently active first.
   */
  due(): ConversationSummary[] {
    const at = this.now();
    const accounts = this.deps.accounts();
    const hosts = new Set(accounts.map((a) => a.host));
    const projects = new Map(this.deps.projects().map((p) => [p.id, p]));
    const askable = (c: ConversationSummary): boolean => {
      const project = c.worktree && c.project ? projects.get(c.project) : undefined;
      const identity = project?.identity && project.withAccount.includes(project.identity.remote) ? project.identity : null;
      const branch = c.pulls?.find((p) => p.source === "branch");
      if (identity?.owner && hosts.has(identity.host) && branch?.state !== "merged") return true;
      return Boolean(c.pulls?.some((p) => this.linkDue(c, p, at, accounts) !== null));
    };
    return this.deps.chats
      .list()
      .filter((c) => (c.worktree || c.pulls?.length) && askable(c))
      .filter((c) => at - c.updatedAt < ACTIVE_MS || c.pulls?.some((p) => p.state === "open"))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, PER_ROUND);
  }

  /** One round: each due chat read again; one that can't be is kept as it was, and said once, not every round. */
  async round(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const failed: string[] = [];
      for (const chat of this.due()) {
        try {
          await this.refresh(chat);
        } catch (error) {
          failed.push((error as Error).message);
        }
      }
      const said = failed.length ? `chat pull requests: ${failed.length} not read this round (${failed[0]})` : "";
      if (said && said !== this.lastFailure) this.deps.log(said);
      this.lastFailure = said;
    } finally {
      this.running = false;
    }
  }

  start(everyMs = PULL_WATCH_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.round(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
