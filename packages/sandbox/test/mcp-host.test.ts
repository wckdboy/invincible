import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorPackage } from "@invincible/core";
import { InstallRefused, McpServerHost, mcpPackageVolume, type ServerProcess } from "../src/index.ts";

/*
 * A package's servers on a node's Docker (mcp-host.ts), with a stand-in for Docker: what is run in which order, where a
 * secret goes (its docker client's environment, never an argument, and never its install's or its way out's), and that
 * an install that isn't what was reviewed takes nothing with it.
 */

const root = mkdtempSync(join(tmpdir(), "mcph-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const pkg: ConnectorPackage = {
  registry: "npm",
  name: "@modelcontextprotocol/server-everything",
  version: "2.4.0",
  digest: `sha512-${"A".repeat(86)}==`,
  lock: { digest: "x".repeat(43), packages: 91 },
  command: "mcp-server-everything",
  args: ["stdio"],
  env: { API_TOKEN: { secret: "everything.API_TOKEN" } },
  reach: [],
  reviewed: { at: 1, by: "n_owner" },
};
const SECRET = "tok_fake_0000000000000000000000";

/** A stand-in Docker: it answers each command as `answer` says, and keeps what it was asked. */
function standIn(answer: (args: string[]) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })) {
  const asked: string[][] = [];
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  let exit: (code: number) => void = () => {};
  const host = new McpServerHost({
    node: "n1",
    root,
    bin: "/usr/bin/docker",
    runner: async (args) => {
      asked.push(args);
      if (args[0] === "info") return { code: 0, stdout: "linux\n", stderr: "" };
      const said = answer(args);
      return { code: said.code, stdout: said.stdout ?? "", stderr: said.stderr ?? "" };
    },
    spawn: (argv, env): ServerProcess => {
      spawned.push({ argv, env });
      return {
        stdin: { write: () => 0, end: () => {} },
        stdout: new ReadableStream({ start: () => {} }),
        stderr: new ReadableStream({ start: (c) => c.close() }),
        exited: new Promise<number>((resolve) => (exit = resolve)),
        kill: () => exit(137),
      };
    },
    pause: async () => {},
  });
  return { host, asked, spawned, exit: (code: number) => exit(code) };
}

const verb = (args: string[]) => (args[0] === "run" ? `run ${args.includes("/bin/chown") ? "own" : args.includes("--detach") ? "way" : args.includes("--interactive") ? "server" : "install"}` : args.slice(0, 2).join(" "));

describe("an install", () => {
  test("a fresh volume, its way out to its registry, its install with no secret, its way out ended: its lock and command", async () => {
    const { host, asked } = standIn((args) => (args[0] === "run" && args.includes("/bin/bash") ? { code: 0, stdout: `added 91 packages\n{"lock":{"digest":"${"y".repeat(43)}","packages":91},"command":"mcp-server-everything"}\n` } : { code: 0 }));
    const installed = await host.install("everything", pkg);
    expect(installed).toEqual({ lock: { digest: "y".repeat(43), packages: 91 }, command: "mcp-server-everything", volume: mcpPackageVolume("n1", "everything", pkg) });
    expect(asked.map(verb)).toEqual(["volume rm", "volume create", "run own", "run way", "exec invincible-mcp-everything-way-" + asked[4]![1]!.split("-way-")[1], "run install", "rm --force", "rm --force"]);
    // The new volume is given to the server's user by chown alone, with the one capability it needs.
    expect(asked[2]!.join(" ")).toContain("--cap-drop ALL --cap-add CHOWN");
    for (const args of asked) expect(args.join(" ")).not.toContain(SECRET);
  });

  test("one that ran out of its time is removed by its name: killing its docker client leaves its container running", async () => {
    const { host, asked } = standIn((args) => (args[0] === "run" && args.includes("/bin/bash") ? { code: 137 } : { code: 0 }));
    await expect(host.install("everything", pkg)).rejects.toThrow();
    const name = asked.find((a) => a[0] === "run" && a.includes("/bin/bash"))!;
    expect(asked.some((a) => a[0] === "rm" && a.includes(name[name.indexOf("--name") + 1]!))).toBe(true);
  });

  test("a digest mismatch is refused, and its volume goes with it", async () => {
    const { host, asked } = standIn((args) => (args[0] === "run" && args.includes("/bin/bash") ? { code: 3, stderr: "digest mismatch: npm gave …" } : { code: 0 }));
    await expect(host.install("everything", pkg)).rejects.toBeInstanceOf(InstallRefused);
    expect(asked.at(-1)).toEqual(["volume", "rm", mcpPackageVolume("n1", "everything", pkg)]);
  });
});

