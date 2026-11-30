import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { ConnectorManifest, type ConnectorPackage, HlcClock, newNodeIdentity, packageOrigin } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { McpServerHost } from "@invincible/sandbox";
import { McpPackages, type McpPackagesOptions } from "../src/mcp-packages.ts";

/*
 * What a package's tidying may hold up: nothing. A Docker that doesn't answer is one it waits for by itself: the node stops
 * at once, and a server starts, with it still waiting; it is tried again ever later, and said once.
 */

const root = mkdtempSync("/tmp/inv-tidy-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const pkg: ConnectorPackage = {
  registry: "npm",
  name: "@example/notes-mcp",
  version: "1.0.0",
  digest: `sha512-${"A".repeat(86)}==`,
  lock: { digest: "x".repeat(43), packages: 12 },
  command: "notes-mcp",
  args: [],
  env: {},
  reach: [],
  install: "install-0000000000000",
  reviewed: { at: 1, by: "n_owner" },
};
const manifest = (id: string) => ConnectorManifest.parse({ id, label: id, origin: packageOrigin(id, pkg), mcp: { path: "/" }, package: pkg, tools: {} });
/** A volume as Docker lists it: an install of a connector that is nobody's. */
const left = (n: number) => `invincible-mcp-left-${n}\tleft${n}\tpackage`;
const never = () => new Promise<never>(() => {});

/** A node's packages over a Docker that does each command as `does` says: undefined answers it at once. */
function world(does: (args: string[]) => Promise<unknown> | { code: number; stdout?: string; stderr?: string } | undefined, o: { ready?: Promise<unknown> } = {}) {
  let now = Date.UTC(2026, 11, 1, 9);
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => now));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  const asked: string[] = [];
  const logged: string[] = [];
  const host = new McpServerHost({
    node: identity.id,
    root,
    bin: "/usr/bin/docker",
    pause: async () => {},
    runner: async (args, _timeout, signal) => {
      asked.push(args.slice(0, 2).join(" "));
      const did = does(args);
      const end = new Promise<"ended">((resolve) => signal?.addEventListener("abort", () => resolve("ended"), { once: true }));
      if (signal?.aborted || (did instanceof Promise && (await Promise.race([did, end])) === "ended")) return { code: 137, stdout: "", stderr: "" };
      const said = did instanceof Promise ? await did : did;
      return { code: 0, stdout: args[0] === "info" ? "linux\n" : "", stderr: "", ...(said && typeof said === "object" ? said : {}) };
    },
    spawn: () => {
      asked.push("a server");
      throw new Error("no server is run here");
    },
  });
  const packages = new McpPackages({
    host,
    vault: { info: () => null } as unknown as McpPackagesOptions["vault"],
    store,
    identity,
    node: "box",
    local: new Database(":memory:"),
    ledger: () => {},
    log: (line) => void logged.push(line),
    now: () => now,
    fetch: (async () => new Response(JSON.stringify({ version: "1.0.0", dist: { integrity: pkg.digest } }))) as unknown as typeof fetch,
    ...o,
  });
  const start = (id = "notes") => {
    const made = manifest(id);
    store.emit(identity, "connector.set", { id, manifest: made as unknown as Record<string, unknown> });
    return packages.transport(made).then(() => "started", (error: Error) => error.message);
  };
  return { packages, host, store, identity, asked, logged, start, pass: (ms: number) => void (now += ms), now: () => now };
}
const within = <T>(work: Promise<T>, ms = 2_000) => Promise.race([work, Bun.sleep(ms).then(() => "still going" as const)]);
async function until(what: string, probe: () => unknown): Promise<void> {
  for (const end = Date.now() + 4_000; Date.now() < end; await Bun.sleep(5)) if (probe()) return;
  throw new Error(`waited 4 s for ${what}`);
}

describe("the node stopping as it is tidied", () => {
  test("N1: it stops at once, whatever Docker is at, and nothing more is asked of it", async () => {
    const lists = (args: string[]) => args[0] === "volume" && args[1] === "ls";
    const removes = (args: string[]) => args[0] === "volume" && args[1] === "rm";
    const steps: Record<string, [does: Parameters<typeof world>[0], at: string, o?: { ready: Promise<unknown> }]> = {
      "what a crash left is looked for": [() => undefined, "", { ready: never() }],
      "what there is is listed": [(args) => (lists(args) ? never() : undefined), "volume ls"],
      "the first of them goes": [(args) => (lists(args) ? { code: 0, stdout: [1, 2, 3].map(left).join("\n") } : removes(args) ? never() : undefined), "volume rm"],
    };
    for (const [step, [does, at, o]] of Object.entries(steps)) {
      const w = world(does, o);
      void w.packages.tidy();
      if (at) await until(step, () => w.asked.includes(at));
      else await Bun.sleep(20);
      const before = w.asked.length;
      expect([step, await within(w.packages.close().then(() => "stopped"))]).toEqual([step, "stopped"]);
      await Bun.sleep(20);
      expect([step, w.asked.length - before, w.logged]).toEqual([step, 0, []]);
    }
  });

  test("N1: it doesn't go on to what else there is, where Docker takes its time and its client isn't ended", async () => {
    let removed = 0;
    const w = world((args) => (args[1] === "ls" ? { code: 0, stdout: [1, 2, 3, 4].map(left).join("\n") } : args[1] === "rm" ? { code: 0 } : undefined));
    // (As a client that heeds nothing: each removal is answered in its own time.)
    w.host.removeVolume = async () => (await Bun.sleep(30), removed++, true);
    void w.packages.tidy();
    await until("the first", () => w.asked.includes("volume ls"));
    await within(w.packages.close());
    await Bun.sleep(150);
    expect(removed).toBeLessThanOrEqual(1);
  });

  test("N1: nor to the next container Docker wouldn't remove", async () => {
    const list = ["one", "two", "three"].map((id) => `invincible-mcp-${id}-server-0123456789`);
    let frozen = false;
    const w = world((args) => {
      if (args[0] === "ps" && args.some((a) => a.startsWith("label="))) return { code: 0, stdout: list.map((name) => `${name}\t${name.split("-")[2]}`).join("\n") };
      if (args[0] === "rm" && frozen) return never();
      if (args[0] === "rm") return { code: 1, stderr: "could not kill container" };
      return args[0] === "ps" ? { code: 0, stdout: list.find((name) => args.some((a) => a.includes(name))) ?? "" } : undefined;
    });
    await w.host.reap();
    expect((await w.host.retry()).sort()).toEqual([...list].sort());
    frozen = true;
    void w.packages.tidy();
    const before = w.asked.filter((a) => a === "rm --force").length;
    await until("the first", () => w.asked.filter((a) => a === "rm --force").length > before);
    expect(await within(w.packages.close().then(() => "stopped"))).toBe("stopped");
    expect([w.asked.filter((a) => a === "rm --force").length, w.asked.includes("volume ls")]).toEqual([before + 1, false]);
  });
});
