import { expect, test } from "bun:test";
import { pullOf, repositoriesOf } from "../src/forge-accounts.ts";

/*
 * A chat's pull request, as a forge's API answers (pullOf): the newest whose head is the chat's own branch, from the
 * repository itself or a fork of it; the one said last asked again by its number. A stand-in answers: nothing here
 * reaches a forge. The token is obviously fake.
 */

const TOKEN = "FAKE-pulls-token-0000";
const SITE = { owner: "wckdboy", name: "site" };
const pr = (number: number, ref: string, state: "open" | "closed", extra: Record<string, unknown> = {}) => ({ number, state, merged_at: null, html_url: `https://github.com/wckdboy/site/pull/${number}`, title: `#${number}'s title`, head: { ref }, ...extra });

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

test("the newest whose head is its branch, of the repository's own pull requests: one from a fork of it too; its page on the forge's web alone", async () => {
  const { fetchFn, asked } = forge({
    "/repos/wckdboy/site/pulls": [
      pr(15, "invincible/elsewhere000", "open", { html_url: "https://elsewhere.example/pull/15" }),
      pr(14, "invincible/forkbranch00", "open", { head: { ref: "invincible/forkbranch00", label: "wckdfork:invincible/forkbranch00" } }),
      pr(12, "invincible/sitebranch00", "open"),
    ],
  });
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00")).toEqual({ number: 12, state: "open", url: "https://github.com/wckdboy/site/pull/12", title: "#12's title" });
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/forkbranch00")).toMatchObject({ number: 14 });
  // (A page an answer points elsewhere with is no pull request of this repository's.)
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/elsewhere000")).toBeNull();
  expect(await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/nopulls00000")).toBeNull();
  // Asked newest first, every head: a fork's head names its own owner, not the repository's.
  expect(asked[0]).toBe("/repos/wckdboy/site/pulls?state=all&sort=created&direction=desc&per_page=50");
});

test("the one said last, asked by its number: as it stands now; a closed one, unless a newer one came from the same branch", async () => {
  const merged = forge({ "/repos/wckdboy/site/pulls/12": pr(12, "invincible/sitebranch00", "closed", { merged_at: "2026-11-29T03:00:00Z", merged: true }) });
  expect(await pullOf(merged.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 12)).toMatchObject({ number: 12, state: "merged" });
  // (Open or merged, it is the chat's: nothing more asked.)
  expect(merged.asked).toEqual(["/repos/wckdboy/site/pulls/12"]);

  const again = forge({ "/repos/wckdboy/site/pulls/11": pr(11, "invincible/reopened000", "closed"), "/repos/wckdboy/site/pulls": [pr(16, "invincible/reopened000", "open"), pr(11, "invincible/reopened000", "closed")] });
  expect(await pullOf(again.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/reopened000", 11)).toMatchObject({ number: 16, state: "open" });
  const still = forge({ "/repos/wckdboy/site/pulls/11": pr(11, "invincible/reopened000", "closed"), "/repos/wckdboy/site/pulls": [pr(17, "invincible/other000000", "open")] });
  expect(await pullOf(still.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/reopened000", 11)).toMatchObject({ number: 11, state: "closed" });
  // Gone (404), or another branch's by now: found again by its branch.
  const gone = forge({ "/repos/wckdboy/site/pulls": [pr(18, "invincible/sitebranch00", "open")] });
  expect(await pullOf(gone.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 9)).toMatchObject({ number: 18 });
  const moved = forge({ "/repos/wckdboy/site/pulls/9": pr(9, "invincible/other000000", "open"), "/repos/wckdboy/site/pulls": [] });
  expect(await pullOf(moved.fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00", 9)).toBeNull();
});

test("a Forgejo's: merged as it says it; its token refused is said as refused, and the token is in no word of it", async () => {
  const fj = { owner: "wckdboy", name: "invincible" };
  const { fetchFn, asked } = forge({
    "/api/v1/repos/wckdboy/invincible/pulls": [
      { number: 4, state: "open", merged: false, html_url: "https://sovware.example/wckdboy/invincible/pulls/4", title: "Another branch's", head: { ref: "invincible/other0000000" } },
      { number: 3, state: "closed", merged: true, html_url: "https://sovware.example/wckdboy/invincible/pulls/3", title: "Sync resumes", head: { ref: "invincible/invbranch000" } },
    ],
  });
  expect(await pullOf(fetchFn, "forgejo", "https://sovware.example", TOKEN, fj, "invincible/invbranch000")).toEqual({ number: 3, state: "merged", url: "https://sovware.example/wckdboy/invincible/pulls/3", title: "Sync resumes" });
  expect(asked).toEqual(["/api/v1/repos/wckdboy/invincible/pulls?state=all&sort=recentupdate&limit=50"]);
  const refused = forge({ "/api/v1/repos/wckdboy/invincible/pulls": () => Response.json({ message: "token is required" }, { status: 401 }) });
  const error = await pullOf(refused.fetchFn, "forgejo", "https://sovware.example", TOKEN, fj, "invincible/invbranch000").catch((e: Error) => e);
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
  expect((await pullOf(fetchFn, "github", "https://github.com", TOKEN, SITE, "invincible/sitebranch00"))?.title).toBe("Sync ]52;c;ZXZpbA== resumes now");
  const { repositories } = await repositoriesOf(fetchFn, "github", "https://github.com", TOKEN, {});
  expect(repositories.map((r) => r.description)).toEqual(["Sync ]52;c;ZXZpbA== resumes now"]);
});

test("an account's repositories are its forge's own: one whose addresses are on another host is no repository of its", async () => {
  const repo = (name: string, host: string) => ({ full_name: `wckdboy/${name}`, name, owner: { login: "wckdboy" }, private: false, default_branch: "main", clone_url: `https://${host}/wckdboy/${name}.git`, html_url: `https://${host}/wckdboy/${name}` });
  const { fetchFn } = forge({ "/api/v1/repos/search": { ok: true, data: [repo("mine", "sovware.example"), repo("elsewhere", "github.com"), { ...repo("split", "sovware.example"), html_url: "https://elsewhere.example/wckdboy/split" }] } });
  const { repositories } = await repositoriesOf(fetchFn, "forgejo", "https://sovware.example", TOKEN, {});
  expect(repositories.map((r) => r.fullName)).toEqual(["wckdboy/mine"]);
});