describe("a server", () => {
  test("its secret is in its docker client's environment alone, by name in its arguments", async () => {
    const { host, spawned, asked } = standIn();
    const server = await host.start("everything", pkg, { API_TOKEN: SECRET });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.env.API_TOKEN).toBe(SECRET);
    expect(spawned[0]!.argv.join(" ")).not.toContain(SECRET);
    expect(spawned[0]!.argv).toContain("API_TOKEN");
    // Nothing is given a way out when it declares no origin (its data volume is there already).
    expect(asked.map(verb)).toEqual(["volume inspect"]);
    await server.stop();
    expect(asked.map(verb)).toEqual(["volume inspect", "rm --force", "rm --force"]);
  });

  test("one that declares origins starts its way out first; ending, however it ends, takes its way out with it", async () => {
    const { host, spawned, asked, exit } = standIn();
    const server = await host.start("everything", { ...pkg, reach: ["https://api.example.test"] }, { API_TOKEN: SECRET });
    expect(asked.map(verb).slice(1, 3)).toEqual(["run way", expect.stringMatching(/^exec /)]);
    expect(spawned[0]!.argv.join(" ")).toMatch(/--network container:invincible-mcp-everything-way-[0-9a-f]{10}/);
    for (const args of asked) expect(args.join(" ")).not.toContain(SECRET);
    exit(1);
    await server.stop(); // (the one end it has, under way since it exited)
    expect(asked.filter((a) => a[0] === "rm").map((a) => a[2]!.replace(/-[0-9a-f]{10}$/, ""))).toEqual(["invincible-mcp-everything-server", "invincible-mcp-everything-server", "invincible-mcp-everything-way"]);
  });

  test("one stopped as it starts leaves nothing: its container is removed again once its docker client has ended", async () => {
    const order: string[] = [];
    let exit: (code: number) => void = () => {};
    const host = new McpServerHost({
      node: "n1",
      root,
      bin: "/usr/bin/docker",
      runner: async (args) => (args[0] === "rm" && order.push("rm"), { code: 0, stdout: args[0] === "info" ? "linux" : "", stderr: "" }),
      spawn: (): ServerProcess => ({ stdin: { write: () => 0, end: () => {} }, stdout: new ReadableStream({}), stderr: new ReadableStream({ start: (c) => c.close() }), exited: new Promise((resolve) => (exit = resolve)), kill: () => (order.push("kill"), setTimeout(() => (order.push("ended"), exit(137)), 5)) }),
    });
    await (await host.start("everything", pkg, {})).stop();
    expect(order).toEqual(["rm", "kill", "ended", "rm"]);
  });

  test("its volumes are its node's own: another node's on the same Docker, by the same connector's name, are never mounted or removed", async () => {
    const said = async (node: string) => {
      const asked: string[][] = [];
      const argvs: string[][] = [];
      const host = new McpServerHost({ node, root, bin: "/usr/bin/docker", pause: async () => {}, runner: async (args) => (asked.push(args), { code: 0, stdout: "", stderr: "" }), spawn: (argv): ServerProcess => (argvs.push(argv), { stdin: { write: () => 0, end: () => {} }, stdout: new ReadableStream({}), stderr: new ReadableStream({ start: (c) => c.close() }), exited: new Promise(() => {}), kill: () => {} }) });
      await host.start("everything", pkg, {});
      await host.removeVolumes("everything", [], true);
      return { mounts: argvs[0]!.filter((a) => a.startsWith("type=volume")).map((m) => m.match(/src=([^,]+)/)![1]!), removed: asked.filter((a) => a[0] === "volume" && a[1] === "rm").map((a) => a[2]!) };
    };
    const [one, two] = [await said("n_one"), await said("n_two")];
    expect(one.mounts.filter((v) => two.mounts.includes(v))).toEqual([]);
    expect(one.removed.filter((v) => two.mounts.includes(v))).toEqual([]);
    expect(one.removed.length).toBeGreaterThan(0);
  });

  test("one that never starts on a node without Linux's Docker says why", async () => {
    const mac = new McpServerHost({ node: "n1", root, bin: "/usr/bin/docker", runner: async (args) => (args[0] === "info" ? { code: 0, stdout: "darwin\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }) });
    expect(await mac.unavailable(pkg)).toContain("Linux");
    const { host } = standIn((args) => (args[0] === "image" ? { code: 1 } : { code: 0 }));
    expect(await host.unavailable(pkg)).toContain("invincible sandbox build");
  });
});
