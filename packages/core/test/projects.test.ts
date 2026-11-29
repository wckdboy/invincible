import { describe, expect, test } from "bun:test";
import { applyProjectInput, chatWorktreeOf, EMPTY_DEFINITION, EnvironmentId, ProjectCheckoutInput, ProjectInput, projectView, readProjectDefinition } from "../src/index.ts";
import fixtures from "./fixtures/projects.json";

/*
 * A project as T3 Code structures one (the projects page of 28 November 2026, approved): project.set as ever (its name,
 * its instructions, the address older apps read), and beside it project.defined (its remotes, your mark, how its chats
 * work, its model, its icon, pinned, archived) and its checkouts. The view is a pure function of those registers and
 * your accounts, the same on every replica; a project from before reads as one with an origin remote.
 */

const T = 1_795_100_000_000;

describe("the view from the log: a project from before, and one written now", () => {
  test("from before: its repository is its origin remote; a worktree a chat where it has one, the one checkout where not", () => {
    expect(projectView(fixtures.old.registers, fixtures.accounts as never)).toEqual(fixtures.old.view as never);
    expect(projectView(fixtures.oldNoRepo.registers, fixtures.accounts as never)).toEqual(fixtures.oldNoRepo.view as never);
  });

  test("from before, an address no remote can be: shown as given but never a remote; one with a password or token, never shown again", () => {
    // (The log keeps both as they were written: a replay changes nothing. The view is all that reads them.)
    expect(projectView(fixtures.oldQuery.registers, fixtures.accounts as never)).toEqual(fixtures.oldQuery.view as never);
    const credentials = projectView(fixtures.oldCredentials.registers, fixtures.accounts as never);
    expect(credentials).toEqual(fixtures.oldCredentials.view as never);
    expect(JSON.stringify(credentials)).not.toContain("FAKE-test-token-0000");
    // (The security review of 29 November 2026, F5: a password with an @ in it, a leading space or tab, and https:/ with
    // one slash, as an older setProject or event let them in: each read as WHATWG reads it, and never shown again.)
    for (const form of [fixtures.oldCredentialsAt, fixtures.oldCredentialsSpace, fixtures.oldCredentialsSlash]) {
      const view = projectView(form.registers, fixtures.accounts as never);
      expect(view).toEqual(form.view as never);
      expect(JSON.stringify(view)).not.toMatch(/FAKE-test|token-0000/);
    }
  });

  test("written now: its remotes, your mark, its forge (your account there), its model, icon, pin and checkout", () => {
    expect(projectView(fixtures.new.registers, fixtures.accounts as never)).toEqual(fixtures.new.view as never);
    for (const checkout of fixtures.new.view.checkouts) expect(EnvironmentId.safeParse(checkout.environment).success).toBe(true);
  });

  test("the mode you chose stands, whatever it has", () => {
    const local = { ...fixtures.new.registers, defined: { definition: { ...fixtures.new.registers.defined.definition, mode: "local" }, at: T } };
    expect(projectView(local, fixtures.accounts as never)).toMatchObject({ mode: "local", modeChosen: true });
    const worktree = { ...fixtures.oldNoRepo.registers, defined: { definition: { mode: "worktree" }, at: T } };
    expect(projectView(worktree, fixtures.accounts as never)).toMatchObject({ mode: "worktree", modeChosen: true });
  });
});

describe("a chat's own worktree (the lead's answer 7: a worktree a chat, from origin, where a project has a remote)", () => {
  test("its folder and branch are the project's and the chat's alone: every node names them the same, no case two chats share", () => {
    const chat = "cv_AbCdEfGhIjKlMnOpQrStUv";
    expect(chatWorktreeOf("invincible", chat)).toEqual({ path: "/work/worktrees/invincible/abcdefghijkl", branch: "invincible/abcdefghijkl" });
    // (Lowercased, so a disk that ignores case can't put two chats in one folder; its dashes and underscores left out.)
    expect(chatWorktreeOf("invincible", "cv_a-b_CdEfGhIjKlMnOpQrSt")).toEqual({ path: "/work/worktrees/invincible/abcdefghijkl", branch: "invincible/abcdefghijkl" });
    expect(ProjectCheckoutInput.safeParse({ id: "invincible", chat }).success).toBe(true);
    expect(ProjectCheckoutInput.safeParse({ id: "invincible", chat: "not-a-chat" }).success).toBe(false);
  });
});

