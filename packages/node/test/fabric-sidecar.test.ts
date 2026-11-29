import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { didKeyOfEd25519, fromB64u, qampEndpointOf, signingPublicKey } from "@invincible/core";
import { standInProgram } from "../../../bench/stand-in.ts";
import { probeSidecar, Sidecar, sidecarListen, spawnSidecar, type SidecarProcess } from "../src/fabric/sidecar.ts";
import { commandOf } from "../src/processes.ts";
import { Home, type Secrets, transportKeyOf } from "../src/home.ts";
import { unspecified } from "../src/qamp-grants.ts";

/*
 * The node's sidecar supervisor without a real sidecar (the real one is in fabric.e2e.test.ts): its transport key, a
 * binary from before the sidecar, and what it says when the sidecar can't start.
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const temp = () => {
  const r = mkdtempSync(join(tmpdir(), "q5s-"));
  roots.push(r);
  return r;
};

/** A stand-in for Q-AMP 0.1.0's CLI: a version, and no sidecar subcommand (clap's exit 2). */
function qamp010(dir: string): string {
  return standInProgram(join(dir, "qamp"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "qamp 0.1.0"; exit 0; fi\necho "error: unrecognized subcommand \'$1\'" >&2\nexit 2\n');
}

/** A key for a sidecar no node runs (a stand-in's), from a fresh seed. */
const someKey = async () => transportKeyOf(randomBytes(32), "n_test");

/** The OS keychain, stood in for: no test touches the real one. */
function keychain(): Secrets & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    get: async ({ service, name }) => items.get(`${service}/${name}`) ?? null,
    set: async ({ service, name, value }) => void items.set(`${service}/${name}`, value),
    delete: async ({ service, name }) => items.delete(`${service}/${name}`),
  };
}

const NODE = `n_${"A".repeat(43)}`;
const OTHER = `n_${"B".repeat(43)}`;

describe("the node's transport key", () => {
  test("kept where its device keys are: a 0600 file with no OS keychain, read back as the same key, its text Q-AMP's own", async () => {
    const home = new Home(temp());
    const made = await home.transportKey("file", NODE);
    expect(made.did).toMatch(/^did:key:z6Mk/);
    expect(made.text).toStartWith("qamp-sk1.");
    expect(didKeyOfEd25519(signingPublicKey(fromB64u(made.text.trim().slice("qamp-sk1.".length))))).toBe(made.did);
    expect(statSync(home.transportKeyPath).mode & 0o777).toBe(0o600);
    expect(await home.transportKey("file", NODE)).toEqual(made);
    // Its proof that it is this node's, as every node checks it in its profile.
    expect(qampEndpointOf({ qamp: { did: made.did, address: `qamp://${made.did}@192.0.2.10:7410`, pop: made.pop } }, NODE)).not.toBeNull();
  });

  test("with an OS keychain, in the keychain alone: no file of it in the home", async () => {
    const secrets = keychain();
    const dir = temp();
    const home = new Home(dir, secrets);
    const made = await home.transportKey("os", NODE);
    expect([...secrets.items.keys()]).toEqual([`dev.invincible.node/${dir}#qamp`]);
    expect(existsSync(home.transportKeyPath)).toBe(false);
    expect(await home.transportKey("os", NODE)).toEqual(made);
  });

  test("a home enrolled again as another node gets a key of its own; a rotation makes a new one; the file from before the keystore goes", async () => {
    const dir = temp();
    mkdirSync(join(dir, "qamp"), { recursive: true });
    writeFileSync(join(dir, "qamp", "node.qamp-key"), "qamp-sk1.OLDKEYFROMBEFORETHEKEYSTOREFORTESTS\n", { mode: 0o600 });
    const home = new Home(dir);
    const first = await home.transportKey("file", NODE);
    expect(existsSync(join(dir, "qamp", "node.qamp-key"))).toBe(false);
    const other = await home.transportKey("file", OTHER);
    expect(other.did).not.toBe(first.did);
    const rotated = await home.rotateTransportKey("file", OTHER);
    expect(rotated.did).not.toBe(other.did);
    expect(await home.transportKey("file", OTHER)).toEqual(rotated);
  });

  test("its sidecar is given it on stdin (--key /dev/stdin), never a path to a file", async () => {
    const dir = temp();
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const key = await someKey();
    const seen: { args: string[]; key: string }[] = [];
    const spawn = (_b: string, args: string[], _env: Record<string, string>, _line: (text: string) => void, given: string): SidecarProcess => {
      seen.push({ args, key: given });
      return { ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} };
    };
    const sidecar = new Sidecar({ home: join(dir, "home"), key: async () => key, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn, probe: () => ({ sidecar: true, version: "0.2.0" }) });
    await sidecar.start();
    await sidecar.stop();
    expect(seen[0]!.args.slice(0, 3)).toEqual(["sidecar", "--key", "/dev/stdin"]);
    expect(seen[0]!.key).toBe(key.text);
    expect(sidecar.did).toBe(key.did);
    expect(sidecar.pop).toBe(key.pop);
  });

  test("a real process reads it from its stdin to its end", async () => {
    const dir = temp();
    const out = join(dir, "read.txt");
    const binary = join(dir, "qamp");
    // A stand-in that copies whatever its --key names into a file of the test's, then ends.
    writeFileSync(binary, `#!/bin/sh\nif [ "$1" = "sidecar" ] && [ "$2" = "--key" ]; then cat "$3" > ${JSON.stringify(out)}; fi\nexit 0\n`);
    chmodSync(binary, 0o755);
    const key = await someKey();
    // Started by the real spawnSidecar, its key on its stdin as ever, but as `/bin/sh <file>`: macOS scans a newly written
    // executable on its first exec, and the exec waits for it, 28 to 33 ms for a small script and 121 to 131 ms for this
    // one, against 4 to 8 ms for /bin/sh reading it. At a load of 333 that scan held 8 of 200 runs of this file past 5 s,
    // the stand-in's first line never run (29 November 2026; bench/exec-scan.ts measures it, and makes that overload).
    const spawn = (_b: string, args: string[], env: Record<string, string>, line: (text: string) => void, given: string) => spawnSidecar("/bin/sh", [binary, ...args], env, line, given);
    const sidecar = new Sidecar({ home: join(dir, "home"), key: async () => key, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn, probe: () => ({ sidecar: true, version: "0.2.0" }) });
    await sidecar.start();
    await sidecar.stop();
    expect(readFileSync(out, "utf8")).toBe(key.text);
  });
});

