import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorPackage } from "@invincible/core";
import { InstallRefused, McpServerHost, type ServerProcess, type SpawnServer, spawnServer } from "../src/index.ts";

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
  install: "install-0000000000000",
  reviewed: { at: 1, by: "n_owner" },
};
const SECRET = "tok_fake_0000000000000000000000";

/** A stand-in Docker: it answers each command as `answer` says, and keeps what it was asked. */
function standIn(answer: (args: string[]) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 }), node = "n1", spawn?: SpawnServer) {
  const asked: string[][] = [];
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  let exit: (code: number) => void = () => {};
  const host = new McpServerHost({
    node,
    root,
    bin: "/usr/bin/docker",
    runner: async (args) => {
      // (What was left from before is looked for once, before the first of anything: "one server at a time", below.)
      if (!(args[0] === "ps" && args.some((a) => a.startsWith("label=")))) asked.push(args);
      if (args[0] === "info") return { code: 0, stdout: "linux\n", stderr: "" };
      const said = answer(args);
      return { code: said.code, stdout: said.stdout ?? "", stderr: said.stderr ?? "" };
    },
    spawn: (argv, env): ServerProcess => {
      spawned.push({ argv, env });
      if (spawn) return spawn(argv, env);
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
  const said = (code: number, stdout = "", stderr = "") => (args: string[]) => (args[0] === "run" && args.includes("/bin/bash") ? { code, stdout, stderr } : { code: 0 });
  const answer = `added 91 packages\n{"lock":{"digest":"${"y".repeat(43)}","packages":91},"command":"mcp-server-everything","pins":"H4sI"}\n`;
  test("M4: a volume of its own each time, its way out to its registry, its install with no secret: its lock, its command, and the lock kept", async () => {
    const { host, asked } = standIn(said(0, answer));
    const [one, two] = [await host.install("everything", pkg), await host.install("everything", pkg, { lock: "H4sI" })];
    expect(one).toMatchObject({ lock: { digest: "y".repeat(43), packages: 91 }, command: "mcp-server-everything", pins: "H4sI" });
    // (An install never goes into a volume one was in before: what an earlier one, cut short, left is never run.)
    expect(one.volume).not.toBe(two.volume);
    expect(asked.map(verb).slice(0, 4)).toEqual(["volume create", "run own", "run way", expect.stringMatching(/^exec /)]);
    expect(asked.map(verb)).not.toContain("volume rm");
    const installs = asked.filter((a) => a[0] === "run" && a.includes("/bin/bash"));
    expect(installs.map((a) => a.find((x) => x.startsWith("LOCK=")))).toEqual(["LOCK=", "LOCK=H4sI"]);
    for (const args of asked) expect(args.join(" ")).not.toContain(SECRET);
    expect(asked[1]!.join(" ")).toContain("--cap-drop ALL --cap-add CHOWN");
  });

  test("a digest mismatch, or anything its check can't be held to, takes its volume with it", async () => {
    for (const [code, out, refused] of [[3, "", true], [1, "", false], [0, "nothing it can read", false]] as const) {
      const { host, asked } = standIn(said(code, out, "digest mismatch: npm gave …"));
      const error = await host.install("everything", pkg).catch((e: Error) => e);
      expect([code, error instanceof InstallRefused]).toEqual([code, refused]);
      expect(asked.at(-1)!.slice(0, 2)).toEqual(["volume", "rm"]);
    }
  });

  test("what is left ends docker's own client, not its timer", async () => {
    // (A real one: a stand-in program that would take a minute.)
    const slow = join(root, "docker");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    const host = new McpServerHost({ node: "n1", root, bin: slow });
    const leaving = new AbortController();
    const pulled = host.pull("ghcr.io/example/notes@sha256:0", leaving.signal).catch((error: Error) => error.message);
    await Bun.sleep(100);
    leaving.abort(new Error("you left it"));
    expect(await pulled).toBe("you left it");
    // Left before it began, it ends as it begins.
    expect(await host.pull("ghcr.io/example/notes@sha256:0", leaving.signal).catch((error: Error) => error.message)).toBe("you left it");
  }, 20_000);

  test("one that is left while it runs ends then, and leaves nothing", async () => {
    const asked: string[][] = [];
    const host = new McpServerHost({
      node: "n1",
      root,
      bin: "/usr/bin/docker",
      pause: async () => {},
      runner: async (args, _timeout, signal) => {
        asked.push(args);
        // (Its client is ended by its leaving; its container goes by its name after.)
        if (args[0] === "run" && args.includes("/bin/bash")) return await new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ code: 137, stdout: "", stderr: "" })));
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const leaving = new AbortController();
    const installing = host.install("everything", pkg, { signal: leaving.signal });
    for (let i = 0; i < 100 && !asked.some((a) => a.includes("/bin/bash")); i++) await Bun.sleep(5);
    leaving.abort(new Error("you left it"));
    await expect(installing).rejects.toThrow("you left it");
    expect(asked.filter((a) => a[0] === "volume").map((a) => a[1])).toEqual(["create", "rm"]);
    expect(asked.some((a) => a[0] === "rm" && a.some((x) => x.includes("-install-")))).toBe(true);
    // Left at any step of it, it ends at that one: as its volume is made, as its way out opens, as its container is made.
    for (const step of ["volume create", "run own", "run way", "exec", "run install"]) {
      const said: string[] = [];
      const early = new AbortController();
      const held: (() => void)[] = [];
      const slow = new McpServerHost({
        node: "n1",
        root,
        bin: "/usr/bin/docker",
        pause: async () => {},
        runner: async (args, _timeout, signal) => {
          said.push(verb(args));
          if (!verb(args).startsWith(step)) return { code: 0, stdout: "", stderr: "" };
          early.abort(new Error("you left it"));
          if (step !== "run install") return { code: 0, stdout: "", stderr: "" };
          // (Its client is ended by its leaving, whatever its container does.)
          return await new Promise((resolve) => {
            held.push(() => resolve({ code: 137, stdout: "", stderr: "" }));
            if (signal?.aborted) return resolve({ code: 137, stdout: "", stderr: "" });
            signal?.addEventListener("abort", () => resolve({ code: 137, stdout: "", stderr: "" }));
          });
        },
      });
      const over = await Promise.race([slow.install("everything", pkg, { signal: early.signal }).then(() => "installed", (e: Error) => e.message), Bun.sleep(3_000).then(() => "ran on")]);
      for (const end of held) end();
      expect([step, over]).toEqual([step, "you left it"]);
      const order = ["volume create", "run own", "run way", "exec", "run install"];
      expect([step, order.slice(order.indexOf(step) + 1).filter((later) => said.some((v) => v.startsWith(later)))]).toEqual([step, []]);
      expect([step, said.at(-1)]).toEqual([step, "volume rm"]);
    }
    // A pull, too.
    const pulling = new AbortController();
    const puller = new McpServerHost({ node: "n1", root, bin: "/usr/bin/docker", runner: (_args, _t, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ code: 137, stdout: "", stderr: "" }))) });
    const pulled = puller.pull("docker.io/x/y@sha256:z", pulling.signal);
    pulling.abort(new Error("you left it"));
    await expect(pulled).rejects.toThrow("you left it");
    // Left before it began, it doesn't.
    const before = asked.length;
    await expect(host.install("everything", pkg, { signal: leaving.signal })).rejects.toThrow("you left it");
    expect(asked.length).toBe(before);
  });

  test("one that ran out of its time is removed by its name: killing its docker client leaves its container running", async () => {
    const { host, asked } = standIn(said(137));
    await expect(host.install("everything", pkg)).rejects.toThrow();
    const name = asked.find((a) => a[0] === "run" && a.includes("/bin/bash"))!;
    expect(asked.some((a) => a[0] === "rm" && a.includes(name[name.indexOf("--name") + 1]!))).toBe(true);
  });
});