describe("a definition read leniently: what this release doesn't know, or can't read, is passed over, never the rest", () => {
  test("a later release's field is passed over; each field it can't read is as if unset", () => {
    const read = readProjectDefinition({
      remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }, { name: "bad name", url: "https://sovware.io/a/b" }, { name: "leak", url: "https://me:FAKE-0000@sovware.io/a/b" }],
      canonical: "origin",
      mode: "sometimes",
      model: "",
      icon: { kind: "letters", value: "TOO-LONG", color: "blue" },
      pinnedAt: "yesterday",
      archivedAt: T,
      scripts: [{ id: "test", command: "bun test" }],
    });
    expect(read).toEqual({ ...EMPTY_DEFINITION, remotes: [{ name: "origin", url: "https://sovware.io/wckdboy/invincible.git" }], canonical: "origin", archivedAt: T });
  });

  test("anything not a definition is the empty one", () => {
    for (const raw of [null, 1, "x", [], undefined]) expect(readProjectDefinition(raw)).toEqual(EMPTY_DEFINITION);
  });

  test("a mark that names none of its remotes is no mark", () => {
    expect(readProjectDefinition({ remotes: [{ name: "origin", url: "https://a.example/o/n" }], canonical: "github" }).canonical).toBeNull();
  });
});