describe("a binary from before the sidecar", () => {
  test("is asked, and the node says so instead of starting a sidecar that can't start", async () => {
    const dir = temp();
    const binary = qamp010(dir);
    // (Asked of it without holding the thread: a Bun.spawnSync that lost its child held a process for good, 28 November 2026.)
    const sync = spyOn(Bun, "spawnSync");
    try {
      expect(await probeSidecar(binary)).toEqual({ sidecar: false, version: "0.1.0" });
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
    }
    let spawned = 0;
    const sidecar = new Sidecar({ home: join(dir, "home"), key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn: () => (spawned++, null as never) });
    await sidecar.start();
    await sidecar.stop();
    expect(spawned).toBe(0);
    expect(sidecar.why).toBe("stopped");
  });

  test("its state says why while it is off", async () => {
    const dir = temp();
    const binary = qamp010(dir);
    const sidecar = new Sidecar({ home: join(dir, "home"), key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {} });
    await sidecar.start();
    expect(sidecar.state).toBe("off");
    expect(sidecar.why).toMatch(/^the qamp here \(0\.1\.0\) has no sidecar: Q-AMP's release with one goes to <home>\/bin\/qamp/);
    await sidecar.stop();
  });
});

describe("a sidecar that won't start", () => {
  test("one that ends before it listens is down, says its last words, and is tried again", async () => {
    const dir = temp();
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    let tries = 0;
    const spawn = (_b: string, _args: string[], _env: Record<string, string>, line: (text: string) => void): SidecarProcess => {
      tries++;
      line("error: Address already in use (os error 48)");
      return { ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} };
    };
    const down: string[] = [];
    const sidecar = new Sidecar({ home: join(dir, "home"), key: someKey, binary: () => binary, listen: () => "127.0.0.1:1", name: "n", log: () => {}, spawn, probe: () => ({ sidecar: true, version: "0.2.0" }), down: (why) => down.push(why) });
    await sidecar.start();
    expect(sidecar.state).toBe("down");
    expect(sidecar.why).toBe("it stopped before it listened: error: Address already in use (os error 48)");
    // Tried again a second later by itself.
    await Bun.sleep(1_300);
    expect(tries).toBe(2);
    await sidecar.stop();
    expect(down.length).toBeGreaterThanOrEqual(2);
  });

  test("a socket path too long for a Unix socket is said, never tried", async () => {
    const dir = temp();
    const binary = qamp010(dir);
    const sidecar = new Sidecar({ home: join(dir, "home"), key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {}, socket: `/tmp/${"x".repeat(120)}/qamp.sock`, probe: () => ({ sidecar: true, version: "0.2.0" }) });
    await sidecar.start();
    expect(sidecar.why).toMatch(/too long for a Unix socket/);
    await sidecar.stop();
  });
});

describe("where the sidecar listens", () => {
  test("on the node's own address and port, an IPv6 one in brackets", () => {
    expect(sidecarListen("192.0.2.10", 7410, unspecified)).toBe("192.0.2.10:7410");
    expect(sidecarListen("fd7a:115c:a1e0::1", 7410, unspecified)).toBe("[fd7a:115c:a1e0::1]:7410");
    expect(sidecarListen("[fd7a:115c:a1e0::1]", 7410, unspecified)).toBe("[fd7a:115c:a1e0::1]:7410");
    expect(sidecarListen("127.0.0.1", 47410, unspecified)).toBe("127.0.0.1:47410");
  });

  test("never every interface, however it is written: then it only dials out", () => {
    for (const any of ["0.0.0.0", "0", "::", "[::]", "::0", "0:0::0", "::ffff:0.0.0.0", ""]) expect([any, sidecarListen(any, 7410, unspecified)]).toEqual([any, null]);
  });
});

