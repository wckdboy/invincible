import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { McpServerHost } from "@invincible/sandbox";
import { McpPackages, type McpPackagesOptions } from "../src/mcp-packages.ts";

/* What a crash left of packages' servers is cleared before this node starts any: never one it has just started. */

test("nothing of a package's is started until what a crash left is cleared", async () => {
  let cleared: () => void = () => {};
  const asked: string[] = [];
  const host = { unavailable: async () => (asked.push("started"), "not here") } as unknown as McpServerHost;
  const packages = new McpPackages({
    host,
    ready: new Promise<void>((resolve) => (cleared = resolve)),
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
  expect(asked).toEqual([]);
  cleared();
  expect(await review).toBe("not here");
  expect(asked).toEqual(["started"]);
});
