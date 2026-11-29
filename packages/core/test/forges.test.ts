import { describe, expect, test } from "bun:test";
import {
  AccountId,
  canonicalKeyOf,
  canonicalRemote,
  credentialsIn,
  EnvironmentId,
  ForgeLogin,
  forgeUrl,
  parseRemote,
  providerByHost,
  readForgeKind,
  Remote,
  RemoteName,
  repositoryIdentity,
  shownAddress,
  whyNotARemote,
} from "../src/index.ts";

/*
 * Forges and the repositories on them (the projects page of 28 November 2026, approved): a remote's address read as
 * T3 Code reads one, the key a repository is known by whatever form its address takes, the forge a host is, the remote
 * that stands for a project, and the identity every replica computes the same from your remotes and your accounts.
 */

const remote = (name: string, url: string) => ({ name, url });
const SOVWARE = { kind: "forgejo" as const, url: "https://sovware.io", host: "sovware.io" };

describe("a remote's address", () => {
  test("https, ssh:// and user@host:path all read to a host, an owner and a name, whatever the case, the .git or the port", () => {
    expect(parseRemote("https://sovware.io/wckdboy/invincible.git")).toEqual({ protocol: "https", host: "sovware.io", owner: "wckdboy", name: "invincible" });
    expect(parseRemote("https://GitHub.com/WckdBoy/Invincible/")).toEqual({ protocol: "https", host: "github.com", owner: "WckdBoy", name: "Invincible" });
    expect(parseRemote("ssh://git@sovware.io:2222/wckdboy/invincible.git")).toEqual({ protocol: "ssh", host: "sovware.io", owner: "wckdboy", name: "invincible" });
    expect(parseRemote("git@github.com:wckdboy/invincible.git")).toEqual({ protocol: "ssh", host: "github.com", owner: "wckdboy", name: "invincible" });
    expect(parseRemote("git://example.org/owner/name")).toEqual({ protocol: "git", host: "example.org", owner: "owner", name: "name" });
    // A group within a group (GitLab's): the owner is the path to it.
    expect(parseRemote("https://gitlab.com/group/sub/project.git")).toEqual({ protocol: "https", host: "gitlab.com", owner: "group/sub", name: "project" });
  });

  test("a repository at its host's root (as cgit or git's own http-backend serve one, and an older app could name): its name, no owner", () => {
    // (The address an older app gave a project, kept: main's setProject took any https:// address as its repository.)
    expect(parseRemote("https://example.test/slow.git")).toEqual({ protocol: "https", host: "example.test", owner: "", name: "slow" });
    expect(parseRemote("git@example.test:slow.git")).toEqual({ protocol: "ssh", host: "example.test", owner: "", name: "slow" });
    // (A one-letter prefix with no user is a Windows drive, never a host: T3 Code's rule.)
    expect(parseRemote("C:slow.git")).toBeNull();
    expect(parseRemote("c:team/slow.git")).toBeNull();
    expect(canonicalKeyOf("https://Example.test/Slow.git")).toBe("example.test/slow");
    expect(Remote.safeParse(remote("origin", "https://example.test/slow.git")).success).toBe(true);
    // Its name alone is shown; no page is known for it, even on a forge (a forge's root path is a person's page, not a repository's).
    expect(repositoryIdentity([remote("origin", "https://github.com/slow.git")], null, [])).toMatchObject({ canonicalKey: "github.com/slow", owner: "", name: "slow", displayName: "slow", webUrl: null });
  });

  test("one repository, one key: lowercased, without .git, the port, the user or a trailing slash, its escapes read", () => {
    const forms = [
      "https://sovware.io/wckdboy/invincible.git",
      "https://SOVWARE.io/WckdBoy/Invincible",
      "ssh://git@sovware.io:2222/wckdboy/invincible.git",
      "git@sovware.io:wckdboy/invincible.git",
      "https://sovware.io/wckdboy/%69nvincible/",
    ];
    for (const url of forms) expect([url, canonicalKeyOf(url)]).toEqual([url, "sovware.io/wckdboy/invincible"]);
  });

  test("no plain http, no file or local path, no password or token in it, no climbing path, no path at all, nothing blank", () => {
    for (const url of [
      "http://sovware.io/wckdboy/invincible.git",
      "file:///srv/git/invincible.git",
      "/srv/git/invincible.git",
      "../invincible",
      "https://wckdboy:FAKE-password-0000@sovware.io/wckdboy/invincible.git",
      "https://x-access-token:FAKE-token-0000@github.com/wckdboy/invincible.git",
      "https://sovware.io",
      "https://sovware.io/",
      "https://sovware.io/.git",
      "git@sovware.io:.git",
      "https://sovware.io/wckdboy/../invincible",
      "https://sovware.io/wckdboy/invincible?ref=main",
      "git@sovware.io:/srv/invincible.git",
      // (scp's form with a password: never read as a host "wckdboy" with the token in its owner.)
      "wckdboy:FAKE-password-0000@sovware.io:wckdboy/invincible.git",
      "git@sovware.io:wckdboy/FAKE-password-0000@x/invincible.git",
      " https://sovware.io/wckdboy/invincible",
      "",
    ]) expect([url, parseRemote(url)]).toEqual([url, null]);
    expect(Remote.safeParse(remote("origin", "https://wckdboy:FAKE-password-0000@sovware.io/wckdboy/invincible.git")).success).toBe(false);
    expect(Remote.safeParse(remote("origin", "https://sovware.io/wckdboy/invincible.git")).success).toBe(true);
  });

  test("a remote's name is one git takes", () => {
    for (const name of ["origin", "upstream", "github", "mirror.2", "my_fork-1"]) expect([name, RemoteName.safeParse(name).success]).toEqual([name, true]);
    for (const name of ["", "-x", ".hidden", "with space", "a/b", "x".repeat(65)]) expect([name, RemoteName.safeParse(name).success]).toEqual([name, false]);
  });
});

