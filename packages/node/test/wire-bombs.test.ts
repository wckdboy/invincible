import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { canonicalResource, clientWords, metadataUrlProblem, nestsWithin, redirectProblem, redirectRegistered, sameOrigin } from "@invincible/core";
import type { Apps } from "../src/apps.ts";
import { AuthServer } from "../src/auth-server.ts";
import { serveMcp } from "../src/mcp-remote.ts";
import { Database } from "bun:sqlite";

/*
 * Bytes a stranger compressed, and text a stranger wrote to be slow to read (the A2A re-review, 30 November 2026). Bun's
 * fetch decodes gzip and brotli before any byte cap counts: 317 bytes of brotli are 400 MB in memory. So what is fetched is
 * taken as it was sent and refused if it is encoded, and a request whose body is encoded is a 415. The memory is a child
 * process's own, measured there, so nothing else of the suite's is counted in it.
 */

const root = mkdtempSync(join(tmpdir(), "invincible-bombs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SIZE = 200 * 1024 * 1024;
const bomb = (how: "br" | "gzip"): Uint8Array<ArrayBuffer> => {
  const zero = Buffer.alloc(SIZE, 32);
  return new Uint8Array(how === "br" ? brotliCompressSync(zero, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_LGWIN]: 24 } }) : gzipSync(zero, { level: 6 }));
};

/** A script run in a process of its own against a host that answers with the bomb: what it prints, and how much it grew. */
async function apart(script: string, at: string): Promise<{ said: string; grewMb: number }> {
  const file = join(root, `${crypto.randomUUID()}.ts`);
  writeFileSync(
    file,
    `const at = process.argv[2]; const rss = () => process.memoryUsage().rss; Bun.gc(true); const from = rss(); let peak = from; const watch = setInterval(() => (peak = Math.max(peak, rss())), 1);
    ${script}
    await Bun.sleep(200); peak = Math.max(peak, rss()); clearInterval(watch); console.log(JSON.stringify({ said, grewMb: Math.round((peak - from) / 1048576) })); process.exit(0);`,
  );
  const child = Bun.spawn([process.execPath, file, at], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (!out.trim()) throw new Error(err.slice(0, 800));
  return JSON.parse(out.trim().split("\n").at(-1)!) as { said: string; grewMb: number };
}

function host(how: "br" | "gzip") {
  const body = bomb(how);
  const seen: (string | null)[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (seen.push(req.headers.get("accept-encoding")), new Response(body, { headers: { "content-type": "application/json", "content-encoding": how } })) });
  return { server, seen, at: `http://127.0.0.1:${server.port}` };
}

const src = (file: string) => JSON.stringify(join(import.meta.dir, "../src", file));

