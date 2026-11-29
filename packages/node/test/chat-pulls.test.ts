import { describe, expect, test } from "bun:test";
import type { AccountFacts, ChatPull, ConversationSummary, ProjectView } from "@invincible/core";
import { ChatPullWatch, PullRefusal, pullPage } from "../src/chat-pulls.ts";

/*
 * A chat's pull requests (the projects page of 28 November 2026): found from its own branch through your account, or
 * linked by you by its page, each read on its forge, kept beside the chat, and read again every 3 minutes. A stand-in
 * forge answers and a stand-in keeps the chats: nothing here reaches a forge. Every token is obviously fake.
 */

const TOKEN = "FAKE-chat-pulls-token-0000";
const GITHUB: AccountFacts = { id: `ac_${"G".repeat(22)}`, kind: "github", url: "https://github.com", host: "github.com", login: "wckdboy", scopes: [], via: "token", addedAt: 1 };
const FORGEJO: AccountFacts = { id: `ac_${"F".repeat(22)}`, kind: "forgejo", url: "https://forge.example/git", host: "forge.example", login: "wckdboy", scopes: [], via: "token", addedAt: 1 };
// (Its remote set by one who may use your accounts: read through your account, F9.)
const PROJECT = { id: "inv", withAccount: ["origin"], identity: { canonicalKey: "forge.example/git/wckdboy/invincible", provider: "forgejo", host: "forge.example", owner: "wckdboy", name: "invincible", displayName: "wckdboy/invincible", webUrl: "https://forge.example/git/wckdboy/invincible", remote: "origin", others: [] } } as unknown as ProjectView;
const NOW = 1_795_000_000_000;
const DAY = 24 * 60 * 60_000;
const worktree = (tag: string) => ({ environment: "vm:n_x:0123456789", path: `/work/worktrees/inv/${tag}`, branch: `invincible/${tag}`, base: "origin/main", at: 1 });
const chatOf = (id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({ id, title: id, project: "inv", role: "planner", pinned: false, count: 1, createdAt: NOW - DAY, updatedAt: NOW - DAY, state: "done", ...extra }) as ConversationSummary;
// (Each's head a branch of the project's own repository: wckdboy's.)
const ghPull = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}) => ({ number, state, merged_at: null, html_url: `https://github.com/wckdboy/site/pull/${number}`, title: `#${number}`, head: { ref, repo: { full_name: "wckdboy/site", owner: { login: "wckdboy" } } }, ...extra });
const fjPull = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}) => ({ number, state, merged: false, html_url: `https://forge.example/git/wckdboy/invincible/pulls/${number}`, title: `#${number}`, head: { ref, repo: { full_name: "wckdboy/invincible", owner: { login: "wckdboy" } } }, ...extra });

function setup(chats: ConversationSummary[], answers: Record<string, unknown>, opts: { accounts?: AccountFacts[]; projects?: ProjectView[]; failing?: boolean } = {}) {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const kept: { id: string; pulls: ChatPull[] }[] = [];
  const asked: string[] = [];
  const logs: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(`${url.host}${url.pathname}${url.search}`);
    expect(new Headers(init?.headers).get("authorization")).toMatch(new RegExp(`${TOKEN}$`));
    if (opts.failing) return Response.json({ message: "down" }, { status: 503 });
    const answer = answers[`${url.host}${url.pathname}`];
    return answer === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(answer);
  }) as typeof fetch;
  const watch = new ChatPullWatch({
    chats: {
      list: () => [...byId.values()],
      summary: (id) => byId.get(id) ?? null,
      setPulls: (id, pulls) => {
        kept.push({ id, pulls: [...pulls] });
        byId.set(id, { ...byId.get(id)!, pulls: [...pulls] });
      },
    },
    projects: () => opts.projects ?? [PROJECT],
    accounts: () => opts.accounts ?? [GITHUB, FORGEJO],
    token: async () => TOKEN,
    fetch: fetchFn,
    log: (line) => logs.push(line),
    now: () => NOW,
  });
  return { watch, kept, asked, logs, chat: (id: string) => byId.get(id)! };
}