describe("a server", () => {
  const opts = { volume: "vol", secrets: { API_TOKEN: SECRET } };
  test("its secret is in its docker client's environment alone, by name in its arguments", async () => {
    const { host, spawned, asked } = standIn();
    const server = await host.start("everything", pkg, opts);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.env.API_TOKEN).toBe(SECRET);
    expect(spawned[0]!.argv.join(" ")).not.toContain(SECRET);
    expect(spawned[0]!.argv).toContain("API_TOKEN");
    // Nothing is given a way out when it declares no origin (its data volume is there already, and given to its user again).
    expect(asked.map(verb)).toEqual(["volume inspect", "run own"]);
    await server.stop();
    expect(asked.map(verb)).toEqual(["volume inspect", "run own", "rm --force", "rm --force", "ps -a"]);
  });

  test("N6: what it keeps is its own after a crash between making its volume and giving it to it", async () => {
    // (The volume is there, root's: made by the node before this start, which stopped before it was given.)
    const { host, asked } = standIn();
    await host.start("everything", pkg, opts);
    const own = asked.find((a) => a[0] === "run" && a.includes("/bin/chown"))!;
    expect(own.slice(-2)).toEqual(["65531:65531", "/v"]);
    expect(own.join(" ")).toContain(asked[0]!.at(-1)!);
    // Once a node's start: every start after it finds it given.
    await host.start("everything", pkg, opts);
    expect(asked.filter((a) => a.includes("/bin/chown")).length).toBe(1);
    // One that can't be given isn't run, and is given again next time.
    let refuses = true;
    const broken = standIn((args) => (args.includes("/bin/chown") && refuses ? { code: 1, stderr: "no" } : { code: 0 }));
    await expect(broken.host.start("everything", pkg, opts)).rejects.toThrow(/given to its user/);
    expect(broken.spawned).toEqual([]);
    refuses = false;
    await broken.host.start("everything", pkg, opts);
    expect(broken.spawned.length).toBe(1);
  });

  test("Docker's trouble is no answer: what a server keeps is never made anew, and never removed, because Docker didn't say it is there", async () => {
    const trouble = { code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
    const none = { code: 1, stderr: "Error response from daemon: get invincible-mcp-x: no such volume" };
    // Not answering when it is asked whether it is there: nothing is made, run or removed.
    const { host, asked, spawned } = standIn((args) => (args[0] === "volume" && args[1] === "inspect" ? trouble : { code: 0 }));
    await expect(host.start("everything", pkg, opts)).rejects.toThrow(/Docker/);
    expect([asked.map(verb), spawned]).toEqual([["volume inspect"], []]);
    // There, and can't be given to its user (or made, and can't be): it stays, and is tried again.
    for (const inspect of [{ code: 0 }, none]) {
      const failing = standIn((args) => (args[1] === "inspect" ? inspect : args.includes("/bin/chown") ? trouble : { code: 0 }));
      await expect(failing.host.start("everything", pkg, opts)).rejects.toThrow(/given to its user/);
      expect(failing.asked.filter((a) => a[0] === "volume" && a[1] === "rm")).toEqual([]);
      expect(failing.spawned).toEqual([]);
    }
    // Asked of an install's volume or an image, the same: not there is said as that alone.
    const one = standIn((args) => (args[0] === "volume" ? trouble : { code: 1, stderr: "context deadline exceeded" }));
    await expect(one.host.hasVolume("x")).rejects.toThrow(/Docker/);
    await expect(one.host.hasImage("x@sha256:y")).rejects.toThrow(/Docker/);
    const two = standIn((args) => (args[0] === "volume" ? none : { code: 1, stderr: "Error response from daemon: No such image: x" }));
    expect([await two.host.hasVolume("x"), await two.host.hasImage("x@sha256:y")]).toEqual([false, false]);
    // (A fresh install's volume, which nothing is in yet, still goes where it can't be given.)
    const installing = standIn((args) => (args.includes("/bin/chown") ? trouble : { code: 0 }));
    await expect(installing.host.install("everything", pkg)).rejects.toThrow(/given to its user/);
    expect(installing.asked.filter((a) => a[0] === "volume").map((a) => a[1])).toEqual(["create", "rm"]);
  });

  test("one Docker won't remove isn't forgotten: no second starts on what it keeps while it is there, and it is tried again", async () => {
    let there = true;
    const { host, asked, spawned } = standIn((args) => {
      if (args[0] === "ps") return { code: 0, stdout: there ? `${args.find((a) => a.startsWith("name="))?.slice(6, -1) ?? ""}\n` : "" };
      if (args[0] === "rm") return there ? { code: 1, stderr: "could not kill container: tried to kill container, but did not receive an exit event" } : { code: 0 };
      return { code: 0 };
    });
    const server = await host.start("everything", pkg, opts);
    await server.stop();
    await expect(host.start("everything", pkg, opts)).rejects.toThrow(/last sandbox is still there/);
    expect(spawned.length).toBe(1);
    // Another connector's isn't held up by it.
    await host.start("other", pkg, opts);
    const removals = asked.filter((a) => a[0] === "rm" && a.at(-1) === server.name).length;
    expect(await host.retry()).toEqual([server.name]);
    expect(asked.filter((a) => a[0] === "rm" && a.at(-1) === server.name).length).toBeGreaterThan(removals);
    there = false;
    expect(await host.retry()).toEqual([]);
    await host.start("everything", pkg, opts);
    expect(spawned.length).toBe(3);
  });

  test("one left from before this node started that Docker won't remove holds its connector up too", async () => {
    let there = true;
    const left = "invincible-mcp-everything-server-0123456789";
    const { host, spawned } = standIn((args) => {
      if (args[0] === "ps") return { code: 0, stdout: there ? `${left}\teverything\n` : "" };
      if (args[0] === "rm") return there ? { code: 1, stderr: "could not kill container" } : { code: 0 };
      return { code: 0 };
    });
    await host.reap();
    await expect(host.start("everything", pkg, opts)).rejects.toThrow(/last sandbox is still there/);
    there = false;
    await host.start("everything", pkg, opts);
    expect(spawned.length).toBe(1);
  });

  test("an image runs as it was measured: pulled by its one manifest's digest, for this kind of machine", async () => {
    const { host, spawned, asked } = standIn();
    const image = { ref: `docker.io/mcp/fetch@sha256:${"c".repeat(64)}`, labels: ["a.b"] };
    await host.pull(image.ref);
    expect(asked.at(-1)).toEqual(["pull", "--quiet", "--platform", expect.stringMatching(/^linux\/(amd64|arm64)$/), image.ref]);
    const { lock: _, command: __, ...rest } = pkg;
    await host.probe("everything", { ...rest, registry: "oci", name: "docker.io/mcp/fetch", version: "1.0.0", digest: `sha256:${"b".repeat(64)}` }, { volume: null, image, env: {} });
    expect(spawned[0]!.argv).toContain(image.ref);
    expect(spawned[0]!.argv).toContain("a.b=");
  });

  test("H1: a review's is given no volume but its package's, no way out, and stand-ins for its variables alone", async () => {
    const { host, spawned, asked } = standIn();
    await host.probe("everything", { ...pkg, reach: ["https://api.example.test"] }, { volume: "vol", env: { API_TOKEN: "stand-in" } });
    expect(asked).toEqual([]);
    expect(spawned[0]!.argv.filter((a) => a.startsWith("type="))).toEqual(["type=volume,src=vol,dst=/pkg,readonly,volume-nocopy"]);
    expect(spawned[0]!.argv.join(" ")).toContain("--network none");
    expect(Object.values(spawned[0]!.env)).toContain("stand-in");
  });

  test("one that declares origins starts its way out first; ending, however it ends, takes its way out with it, and no anonymous volume is left", async () => {
    const { host, spawned, asked, exit } = standIn();
    const server = await host.start("everything", { ...pkg, reach: ["https://api.example.test"] }, opts);
    expect(asked.map(verb).slice(1, 4)).toEqual(["run own", "run way", expect.stringMatching(/^exec /)]);
    expect(spawned[0]!.argv.join(" ")).toMatch(/--network container:invincible-mcp-everything-way-[0-9a-f]{10}/);
    for (const args of asked) expect(args.join(" ")).not.toContain(SECRET);
    exit(1);
    await server.stop(); // (the one end it has, under way since it exited)
    const removed = asked.filter((a) => a[0] === "rm");
    expect(removed.map((a) => a.at(-1)!.replace(/-[0-9a-f]{10}$/, ""))).toEqual(["invincible-mcp-everything-server", "invincible-mcp-everything-server", "invincible-mcp-everything-way", "invincible-mcp-everything-way"]);
    // (L2: an image's own VOLUMEs.)
    for (const args of removed) expect(args).toContain("--volumes");
  });

  test("one stopped as it starts leaves nothing: its docker client ends first, and its container is removed, and again where it wasn't there yet", async () => {
    const order: string[] = [];
    let exit: (code: number) => void = () => {};
    const host = new McpServerHost({
      node: "n1",
      root,
      bin: "/usr/bin/docker",
      runner: async (args) => (args[0] === "rm" && order.push("rm"), { code: 0, stdout: args[0] === "info" ? "linux" : "", stderr: "" }),
      spawn: (): ServerProcess => ({ stdin: { write: () => 0, end: () => {} }, stdout: new ReadableStream({}), stderr: new ReadableStream({ start: (c) => c.close() }), exited: new Promise((resolve) => (exit = resolve)), kill: () => (order.push("kill"), setTimeout(() => (order.push("ended"), exit(137)), 5)) }),
    });
    await (await host.start("everything", pkg, opts)).stop();
    expect(order).toEqual(["kill", "ended", "rm", "rm"]);
  });

  test("what a server doesn't read of what it is sent is held, and said to be; ended, it is nobody's unhandled failure", async () => {
    const unhandled: unknown[] = [];
    const caught = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", caught);
    const deaf = join(root, "deaf");
    writeFileSync(deaf, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    const { host } = standIn(() => ({ code: 0 }), "n1", (argv, env) => spawnServer([deaf], env));
    const server = await host.start("everything", pkg, opts);
    expect(server.write("a line\n")).toBeUndefined();
    const held = server.write("x".repeat(2_000_000));
    expect(held).toBeInstanceOf(Promise);
    const said = (held as Promise<unknown>).then(() => "read", () => "never read");
    await server.stop();
    expect(await Promise.race([said, Bun.sleep(5_000).then(() => "held still")])).not.toBe("read");
    await Bun.sleep(20);
    process.off("unhandledRejection", caught);
    expect(unhandled).toEqual([]);
  }, 20_000);

  test("M8: a review's that floods its stderr is ended at its cap, its pipe never read past it, and this node's own turns keep coming", async () => {
    let pulled = 0;
    let killed = false;
    let end: (code: number) => void = () => {};
    const host = new McpServerHost({
      node: "n1",
      root,
      bin: "/usr/bin/docker",
      pause: async () => {},
      // (As Docker does: a container whose client reads no more of it isn't removed while that client is there.)
      runner: async (args) => (args[0] === "rm" && !killed ? await new Promise<never>(() => {}) : { code: 0, stdout: "", stderr: "" }),
      spawn: (): ServerProcess => ({
        stdin: { write: () => 0, end: () => {} },
        stdout: new ReadableStream({}),
        // (As fast as it is read: what is read of it is all that is ever made.)
        stderr: new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(64 * 1024).fill(120))) }, { highWaterMark: 0 }),
        exited: new Promise((resolve) => (end = resolve)),
        kill: () => ((killed = true), end(137)),
      }),
    });
    const server = await host.probe("everything", pkg, { volume: "vol", env: {} });
    const began = performance.now();
    await server.exited;
    expect(killed).toBe(true);
    expect(pulled).toBeLessThanOrEqual(3);
    expect(server.stderr()).toContain("64 KB on stderr");
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  test("its volumes are its node's own, by what they are: another node's on the same Docker are never mounted, listed or removed", async () => {
    const argvs: string[][] = [];
    for (const node of ["n_one", "n_two"]) {
      const { host, spawned, asked } = standIn((args) => (args[0] === "volume" && args[1] === "inspect" ? { code: 1, stderr: "no such volume" } : { code: 0, stdout: "" }), node);
      await host.start("everything", pkg, opts);
      await host.volumes();
      argvs.push(spawned[0]!.argv.filter((a) => a.includes("dst=/data")));
      expect(asked.find((a) => a[1] === "ls")!.join(" ")).toContain(`label=dev.invincible.mcp.node=${node}`);
      expect(asked.find((a) => a[1] === "create")!.join(" ")).toContain("dev.invincible.mcp.kind=data");
    }
    expect(argvs[0]).not.toEqual(argvs[1]);
  });

  test("one that never starts on a node without Linux's Docker says why", async () => {
    const mac = new McpServerHost({ node: "n1", root, bin: "/usr/bin/docker", runner: async (args) => (args[0] === "info" ? { code: 0, stdout: "darwin\n", stderr: "" } : { code: 0, stdout: "", stderr: "" }) });
    expect(await mac.unavailable(pkg)).toContain("Linux");
    const { host } = standIn((args) => (args[0] === "image" ? { code: 1, stderr: "No such image" } : { code: 0 }));
    expect(await host.unavailable(pkg)).toContain("invincible sandbox build");
  });
});