describe("what you set: a whole new project, or a change to one", () => {
  const origin = "https://sovware.io/wckdboy/invincible.git";
  const mirror = "https://github.com/wckdboy/invincible.git";

  test("new, with only a name: no remotes, no instructions; with an address from an older app: that address is its origin", () => {
    expect(applyProjectInput(null, ProjectInput.parse({ id: "notes", name: "Notes" }), T)).toEqual({ set: { id: "notes", name: "Notes", instructions: "" }, definition: EMPTY_DEFINITION });
    const fromOlder = applyProjectInput(null, ProjectInput.parse({ id: "site", name: "Site", repo: "https://github.com/wckdboy/site" }), T);
    expect(fromOlder.set).toEqual({ id: "site", name: "Site", instructions: "", repo: "https://github.com/wckdboy/site" });
    expect(fromOlder.definition.remotes).toEqual([{ name: "origin", url: "https://github.com/wckdboy/site" }]);
    // An older app's address at its host's root is its origin all the same (main took any https:// address).
    const atRoot = applyProjectInput(null, ProjectInput.parse({ id: "slow", name: "Slow", repo: "https://example.test/slow.git" }), T);
    expect(atRoot.set.repo).toBe("https://example.test/slow.git");
    expect(atRoot.definition.remotes).toEqual([{ name: "origin", url: "https://example.test/slow.git" }]);
  });

  test("an older app's address that no remote can be is refused as it is said, never dropped, and never said back", () => {
    for (const [repo, why] of [
      ["https://me:FAKE-password-0000@sovware.io/wckdboy/invincible.git", /password or token/],
      ["https://sovware.io/wckdboy/invincible?ref=main", /query or a fragment/],
      ["https://sovware.io/", /no repository/],
    ] as const) {
      const read = ProjectInput.safeParse({ id: "x", name: "X", repo });
      expect([repo, read.success]).toEqual([repo, false]);
      expect(read.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([[["repo"], expect.stringMatching(why)]]);
      expect(JSON.stringify(read.error?.issues)).not.toContain("FAKE-password-0000");
    }
  });

  test("an older node's later address that no remote can be: shown as given (its password or token taken out), its remotes as they were", () => {
    const made = applyProjectInput(null, ProjectInput.parse({ id: "invincible", name: "Invincible", remotes: [{ name: "origin", url: origin }] }), T);
    const registers = { set: { ...made.set, repo: "https://me:FAKE-password-0000@sovware.io/a/b" }, setAt: T + 5, defined: { definition: made.definition, at: T }, checkouts: [] };
    const view = projectView(registers, []);
    expect(view).toMatchObject({ remotes: [{ name: "origin", url: origin }], repo: "https://…@sovware.io/a/b", identity: { remote: "origin" } });
    expect(JSON.stringify(view)).not.toContain("FAKE-password-0000");
    // The word it said before the definition was is the definition's: the remote that stands for it.
    expect(projectView({ ...registers, setAt: T - 5 }, [])).toMatchObject({ repo: origin });
  });

  test("its remotes replace them all; the address older apps read is the one that stands for it, where that's https", () => {
    const made = applyProjectInput(null, ProjectInput.parse({ id: "invincible", name: "Invincible", remotes: [{ name: "github", url: mirror }, { name: "origin", url: origin }] }), T);
    expect(made.set.repo).toBe(origin);
    const ssh = applyProjectInput(made, ProjectInput.parse({ id: "invincible", name: "Invincible", remotes: [{ name: "origin", url: "git@sovware.io:wckdboy/invincible.git" }] }), T);
    expect(ssh.definition.remotes).toEqual([{ name: "origin", url: "git@sovware.io:wckdboy/invincible.git" }]);
    expect(ssh.set.repo).toBeUndefined();
  });

  test("an older app's address changes the remote that stands for it, and none takes it away; the rest stay", () => {
    const made = applyProjectInput(null, ProjectInput.parse({ id: "invincible", name: "Invincible", remotes: [{ name: "origin", url: origin }, { name: "github", url: mirror }], canonical: "origin" }), T);
    const moved = applyProjectInput(made, ProjectInput.parse({ id: "invincible", name: "Invincible", repo: "https://sovware.io/wckdboy/invincible-2.git" }), T);
    expect(moved.definition.remotes).toEqual([{ name: "origin", url: "https://sovware.io/wckdboy/invincible-2.git" }, { name: "github", url: mirror }]);
    const cleared = applyProjectInput(made, ProjectInput.parse({ id: "invincible", name: "Invincible", repo: null }), T);
    expect(cleared.definition.remotes).toEqual([{ name: "github", url: mirror }]);
    // (Its mark named the one taken away: no mark now.)
    expect(cleared.definition.canonical).toBeNull();
  });

  test("what you leave out stays as it was; pinning and archiving keep when they first happened; null clears", () => {
    const made = applyProjectInput(null, ProjectInput.parse({ id: "invincible", name: "Invincible", instructions: "Small steps.", remotes: [{ name: "origin", url: origin }], model: "opencode-go/glm-5.3", pinned: true }), T);
    expect(made.definition).toMatchObject({ model: "opencode-go/glm-5.3", pinnedAt: T });
    const later = applyProjectInput(made, ProjectInput.parse({ id: "invincible", name: "Invincible 2", pinned: true, archived: true, mode: "local" }), T + 5);
    expect(later.set).toEqual({ id: "invincible", name: "Invincible 2", instructions: "Small steps.", repo: origin });
    expect(later.definition).toMatchObject({ remotes: [{ name: "origin", url: origin }], model: "opencode-go/glm-5.3", pinnedAt: T, archivedAt: T + 5, mode: "local" });
    const undone = applyProjectInput(later, ProjectInput.parse({ id: "invincible", name: "Invincible 2", pinned: false, archived: false, mode: null, model: null }), T + 9);
    expect(undone.definition).toMatchObject({ pinnedAt: null, archivedAt: null, mode: null, model: null });
  });

  test("what an input may hold: at most 8 remotes, each name once, a mark that names one of them", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ name: `r${i}`, url: `https://a.example/o/n${i}` }));
    expect(ProjectInput.safeParse({ id: "x", name: "X", remotes: many }).success).toBe(false);
    expect(ProjectInput.safeParse({ id: "x", name: "X", remotes: [{ name: "origin", url: origin }, { name: "origin", url: mirror }] }).success).toBe(false);
    expect(ProjectInput.safeParse({ id: "x", name: "X", remotes: [{ name: "origin", url: origin }], canonical: "github" }).success).toBe(false);
    expect(ProjectInput.safeParse({ id: "x", name: "X", remotes: [{ name: "origin", url: origin }], canonical: "origin" }).success).toBe(true);
    // Both an older app's address and remotes: one way to say it at a time.
    expect(ProjectInput.safeParse({ id: "x", name: "X", repo: origin, remotes: [{ name: "origin", url: origin }] }).success).toBe(false);
  });
});