describe("an address no remote can be: refused, said why, never said back (the lead's ruling of 29 November 2026)", () => {
  const TOKEN = "FAKE-test-token-0000";

  test("why, in your words: a password or token in it, plain http, a local path, a query, a climbing path, no repository", () => {
    const cases: [string, RegExp][] = [
      [`https://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`, /password or token/],
      [`https://${TOKEN}@github.com/wckdboy/invincible.git`, /password or token/],
      [`ssh://git:${TOKEN}@sovware.io/wckdboy/invincible.git`, /password or token/],
      [`wckdboy:${TOKEN}@sovware.io:wckdboy/invincible.git`, /password or token/],
      ["http://sovware.io/wckdboy/invincible.git", /plain http/],
      ["file:///srv/git/invincible.git", /not a local path/],
      ["/srv/git/invincible.git", /not a local path/],
      ["https://sovware.io/wckdboy/invincible?ref=main", /query or a fragment/],
      ["https://sovware.io/wckdboy/../invincible", /climbs/],
      ["https://sovware.io/", /no repository/],
    ];
    for (const [url, why] of cases) {
      const said = whyNotARemote(url);
      expect([url, said]).toEqual([url, expect.stringMatching(why)]);
      // (Never said back: nothing of what was given is in the reason.)
      expect(said!).not.toContain(TOKEN);
      expect(said!).not.toContain("sovware.io");
    }
    for (const url of ["https://sovware.io/wckdboy/invincible.git", "git@github.com:wckdboy/invincible.git", "https://example.test/slow.git"]) expect([url, whyNotARemote(url)]).toEqual([url, null]);
    // A remote holds to it too: refused with the reason, and nothing of the address in it.
    const read = Remote.safeParse(remote("origin", `https://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`));
    expect(read.error?.issues.map((issue) => issue.message)).toEqual([expect.stringMatching(/password or token/)]);
    expect(JSON.stringify(read.error?.issues)).not.toContain(TOKEN);
  });

  test("shown with its user and password taken out, and anything shaped like a secret; ssh's own login kept", () => {
    expect(credentialsIn(`https://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`)).toBe(true);
    expect(credentialsIn(`https://${TOKEN}@github.com/wckdboy/invincible.git`)).toBe(true);
    expect(credentialsIn(`wckdboy:${TOKEN}@sovware.io:wckdboy/invincible.git`)).toBe(true);
    expect(credentialsIn("ssh://git@sovware.io/wckdboy/invincible.git")).toBe(false);
    expect(credentialsIn("git@github.com:wckdboy/invincible.git")).toBe(false);
    expect(credentialsIn("https://sovware.io/wckdboy/invincible?ref=main")).toBe(false);
    expect(shownAddress(`https://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`)).toBe("https://…@sovware.io/wckdboy/invincible.git");
    expect(shownAddress(`https://${TOKEN}@github.com/wckdboy/invincible.git`)).toBe("https://…@github.com/wckdboy/invincible.git");
    expect(shownAddress(`ssh://git:${TOKEN}@sovware.io/wckdboy/invincible.git`)).toBe("ssh://…@sovware.io/wckdboy/invincible.git");
    expect(shownAddress(`wckdboy:${TOKEN}@sovware.io:wckdboy/invincible.git`)).toBe("…@sovware.io:wckdboy/invincible.git");
    expect(shownAddress("ssh://git@sovware.io/wckdboy/invincible.git")).toBe("ssh://git@sovware.io/wckdboy/invincible.git");
    expect(shownAddress("https://sovware.io/wckdboy/invincible?ref=main")).toBe("https://sovware.io/wckdboy/invincible?ref=main");
  });

  test("read as WHATWG reads an address: a password with an @ in it, a leading space, https:/ with one slash (F5)", () => {
    // (The security review of 29 November 2026, F5: each slipped past, shown with its password and unseen by the doctor.)
    const forms = [`https://wckdboy:pa@ss${TOKEN}@sovware.io/wckdboy/invincible.git`, ` https://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`, `\thttps://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`, `https:/wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`, `HTTPS://wckdboy:${TOKEN}@sovware.io/wckdboy/invincible.git`];
    for (const form of forms) {
      expect([form, credentialsIn(form)]).toEqual([form, true]);
      expect(shownAddress(form)).toBe("https://…@sovware.io/wckdboy/invincible.git");
    }
    // (One no URL reader reads: any @ before its first / is a user's.)
    expect(credentialsIn(`https://wckdboy:${TOKEN}@sovware.io:bad port/x`)).toBe(true);
    expect(shownAddress(`https://wckdboy:${TOKEN}@sovware.io:bad port/x`)).not.toContain(TOKEN);
    // (ssh's login is still no secret, nor an address without one.)
    expect(credentialsIn(" ssh://git@sovware.io/wckdboy/invincible.git")).toBe(false);
    expect(credentialsIn("https:/sovware.io/wckdboy/invincible.git")).toBe(false);
  });
});

