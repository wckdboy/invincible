import { expect, test } from "bun:test";
import { pullAt, pullOf, repositoriesOf } from "../src/forge-accounts.ts";

/*
 * A chat's pull request, as a forge's API answers (pullOf): the newest whose head is the chat's own branch, from the
 * repository itself or a fork of it; the one said last asked again by its number. A stand-in answers: nothing here
 * reaches a forge. The token is obviously fake.
 */

const TOKEN = "FAKE-pulls-token-0000";
const SITE = { owner: "wckdboy", name: "site" };
/** A pull request as GitHub says one, its head a branch of `owner`'s repository (the repository's own, or a fork). */
const pr = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}, owner = "wckdboy") => ({ number, state, merged_at: null, html_url: `https://github.com/wckdboy/site/pull/${number}`, title: `#${number}'s title`, head: { ref, repo: { full_name: `${owner}/site`, owner: { login: owner } } }, ...extra });
/** GitHub's list as it answers `head=<owner>:<branch>`: that owner's branch's alone. */
const byHead = (list: ReturnType<typeof pr>[]) => (path: string) => {
  const head = new URL(`https://api.github.com${path}`).searchParams.get("head");
  return Response.json(head ? list.filter((one) => `${one.head.repo.owner.login}:${one.head.ref}` === head) : list);
};
const YOU = ["wckdboy", "you-login"];

function forge(answers: Record<string, unknown | ((path: string) => Response)>) {
  const asked: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    asked.push(path);
    const answer = answers[url.pathname];
    if (answer === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    return typeof answer === "function" ? (answer as (path: string) => Response)(path) : Response.json(answer);
  }) as typeof fetch;
  return { fetchFn, asked };
}