describe("the sidecar's socket directory (L4)", () => {
  test("a shared directory the socket is put in is refused, never made private: its mode stays as it was", async () => {
    const dir = temp();
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    let spawned = 0;
    const sidecar = new Sidecar({ home: join(dir, "home"), key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn: () => (spawned++, { ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} }), probe: () => ({ sidecar: true, version: "0.2.0" }), socket: join(shared, "q.sock") });
    await sidecar.start();
    const why = sidecar.why;
    await sidecar.stop();
    expect(statSync(shared).mode & 0o7777).toBe(0o1777);
    expect(spawned).toBe(0);
    expect(why).toMatch(/^its socket's directory .* isn't this node's alone: INVINCIBLE_QAMP_SOCKET needs a directory of its own, mode 0700 \(this one is 1777\)$/);
  });

  test("the home's own, a symbolic link to a shared directory, is refused, and what it points to is left as it was (I-a)", async () => {
    const dir = temp();
    const shared = join(dir, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    const home = join(dir, "h");
    mkdirSync(home);
    symlinkSync(shared, join(home, "run"));
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    let spawned = 0;
    const sidecar = new Sidecar({ home, key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn: () => (spawned++, { ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} }), probe: () => ({ sidecar: true, version: "0.2.0" }) });
    await sidecar.start();
    const why = sidecar.why;
    await sidecar.stop();
    expect(statSync(shared).mode & 0o7777).toBe(0o1777);
    expect(lstatSync(join(home, "run")).isSymbolicLink()).toBe(true);
    expect(spawned).toBe(0);
    expect(why).toMatch(/^its socket's directory .* isn't this node's alone/);
  });

  test("one it makes for itself (missing), or the home's own, is made 0700; an existing private one of this user's is used", async () => {
    const dir = temp();
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const spawn = () => ({ ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} });
    for (const socket of [join(dir, "made", "q.sock"), undefined]) {
      const home = join(dir, `home-${socket ? "s" : "h"}`);
      const sidecar = new Sidecar({ home, key: someKey, binary: () => binary, listen: () => null, name: "n", log: () => {}, spawn, probe: () => ({ sidecar: true, version: "0.2.0" }), ...(socket ? { socket } : {}) });
      await sidecar.start();
      await sidecar.stop();
      expect(statSync(socket ? join(dir, "made") : join(home, "run")).mode & 0o777).toBe(0o700);
    }
  });
});

describe("a sidecar a node that died left running", () => {
  test("is stopped as the node starts it again, by the pid it was started as, asked of ps without holding the thread", async () => {
    const dir = temp();
    const socketDir = join(dir, "s");
    mkdirSync(socketDir, { mode: 0o700 });
    const socket = join(socketDir, "q.sock");
    // The stray: a process whose command line is a sidecar's on this socket. (Its name comes to `exec -a` from its
    // environment, so bash's own command line, before its exec, holds none of it.)
    const name = `qamp sidecar --socket ${socket}`;
    const stray = Bun.spawn(["bash", "-c", 'exec -a "$STRAY_NAME" sleep 60'], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, STRAY_NAME: name } });
    writeFileSync(join(socketDir, "qamp.pid"), String(stray.pid));
    // The node looks only once the stray is what it pretends to be, its exec done: ps then says the sidecar's command line.
    // Looked at sooner, it was still bash, and the test passed only because bash's own command line held the same words.
    const renamed = `${name} 60`;
    let seen = await commandOf(stray.pid);
    while (seen !== null && seen !== renamed) {
      await Bun.sleep(2);
      seen = await commandOf(stray.pid);
    }
    expect(seen).toBe(renamed);
    const binary = join(dir, "qamp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const logged: string[] = [];
    const sync = spyOn(Bun, "spawnSync");
    try {
      const sidecar = new Sidecar({ home: join(dir, "home"), socket, key: someKey, binary: () => binary, listen: () => null, name: "n", log: (line) => logged.push(line), spawn: () => ({ ready: Promise.resolve(null), exited: Promise.resolve(1), kill() {} }), probe: () => ({ sidecar: true, version: "0.2.0" }) });
      await sidecar.start();
      await sidecar.stop();
      await stray.exited;
      expect(stray.signalCode).toBe("SIGTERM");
      expect(existsSync(join(socketDir, "qamp.pid"))).toBe(false);
      expect(logged).toContain(`qamp: stopped a sidecar a node before this one left running (pid ${stray.pid})`);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
      stray.kill("SIGKILL");
    }
  });
});