for (const how of ["br", "gzip"] as const) {
  test(`a metadata document of ${how} that is 200 MB unpacked is refused, and the process doesn't grow with it`, async () => {
    const { server, seen, at } = host(how);
    try {
      const { said, grewMb } = await apart(
        `const { AuthServer } = await import(${src("auth-server.ts")}); const { Database } = await import("bun:sqlite");
        const auth = new AuthServer({ db: new Database(":memory:"), origin: () => "https://node.example.test", on: () => true, resources: [{ path: "/mcp", scopes: ["mind:read"], waiting: [] }], consentPath: (id) => id, lookup: async () => ["203.0.113.7"], fetch: (url, init) => fetch(at, { ...init, tls: undefined }) });
        Bun.gc(true); peak = rss(); const before = peak;
        const said = await auth.client("https://app.example.test/client.json").then(() => "taken", (e) => e.message);
        if (peak - before < 0) peak = before;`,
        at,
      );
      expect(said).toContain("compressed");
      expect(grewMb).toBeLessThan(120);
      expect(seen).toEqual(["identity"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test(`a provider's keys of ${how} that are 200 MB unpacked are refused, and the process doesn't grow with them`, async () => {
    const { server, seen, at } = host(how);
    try {
      const { said, grewMb } = await apart(
        `const { JwksCache } = await import(${src("jwks.ts")});
        const cache = new JwksCache({ fetch: (url, init) => fetch(at, init) });
        const said = await cache.fetchKeys("google", "https://keys.example.test/certs", false).then(() => "taken", (e) => e.message);`,
        at,
      );
      expect(said).not.toBe("taken");
      expect(grewMb).toBeLessThan(120);
      expect(seen).toEqual(["identity"]);
    } finally {
      server.stop(true);
    }
  }, 30_000);
}

test("a request with an encoded body is a 415 at /mcp and at each OAuth endpoint that reads one; identity, or none, isn't", async () => {
  const auth = new AuthServer({ db: new Database(":memory:"), origin: () => "https://node.example.test", on: () => true, resources: [{ path: "/mcp", scopes: ["mind:read"], waiting: [] }], consentPath: (id) => id });
  const oauth = async (path: string, encoding: string | null) => (await auth.handle(new Request(`https://node.example.test${path}`, { method: "POST", headers: { "content-type": path === "/oauth/register" ? "application/json" : "application/x-www-form-urlencoded", ...(encoding ? { "content-encoding": encoding } : {}) }, body: "{}" }), path, "198.51.100.1"))!.status;
  const mcp = async (encoding: string | null) =>
    (await serveMcp(new Request("https://node.example.test/mcp", { method: "POST", headers: { authorization: `Bearer apa_${"A".repeat(43)}`, "content-type": "application/json", ...(encoding ? { "content-encoding": encoding } : {}) }, body: "{}" }), {
      auth: { verify: () => ({ ok: true, grant: { id: "x" } }), resourceMetadataUrl: () => "" } as unknown as AuthServer,
      apps: { on: () => true, count: () => null } as unknown as Apps,
      origin: () => "https://node.example.test",
      version: "0",
      toolsOf: () => [],
      api: () => ({ call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) }),
      policy: () => "",
    })).status;
  for (const encoding of ["gzip", "br", "deflate", "zstd", "GZIP", "identity, br", "x-unknown"]) {
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke"]) expect([encoding, path, await oauth(path, encoding)]).toEqual([encoding, path, 415]);
    expect([encoding, await mcp(encoding)]).toEqual([encoding, 415]);
  }
  for (const encoding of [null, "identity", "Identity"]) {
    expect(await mcp(encoding)).toBe(400);
    expect(await oauth("/oauth/register", encoding)).toBe(400);
  }
});

test("text a stranger wrote is read in time that grows with its length alone: a megabyte of the worst of each, at once", async () => {
  const n = 1_000_000;
  const worst: [string, () => unknown][] = [
    ["spaces, then a letter", () => clientWords(`${" ".repeat(n)}x`)],
    ["joiners", () => clientWords("\u200d".repeat(n))],
    ["a loopback redirect of slashes", () => redirectRegistered(["http://127.0.0.1/cb"], `http://127.0.0.1:1${"/".repeat(n)}#`)],
    ["a redirect of colons", () => redirectRegistered(["http://127.0.0.1/cb"], `http://127.0.0.1${":1".repeat(n / 2)}`)],
    ["a redirect's dots", () => redirectProblem(`https://app.example.test/${".".repeat(n)}`)],
    ["a client_id's dot segments", () => metadataUrlProblem(`https://app.example.test${"/..a".repeat(n / 4)}`)],
    ["a resource's slashes", () => canonicalResource(`https://node.example.test/${"/".repeat(n)}x`)],
    ["an Origin's dots", () => sameOrigin(`https://node.example.test${".".repeat(n)}x`, "https://node.example.test")],
    ["an Origin's spaces", () => sameOrigin(`${" ".repeat(n)}x`, "https://node.example.test")],
    ["brackets in an unended string", () => nestsWithin(`"${"[\\\\".repeat(n / 3)}`, 32)],
  ];
  for (const [what, read] of worst) {
    const from = performance.now();
    read();
    expect([what, performance.now() - from < 1_500]).toEqual([what, true]);
  }
});
