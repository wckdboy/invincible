import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { NetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasV6Loopback } from "../src/daemon.ts";
import { type HttpListener, type HttpServer, serveHttp } from "../src/http-listener.ts";
import { hosted, NO_ADDRESS, raw } from "./raw-http.ts";

/*
 * What every HTTP listener of the product's has (http-listener.ts): Bun's development error page, its own for a request
 * that failed (the failure's words, the lines of source around it and the paths of the files), is never answered.
 */

const root = mkdtempSync(join(tmpdir(), "http-listener-"));
const served: HttpServer[] = [];
afterAll(() => {
  for (const server of served) server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** A listener whose requests are answered by `fetch`: where it is, and what it says. */
function at(fetch: () => unknown, said: (line: string) => void = () => {}): NetConnectOpts & { host: string; port: number } {
  const server = serveHttp({ hostname: "127.0.0.1", port: 0, fetch: fetch as HttpListener["fetch"] }, said);
  served.push(server);
  return { host: "127.0.0.1", port: server.port! };
}
const INSIDE = "FAKE-inside /Users/nobody/secret.ts";

/** How another program listens: as a node does, as Bun does of itself, and as one that asks to share the port. */
const OTHERS = ["a node's", "Bun's own", "sharing"];
const LOOPBACK = hasV6Loopback() ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
const others: Bun.Subprocess[] = [];
afterAll(() => {
  for (const child of others) child.kill();
});
/** Another process that listens so, its port, or that it was refused it. (It ends with its input, so with this process.) */
async function other(hostname: string, port: number, how: string): Promise<string> {
  const code = `
    const { serveHttp } = await import(${JSON.stringify(join(import.meta.dir, "../src/http-listener.ts"))});
    const how = ${JSON.stringify(how)};
    const at = { hostname: ${JSON.stringify(hostname)}, port: ${port}, fetch: () => new Response(how) };
    try {
      const server = how === "a node's" ? serveHttp(at, () => {}) : Bun.serve(how === "sharing" ? { ...at, reusePort: true } : at);
      console.log(String(server.port));
    } catch {
      console.log("refused");
      process.exit(0);
    }
    await new Response(Bun.stdin.stream()).text();
    process.exit(0);`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  others.push(child);
  const reader = child.stdout.getReader();
  let said = "";
  while (!said.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    said += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  if (said.trim() === "refused") await child.exited;
  return said.trim();
}

const FAILS: [string, () => unknown][] = [
  ["it throws", () => { throw new Error(INSIDE); }],
  ["it rejects", async () => { throw new Error(INSIDE); }],
  ["it throws no error", () => { throw INSIDE; }],
  ["it throws nothing", () => { throw undefined; }],
  ["it throws what can't be said", () => { throw { toString: () => { throw new Error(INSIDE); } }; }],
  ["its answer was read already", async () => { const answer = new Response(INSIDE); await answer.text(); return answer; }],
];

describe("an HTTP listener", () => {
  test("a request that fails is a 500 with nothing in it, and is said once, in a line", async () => {
    for (const [what, fails] of FAILS) {
      const said: string[] = [];
      const answer = await raw(at(fails, (line) => void said.push(line)), hosted("127.0.0.1"));
      expect([what, answer.status, answer.body]).toEqual([what, 500, ""]);
      expect([what, /FAKE-inside|nobody|\.ts|<html/i.test(answer.head)]).toEqual([what, false]);
      expect([what, said.length]).toEqual([what, 1]);
      expect(said[0]).toMatch(/^error: a request to 127\.0\.0\.1:\d+ failed, and was answered 500: .+$/);
    }
    const said: string[] = [];
    const where = at(() => { throw new Error(`${INSIDE}\r\nmore\u0000${"x".repeat(5_000)}`); }, (line) => void said.push(line));
    expect((await raw(where, hosted("127.0.0.1"))).body).toBe("");
    expect(said).toEqual([`error: a request to 127.0.0.1:${where.port} failed, and was answered 500: ${`${INSIDE} more ${"x".repeat(5_000)}`.slice(0, 300)}`]);
  });

  test("a 500 is one too where it can't be said", async () => {
    const answer = await raw(at(() => { throw new Error(INSIDE); }, () => { throw new Error(INSIDE); }), hosted("127.0.0.1"));
    expect([answer.status, answer.body]).toEqual([500, ""]);
  });

  test("a request no address can be read from is a 400 before anything else, and isn't said", async () => {
    const said: string[] = [];
    let asked = 0;
    const where = at(() => (asked++, new Response("served")), (line) => void said.push(line));
    for (const [what, bytes] of NO_ADDRESS) {
      const answer = await raw(where, bytes);
      expect([what, answer.status, answer.body]).toEqual([what, 400, JSON.stringify({ error: "bad request" })]);
    }
    expect([asked, said]).toEqual([0, []]);
    expect([(await raw(where, hosted("127.0.0.1"))).body, asked]).toEqual(["served", 1]);
  });

  // (Told `development: false` alone, Bun shares the port of a listener with any other that asks to share it: 17b10e805,
  // 30 November 2026, until 1 December. Two processes, as two nodes are.)
  test.each(LOOPBACK)("%s: a port it holds is its own, and one another holds isn't taken: in another process, and one that asks to share it", async (hostname) => {
    const mine = serveHttp({ hostname, port: 0, fetch: () => new Response("mine") }, () => {});
    served.push(mine);
    for (const how of OTHERS) expect([how, await other(hostname, mine.port!, how)]).toEqual([how, "refused"]);
    for (const how of OTHERS) {
      const theirs = await other(hostname, 0, how);
      const port = Number(theirs);
      expect([how, port > 0]).toEqual([how, true]);
      let taken: HttpServer | null = null;
      try {
        taken = serveHttp({ hostname, port, fetch: () => new Response("mine") }, () => {});
      } catch {
        /* held: as it should be */
      }
      taken?.stop(true);
      expect([how, taken]).toEqual([how, null]);
      expect([how, await (await fetch(`http://${hostname === "::1" ? "[::1]" : hostname}:${port}`)).text()]).toEqual([how, how]);
    }
  }, 30_000);

  test("a Unix socket's is the same, by its path", async () => {
    const unix = join(root, "a.sock");
    const said: string[] = [];
    served.push(serveHttp({ unix, fetch: () => { throw new Error(INSIDE); } }, (line) => void said.push(line)));
    expect((await raw({ path: unix }, hosted("["))).status).toBe(400);
    const answer = await raw({ path: unix }, hosted("localhost"));
    expect([answer.status, answer.body, said]).toEqual([500, "", [`error: a request to ${unix} failed, and was answered 500: ${INSIDE}`]]);
  });

  test("what its listener was given is its server's: its body's limit, and the server itself", async () => {
    const server = serveHttp({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 4, fetch: async (req, server) => Response.json([await req.text(), server.requestIP(req)?.address]) }, () => {});
    served.push(server);
    const post = (body: string) => raw({ host: "127.0.0.1", port: server.port! }, `POST / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    expect((await post("four")).body).toBe(JSON.stringify(["four", "127.0.0.1"]));
    expect((await post("fives")).status).toBe(413);
  });
});
