import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { McpServerHost } from "@invincible/sandbox";
import { McpPackages, type McpPackagesOptions } from "../src/mcp-packages.ts";

/* What a crash left of packages' servers is cleared before this node starts any: never one it has just started. */

test("nothing of a package's is started until what a crash left is cleared", async () => {
  let answers!: () => void;
  const held = new Promise<void>((resolve) => (answers = resolve));
  const asked: string[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const root = mkdtempSync("/tmp/inv-ready-");
  const host = new McpServerHost({
    node: "n_box",
    root,
    bin: "/usr/bin/docker",
    pause: async () => {},
    spawn: () => {
      asked.push("a server");
      throw new Error("none is spawned here");
    },
    runner: async (args) => {
      asked.push(args.slice(0, 2).join(" "));
      if (args[0] === "info") return ok("linux\n");
      if (args[0] === "ps") return await held.then(() => ok("invincible-mcp-notes-server-0123\tnotes\n"));
      if (args[0] === "rm") return ok(`${args.at(-1)}\n`);
      // (Where its install would begin, it ends here.)
      return args[0] === "volume" ? { code: 1, stdout: "", stderr: "no room" } : ok("sha256:x\n");
    },
  });
  try {
    const packages = new McpPackages({
      host,
      ready: host.reap(),
      vault: { info: () => null } as unknown as McpPackagesOptions["vault"],
      store: { lww: () => null } as unknown as McpPackagesOptions["store"],
      identity: {} as McpPackagesOptions["identity"],
      node: "box",
      local: new Database(":memory:"),
      ledger: () => {},
      log: () => {},
      fetch: (async () => new Response(JSON.stringify({ version: "1.0.0", dist: { integrity: `sha512-${"A".repeat(86)}==` } }))) as unknown as typeof fetch,
    });
    const review = packages.prepare({ id: "notes", ref: "npm:notes@1.0.0" }).catch((error: Error) => error.message);
    await Bun.sleep(30);
    // (Whether there is a Docker to run it in is asked; nothing is made, run or spawned.)
    expect([...new Set(asked)].sort()).toEqual(["image inspect", "info --format", "ps -a"]);
    answers();
    expect(await review).toContain("no room");
    expect(asked).toContain("rm --force");
    expect(asked.indexOf("volume create")).toBeGreaterThan(asked.lastIndexOf("rm --force"));
    expect(asked).not.toContain("a server");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
