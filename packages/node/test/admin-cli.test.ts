import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Home } from "../src/home.ts";
import { freePort } from "./ports.ts";

/*
 * The invincible CLI on a node's own machine (cli.ts Admin; the Mac shell's seventh check, O2, and its squatter): its admin
 * requests carry the node's admin credential over the node's admin socket in its home, never over TCP. They went to
 * whatever held the node's port, which another account on the machine, waiting on the port in a restart's gap, could hold.
 */

const root = mkdtempSync(join(tmpdir(), "admin-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the invincible CLI", () => {
  test("its admin requests go over the node's admin socket; what holds the node's port is asked nothing (the seventh check, O2)", async () => {
    const cli = new Home(mkdtempSync(join(root, "cli-")));
    const squatted: string[] = [];
    const port = freePort();
    const squatter = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req) => (squatted.push(req.headers.get("authorization") ?? "(none)"), Response.json({ who: "squatter" })) });
    cli.writeConfig({ v: 1, name: "cli", fleet: null, port, keystore: "file", advertise: null });
    writeFileSync(cli.adminTokenPath, "adm_test-not-a-real-credential\n", { mode: 0o600 });
    const asked: string[] = [];
    const node = Bun.serve({ unix: cli.adminSocketPath, fetch: (req) => (asked.push(`${new URL(req.url).pathname} ${req.headers.get("authorization")}`), Response.json({ pairings: [] })) });
    try {
      const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "pairings", "--home", cli.dir], { env: { ...process.env, INVINCIBLE_KEYSTORE: "file" }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect([code, err]).toEqual([0, ""]);
      expect(out).toContain("No pending pairings.");
      expect(asked).toEqual(["/api/pairings Bearer adm_test-not-a-real-credential"]);
      expect(squatted).toEqual([]);
    } finally {
      node.stop(true);
      squatter.stop(true);
    }
  }, 30_000);
});
