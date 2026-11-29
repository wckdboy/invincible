import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../src/chats.ts";

/*
 * A chat's own worktree, kept beside the chat on its node (the lead's answer 7, 28 November 2026: a worktree a chat,
 * from origin, where a project has a remote). Chats stay on their node, and so does what each one's worktree is: where
 * (its environment and folder), its branch, and the remote branch it began from. A database from before has none, and
 * a value it can't read is none, never an error.
 */

const WORKTREE = { environment: `vm:n_${"u".repeat(43)}:0123456789`, path: "/work/worktrees/invincible/abcdefghijkl", branch: "invincible/abcdefghijkl", base: "origin/main", at: 1_795_100_000_000 };

describe("a chat's own worktree, on its node", () => {
  test("none at first; kept once made, and in every summary; taken away again with null", () => {
    const chats = new ChatStore(":memory:");
    const kept = chats.create({ title: "Fix the sync", project: "invincible", role: "planner" });
    expect(chats.summary(kept.id)?.worktree).toBeNull();
    chats.setWorktree(kept.id, WORKTREE);
    expect(chats.summary(kept.id)?.worktree).toEqual(WORKTREE);
    expect(chats.list().find((one) => one.id === kept.id)?.worktree).toEqual(WORKTREE);
    chats.setWorktree(kept.id, null);
    expect(chats.summary(kept.id)?.worktree).toBeNull();
  });

  test("a database from before worktrees gains the column; a value it can't read is none", () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-chats-"));
    try {
      const path = join(dir, "chats.db");
      const first = new ChatStore(path);
      const kept = first.create({ title: "Older", project: null, role: "planner" });
      first.close();
      // (As a node before this release left it: no worktree column.)
      const raw = new Database(path);
      raw.exec("ALTER TABLE conversations DROP COLUMN worktree");
      raw.close();
      const again = new ChatStore(path);
      expect(again.summary(kept.id)?.worktree).toBeNull();
      again.close();
      const damaged = new Database(path);
      damaged.query("UPDATE conversations SET worktree = ? WHERE id = ?").run("{not json", kept.id);
      damaged.close();
      const read = new ChatStore(path);
      expect(read.summary(kept.id)?.worktree).toBeNull();
      read.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
