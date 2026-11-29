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
// (Its remote set by one who may use your accounts: read through your account, F9. Its mirror, set by one who may not.)
const PROJECT = { id: "inv", remotes: [{ name: "origin", url: "https://forge.example/git/wckdboy/invincible.git" }, { name: "mirror", url: "git@github.com:wckdboy/mirror.git" }], withAccount: ["origin"], identity: { canonicalKey: "forge.example/git/wckdboy/invincible", provider: "forgejo", host: "forge.example", owner: "wckdboy", name: "invincible", displayName: "wckdboy/invincible", webUrl: "https://forge.example/git/wckdboy/invincible", remote: "origin", others: [{ remote: "mirror", canonicalKey: "github.com/wckdboy/mirror" }] } } as unknown as ProjectView;
const NOW = 1_795_000_000_000;
const DAY = 24 * 60 * 60_000;
const worktree = (tag: string) => ({ environment: "vm:n_x:0123456789", path: `/work/worktrees/inv/${tag}`, branch: `invincible/${tag}`, base: "origin/main", at: 1 });
const chatOf = (id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({ id, title: id, project: "inv", role: "planner", pinned: false, count: 1, createdAt: NOW - DAY, updatedAt: NOW - DAY, state: "done", ...extra }) as ConversationSummary;
// (Each's head a branch of the project's own repository: wckdboy's.)
const ghPull = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}) => ({ number, state, merged_at: null, html_url: `https://github.com/wckdboy/site/pull/${number}`, title: `#${number}`, head: { ref, repo: { full_name: "wckdboy/site", owner: { login: "wckdboy" } } }, ...extra });
const fjPull = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}) => ({ number, state, merged: false, html_url: `https://forge.example/git/wckdboy/invincible/pulls/${number}`, title: `#${number}`, head: { ref, repo: { full_name: "wckdboy/invincible", owner: { login: "wckdboy" } } }, ...extra });

/** A pull request a forge shows only to an account that may see it (a private repository's): none to a read without one. */
const privately = (answer: unknown) => ({ private: answer });
/** An answer of the forge's own, as it gives it with your token or without one. */
type Answering = (withToken: boolean) => Response;

