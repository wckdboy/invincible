import { describe, expect, test } from "bun:test";
import type { TeamTask } from "@invincible/core/team";
import { askerWords, askWords, dispatchWords, gatesLine, givenLine, handedNode, keptChanges, latestLine, proposalAsk, proposedLine, sensitiveLine, steppedLine, taskActions, taskAnswers, taskBadge, taskEnd, taskStanding, taskWord, whoLine } from "./task-card.ts";

const task = (status: TeamTask["status"], more: Partial<TeamTask> = {}): TeamTask => ({ id: "task-abcdefghijkl", room: "dm-ada", assignee: "ada", title: "Fix the importer", goal: "Fix it", dependsOn: [], gates: ["bun test"], status, verified: status === "done", progress: "", output: "", error: null, chainId: "c", createdAt: 1, updatedAt: 2, ...more });
/** A task's output as the runner writes it: the agent's summary, then the review and where it worked. */
const output = (summary: string) => `${summary}\n\nReview: gave-up\nWorkspace: /work/tasks/task-abcdefghijkl`;

describe("a task card's badge", () => {
  test("says where the task stands, toned as status is everywhere", () => {
    const badges = (["queued", "running", "failed", "stopped", "interrupted"] as const).map((status) => taskBadge(task(status)));
    expect(badges).toEqual([
      { text: "Queued", tone: "neutral" },
      { text: "Running", tone: "accent" },
      { text: "Failed", tone: "danger" },
      { text: "Stopped", tone: "neutral" },
      { text: "Interrupted", tone: "warn" },
    ]);
    // Done is green only when it was verified.
    expect(taskBadge(task("done"))).toEqual({ text: "Verified", tone: "ok" });
    expect(taskBadge(task("done", { verified: false }))).toEqual({ text: "Not verified", tone: "warn" });
  });
});