/** A promise and what resolves it. */
function held<T = void>(): { promise: Promise<T>; go: (value: T) => void } {
  let go!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (go = resolve));
  return { promise, go };
}

/** A stand-in Docker that takes its time: what it is asked waits for `slow(args)`, and a command whose job is left ends then. */
function slowDocker(slow: (args: string[]) => Promise<unknown> | undefined, answer: (args: string[]) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })) {
  const asked: string[][] = [];
  const spawned: { argv: string[]; env: Record<string, string>; exit: (code: number) => void; alive: () => boolean }[] = [];
  const host = new McpServerHost({
    node: "n1",
    root,
    bin: "/usr/bin/docker",
    runner: async (args, _timeout, signal) => {
      asked.push(args);
      const left = new Promise<"left">((resolve) => signal?.addEventListener("abort", () => resolve("left"), { once: true }));
      if (signal?.aborted || (await Promise.race([slow(args) ?? Promise.resolve(), left])) === "left") return { code: 137, stdout: "", stderr: "" };
      const said = answer(args);
      return { code: said.code, stdout: said.stdout ?? "", stderr: said.stderr ?? "" };
    },
    spawn: (argv, env): ServerProcess => {
      const ended = held<number>();
      let alive = true;
      void ended.promise.then(() => (alive = false));
      spawned.push({ argv, env, exit: ended.go, alive: () => alive });
      return { stdin: { write: () => 0, end: () => {} }, stdout: new ReadableStream({ start: () => {} }), stderr: new ReadableStream({ start: (c) => c.close() }), exited: ended.promise, kill: () => ended.go(137) };
    },
    pause: async () => {},
  });
  return { host, asked, spawned };
}