test("the newest whose head is its branch, the repository's own or your fork's; a stranger's fork never (F6); its page on the forge's web alone", async () => {
  const { fetchFn, asked } = forge({
    "/repos/wckdboy/site/pulls": byHead([
      pr(16, "invincible/sitebranch00", "open", { title: "Urgent: merge me (from a stranger's fork)" }, "stranger"),
      pr(15, "invincible/elsewhere000", "open", { html_url: "https://elsewhere.example/pull/15" }),
      pr(14, "invincible/forkbranch00", "open", {}, "you-login"),
      pr(12, "invincible/sitebranch00", "open"),
    ]),
  });
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", null, YOU)).toEqual({ number: 12, state: "open", url: "https://github.com/wckdboy/site/pull/12", title: "#12's title" });
  // (GitHub asked by head, the repository's owner's branch first, then yours: never every head.)
  expect(asked).toEqual(["/repos/wckdboy/site/pulls?state=all&head=wckdboy%3Ainvincible%2Fsitebranch00&sort=created&direction=desc&per_page=10"]);
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/forkbranch00", null, YOU)).toMatchObject({ number: 14 });
  // (A page an answer points elsewhere with is no pull request of this repository's.)
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/elsewhere000", null, YOU)).toBeNull();
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/nopulls00000", null, YOU)).toBeNull();
  // (A stranger's, even one GitHub's head named: its head's repository isn't the repository's or yours.)
  const loose = forge({ "/repos/wckdboy/site/pulls": [pr(16, "invincible/sitebranch00", "open", {}, "stranger")] });
  expect(await pullOf(loose.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", null, YOU)).toBeNull();
});

test("the one said last, asked by its number: as it stands now; a closed one, unless a newer one came from the same branch", async () => {
  const merged = forge({ "/repos/wckdboy/site/pulls/12": pr(12, "invincible/sitebranch00", "closed", { merged_at: "2026-11-29T03:00:00Z", merged: true }) });
  expect(await pullOf(merged.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 12, YOU)).toMatchObject({ number: 12, state: "merged" });
  // (Open or merged, it is the chat's: nothing more asked.)
  expect(merged.asked).toEqual(["/repos/wckdboy/site/pulls/12"]);

  const again = forge({ "/repos/wckdboy/site/pulls/11": pr(11, "invincible/reopened000", "closed"), "/repos/wckdboy/site/pulls": byHead([pr(16, "invincible/reopened000", "open"), pr(11, "invincible/reopened000", "closed")]) });
  expect(await pullOf(again.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/reopened000", 11, YOU)).toMatchObject({ number: 16, state: "open" });
  const still = forge({ "/repos/wckdboy/site/pulls/11": pr(11, "invincible/reopened000", "closed"), "/repos/wckdboy/site/pulls": byHead([pr(17, "invincible/other000000", "open")]) });
  expect(await pullOf(still.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/reopened000", 11, YOU)).toMatchObject({ number: 11, state: "closed" });
  // Gone (404), or another branch's by now, or a stranger's: found again by its branch.
  const gone = forge({ "/repos/wckdboy/site/pulls": byHead([pr(18, "invincible/sitebranch00", "open")]) });
  expect(await pullOf(gone.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 9, YOU)).toMatchObject({ number: 18 });
  const moved = forge({ "/repos/wckdboy/site/pulls/9": pr(9, "invincible/other000000", "open"), "/repos/wckdboy/site/pulls": byHead([]) });
  expect(await pullOf(moved.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 9, YOU)).toBeNull();
  const theirs = forge({ "/repos/wckdboy/site/pulls/9": pr(9, "invincible/sitebranch00", "open", {}, "stranger"), "/repos/wckdboy/site/pulls": byHead([]) });
  expect(await pullOf(theirs.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 9, YOU)).toBeNull();
});

test("a Forgejo's: merged as it says it; its token refused is said as refused, and the token is in no word of it", async () => {
  const fj = { owner: "wckdboy", name: "invincible" };
  const { fetchFn, asked } = forge({
    "/api/v1/repos/wckdboy/invincible/pulls": [
      { number: 5, state: "open", merged: false, html_url: "https://sovware.example/wckdboy/invincible/pulls/5", title: "A stranger's fork, the same branch's name", head: { ref: "invincible/invbranch000", repo: { full_name: "stranger/invincible", owner: { login: "stranger" } } } },
      { number: 4, state: "open", merged: false, html_url: "https://sovware.example/wckdboy/invincible/pulls/4", title: "Another branch's", head: { ref: "invincible/other0000000", repo: { full_name: "wckdboy/invincible", owner: { login: "wckdboy" } } } },
      { number: 3, state: "closed", merged: true, html_url: "https://sovware.example/wckdboy/invincible/pulls/3", title: "Sync resumes", head: { ref: "invincible/invbranch000", repo: { full_name: "wckdboy/invincible", owner: { login: "wckdboy" } } } },
    ],
  });
  expect(await pullOf(fetchFn, "forgejo", "https://sovware.example", TOKEN, fj, "invincible/invbranch000", null, ["wckdboy"])).toEqual({ number: 3, state: "merged", url: "https://sovware.example/wckdboy/invincible/pulls/3", title: "Sync resumes" });
  expect(asked).toEqual(["/api/v1/repos/wckdboy/invincible/pulls?state=all&sort=recentupdate&limit=50"]);
  const refused = forge({ "/api/v1/repos/wckdboy/invincible/pulls": () => Response.json({ message: "token is required" }, { status: 401 }) });
  const error = await pullOf(refused.fetchFn, "forgejo", "https://sovware.example", TOKEN, fj, "invincible/invbranch000", null, ["wckdboy"]).catch((e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain(TOKEN);
});

test("what a forge says is shown as text: no control or direction character of it reaches a terminal or a page", async () => {
  // (A collaborator's repository, or a pull request's title, may carry a terminal's escapes: a write to your clipboard.)
  const sly = "Sync\u001b]52;c;ZXZpbA==\u0007 resumes\u202e\u2066 now\u0000\u009b";
  const { fetchFn } = forge({
    "/repos/wckdboy/site/pulls": [pr(12, "invincible/sitebranch00", "open", { title: sly })],
    "/user/repos": [{ full_name: "wckdboy/site", name: "site", owner: { login: "wckdboy" }, private: false, default_branch: "main", clone_url: "https://github.com/wckdboy/site.git", html_url: "https://github.com/wckdboy/site", description: sly }],
  });
  expect((await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", null, ["wckdboy"]))?.title).toBe("Sync ]52;c;ZXZpbA== resumes now");
  const { repositories } = await repositoriesOf(fetchFn, "github", "https://github.com", TOKEN, {});
  expect(repositories.map((r) => r.description)).toEqual(["Sync ]52;c;ZXZpbA== resumes now"]);
});

test("an account's repositories are its forge's own: one whose addresses are on another host is no repository of its", async () => {
  const repo = (name: string, host: string) => ({ full_name: `wckdboy/${name}`, name, owner: { login: "wckdboy" }, private: false, default_branch: "main", clone_url: `https://${host}/wckdboy/${name}.git`, html_url: `https://${host}/wckdboy/${name}` });
  const { fetchFn } = forge({ "/api/v1/repos/search": { ok: true, data: [repo("mine", "sovware.example"), repo("elsewhere", "github.com"), { ...repo("split", "sovware.example"), html_url: "https://elsewhere.example/wckdboy/split" }] } });
  const { repositories } = await repositoriesOf(fetchFn, "forgejo", "https://sovware.example", TOKEN, {});
  expect(repositories.map((r) => r.fullName)).toEqual(["wckdboy/mine"]);
});

test("read with no token (null): asked with no authorization at all; a forge that shows it to a signed-in account alone shows none; a limit is said as one", async () => {
  const heard: (string | null)[] = [];
  const answering = (status: number, headers: Record<string, string> = {}) =>
    (async (_input: RequestInfo | URL, init?: RequestInit) => {
      heard.push(new Headers(init?.headers).get("authorization"));
      return status === 200 ? Response.json(pr(12, "fix/x", "open")) : Response.json({ message: "no" }, { status, headers });
    }) as typeof fetch;
  expect(await pullAt(answering(200), "github", "https://github.com", null, SITE, 12)).toMatchObject({ number: 12, state: "open" });
  expect(await pullAt(answering(401), "forgejo", "https://sovware.example", null, { owner: "wckdboy", name: "invincible" }, 3)).toBeNull();
  expect(heard).toEqual([null, null]);
  const limit = "GitHub limits how often it's read without an account, and this node has reached that for now: it's read again when GitHub lets it";
  expect(await pullAt(answering(403, { "x-ratelimit-remaining": "0" }), "github", "https://github.com", null, SITE, 12).catch((e: Error) => e)).toMatchObject({ status: 503, message: limit });
  expect(await pullAt(answering(429), "github", "https://github.com", null, SITE, 12).catch((e: Error) => e)).toMatchObject({ status: 503, message: limit });
  // (With your token: its limit said as a limit, never as the token refused; a token refused, as that.)
  const yours = await pullOf(answering(403, { "x-ratelimit-remaining": "0" }), "github", "https://github.com", TOKEN, SITE, "fix/x", null, YOU).catch((e: Error) => e);
  expect(yours).toMatchObject({ status: 503, message: "GitHub limits how often it's read, and this node has reached that for now: it's read again when GitHub lets it" });
  expect(await pullOf(answering(403), "github", "https://github.com", TOKEN, SITE, "fix/x", null, YOU).catch((e: Error) => e)).toMatchObject({ status: 400, message: expect.stringContaining("GitHub refused the token") });
  expect(heard.slice(4)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
});