describe("a remote whose user, host or path segment begins with - (the security review of 29 November 2026, F7)", () => {
  test("is none: git takes such a word for one of its options, so it is never given one", () => {
    // (git 2.55 blocks the first two itself, "strange hostname blocked"; `git remote add origin -u@…` reads -u as a
    // switch, so a clone that went well would end failing to set its remotes. Refused here, before anything runs.)
    for (const url of ["ssh://-oProxyCommand=x@github.com/o/r", "-oProxyCommand=x@github.com:o/r", "-u@github.com:o/r", "https://github.com/-o/r", "https://github.com/o/-r.git", "git@github.com:-o/r.git", "ssh://git@github.com/o/--upload-pack=x"]) {
      expect([url, parseRemote(url)]).toEqual([url, null]);
      expect(whyNotARemote(url)).not.toBeNull();
    }
    // (A - inside a word is a word's: kept.)
    expect(parseRemote("ssh://git-user@github.com/my-org/my-repo.git")).toMatchObject({ host: "github.com", owner: "my-org", name: "my-repo" });
  });
});

describe("the forge a host is", () => {
  test("by its name alone, T3 Code's rules: GitHub's, GitLab's, Forgejo's (Codeberg, or a forgejo or gitea label), else plain git", () => {
    expect(providerByHost("github.com")).toBe("github");
    expect(providerByHost("acme.ghe.com")).toBe("github");
    expect(providerByHost("github.acme.example")).toBe("github");
    expect(providerByHost("gitlab.com")).toBe("gitlab");
    expect(providerByHost("gitlab.acme.example")).toBe("gitlab");
    expect(providerByHost("codeberg.org")).toBe("forgejo");
    expect(providerByHost("forgejo.acme.example")).toBe("forgejo");
    expect(providerByHost("git.gitea.acme.example")).toBe("forgejo");
    // sovware.io says nothing by its name: an account of yours there says what it is (below).
    expect(providerByHost("sovware.io")).toBe("git");
    expect(providerByHost("notgithub.com")).toBe("git");
  });

  test("an account kind is a word this release knows, or none (a later release's, kept and used for nothing)", () => {
    expect(readForgeKind("github")).toBe("github");
    expect(readForgeKind("forgejo")).toBe("forgejo");
    expect(readForgeKind("gitlab")).toBeNull();
    expect(readForgeKind("")).toBeNull();
  });

  test("a forge's address is https, held as it is reached: no credentials, query or fragment, no trailing slash, a path kept", () => {
    expect(forgeUrl("https://sovware.io/")).toBe("https://sovware.io");
    expect(forgeUrl("https://Example.com/git/")).toBe("https://example.com/git");
    for (const url of ["http://sovware.io", "https://me:FAKE-0000@sovware.io", "https://sovware.io/?a=1", "https://sovware.io/#x", "sovware.io", "ftp://sovware.io"]) expect([url, forgeUrl(url)]).toEqual([url, null]);
  });

  test("logins and account ids as the forges and the node make them", () => {
    for (const login of ["wckdboy", "W-ck_d.boy", "a"]) expect([login, ForgeLogin.safeParse(login).success]).toEqual([login, true]);
    for (const login of ["", "-me", "has space", "x".repeat(101)]) expect([login, ForgeLogin.safeParse(login).success]).toEqual([login, false]);
    expect(AccountId.safeParse(`ac_${"A".repeat(22)}`).success).toBe(true);
    expect(AccountId.safeParse("ac_short").success).toBe(false);
  });
});

