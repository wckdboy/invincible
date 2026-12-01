import { expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { join } from "node:path";
import { freePort, HELD, HOLD_MS, TEST_PORTS } from "./ports.ts";

test("a test's ports: never one the OS hands a server that asks for any port, never the same twice in a run", () => {
  const given = Array.from({ length: 50 }, () => freePort());
  expect(new Set(given).size).toBe(50);
  for (const port of given) expect(port >= TEST_PORTS.first && port <= TEST_PORTS.last).toBe(true);
  // What the OS hands out for `port: 0` is outside them, so a stand-in started after a port was chosen never takes it.
  for (let i = 0; i < 20; i++) {
    const any = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    try {
      expect(any.port! < TEST_PORTS.first || any.port! > TEST_PORTS.last).toBe(true);
    } finally {
      any.stop(true);
    }
  }
});

test("a test that starts a node gives it both its ports: one left out is its port plus one, which another test may have been given", () => {
  const starts: string[] = [];
  const oneShort: string[] = [];
  for (const path of new Bun.Glob("*.ts").scanSync({ cwd: import.meta.dir })) {
    const text = readFileSync(join(import.meta.dir, path), "utf8");
    if (path === "ports.test.ts" || !/\bstartDaemon\(/.test(text) || !/\bfreePort\(/.test(text)) continue;
    starts.push(path);
    if (!/\bproxyPort\b/.test(text)) oneShort.push(path);
  }
  expect(starts.length).toBeGreaterThan(50);
  expect(oneShort).toEqual([]);
});

/** The first line a process prints, as a number (within 10 s). */
async function firstNumber(stream: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stream.getReader();
  let text = "";
  const late = Date.now() + 10_000;
  while (!text.includes("\n") && Date.now() < late) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return Number(text.split("\n")[0]);
}

/** A place in the range for a test of its own to ask from, apart from others' by tens. */
const somewhere = () => TEST_PORTS.first + 10 * Math.floor(Math.random() * ((TEST_PORTS.last - TEST_PORTS.first) / 10));
/** The place ten along, from the range's start again at its end. */
const along = (port: number) => (port + 10 > TEST_PORTS.last ? TEST_PORTS.first : port + 10);

/*
 * A shared machine's other runs hold ports of this range, and bind some (the mini's deploy, 29 November 2026, found 49 in
 * a row taken where a test began to ask): so no test here takes a port it chose to be free. A place is held in a file
 * made only where none is, and moved along by tens where one is (never at random again, so it ends), as freePort moves
 * along by ones.
 */
function holdFor(pid: number, place: (port: number) => boolean = () => true): number {
  mkdirSync(HELD, { recursive: true });
  try {
    chmodSync(HELD, 0o1777);
  } catch {
    /* another's, made as ports.ts makes it */
  }
  let port = somewhere();
  for (let tried = 0; tried * 10 <= TEST_PORTS.last - TEST_PORTS.first; tried++, port = along(port)) {
    if (!place(port)) continue;
    try {
      const fd = openSync(join(HELD, String(port)), "wx");
      writeSync(fd, String(pid));
      closeSync(fd);
      return port;
    } catch {
      /* another's: the next */
    }
  }
  throw new Error("no place in the test ports for a test of its own");
}
/** Nothing bound on it, now. */
const unbound = (port: number): boolean => {
  try {
    Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
};
/** A process asking for a port from `from`, printing it, then living `ms` more. */
const asks = (from: number, ms = 1500) =>
  Bun.spawn([process.execPath, "-e", `const { freePort } = await import(${JSON.stringify(join(import.meta.dir, "ports.ts"))}); console.log(freePort()); await Bun.sleep(${ms});`], {
    env: { ...process.env, INVINCIBLE_TEST_PORTS_FROM: String(from) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });

test("a port one test process was given is never given to another while the first lives, bound or not yet (two runs on one machine)", async () => {
  // Two processes, as two runs on one machine whose ports have met. Where the first starts asking, another holds the
  // port (this test, as a shared machine's other runs may): it is given a later one, and holds that unbound a while, as a
  // test does between choosing a node's port and starting it (a pairing, for fabric-door's second). The second starts
  // asking at that very port, so it meets the first's hold whatever else on the machine is taken: it is given another.
  const from = holdFor(process.pid);
  try {
    const first = asks(from);
    const one = await firstNumber(first.stdout);
    expect(one).not.toBe(from);
    expect(one >= TEST_PORTS.first && one <= TEST_PORTS.last).toBe(true);
    // Held by a file naming its process, while it lives.
    expect(readFileSync(join(HELD, String(one)), "utf8")).toBe(String(first.pid));
    const second = asks(one);
    const other = await firstNumber(second.stdout);
    expect(other).not.toBe(one);
    expect(readFileSync(join(HELD, String(other)), "utf8")).toBe(String(second.pid));
    await Promise.all([first.exited, second.exited]);
    // Each let go as its process ended (a script's; `bun test`'s are taken back).
    expect([existsSync(join(HELD, String(one))), existsSync(join(HELD, String(other)))]).toEqual([false, false]);
  } finally {
    try {
      unlinkSync(join(HELD, String(from)));
    } catch {
      /* gone already: what failed above says why */
    }
  }
});

test("a hold is taken back once its process has ended, or once it is older than a test takes to start a server", async () => {
  // One whose process has ended: its port is given again.
  const ended = Bun.spawn([process.execPath, "-e", "0"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await ended.exited;
  // (Made only where no hold is, never over one another process has, and where nothing is bound.)
  const from = holdFor(ended.pid, unbound);
  const again = asks(from, 0);
  expect(await firstNumber(again.stdout)).toBe(from);
  await again.exited;
  // One whose process lives but that is older than HOLD_MS: given again too (by then its server holds the port, or none does).
  const living = asks(somewhere(), 5000);
  const kept = await firstNumber(living.stdout);
  expect(readFileSync(join(HELD, String(kept)), "utf8")).toBe(String(living.pid));
  const then = (Date.now() - HOLD_MS - 60_000) / 1000;
  utimesSync(join(HELD, String(kept)), then, then);
  const taken = asks(kept, 0);
  expect(await firstNumber(taken.stdout)).toBe(kept);
  await taken.exited;
  living.kill();
  await living.exited;
});

test("a port given is held by no server: nothing answers on it until the test starts one there", async () => {
  const port = freePort();
  await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("mine") });
  try {
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("mine");
  } finally {
    server.stop(true);
  }
});
