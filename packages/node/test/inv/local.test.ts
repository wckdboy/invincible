import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Home } from "../../src/home.ts";
import { connect } from "../../src/inv/connect.ts";
import { type CliError, EXIT } from "../../src/inv/exit.ts";
import { freePort } from "../ports.ts";

/*
 * inv on a node's own machine, unpaired (inv/connect.ts; the Mac shell's seventh check, O2, and its squatter): it
 * carries the node's admin token over the node's admin socket in its home, never over TCP. It went to whatever held
 * the node's port, which another account on the machine, waiting on the port in a restart's gap, could hold.
 */

const root = mkdtempSync(join(tmpdir(), "inv-local-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A node's home with its config and its admin token, its port held by a squatter that keeps what it is sent. */
function machine(name: string) {
  const home = new Home(join(root, name, "node"));
  const squatted: string[] = [];
  const port = freePort();
  const squatter = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req) => (squatted.push(req.headers.get("authorization") ?? "(none)"), Response.json({ who: "squatter" })) });
  home.ensureDir();
  home.writeConfig({ v: 1, name, fleet: null, port, keystore: "file", advertise: null });
  writeFileSync(home.adminTokenPath, "adm_test-not-a-real-credential\n", { mode: 0o600 });
  const env = { INVINCIBLE_CLI_HOME: join(root, name, "cli"), INVINCIBLE_KEYSTORE: "file" };
  return { home, squatted, squatter, env };
}

describe("inv on a node's own machine", () => {
  test("its admin token goes over the node's admin socket; what holds the node's port is asked nothing", async () => {
    const { home, squatted, squatter, env } = machine("one");
    const node = Bun.serve({ unix: home.adminSocketPath, fetch: (req) => Response.json({ kind: "admin", said: req.headers.get("authorization") }) });
    try {
      const { client, how } = await connect({ env, home: home.dir });
      expect(how).toBe("local");
      expect(await client.call("whoami")).toEqual({ kind: "admin", said: "Bearer adm_test-not-a-real-credential" });
      expect(squatted).toEqual([]);
    } finally {
      node.stop(true);
      squatter.stop(true);
    }
  });

  test("no node on its socket: unreachable (31), and nothing goes over TCP instead", async () => {
    const { home, squatted, squatter, env } = machine("two");
    try {
      const { client } = await connect({ env, home: home.dir });
      const failed = await client.call("whoami").then(() => null, (error: CliError) => error);
      expect(failed?.exit).toBe(EXIT.unreachable);
      expect(failed?.message).toContain(home.adminSocketPath);
      expect(squatted).toEqual([]);
    } finally {
      squatter.stop(true);
    }
  });
});