function setup(chats: ConversationSummary[], answers: Record<string, unknown>, opts: { accounts?: AccountFacts[]; projects?: ProjectView[]; failing?: boolean; now?: () => number } = {}) {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const kept: { id: string; pulls: ChatPull[] }[] = [];
  const asked: string[] = [];
  /** Each request, whether it went with your token. */
  const withToken: boolean[] = [];
  const logs: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    asked.push(`${url.host}${url.pathname}${url.search}`);
    const auth = new Headers(init?.headers).get("authorization");
    // (A request goes with your token, or with none: never another's.)
    if (auth !== null) expect(auth).toMatch(new RegExp(`${TOKEN}$`));
    withToken.push(auth !== null);
    if (opts.failing) return Response.json({ message: "down" }, { status: 503 });
    // (A forge's owners and repositories are the same in any case.)
    let answer = Object.entries(answers).find(([path]) => path.toLowerCase() === `${url.host}${url.pathname}`.toLowerCase())?.[1];
    if (typeof answer === "function") return (answer as Answering)(auth !== null);
    if (answer && typeof answer === "object" && "private" in answer) answer = auth !== null ? (answer as { private: unknown }).private : undefined;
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
    now: opts.now ?? (() => NOW),
  });
  return { watch, kept, asked, withToken, logs, chat: (id: string) => byId.get(id)! };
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

  test("linked by its page: read on its forge first, after the one from its branch; once; at most ten; one it can't see refused", async () => {
    const branch: ChatPull = { number: 3, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/3", title: "#3", source: "branch", at: 1 };
    const { watch, chat } = setup([chatOf("c", { worktree: worktree("abcdefghijkl"), pulls: [branch] })], { "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open") });
    expect((await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/7/files")).map((p) => [p.number, p.source])).toEqual([[3, "branch"], [7, "linked"]]);
    expect((await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/7")).map((p) => p.number)).toEqual([3, 7]);
    const missing = await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/8").catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(PullRefusal);
    expect(missing).toMatchObject({ status: 404, message: "GitHub shows no pull request #8 in wckdboy/site to a read without your account: one is read through it only where its repository is a remote of the chat's project, set from a device that can use your accounts" });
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

describe("a page you link is read through your account only in a repository the project's remotes you set name (the lead's call, F9 for links)", () => {
  test("its own repository, or another remote of its you set: read through your account, a private one's too", async () => {
    const { watch, chat, withToken } = setup([chatOf("c")], {
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/3": privately(fjPull(3, "fix/x", "open")),
      "api.github.com/repos/wckdboy/mirror/pulls/4": privately({ ...ghPull(4, "fix/y", "open"), html_url: "https://github.com/wckdboy/mirror/pull/4" }),
    }, { projects: [{ ...PROJECT, withAccount: ["origin", "mirror"] } as ProjectView] });
    expect((await watch.link(chat("c"), "https://forge.example/git/wckdboy/invincible/pulls/3")).map((p) => p.number)).toEqual([3]);
    expect((await watch.link(chat("c"), "https://github.com/WckdBoy/Mirror/pull/4")).map((p) => p.number)).toEqual([4, 3]);
    const missing = await watch.link(chat("c"), "https://forge.example/git/wckdboy/invincible/pulls/8").catch((e: unknown) => e);
    expect(missing).toMatchObject({ status: 404, message: "Forgejo has no pull request #8 in wckdboy/invincible that your account wckdboy can see" });
    expect(withToken).toEqual([true, true, true]);
  });

  test("any other repository: read without your account, a public one's alone; a private one's is none, and refused", async () => {
    const { watch, chat, withToken } = setup([chatOf("c")], {
      "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open"),
      "api.github.com/repos/wckdboy/secret/pulls/9": privately({ ...ghPull(9, "fix/z", "open"), html_url: "https://github.com/wckdboy/secret/pull/9" }),
    });
    expect((await watch.link(chat("c"), "https://github.com/wckdboy/site/pull/7")).map((p) => p.number)).toEqual([7]);
    const refused = await watch.link(chat("c"), "https://github.com/wckdboy/secret/pull/9").catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 404, message: "GitHub shows no pull request #9 in wckdboy/secret to a read without your account: one is read through it only where its repository is a remote of the chat's project, set from a device that can use your accounts" });
    expect(withToken).toEqual([false, false]);
    // (A forge that shows its repositories to a signed-in account alone: none to a read without one, refused the same.)
    const signedIn = setup([chatOf("c")], { "forge.example/git/api/v1/repos/wckdboy/notes/pulls/2": ((yours: boolean) => (yours ? Response.json(fjPull(2, "fix/x", "open")) : Response.json({ message: "token is required" }, { status: 401 }))) satisfies Answering });
    expect(await signedIn.watch.link(signedIn.chat("c"), "https://forge.example/git/wckdboy/notes/pulls/2").catch((e: unknown) => e)).toMatchObject({ status: 404, message: `Forgejo shows no pull request #2 in wckdboy/notes to a read without your account: one is read through it only where its repository is a remote of the chat's project, set from a device that can use your accounts` });
    expect(signedIn.withToken).toEqual([false]);
  });

  test("a remote the project has that one who may use your accounts didn't set: its repository is read without your account too", async () => {
    const { watch, chat, withToken } = setup([chatOf("c")], { "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/3": fjPull(3, "fix/x", "open") }, { projects: [{ ...PROJECT, withAccount: [] } as ProjectView] });
    expect((await watch.link(chat("c"), "https://forge.example/git/wckdboy/invincible/pulls/3")).map((p) => p.number)).toEqual([3]);
    // (A chat in no project: the same.)
    const lone = setup([chatOf("n", { project: null })], { "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open") });
    await lone.watch.link(lone.chat("n"), "https://github.com/wckdboy/site/pull/7");
    expect([...withToken, ...lone.withToken]).toEqual([false, false]);
  });

  test("read again as it was linked: through your account where its repository is one you set, else without it", async () => {
    const theirs: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const yours: ChatPull = { number: 3, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/3", title: "#3", source: "linked", at: 1 };
    const { watch, chat, withToken, asked } = setup([chatOf("c", { pulls: [theirs, yours] })], {
      "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "closed", { merged_at: "2026-11-29T03:00:00Z" }),
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/3": privately(fjPull(3, "fix/x", "open")),
    });
    expect((await watch.refresh(chat("c"))).map((p) => [p.number, p.state])).toEqual([[7, "merged"], [3, "open"]]);
    expect(asked.map((one, i) => [one, withToken[i]])).toEqual([["api.github.com/repos/wckdboy/site/pulls/7", false], ["forge.example/git/api/v1/repos/wckdboy/invincible/pulls/3", true]]);
  });
});

describe("a read with no token meets a forge's limit sooner (GitHub's: 60 an hour from one address)", () => {
  test("refused for its limit: said as that, the chat's others read and kept still, and said once a round", async () => {
    const branch: ChatPull = { number: 3, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/3", title: "#3", source: "branch", at: 1 };
    const theirs: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const yours: ChatPull = { number: 5, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/5", title: "#5", source: "linked", at: 1 };
    const limit: Answering = (withToken) => (withToken ? Response.json(ghPull(7, "fix/x", "open")) : Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } }));
    let clock = NOW;
    const { watch, chat, kept, logs } = setup([chatOf("c", { worktree: worktree("abcdefghijkl"), pulls: [branch, theirs, yours] })], {
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/3": fjPull(3, "invincible/abcdefghijkl", "closed", { merged: true }),
      "api.github.com/repos/wckdboy/site/pulls/7": limit,
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/5": fjPull(5, "fix/y", "closed"),
    }, { now: () => clock });
    const said = await watch.refresh(chat("c")).catch((e: unknown) => e);
    expect(said).toMatchObject({ status: 503, message: "GitHub limits how often it's read without an account, and this node has reached that for now: it's read again when GitHub lets it" });
    // (Its branch's merged and the other linked one closed, kept; the one refused as it was.)
    expect(kept.at(-1)?.pulls.map((p) => [p.number, p.state])).toEqual([[3, "merged"], [7, "open"], [5, "closed"]]);
    // (Read again when it's due, 15 and 30 minutes on: refused each time, said once.)
    clock = NOW + 15 * 60_000;
    await watch.round();
    clock = NOW + 30 * 60_000;
    await watch.round();
    expect(logs).toEqual(["chat pull requests: 1 not read this round (GitHub limits how often it's read without an account, and this node has reached that for now: it's read again when GitHub lets it)"]);
    // (A token refused is said as that, never as a limit.)
    const refusedToken = setup([chatOf("t", { pulls: [yours] })], { "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/5": (() => Response.json({ message: "token is required" }, { status: 401 })) satisfies Answering });
    expect(await refusedToken.watch.refresh(refusedToken.chat("t")).catch((e: unknown) => e)).toMatchObject({ status: 400, message: expect.stringContaining("Forgejo refused the token") });
  });
});

describe("a link read with no token: every 15 minutes at most, never again once closed (the lead's call, 29 November 2026)", () => {
  test("one outside the chat's project's repositories every 15 minutes, until it's closed or merged; one through your account every round", async () => {
    let clock = NOW;
    const theirs: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const shut: ChatPull = { number: 8, state: "closed", url: "https://github.com/wckdboy/site/pull/8", title: "#8", source: "linked", at: 1 };
    const yours: ChatPull = { number: 5, state: "open", url: "https://forge.example/git/wckdboy/invincible/pulls/5", title: "#5", source: "linked", at: 1 };
    let seven: "open" | "closed" = "open";
    const { watch, asked, withToken } = setup([chatOf("c", { pulls: [theirs, shut, yours] })], {
      "api.github.com/repos/wckdboy/site/pulls/7": (() => Response.json(ghPull(7, "fix/x", seven))) satisfies Answering,
      "api.github.com/repos/wckdboy/site/pulls/8": ghPull(8, "fix/y", "open"),
      "forge.example/git/api/v1/repos/wckdboy/invincible/pulls/5": fjPull(5, "fix/z", "open"),
    }, { now: () => clock });
    /** A round at `minutes` on: the pull requests it asked for, each by its number, and whether with no token. */
    const round = async (minutes: number): Promise<string[]> => {
      clock = NOW + minutes * 60_000;
      const from = asked.length;
      await watch.round();
      return asked.slice(from).map((one, i) => `#${one.split("/pulls/")[1]}${withToken[from + i] ? "" : " with no token"}`);
    };
    expect(await round(0)).toEqual(["#7 with no token", "#5"]);
    expect(await round(3)).toEqual(["#5"]);
    expect(await round(12)).toEqual(["#5"]);
    seven = "closed";
    expect(await round(15)).toEqual(["#7 with no token", "#5"]);
    // (Closed now: never read again. Nor #8, closed as it was linked, whatever its forge would say.)
    expect(await round(30)).toEqual(["#5"]);
    expect(await round(45)).toEqual(["#5"]);
  });

  test("a chat whose every link is read with no token is due only when one is: open, and not asked in the last 15 minutes, a link's own read too", async () => {
    let clock = NOW;
    const theirs: ChatPull = { number: 7, state: "open", url: "https://github.com/wckdboy/site/pull/7", title: "#7", source: "linked", at: 1 };
    const shut: ChatPull = { ...theirs, number: 8, state: "closed", url: "https://github.com/wckdboy/site/pull/8" };
    const { watch, chat } = setup([chatOf("c", { pulls: [theirs] }), chatOf("s", { pulls: [shut] }), chatOf("n")], {
      "api.github.com/repos/wckdboy/site/pulls/7": ghPull(7, "fix/x", "open"),
      "api.github.com/repos/wckdboy/site/pulls/9": { ...ghPull(9, "fix/y", "open"), html_url: "https://github.com/wckdboy/site/pull/9" },
    }, { now: () => clock });
    expect(watch.due().map((c) => c.id)).toEqual(["c"]);
    await watch.round();
    await watch.link(chat("n"), "https://github.com/wckdboy/site/pull/9");
    clock = NOW + 3 * 60_000;
    expect(watch.due()).toEqual([]);
    clock = NOW + 15 * 60_000;
    expect(watch.due().map((c) => c.id).sort()).toEqual(["c", "n"]);
  });

  test("MEASURE: an hour of rounds every 3 minutes with 3, 10 and 14 open links read with no token: each read 4 times, all under GitHub's 60", async () => {
    const hour: Record<number, number> = {};
    for (const links of [3, 10, 14]) {
      let clock = NOW;
      const chats = Array.from({ length: links }, (_, i) => chatOf(`c${i}`, { pulls: [{ number: 100 + i, state: "open", url: `https://github.com/wckdboy/site/pull/${100 + i}`, title: "", source: "linked", at: 1 }] }));
      const answers = Object.fromEntries(chats.map((_, i) => [`api.github.com/repos/wckdboy/site/pulls/${100 + i}`, ghPull(100 + i, "fix/x", "open")]));
      const { watch, withToken } = setup(chats, answers, { now: () => clock });
      for (let minute = 0; minute < 60; minute += 3) {
        clock = NOW + minute * 60_000;
        await watch.round();
      }
      hour[links] = withToken.filter((yes) => !yes).length;
    }
    // (Every round, as before: 60, 200 and 280.)
    expect(hour).toEqual({ 3: 12, 10: 40, 14: 56 });
  });
});
