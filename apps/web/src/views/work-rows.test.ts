import { expect, test } from "bun:test";
import type { ProjectView } from "@invincible/core";
import type { Ctx } from "../context.ts";
import { askProjects, projectNames, projectsAnswered, refreshProjects } from "./work-rows.ts";

/*
 * Your projects as the desk's sidebar lists them, kept in step with the node (the projects page's polish, 29 November
 * 2026): read again when the ledger moves (a project made, changed, pinned, archived or removed, on any device), one read
 * at a time, and drawn again only when what it says changed.
 */

const project = (id: string, pinnedAt: number | null = null) => ({ id, name: id, pinnedAt }) as unknown as ProjectView;

/** A node that answers each read with the next list, once let go (each read after that at once). */
function node(lists: ProjectView[][]) {
  const asked: number[] = [];
  let open = false;
  let letGo = () => {};
  const gate = new Promise<void>((done) => (letGo = done));
  const ctx = {
    can: () => true,
    api: {
      get: async <T,>(path: string): Promise<T> => {
        expect(path).toBe("/api/projects");
        asked.push(asked.length);
        const projects = lists[Math.min(asked.length - 1, lists.length - 1)]!;
        if (!open) await gate;
        return { projects } as T;
      },
    },
  } as unknown as Ctx;
  return { ctx, asked, release: () => ((open = true), letGo()) };
}

test("read again as the ledger moves: a project made elsewhere is listed; the same list draws nothing again", async () => {
  const told: ProjectView[][] = [];
  const stop = projectNames.subscribe(() => told.push(projectNames.value));
  try {
    const first = node([[project("site"), project("wiki")]]);
    first.release();
    await refreshProjects(first.ctx);
    expect(projectNames.value.map((p) => p.id)).toEqual(["site", "wiki"]);
    const same = node([[project("site"), project("wiki")]]);
    same.release();
    await refreshProjects(same.ctx);
    expect(told).toHaveLength(1);
  } finally {
    stop();
  }
});

test("one read at a time: a move while it reads is read once more after it, never two at once", async () => {
  const { ctx, asked, release } = node([[project("a")], [project("a"), project("b", 5)]]);
  const reading = refreshProjects(ctx);
  // (Two more moves while it reads: one more read, after it.)
  void refreshProjects(ctx);
  void refreshProjects(ctx);
  expect(asked).toHaveLength(1);
  release();
  await reading;
  expect(asked).toHaveLength(2);
  expect(projectNames.value.map((p) => p.id)).toEqual(["a", "b"]);
});

// (Your projects are asked for once a session: this is that once, after the tests above, which read them again alone.)
test("asked once a session: said answered once the node has answered, not before, so the desk draws its rows with them (a hold on /api/projects moved the laptop's desk 90)", async () => {
  const held = node([[project("site"), project("wiki")]]);
  askProjects(held.ctx);
  await Bun.sleep(5);
  expect(projectsAnswered.value).toBe(false);
  held.release();
  await Bun.sleep(5);
  expect(projectNames.value.map((p) => p.id)).toEqual(["site", "wiki"]);
  expect(projectsAnswered.value).toBe(true);
});