describe("which remotes clone through your account: those set by one who may use your accounts (the lead's call, 29 November 2026, F9)", () => {
  const origin = "https://sovware.io/wckdboy/invincible.git";
  const elsewhere = "https://sovware.io/wckdboy/private.git";
  const mirror = "https://github.com/wckdboy/invincible.git";
  const both = { id: "invincible", name: "Invincible", remotes: [{ name: "origin", url: origin }, { name: "github", url: mirror }] };

  test("set by one who may (vault:write): each of its remotes recorded as one your account clones; by one who may not, none", () => {
    expect(applyProjectInput(null, ProjectInput.parse(both), T, true).definition.withAccount).toEqual(["origin", "github"]);
    expect(applyProjectInput(null, ProjectInput.parse(both), T, false).definition.withAccount).toEqual([]);
    // (Not said: none, as a device that may not set it.)
    expect(applyProjectInput(null, ProjectInput.parse(both), T).definition.withAccount).toEqual([]);
  });

  test("a remote one who may not points elsewhere is no longer one your account clones; one they leave as it was stays", () => {
    const yours = applyProjectInput(null, ProjectInput.parse(both), T, true);
    expect(applyProjectInput(yours, ProjectInput.parse({ id: "invincible", name: "Renamed" }), T, false).definition.withAccount).toEqual(["origin", "github"]);
    const moved = applyProjectInput(yours, ProjectInput.parse({ ...both, remotes: [{ name: "origin", url: elsewhere }, { name: "github", url: mirror }] }), T, false);
    expect(moved.definition.withAccount).toEqual(["github"]);
    // (An older app's address, from one who may not: the same.)
    expect(applyProjectInput(yours, ProjectInput.parse({ id: "invincible", name: "Invincible", repo: elsewhere }), T, false).definition.withAccount).toEqual(["github"]);
    // Saved again by one who may: yours again.
    expect(applyProjectInput(moved, ProjectInput.parse({ ...both, remotes: [{ name: "origin", url: elsewhere }, { name: "github", url: mirror }] }), T, true).definition.withAccount).toEqual(["origin", "github"]);
  });

  test("its view says when its remote won't clone through your account, one of yours on its forge: a project from before too", () => {
    const theirs = applyProjectInput(null, ProjectInput.parse(both), T, false);
    const registers = { set: theirs.set, setAt: T, defined: { definition: theirs.definition, at: T }, checkouts: [] };
    expect(projectView(registers, fixtures.accounts as never)).toMatchObject({ withAccount: [], cloneWithoutAccount: true });
    // (No account of yours on its forge: it's cloned at its own address all the same, nothing to say.)
    expect(projectView(registers, [])).toMatchObject({ cloneWithoutAccount: false });
    const yours = applyProjectInput(null, ProjectInput.parse(both), T, true);
    expect(projectView({ ...registers, defined: { definition: yours.definition, at: T } }, fixtures.accounts as never)).toMatchObject({ withAccount: ["origin", "github"], cloneWithoutAccount: false });
    // (One from before this was recorded: who set it isn't known, so the same as one who may not, until you save it.)
    expect(projectView(fixtures.old.registers, fixtures.accounts as never)).toMatchObject({ withAccount: [] });
  });

  test("an older node's later word (main's setProject: project.set alone) that moves its address: that remote is no longer one your account clones (the re-check's R1)", () => {
    const yours = applyProjectInput(null, ProjectInput.parse(both), T, true);
    const defined = { definition: yours.definition, at: T };
    const moved = projectView({ set: { id: "invincible", name: "Invincible", instructions: "", repo: elsewhere }, setAt: T + 5, defined, checkouts: [] }, fixtures.accounts as never);
    expect(moved.remotes).toEqual([{ name: "origin", url: elsewhere }, { name: "github", url: mirror }]);
    expect(moved.withAccount).toEqual(["github"]);
    expect(moved.cloneWithoutAccount).toBe(true);
    // (Its name alone changed there, the address it says the standing one's: your marks stay.)
    expect(projectView({ set: { ...yours.set, name: "Renamed" }, setAt: T + 5, defined, checkouts: [] }, fixtures.accounts as never).withAccount).toEqual(["origin", "github"]);
    // (Its address taken away there: the other remote you marked stands, still yours.)
    const gone = projectView({ set: { id: "invincible", name: "Invincible", instructions: "" }, setAt: T + 5, defined, checkouts: [] }, fixtures.accounts as never);
    expect(gone.remotes).toEqual([{ name: "github", url: mirror }]);
    expect(gone.withAccount).toEqual(["github"]);
    // (Your definition the later word: as you set it.)
    expect(projectView({ set: { id: "invincible", name: "Invincible", instructions: "", repo: elsewhere }, setAt: T, defined: { ...defined, at: T + 9 }, checkouts: [] }, fixtures.accounts as never).withAccount).toEqual(["origin", "github"]);
  });

  test("read leniently: a name that isn't one of its remotes, or isn't a name, is passed over", () => {
    const read = readProjectDefinition({ remotes: [{ name: "origin", url: origin }], withAccount: ["origin", "nowhere", 7, null] });
    expect(read.withAccount).toEqual(["origin"]);
    expect(readProjectDefinition({ remotes: [{ name: "origin", url: origin }], withAccount: "origin" }).withAccount).toEqual([]);
  });
});