describe("the remote that stands for a project, and its identity", () => {
  const ours = [remote("origin", "https://sovware.io/wckdboy/invincible.git"), remote("github", "https://github.com/wckdboy/invincible.git")];

  test("your mark first, then upstream, then origin, then the first by name (code units, never a locale's order)", () => {
    const three = [remote("zeta", "https://a.example/o/z"), remote("origin", "https://a.example/o/o"), remote("upstream", "https://a.example/o/u")];
    expect(canonicalRemote(three)?.name).toBe("upstream");
    expect(canonicalRemote(three, "zeta")?.name).toBe("zeta");
    expect(canonicalRemote(three.filter((r) => r.name !== "upstream"))?.name).toBe("origin");
    expect(canonicalRemote([remote("b", "https://a.example/o/b"), remote("B", "https://a.example/o/c"), remote("a", "https://a.example/o/a")])?.name).toBe("B");
    // A mark that names no remote is passed over; none at all, no remote.
    expect(canonicalRemote(three, "gone")?.name).toBe("upstream");
    expect(canonicalRemote([])).toBeNull();
  });

  test("ours: Forgejo on sovware.io because your account there says so, its GitHub mirror beside it", () => {
    expect(repositoryIdentity(ours, null, [SOVWARE])).toEqual({
      canonicalKey: "sovware.io/wckdboy/invincible",
      provider: "forgejo",
      host: "sovware.io",
      owner: "wckdboy",
      name: "invincible",
      displayName: "wckdboy/invincible",
      webUrl: "https://sovware.io/wckdboy/invincible",
      remote: "origin",
      others: [{ remote: "github", canonicalKey: "github.com/wckdboy/invincible" }],
    });
    // With no account there, sovware.io is plain git: no web page known for it.
    expect(repositoryIdentity(ours, null, [])).toMatchObject({ provider: "git", webUrl: null, canonicalKey: "sovware.io/wckdboy/invincible" });
    // Your mark makes the mirror the one that stands for it.
    expect(repositoryIdentity(ours, "github", [SOVWARE])).toMatchObject({ provider: "github", remote: "github", webUrl: "https://github.com/wckdboy/invincible", others: [{ remote: "origin", canonicalKey: "sovware.io/wckdboy/invincible" }] });
  });

  test("a forge served under a path is linked there; an ssh remote is linked on the forge's own page; none, no identity", () => {
    const underPath = { kind: "forgejo" as const, url: "https://example.com/git", host: "example.com" };
    expect(repositoryIdentity([remote("origin", "git@example.com:team/app.git")], null, [underPath])?.webUrl).toBe("https://example.com/git/team/app");
    expect(repositoryIdentity([remote("origin", "git@github.com:wckdboy/invincible.git")], null, [])?.webUrl).toBe("https://github.com/wckdboy/invincible");
    expect(repositoryIdentity([], null, [SOVWARE])).toBeNull();
  });
});

describe("an environment: where a checkout lives and work runs", () => {
  test("a node of the fleet by its id, or a VM on one", () => {
    const node = `n_${"u".repeat(43)}`;
    expect(EnvironmentId.safeParse(node).success).toBe(true);
    expect(EnvironmentId.safeParse(`vm:${node}:0123456789`).success).toBe(true);
    for (const id of [`c_${"u".repeat(43)}`, `vm:${node}`, `vm:${node}:XYZ`, "ultra", ""]) expect([id, EnvironmentId.safeParse(id).success]).toEqual([id, false]);
  });
});
