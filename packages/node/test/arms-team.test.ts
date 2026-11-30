import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomId, sha256B64u } from "@invincible/core";
import { ArmTokens } from "../src/arms.ts";

test("legacy external tokens cannot impersonate a newly reserved hivemind agent", () => {
  const db = new Database(":memory:");
  try {
    const arms = new ArmTokens(db);
    const legacy = `arm_${randomId(32)}`;
    db.query("INSERT INTO arm_tokens(label,hash,scopes,created_at) VALUES(?,?,?,?)").run("team.ada", sha256B64u(legacy), JSON.stringify(["sandbox", "mind:read"]), 1);
    expect(arms.verify(legacy)).toBeNull();
    expect(() => arms.mint("team.ada")).toThrow(/reserved/);
    const normal = arms.mint("hermes");
    expect(arms.verify(normal.token)?.label).toBe("hermes");
    expect(arms.revoke("team.ada")).toBe(true);
  } finally { db.close(); }
});

test("a legacy external token named for your agent itself cannot act as it", () => {
  const db = new Database(":memory:");
  try {
    const arms = new ArmTokens(db);
    // Minted before its own name was reserved: it must not become the one identity its own tools' routes accept.
    const legacy = `arm_${randomId(32)}`;
    db.query("INSERT INTO arm_tokens(label,hash,scopes,created_at) VALUES(?,?,?,?)").run("primary", sha256B64u(legacy), JSON.stringify(["mind:read", "mind:write", "chat"]), 1);
    expect(arms.verify(legacy)).toBeNull();
    expect(() => arms.mint("primary")).toThrow(/your agent itself/);
    expect(arms.revoke("primary")).toBe(true);
  } finally { db.close(); }
});

// docs/RELEASE-NOTES.md says so (the re-review's N12).
test("a legacy external token under a connected app's name cannot act as one, and none is minted; a name that only starts alike is fine", () => {
  const db = new Database(":memory:");
  try {
    const arms = new ArmTokens(db);
    const legacy = `arm_${randomId(32)}`;
    const name = `app.ag_${"A".repeat(22)}`;
    for (const label of [name, "app.mine"]) {
      db.query("INSERT INTO arm_tokens(label,hash,scopes,created_at) VALUES(?,?,?,?) ON CONFLICT(hash) DO UPDATE SET label=excluded.label").run(label, sha256B64u(legacy), JSON.stringify(["mind:read", "chat"]), 1);
      expect(arms.verify(legacy)).toBeNull();
      // (An app's own name has capitals, which no label has.)
      expect(() => arms.mint(label)).toThrow(label === name ? "arm labels are lowercase" : `"${label}" is reserved for the apps you connect; choose another name`);
      expect(arms.revoke(label)).toBe(true);
    }
    const apps = arms.mint("apps-of-mine");
    expect(arms.verify(apps.token)?.label).toBe("apps-of-mine");
  } finally { db.close(); }
});