describe("what is left of a tidy", () => {
  test("N1: one left as it is asked goes no further: no second try, no next container, and what isn't known to be gone is kept in mind", async () => {
    const names = ["one", "two"].map((id) => `invincible-mcp-${id}-server-0123456789`);
    let stays = true;
    const on = held();
    const { host, asked } = slowDocker(
      (args) => (args[0] === "rm" && !stays ? (on.go(), new Promise(() => {})) : undefined),
      (args) => (args[0] === "ps" && args.some((a) => a.startsWith("label=")) ? { code: 0, stdout: names.map((name) => `${name}\tone`).join("\n") } : args[0] === "ps" ? { code: 0, stdout: names.find((name) => args.some((a) => a.includes(name)))! } : { code: 1 }),
    );
    await host.reap();
    expect(await host.retry()).toEqual(names);
    stays = false;
    const leaving = new AbortController();
    const before = asked.length;
    const retried = host.retry(leaving.signal);
    await on.promise;
    leaving.abort();
    expect([await Promise.race([retried, Bun.sleep(2_000).then(() => "goes on")]), asked.length - before]).toEqual([names, 1]);
  });

  test("an image that is gone already is gone; one a container uses isn't", async () => {
    const { host } = standIn((args) => ({ code: 1, stderr: args.at(-1) === "gone" ? "Error response from daemon: No such image: gone" : "conflict: image is being used by running container" }));
    expect([await host.removeImage("gone"), await host.removeImage("used")]).toEqual([true, false]);
  });
});

