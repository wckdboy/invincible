import { describe, expect, test } from "bun:test";
import { handedAsk, handedBy, handedDispatch, handedFrom, handedLine, handedProposal, handedRow, type HandedTask, handedState } from "../src/handoff-words.ts";

const beta = handedBy("n_beta");
const task = (change: Partial<HandedTask> = {}): HandedTask => ({ givenBy: beta, status: "queued", error: null, ...change });
const beyond = (change: Partial<HandedTask> = {}) => task({ proposedBy: beta, ...change });
const ran = {} as HandedTask["record"];

describe("a task another node handed over", () => {
  test("is told from your own by who gave it", () => {
    expect(beta).toBe("node:n_beta");
    expect(handedFrom(beta)).toBe("n_beta");
    for (const by of ["owner", "primary", "ada", "node", `app:ag_${"A".repeat(22)}`, "", undefined, null]) expect(handedFrom(by)).toBeNull();
    expect(handedState(task({ givenBy: "owner" }))).toBeNull();
    // (A connected app's is never another node's: core's app-ask.ts says it.)
    for (const status of ["proposed", "queued", "stopped"] as const) expect(handedState(task({ givenBy: `app:ag_${"A".repeat(22)}`, proposedBy: `app:ag_${"A".repeat(22)}`, status }))).toBeNull();
    expect(handedState(task({ givenBy: undefined, proposedBy: "ada", status: "proposed" }))).toBeNull();
    for (const said of [handedLine(task({ givenBy: "primary" }), "beta"), handedDispatch(task({ givenBy: undefined }), "Ada", "beta")]) expect(said).toBeNull();
  });

  test("stands under your grant, taken at once, or beyond it: waiting for you, approved, declined, or ended before it was either", () => {
    for (const status of ["queued", "running", "done", "failed", "stopped", "interrupted"] as const) expect([status, handedState(task({ status }))]).toEqual([status, "under"]);
    expect(handedState(beyond({ status: "proposed" }))).toBe("waits");
    for (const status of ["queued", "running", "done", "failed", "interrupted"] as const) expect([status, handedState(beyond({ status }))]).toEqual([status, "approved"]);
    expect(handedState(beyond({ status: "stopped", error: "Declined by you." }))).toBe("declined");
    expect(handedState(beyond({ status: "stopped", error: "Stopped by you.", record: ran }))).toBe("approved");
    // (Its node revoked while it waited, or stopped while it was queued: what became of it says nothing of an approval.)
    expect(handedState(beyond({ status: "stopped", error: "The node that handed it over was revoked." }))).toBe("beyond");
    expect(handedState(beyond({ status: "stopped", error: null }))).toBe("beyond");
  });

  test("is said on its card: which node, and that it waits for you or was beyond your grant", () => {
    expect(handedLine(task(), "beta")).toBe("Handed over by beta");
    expect(handedLine(task(), null)).toBe("Handed over by another node of yours");
    expect(handedLine(beyond({ status: "proposed" }), "beta")).toBe("beta handed this over beyond your grant: it starts when you approve it");
    expect(handedLine(beyond({ status: "proposed" }), null)).toBe("Another node of yours handed this over beyond your grant: it starts when you approve it");
    for (const then of [beyond(), beyond({ status: "stopped", error: "Declined by you." }), beyond({ status: "stopped" })]) expect(handedLine(then, "beta")).toBe("Handed over by beta, beyond your grant");
  });

  test("is said at its thread's head, and never as approved where you declined it or it ended first", () => {
    const said = (t: HandedTask, node: string | null = "beta") => handedDispatch(t, "Ada", node);
    expect(said(task())).toBe("beta handed it over under your grant, and Ada took it");
    expect(said(beyond({ status: "proposed" }))).toBe("beta handed it over beyond your grant: it starts when you approve it");
    expect(said(beyond({ status: "running" }))).toBe("beta handed it over beyond your grant, and you approved it");
    expect(said(beyond({ status: "stopped", error: "Declined by you." }))).toBe("beta handed it over beyond your grant, and you declined it");
    expect(said(beyond({ status: "stopped", error: "The node that handed it over was revoked." }))).toBe("beta handed it over beyond your grant");
    expect(said(task(), null)).toBe("Another node of yours handed it over under your grant, and Ada took it");
  });

  test("that waits for you is asked by the node that handed it over, never as its agent's own proposal nor by its id", () => {
    expect(handedAsk("beta")).toBe("beta handed this over beyond your grant. Nothing runs until you approve it.");
    expect(handedAsk(null)).toBe("Another node of yours handed this over beyond your grant. Nothing runs until you approve it.");
    expect(handedProposal("Ada", "beta")).toBe("beta hands over to Ada");
    expect(handedRow("“Sync the wiki”", "beta")).toBe("beta hands over “Sync the wiki”");
    expect(handedRow("“Sync the wiki”", null)).toBe("Another node of yours hands over “Sync the wiki”");
  });
});
