import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { constants, createBrotliCompress, createDeflate, createGzip, createZstdCompress } from "node:zlib";

/*
 * A small answer that unpacks to 100 MB, at each of the node's own readers (a forge's accounts and sign-in, a skill's
 * import, a file sent in Slack or Telegram, Easy Connect's lookups): each passes a cap on bytes, since Bun unpacks an answer
 * before its first byte is counted, so each asks for a plain one and refuses a packed one unread (the models package's
 * plain-answers.ts, whose own paths its own test holds). In a process of its own whose memory is measured
 * (compressed-answers-child.ts); nothing leaves this machine.
 */

const MB = 1024 * 1024;
const encodings = { gzip: () => createGzip({ level: 9 }), br: () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }), deflate: () => createDeflate({ level: 9 }), zstd: () => createZstdCompress() } as const;
const servers: ReturnType<typeof Bun.serve>[] = [];
const bombs: Record<string, number> = {};
/** The encodings each request for a packed answer said it takes. */
const asked = new Set<string | null>();
let plain = 0;

/** 100 MB of nothing, packed as it is made (never held whole here either). */
async function packed(kind: keyof typeof encodings): Promise<Uint8Array<ArrayBuffer>> {
  const through = encodings[kind]();
  const parts: Buffer[] = [];
  through.on("data", (part: Buffer) => parts.push(part));
  const ended = new Promise<void>((done, failed) => through.on("end", done).on("error", failed));
  const nothing = Buffer.alloc(MB);
  for (let i = 0; i < 100; i++) if (!through.write(nothing)) await new Promise((more) => through.once("drain", more));
  through.end();
  await ended;
  return new Uint8Array(Buffer.concat(parts));
}

beforeAll(async () => {
  for (const kind of Object.keys(encodings) as (keyof typeof encodings)[]) {
    const body = await packed(kind);
    expect(body.byteLength).toBeLessThan(110 * 1024);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        // (Where Telegram keeps a file is said plainly first: the file is what comes packed.)
        if (req.url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "photos/a.png" } });
        asked.add(req.headers.get("accept-encoding"));
        return new Response(body, { headers: { "content-type": "application/json", "content-encoding": kind } });
      },
    });
    servers.push(server);
    bombs[kind] = server.port!;
  }
  const small = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ error: "nothing here" }, { status: 400 }) });
  servers.push(small);
  plain = small.port!;
}, 120_000);
afterAll(() => {
  for (const server of servers) server.stop(true);
});

describe("a small answer that unpacks to 100 MB, at the node's own readers", () => {
  test("is refused by each, in each encoding Bun unpacks, its memory never spent", async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "compressed-answers-child.ts"), JSON.stringify({ plain, bombs })], { stdout: "pipe", stderr: "inherit", stdin: "ignore" });
    const said = JSON.parse(await new Response(child.stdout).text()) as { out: { path: string; encoding: string; grewMb: number; answered?: string; refused?: string }[]; grewMb: number };
    await child.exited;
    expect(said.out.filter((o) => !o.refused?.includes("compressed"))).toEqual([]);
    expect(said.out.length).toBe(6 * 4);
    // (Unpacked, as it was: 477 MB at its most. Refused: 1 MB.)
    expect(said.grewMb).toBeLessThan(64);
    expect([...asked]).toEqual(["identity"]);
  }, 120_000);
});