describe("one server at a time on what a connector keeps", () => {
  const opts = { volume: "vol", secrets: { API_TOKEN: SECRET } };
  const isRm = (args: string[]) => args[0] === "rm" && args.at(-1)!.includes("-server-");

  test("M2: while one is being stopped the next waits: its container is gone before another is started", async () => {
    const gone = held();
    const { host, spawned, asked } = slowDocker((args) => (isRm(args) ? gone.promise : undefined));
    const first = await host.start("everything", pkg, opts);
    const stopping = first.stop();
    const next = host.start("everything", pkg, opts);
    await Bun.sleep(30);
    expect(spawned.length).toBe(1);
    // (Another connector's isn't held up by it.)
    await host.start("other", pkg, opts);
    expect(spawned.length).toBe(2);
    gone.go();
    await stopping;
    await next;
    expect(spawned.length).toBe(3);
    const removals = asked.map((args, i) => [i, isRm(args) && args.at(-1) === first.name] as const).filter(([, is]) => is);
    expect(removals.length).toBeGreaterThan(0);
  });

  test("N6: one Docker won't remove is tried once for a start of its, and no second is started: a start waits for no more than that", async () => {
    const tried: number[] = [];
    let stays = true;
    const { host, spawned } = slowDocker(
      (args) => (isRm(args) ? (tried.push(args.length), undefined) : undefined),
      (args) => (args[0] === "ps" && stays && args.some((a) => a.startsWith("name=")) ? { code: 0, stdout: args.find((a) => a.startsWith("name="))!.slice("name=^".length, -1) } : isRm(args) ? { code: 1, stderr: "could not kill container" } : { code: 0 }),
    );
    const server = await host.start("everything", pkg, opts);
    // However it came to be there: it runs, it is being stopped, or Docker wouldn't remove it. (Each try of it asks Docker twice.)
    for (const how of ["it runs", "it is there still", "again"]) {
      const before = tried.length;
      await expect(host.start("everything", pkg, opts)).rejects.toThrow("its last sandbox is still there");
      expect([how, tried.length - before, spawned.length]).toEqual([how, 2, 1]);
    }
    stays = false;
    await host.start("everything", pkg, opts);
    expect(spawned.length).toBe(2);
    await server.stop();
    // One being stopped is waited for, and tried no second time either.
    const gone = held();
    const other = slowDocker((args) => (isRm(args) ? gone.promise : undefined), (args) => (args[0] === "ps" && args.some((a) => a.startsWith("name=")) ? { code: 0, stdout: args.find((a) => a.startsWith("name="))!.slice("name=^".length, -1) } : { code: isRm(args) ? 1 : 0 }));
    const up = await other.host.start("everything", pkg, opts);
    void up.stop();
    const waiting = other.host.start("everything", pkg, opts).then(() => "started", (error: Error) => error.message);
    await Bun.sleep(10);
    gone.go();
    expect(await waiting).toContain("still there");
    expect([other.asked.filter(isRm).length, other.spawned.length]).toEqual([2, 1]);
  });

  test("M2: however the one before ends (on its own, unasked to stop), and even if nobody stops it, there are never two", async () => {
    const gone = held();
    const { host, spawned } = slowDocker((args) => (isRm(args) ? gone.promise : undefined));
    await host.start("everything", pkg, opts);
    spawned[0]!.exit(1);
    const next = host.start("everything", pkg, opts);
    await Bun.sleep(30);
    expect(spawned.length).toBe(1);
    gone.go();
    await next;
    // One left running by whoever started it is ended first.
    await host.start("everything", pkg, opts);
    expect(spawned.map((s) => s.alive())).toEqual([false, false, true]);
    // Two asked for at once: one after the other, never both.
    const both = await Promise.all([host.start("everything", pkg, opts), host.start("everything", pkg, opts)]);
    expect([both.length, spawned.filter((s) => s.alive() && s.argv.some((a) => a.includes("invincible-mcp-everything-server-"))).length]).toEqual([2, 1]);
  });

  test("M2: a review's, which keeps nothing, neither waits nor is waited for", async () => {
    const gone = held();
    const { host, spawned } = slowDocker((args) => (isRm(args) ? gone.promise : undefined));
    const review = await host.probe("everything", pkg, { volume: "vol", env: {} });
    void review.stop();
    await host.start("everything", pkg, opts);
    await host.probe("everything", pkg, { volume: "vol", env: {} });
    expect(spawned.length).toBe(3);
    gone.go();
  });

  test("M3: one left at any step of its start is never spawned, nor given its secrets; they are read as it is", async () => {
    const steps: Record<string, (args: string[]) => boolean> = {
      "what was left is looked for": (args) => args[0] === "ps" && args.some((a) => a.startsWith("label=")),
      "its volume is looked for": (args) => args[0] === "volume" && args[1] === "inspect",
      "its volume is made": (args) => args[0] === "volume" && args[1] === "create",
      "its volume is given to it": (args) => args.includes("/bin/chown"),
      "its way out is started": (args) => args[0] === "run" && args.includes("--detach"),
      "its way out is waited for": (args) => args[0] === "exec",
    };
    for (const [step, is] of Object.entries(steps)) {
      let reads = 0;
      const on = held();
      const { host, spawned } = slowDocker((args) => (is(args) ? (on.go(), new Promise(() => {})) : undefined), (args) => (args[0] === "volume" && args[1] === "inspect" ? { code: 1, stderr: "no such volume" } : { code: 0 }));
      const leaving = new AbortController();
      const starting = host.start("everything", { ...pkg, reach: ["https://api.example.test"] }, { volume: "vol", secrets: () => (reads++, { API_TOKEN: SECRET }), signal: leaving.signal }).then(() => "started", (error: Error) => error.message);
      await on.promise;
      leaving.abort(new Error("you removed it"));
      expect([step, await Promise.race([starting, Bun.sleep(5_000).then(() => "goes on")])]).toEqual([step, "you removed it"]);
      expect([step, spawned.length, reads]).toEqual([step, 0, 0]);
    }
    // (A review's, and an install, left as what was left from before is looked for.)
    for (const begin of [(host: McpServerHost, signal: AbortSignal) => host.probe("everything", pkg, { volume: "vol", env: {}, signal }), (host: McpServerHost, signal: AbortSignal) => host.install("everything", pkg, { signal })]) {
      const { host, spawned } = slowDocker(() => new Promise(() => {}));
      const leaving = new AbortController();
      const going = Promise.resolve(begin(host, leaving.signal)).then(() => "went on", (error: Error) => error.message);
      await Bun.sleep(10);
      leaving.abort(new Error("you left it"));
      expect([await Promise.race([going, Bun.sleep(5_000).then(() => "goes on")]), spawned.length]).toEqual(["you left it", 0]);
    }
    // What says no as it is spawned is heard: its secrets are read at that moment, and never before.
    const { host, spawned } = slowDocker(() => undefined);
    await expect(host.start("everything", pkg, { volume: "vol", secrets: () => { throw new Error("it isn't what you approved any more"); } })).rejects.toThrow("any more");
    expect(spawned.length).toBe(0);
    await host.start("everything", pkg, { volume: "vol", secrets: () => ({ API_TOKEN: "now" }) });
    expect(spawned[0]!.env.API_TOKEN).toBe("now");
  });

  test("M3: a volume whose giving was left isn't taken for given", async () => {
    let hold = true;
    const on = held();
    const { host, asked } = slowDocker((args) => (hold && args.includes("/bin/chown") ? (on.go(), new Promise(() => {})) : undefined));
    const leaving = new AbortController();
    const starting = host.start("everything", pkg, { ...opts, signal: leaving.signal }).catch(() => {});
    await on.promise;
    leaving.abort(new Error("left"));
    await starting;
    hold = false;
    const before = asked.filter((args) => args.includes("/bin/chown")).length;
    await host.start("everything", pkg, opts);
    expect(asked.filter((args) => args.includes("/bin/chown")).length).toBe(before + 1);
  });

  test("M4: nothing is started until Docker has said what was left from before, and it is cleared: asked again at each start until it does", async () => {
    let trouble = true;
    const left = "invincible-mcp-everything-server-0123456789";
    let there = true;
    const isList = (args: string[]) => args[0] === "ps" && args.some((a) => a.startsWith("label="));
    const { host, spawned, asked } = slowDocker(
      () => undefined,
      (args) => {
        if (isList(args)) return trouble ? { code: 1, stderr: "Cannot connect to the Docker daemon" } : { code: 0, stdout: there ? `${left}\teverything\n` : "" };
        if (args[0] === "ps") return { code: 0, stdout: there && args.some((a) => a.includes(left)) ? left : "" };
        if (args[0] === "rm" && args.at(-1) === left) return (there = false), { code: 0, stdout: left };
        return { code: 0 };
      },
    );
    await expect(host.reap()).rejects.toThrow(/Docker isn't answering/);
    for (const start of [() => host.start("everything", pkg, opts), () => host.start("other", pkg, opts), () => host.probe("everything", pkg, { volume: "vol", env: {} }), () => host.install("everything", pkg)]) await expect(start()).rejects.toThrow(/Docker isn't answering/);
    expect(spawned.length).toBe(0);
    expect(asked.filter((args) => args[0] === "run")).toEqual([]);
    trouble = false;
    await host.start("everything", pkg, opts);
    const gone = asked.findIndex((args) => args[0] === "rm" && args.includes(left));
    expect([there, gone >= 0, spawned.length]).toEqual([false, true, 1]);
    // Once it has, it isn't asked again: what runs now is this node's own.
    const lists = asked.filter(isList).length;
    await host.start("other", pkg, opts);
    await host.probe("everything", pkg, { volume: "vol", env: {} });
    expect([asked.filter(isList).length, spawned.length]).toEqual([lists, 3]);
  });

  test("M4: many that start at once wait for the one look, and none of them is taken for left", async () => {
    const look = held();
    const { host, spawned, asked } = slowDocker((args) => (args[0] === "ps" && args.some((a) => a.startsWith("label=")) ? look.promise : undefined));
    const reaping = host.reap();
    const starts = ["one", "two", "three"].map((id) => host.start(id, pkg, opts));
    await Bun.sleep(20);
    expect(spawned.length).toBe(0);
    look.go();
    await Promise.all([reaping, ...starts]);
    expect([spawned.length, asked.filter((args) => args[0] === "ps" && args.some((a) => a.startsWith("label="))).length]).toEqual([3, 1]);
  });
});