describe("how a task ended, in words", () => {
  test("work in hand has not ended", () => {
    expect(taskEnd(task("queued"))).toBeNull();
    expect(taskEnd(task("running"))).toBeNull();
  });

  test("a verified task says what the agent said of it, and nothing went wrong", () => {
    expect(taskEnd(task("done", { output: output("Parsed ISO dates; 4 new tests pass.") }))).toEqual({ why: null, said: "Parsed ISO dates; 4 new tests pass." });
    expect(taskEnd(task("done"))).toEqual({ why: null, said: null });
  });

  test("a run's own ending is said in words, and the agent's own account follows it", () => {
    const failed = task("failed", { verified: false, error: "gave-up", output: output("The gate needs a database this VM does not have:\nbun test db/ exits 1 before any work.") });
    expect(taskEnd(failed)).toEqual({ why: "It gave up.", said: "The gate needs a database this VM does not have:\nbun test db/ exits 1 before any work." });
    expect(taskEnd(task("failed", { verified: false, error: "unverified" }))!.why).toBe("Not verified: its gates or the independent review did not pass.");
    expect(taskEnd(task("failed", { verified: false, error: "stopped" }))!.why).toBe("It stopped before the work was done.");
  });

  test("anything else the node said is said as it was, and a failure that said nothing says so", () => {
    expect(taskEnd(task("failed", { verified: false, error: "Workspace not ready: no VM host is online" }))!.why).toBe("Workspace not ready: no VM host is online");
    expect(taskEnd(task("interrupted", { verified: false, error: "The node stopped during this work. Review it before resuming." }))).toEqual({ why: "The node stopped during this work. Review it before resuming.", said: null });
    expect(taskEnd(task("stopped", { verified: false, error: "Stopped by you." }))!.why).toBe("Stopped by you.");
    expect(taskEnd(task("failed", { verified: false }))!.why).toBe("It failed without saying why.");
    expect(taskEnd(task("stopped", { verified: false }))!.why).toBe("Stopped.");
  });

  test("what the agent said is its summary, never the runner's lines after it, and a long one is cut", () => {
    expect(taskEnd(task("failed", { verified: false, error: "gave-up", output: "\n\nReview: gave-up\nWorkspace: /work" }))!.said).toBeNull();
    // Output from before the runner wrote a review line is taken whole.
    expect(taskEnd(task("done", { output: "Done, and checked." }))!.said).toBe("Done, and checked.");
    const long = taskEnd(task("done", { output: output("x".repeat(5000)) }))!.said!;
    expect(long.length).toBe(1000);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("what can be done with a task", () => {
  test("work in hand can be stopped; work that ended without being verified can be resumed or given again", () => {
    expect(taskActions(task("queued"))).toEqual(["stop"]);
    expect(taskActions(task("running"))).toEqual(["stop"]);
    for (const status of ["failed", "stopped", "interrupted"] as const) expect([status, taskActions(task(status, { verified: false }))]).toEqual([status, ["resume", "again"]]);
    expect(taskActions(task("done", { verified: false }))).toEqual(["again"]);
    // Verified work is finished: nothing to press.
    expect(taskActions(task("done"))).toEqual([]);
  });
});

describe("who gave a task to the agents, and what it kept", () => {
  test("a task given to the agents says by whom; one given to an agent by name says nothing", () => {
    expect(givenLine(task("queued", { givenBy: "owner" }))).toBe("Given to the agents by you");
    expect(givenLine(task("queued", { givenBy: "primary" }))).toBe("Given to the agents by your agent");
    // Sensitive mode for a task alone says which models every call of its work is held to.
    expect(sensitiveLine(task("queued", { models: ["nearai/Qwen/Qwen3.8-27B-abliterated"] }))).toBe("Sensitive mode: on nearai/Qwen/Qwen3.8-27B-abliterated alone");
    expect(sensitiveLine(task("queued"))).toBeNull();
    expect(givenLine(task("queued"))).toBeNull();
    expect(givenLine(task("queued", { givenBy: "someone-else" }))).toBeNull();
  });

  test("kept changes say how many files, and which artifact holds them", () => {
    const changes = { artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", files: 3, base: "a".repeat(40) };
    expect(keptChanges(task("done", { changes }))).toEqual({ text: "3 files changed", artifact: "art_AAAAAAAAAAAAAAAAAAAAAA" });
    expect(keptChanges(task("done", { changes: { ...changes, files: 1 } }))!.text).toBe("1 file changed");
    expect(keptChanges(task("done"))).toBeNull();
  });
});

describe("a task an agent proposed", () => {
  test("waits for you: approved, it runs; declined, it never does", () => {
    const proposal = task("proposed", { proposedBy: "noa" });
    expect(taskBadge(proposal)).toEqual({ text: "Waiting for you", tone: "accent" });
    expect(taskEnd(proposal)).toBeNull();
    expect(taskActions(proposal)).toEqual(["approve", "decline"]);
    expect(proposedLine(proposal, "Noa")).toBe("Noa proposes this: it starts when you approve it");
    // Approved, it is work like any other, and says who proposed it.
    expect(proposedLine(task("running", { proposedBy: "noa" }), "Noa")).toBe("Proposed by Noa");
    expect(proposedLine(task("running", { proposedBy: "gone" }), null)).toBe("Proposed by gone");
    // Declined, it says so, and it may still be taken up.
    expect(taskEnd(task("stopped", { proposedBy: "noa", error: "Declined by you.", verified: false }))).toEqual({ why: "Declined by you.", said: null });
    expect(proposedLine(task("queued"), null)).toBeNull();
  });
});

describe("how you stepped in on a task (#28)", () => {
  test("is said in words, or not at all", () => {
    expect(steppedLine({})).toBeNull();
    expect(steppedLine({ interventions: {} })).toBeNull();
    expect(steppedLine({ interventions: { approval: 1, message: 2 } })).toBe("You stepped in: an approval and two messages");
    expect(steppedLine({ interventions: { again: 1 } })).toBe("You stepped in: given again");
  });
});

describe("a task where it was given, as the iPhone's TaskCardView says it (I10)", () => {
  const changes = { artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", files: 2, base: "a".repeat(40) };
  const statuses = ["proposed", "queued", "running", "done", "failed", "stopped", "interrupted"] as const;

  test("one answer in full, the rest a tap further; none for work in hand, nor for verified work with nothing to ship", () => {
    expect(taskAnswers(task("proposed"))).toEqual({ prominent: "approve", rest: ["decline"] });
    expect(taskAnswers(task("queued"))).toEqual({ prominent: null, rest: ["stop"] });
    expect(taskAnswers(task("running"))).toEqual({ prominent: null, rest: ["stop"] });
    expect(taskAnswers(task("done", { verified: false }))).toEqual({ prominent: "again", rest: [] });
    expect(taskAnswers(task("done", { verified: true, changes }))).toEqual({ prominent: "ship", rest: ["again"] });
    expect(taskAnswers(task("done", { verified: true, changes, fix: { connector: "github", owner: "example", repo: "app", branch: "fix-1", pr: 7, head: "b".repeat(40) } }))).toEqual({ prominent: null, rest: ["again"] });
    expect(taskAnswers(task("done", { verified: true }))).toEqual({ prominent: null, rest: ["again"] });
    expect(taskAnswers(task("failed", { verified: false }))).toEqual({ prominent: "again", rest: ["resume"] });
    expect(taskAnswers(task("stopped", { verified: false }))).toEqual({ prominent: "resume", rest: ["again"] });
    expect(taskAnswers(task("interrupted", { verified: false }))).toEqual({ prominent: "resume", rest: ["again"] });
    // One its app canceled is taken up again by nobody (A2A's final review, M2).
    const canceled = task("stopped", { verified: false, app: { id: `ag_${"A".repeat(22)}`, name: "Claude", answered: true, canceled: 1 } });
    expect([taskAnswers(canceled), taskActions(canceled)]).toEqual([{ prominent: "again", rest: [] }, ["again"]]);
  });

  test("its answers are the ones it always had, and verified work can be given again besides", () => {
    for (const status of statuses) {
      for (const verified of [true, false]) {
        for (const kept of [changes, undefined]) {
          const t = task(status, { verified, ...(kept ? { changes: kept } : {}) });
          const { prominent, rest } = taskAnswers(t);
          const offered = [...(prominent ? [prominent] : []), ...rest].sort();
          const had = [...new Set([...taskActions(t), ...(status === "done" && verified ? (["again"] as const) : [])])].sort();
          expect([status, verified, Boolean(kept), offered]).toEqual([status, verified, Boolean(kept), had]);
          expect(new Set(offered).size).toBe(offered.length);
        }
      }
    }
  });

  test("how it stands: its word while in hand, its verdict as its proof allows once it ended, never Verified", () => {
    expect(taskStanding(task("proposed"))).toEqual({ word: "Waits for you", tone: "active", strong: true });
    expect(taskStanding(task("running"))).toEqual({ word: "Working", tone: "active", strong: false });
    expect(taskStanding(task("queued"))).toEqual({ word: "Queued", tone: "quiet", strong: false });
    expect(taskStanding(task("interrupted", { verified: false }))).toEqual({ word: "Interrupted", tone: "active", strong: true });
    // Verified, with no record of what its gates showed: reviewed, not "Verified".
    expect(taskStanding(task("done", { verified: true }))).toEqual({ word: "Reviewed", tone: "quiet", strong: true });
    expect(taskStanding(task("done", { verified: false }))).toEqual({ word: "Not verified", tone: "quiet", strong: true });
    expect(taskStanding(task("failed", { verified: false, error: "gave-up" }))).toEqual({ word: "Gave up", tone: "failed", strong: true });
    expect(taskStanding(task("failed", { verified: false }))).toEqual({ word: "Failed", tone: "failed", strong: true });
    expect(taskStanding(task("stopped", { verified: false }))).toEqual({ word: "Stopped", tone: "quiet", strong: true });
    for (const status of statuses) expect(taskStanding(task(status)).word).not.toBe("Verified");
  });

  test("a proposal says what proves it in a line; a running task its latest line, the first of its progress", () => {
    expect(gatesLine(["bun test"])).toBe("Done when bun test passes");
    expect(gatesLine(["bun test", "bun run lint"])).toBe("Done when bun test · bun run lint pass");
    expect(gatesLine([])).toBeNull();
    expect(latestLine(task("running", { progress: "  Running bun test\nthen the lint  " }))).toBe("Running bun test");
    expect(latestLine(task("running", { progress: "" }))).toBe("");
  });
});

describe("a task another node handed over (the fabric)", () => {
  const devices = [{ id: "n_alpha", name: "alpha" }, { id: "n_beta", name: "beta" }];
  const handed = (status: TeamTask["status"], more: Partial<TeamTask> = {}) => task(status, { givenBy: "node:n_beta", ...more });
  const beyond = (status: TeamTask["status"], more: Partial<TeamTask> = {}) => handed(status, { proposedBy: "node:n_beta", ...more });

  test("it says which node, never you: under your grant as given by it, beyond your grant as its proposal", () => {
    const line = (t: TeamTask, of = devices) => whoLine(t, { node: handedNode(t, of), proposer: null });
    expect(line(handed("queued"))).toBe("Handed over by beta");
    expect(line(handed("queued"), [])).toBe("Handed over by another node of yours");
    expect(line(beyond("proposed"))).toBe("beta handed this over beyond your grant: it starts when you approve it");
    expect(line(beyond("running"), [])).toBe("Handed over by another node of yours, beyond your grant");
    // (Once, though it is both who gave it and who proposed it; and your own as they were.)
    expect(whoLine(task("queued", { givenBy: "primary" }), { node: null, proposer: null })).toBe("Given to the agents by your agent");
    expect(whoLine(task("running", { proposedBy: "noa" }), { node: null, proposer: "Noa" })).toBe("Proposed by Noa");
    expect(whoLine(task("queued"), { node: null, proposer: null })).toBeNull();
  });

  // (Android's thread, 30 November 2026: the bubble drew a face made of the node's id, as if an agent that doesn't exist asked.)
  test("a phone's bubble asks it as its node does: no agent's face beside it, and who hands over to whom, never its id", () => {
    expect(proposalAsk(beyond("proposed"), "Ada", "beta")).toEqual({ asker: null, by: "beta hands over to Ada", words: "Fix the importer" });
    expect(proposalAsk(beyond("proposed"), "Ada", null)).toEqual({ asker: null, by: "Another node of yours hands over to Ada", words: "Fix the importer" });
    // An agent's own, another's, your agent's and yours ask as they did, with their faces.
    expect(proposalAsk(task("proposed", { proposedBy: "ada" }), "Ada", null)).toEqual({ asker: "ada", by: null, words: "Shall I start “Fix the importer”?" });
    expect(proposalAsk(task("proposed", { proposedBy: "noa" }), "Ada", null)).toEqual({ asker: "noa", by: null, words: "Shall Ada start “Fix the importer”?" });
    expect(proposalAsk(task("proposed", { proposedBy: "primary" }), "Ada", null)).toEqual({ asker: "primary", by: null, words: "Shall Ada start “Fix the importer”?" });
    // A connected app's: whose it is with what it asks, beside nobody's face, whoever of yours passed it on.
    const app = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude" };
    const its = (proposedBy: string) => proposalAsk(task("proposed", { proposedBy, app }), "Ada", null, (id) => (id === "ada" ? "Ada" : "Noa"));
    expect(its(`app:${app.id}`)).toMatchObject({ asker: null, by: null, words: "Connected app “Claude” asks Ada for a task: “Fix the importer”", app: { app: "“Claude”", mark: "Connected app", echo: app.id } });
    expect(its("noa")).toMatchObject({ asker: null, by: null, words: "Connected app “Claude” asks Ada for a task, passed on by Noa: “Fix the importer”" });
    for (const proposedBy of [undefined, "owner"]) expect(proposalAsk(task("proposed", { proposedBy }), "Ada", null)).toEqual({ asker: "ada", by: null, words: "Shall I start “Fix the importer”?" });
  });

  test("its node is named as your fleet names it, and is nobody where it isn't in it or wasn't handed over", () => {
    expect(handedNode(handed("queued"), devices)).toBe("beta");
    expect(handedNode(handed("queued", { givenBy: "node:n_gone" }), devices)).toBeNull();
    expect(handedNode(handed("queued"), undefined)).toBeNull();
    for (const by of ["owner", "primary", undefined]) expect(handedNode(task("queued", { givenBy: by }), [{ id: "owner", name: "x" }])).toBeNull();
  });

  test("its thread's head says how it came and what you said to it, never that you approved what you declined", () => {
    const said = (t: TeamTask, node: string | null = "beta") => dispatchWords(t, "Ada", { node, proposer: null });
    expect(said(handed("running"))).toBe("beta handed it over under your grant, and Ada took it");
    expect(said(beyond("proposed"))).toBe("beta handed it over beyond your grant: it starts when you approve it");
    expect(said(beyond("running"))).toBe("beta handed it over beyond your grant, and you approved it");
    expect(said(beyond("stopped", { error: "Declined by you." }))).toBe("beta handed it over beyond your grant, and you declined it");
    expect(said(beyond("stopped", { error: "The node that handed it over was revoked." }), null)).toBe("Another node of yours handed it over beyond your grant");
    // (Every other's, as it was.)
    const others: [Partial<TeamTask>, TeamTask["status"], string][] = [
      [{ proposedBy: "noa" }, "proposed", "Noa proposes it: it starts when you approve it"],
      [{ proposedBy: "noa" }, "running", "Noa proposed it, and it was approved"],
      [{ givenBy: "primary" }, "running", "Your agent gave it to the agents, and Ada took it as best suited"],
      [{ givenBy: "owner" }, "running", "You gave it to the agents, and Ada took it as best suited"],
      [{}, "running", "Given to Ada by name"],
    ];
    for (const [more, status, words] of others) expect(dispatchWords(task(status, more), "Ada", { node: null, proposer: more.proposedBy ? "Noa" : null })).toBe(words);
  });

  test("over its answers, and where what waits is listed, it is asked by its node, never as its agent's own", () => {
    expect(askWords(beyond("proposed"), "Ada", { node: "beta", proposer: "x" })).toBe("beta handed this over beyond your grant. Nothing runs until you approve it.");
    expect(askWords(beyond("proposed"), "Ada", { node: null, proposer: null })).toBe("Another node of yours handed this over beyond your grant. Nothing runs until you approve it.");
    expect(askWords(task("proposed", { proposedBy: "noa" }), "Ada", { node: null, proposer: "Noa" })).toBe("Noa proposes this. Nothing runs until you approve it.");
    expect(askWords(task("proposed"), "Ada", { node: null, proposer: null })).toBe("Ada proposes this. Nothing runs until you approve it.");
    expect(askerWords(beyond("proposed"), "Ada", "beta")).toBe("beta hands over to Ada");
    expect(askerWords(task("proposed", { proposedBy: "noa" }), "Ada", null)).toBe("Ada proposes");
  });
});

describe("a task's one grey word, as a chat's compact row says it (phone-gaps)", () => {
  test("where it stands, in one word, whatever its verdict: the rest is a tap away", () => {
    const words = (["running", "proposed", "queued", "done", "failed", "stopped", "interrupted"] as const).map((status) => taskWord(task(status)));
    expect(words).toEqual(["working", "waiting", "waiting", "done", "failed", "stopped", "stopped"]);
    // (Done is done, verified or not: its proof is in its thread.)
    expect(taskWord(task("done", { verified: false }))).toBe("done");
  });
});

test("a connected app's task is said as the app's in each line of its card and its thread, never as another node's or an agent's, and not given twice", () => {
  const app = { id: `ag_${"A".repeat(22)}`, name: "Claude" };
  const by = { node: "beta", proposer: "Noa", nameOf: (id: string) => (id === "ada" ? "Ada" : id === "noa" ? "Noa" : id) };
  // (Its own; one an agent passed on as it worked for it; and, as none is made, one that names a node as well.)
  for (const more of [{ givenBy: `app:${app.id}`, proposedBy: `app:${app.id}` }, { proposedBy: "noa" }, { givenBy: "node:n_beta", proposedBy: "node:n_beta" }, { givenBy: "owner" }]) {
    const asked = { ...task("proposed", { assignee: "ada", ...more }), app } as Parameters<typeof whoLine>[0];
    const line = expect.stringMatching(/^Connected app “Claude” asks Ada for a task/);
    expect([more, whoLine(asked, by), dispatchWords(asked, "Ada", by), askerWords(asked, "Ada", "beta", by.nameOf)]).toEqual([more, line, line, line]);
    expect([more, askWords(asked, "Ada", by)]).toEqual([more, "From an app you connected, not your agent. It reaches Ada only if you approve it."]);
    const queued = { ...asked, status: "queued", app: { ...app, approved: 1 } } as Parameters<typeof whoLine>[0];
    expect([more, whoLine(queued, by), dispatchWords(queued, "Ada", by)]).toEqual([more, "Asked by connected app “Claude”", "Asked by connected app “Claude”, and you approved it"]);
    expect([more, givenLine(asked)]).toEqual([more, null]);
  }
});