describe("a pull request's page, as you'd paste it", () => {
  test("on a forge an account of yours is on: its repository and number, said as its own page (what follows it dropped)", () => {
    expect(pullPage("https://github.com/wckdboy/site/pull/12/files#diff-1", [GITHUB, FORGEJO])).toMatchObject({ account: GITHUB, owner: "wckdboy", name: "site", number: 12, url: "https://github.com/wckdboy/site/pull/12" });
    expect(pullPage("  https://forge.example/git/wckdboy/invincible/pulls/3?style=split ", [GITHUB, FORGEJO])).toMatchObject({ account: FORGEJO, owner: "wckdboy", name: "invincible", number: 3, url: "https://forge.example/git/wckdboy/invincible/pulls/3" });
  });

  test("refused, saying why and never the address back: not https, a token in it, not a pull request's page, a forge no account of yours is on", () => {
    const refused = [
      "http://github.com/wckdboy/site/pull/12",
      `https://wckdboy:${TOKEN}@github.com/wckdboy/site/pull/12`,
      "https://github.com/wckdboy/site/issues/12",
      "https://github.com/wckdboy/site/pulls/12",
      "https://forge.example/wckdboy/invincible/pulls/3",
      "https://elsewhere.example/wckdboy/site/pull/12",
      "not an address",
    ].map((url) => pullPage(url, [GITHUB, FORGEJO]));
    for (const said of refused) {
      expect(said).toHaveProperty("why");
      expect(JSON.stringify(said)).not.toContain(TOKEN);
      expect(JSON.stringify(said)).not.toContain("elsewhere.example");
    }
    expect((refused[1] as { why: string }).why).toContain("never kept");
    expect((refused[5] as { why: string }).why).toBe("it isn't a pull request's page on github.com or forge.example, where your accounts are: add the account of its forge first");
    expect(pullPage("https://github.com/wckdboy/site/pull/12", [])).toEqual({ why: "no account of yours is on a forge yet: add one, then link its pull requests" });
  });
});

describe("a chat's pull requests", () => {
  test("found from its own branch through your account; those you linked read again by their number; a merged one stays as it is", async () => {
    const merged: ChatPull = { number: 5, state: "merged", url: "https://github.com/wckdboy/site/pull/5", title: "#5", source: "linked", at: 1 };
    const linked: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const { watch, kept, asked } = setup([chatOf("c", { worktree: worktree("abcdefghijkl"), pulls: [linked, merged] })], {
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls": [fjPull(4, "invincible/other0000000", "open"), fjPull(3, "invincible/abcdefghijkl", "open")],
      "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "closed", { merged_at: "2026-11-29T03:00:00Z" }),
    });
    const pulls = await watch.refresh(watch.due()[0]!);
    expect(pulls.map((p) => [p.number, p.state, p.source])).toEqual([[3, "open", "branch"], [7, "merged", "linked"], [5, "merged", "linked"]]);
    expect(kept).toHaveLength(1);
    // (The merged one isn't asked again.)
    expect(asked).toEqual(["forge.example/git/api/v1/repos/wckdboy/invincible/pulls?state=all&sort=recentupdate&limit=50", "api.github.com/repos/wckdboy/site/pulls/7"]);
  });

  test("kept only where it changed; a linked one whose account was taken away since is kept as it was, unasked", async () => {
    const linked: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const same = setup([chatOf("c", { pulls: [linked] })], { "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open") });
    expect(await same.watch.refresh(same.chat("c"))).toEqual([linked].map((p) => ({ ...p, at: NOW })));
    expect(same.kept).toEqual([]);
    const gone = setup([chatOf("c", { pulls: [linked] })], {}, { accounts: [FORGEJO] });
    expect(await gone.watch.refresh(gone.chat("c"))).toEqual([linked]);
    expect(gone.asked).toEqual([]);
  });

  test("linked by its page: read on its forge first, after the one from its branch; once; at most ten; one your account can't see refused", async () => {
    const branch: ChatPull = { number: 3, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/3", title: "#3", source: "branch", at: 1 };
    const { watch, chat } = setup([chatOf("c", { worktree: worktree("abcdefghijkl"), pulls: [branch] })], { "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open") });
    expect((await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/7/files")).map((p) => [p.number, p.source])).toEqual([[3, "branch"], [7, "linked"]]);
    expect((await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/7")).map((p) => p.number)).toEqual([3, 7]);
    const missing = await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/8").catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(PullRefusal);
    expect(missing).toMatchObject({ status: 404, message: "GitHub has no pull request #8 in wckdboy/site that your account wckdboy can see" });
    expect(await watch.link(chat("c"), "https://elsewhere.example/a/b/pull/1").catch((e: unknown) => e)).toMatchObject({ status: 400 });
    const full = Array.from({ length: 10 }, (_, i): ChatPull => ({ number: 20 + i, state: "open", url: `https://github.com/wckdboy/site/pull/${20 + i}`, title: "", source: "linked", at: 1 }));
    const many = setup([chatOf("m", { pulls: full })], { "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open") });
    expect(await many.watch.link(many.chat("m"), "https://github.com/wckdboy/site/pull/7").catch((e: unknown) => e)).toMatchObject({ status: 409 });
  });

  test("unlinked by its page: one you linked; one found from its branch goes when its branch has none, not by your word", () => {
    const branch: ChatPull = { number: 3, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/3", title: "#3", source: "branch", at: 1 };
    const linked: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const { watch, chat } = setup([chatOf("c", { pulls: [branch, linked] })], {});
    expect(watch.unlink(chat("c"), "https://github.com/wckdboy/site/pull/7/files").map((p) => p.number)).toEqual([3]);
    expect(() => watch.unlink(chat("c"), "https://forge.example/git/wckdboy/invincible/pulls/3")).toThrow("found from the chat's own branch");
    expect(() => watch.unlink(chat("c"), "https://github.com/wckdboy/site/pull/7")).toThrow("no pull request at that page is linked");
  });

  test("a page as you paste it, whatever its case: linked once, unlinked by it (a forge's owners and names are the same in any case)", async () => {
    const { watch, chat } = setup([chatOf("c")], { "api.github.com/repos/WckdBoy/Site/pulls/7": ghPull(7, "fix/x", "open") });
    expect((await watch.link(chat("c"), "https://github.com/WckdBoy/Site/pull/7")).map((p) => p.url)).toEqual(["https://github.com/wckdboy/site/pull/7"]);
    expect(await watch.link(chat("c"), "https://github.com/WckdBoy/Site/pull/7")).toHaveLength(1);
    expect(watch.unlink(chat("c"), "https://github.com/WCKDBOY/SITE/pull/7")).toEqual([]);
  });
});

describe("read again every 3 minutes", () => {
  test("the chats with a branch of their own or a link, active this fortnight or with one still open; not those whose every one is merged", () => {
    const open: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "", source: "linked", at: 1 };
    const merged: ChatPull = { ...open, state: "merged", source: "branch" };
    const { watch } = setup(
      [
        chatOf("branch", { worktree: worktree("aaaaaaaaaaaa") }),
        chatOf("plain"),
        chatOf("old", { worktree: worktree("bbbbbbbbbbbb"), updatedAt: NOW - 30 * DAY }),
        chatOf("old-open", { pulls: [open], updatedAt: NOW - 30 * DAY }),
        chatOf("done", { worktree: worktree("cccccccccccc"), pulls: [merged] }),
        chatOf("newer", { worktree: worktree("dddddddddddd"), updatedAt: NOW - 1000 }),
      ],
      {},
    );
    expect(watch.due().map((c) => c.id)).toEqual(["newer", "branch", "old-open"]);
  });

  test("only chats it can ask about: one in a project on a forge no account of yours is on never takes another's place", () => {
    const elsewhere = { ...PROJECT, id: "gl", identity: { ...PROJECT.identity!, host: "gitlab.example", canonicalKey: "gitlab.example/wckdboy/x" } } as ProjectView;
    const many = Array.from({ length: 40 }, (_, i) => chatOf(`gl${i}`, { project: "gl", worktree: worktree(`g${String(i).padStart(11, "0")}`), updatedAt: NOW - 1000 + i }));
    const { watch } = setup([...many, chatOf("mine", { worktree: worktree("mmmmmmmmmmmm"), updatedAt: NOW - DAY })], {}, { projects: [PROJECT, elsewhere] });
    expect(watch.due().map((c) => c.id)).toEqual(["mine"]);
    // (Nor a link whose account was taken away since.)
    const linked: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "", source: "linked", at: 1 };
    const gone = setup([chatOf("l", { project: null, pulls: [linked] })], {}, { accounts: [FORGEJO] });
    expect(gone.watch.due()).toEqual([]);
  });

  test("a project whose remote wasn't set by one who may use your accounts: its branch isn't read through your account (F9)", async () => {
    const theirs = { ...PROJECT, withAccount: [] } as unknown as ProjectView;
    const { watch, asked } = setup([chatOf("c", { worktree: worktree("abcdefghijkl") })], {}, { projects: [theirs] });
    expect(watch.due()).toEqual([]);
    expect(await watch.refresh(watch.due()[0] ?? chatOf("c", { worktree: worktree("abcdefghijkl") }))).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("a round reads each; one that can't be read is kept as it was, and said once, not every round", async () => {
    const { watch, logs, kept } = setup([chatOf("c", { worktree: worktree("abcdefghijkl") })], {}, { failing: true });
    await watch.round();
    await watch.round();
    expect(kept).toEqual([]);
    expect(logs).toEqual(["chat pull requests: 1 not read this round (Forgejo answered 503 when asked for a pull request)"]);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });
});
