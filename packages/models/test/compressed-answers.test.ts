import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { constants, createBrotliCompress, createDeflate, createGzip, createZstdCompress } from "node:zlib";
import { join } from "node:path";
import { buildRequest, ConnectorManifest, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { sendConnectorRequest } from "../src/index.ts";
import { plainly } from "../src/plain-answers.ts";

/*
 * A small answer that unpacks to 100 MB (102 KB of gzip, 172 bytes of brotli) used to be unpacked by Bun before a cap
 * counted its first byte: 317 bytes of brotli once took a process from 43 MB to 1 GB. So a server that isn't your own is
 * asked for plain answers, its bytes are never unpacked, and one that packs them all the same is refused before a byte is
 * read. Each way the models package asks a server, in a process of its own whose memory is measured
 * (compressed-answers-child.ts); nothing leaves this machine.
 */

const MB = 1024 * 1024;
const encodings = { gzip: () => createGzip({ level: 9 }), br: () => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }), deflate: () => createDeflate({ level: 9 }), zstd: () => createZstdCompress() } as const;
const servers: ReturnType<typeof Bun.serve>[] = [];
const bombs: Record<string, number> = {};
/** The encodings each request said it takes. */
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

interface Said {
  out: { path: string; encoding: string; grewMb: number; answered?: string; refused?: string }[];
  beforeMb: number;
  grewMb: number;
}

describe("a small answer that unpacks to 100 MB", () => {
  test("is refused on every path, in each encoding Bun unpacks, its memory never spent", async () => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "compressed-answers-child.ts"), JSON.stringify({ plain, bombs })], { stdout: "pipe", stderr: "inherit", stdin: "ignore" });
    const said = JSON.parse(await new Response(child.stdout).text()) as Said;
    await child.exited;
    expect(said.out.filter((o) => !o.refused?.includes("compressed"))).toEqual([]);
    expect(said.out.length).toBe(13 * 4);
    // (Unpacked, as it was: 4 GB at its most. Refused: 1 MB.)
    expect(said.grewMb).toBeLessThan(64);
    expect([...asked]).toEqual(["identity"]);
  }, 120_000);
});

describe("plain answers", () => {
  test("one that says it is plain, or says nothing, is taken as it came; a packed one's own words are never quoted", async () => {
    const answers = (headers: Record<string, string>) => plainly((async () => new Response("hi", { headers })) as unknown as typeof fetch)("https://a.example.test/");
    expect(await (await answers({})).text()).toBe("hi");
    expect(await (await answers({ "content-encoding": "identity" })).text()).toBe("hi");
    for (const encoding of ["gzip", "GZIP", "br", "identity, gzip", "x-of-its-own"]) await expect(answers({ "content-encoding": encoding })).rejects.toThrow(/^the answer came compressed, which it was asked not to: refused before it was read$/);
  });

  test("an HTTP connector's answer that comes packed isn't read, and isn't ok; its status is said as it was, as what was asked may have been done", async () => {
    const identity = newNodeIdentity();
    const store = new LedgerStore(":memory:");
    foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
    const forge = ConnectorManifest.parse({ id: "forge", label: "Forge", origin: "https://api.forge.test", tools: { say: { description: "say", method: "POST", path: "/say", class: "outward" } } });
    let dropped = false;
    const fetch = (async () => new Response(new ReadableStream({ cancel: () => void (dropped = true) }), { status: 201, headers: { "content-encoding": "br" } })) as unknown as typeof globalThis.fetch;
    const result = await sendConnectorRequest({ vault: new Vault(store, identity), fetch }, forge, buildRequest(forge, "say", {}));
    expect(result).toMatchObject({ ok: false, status: 201, truncated: true, body: "[Forge: the answer came compressed, which it was asked not to: refused before it was read]" });
    expect(dropped).toBe(true);
  });

  test("the request's own headers, however they're given, go as they were, with the one it adds", async () => {
    const seen: Headers[] = [];
    const base = plainly((async (_: unknown, init?: RequestInit) => (seen.push(new Headers(init?.headers)), new Response(null))) as unknown as typeof fetch);
    for (const headers of [{ "x-api-key": "k", "Accept-Encoding": "gzip" }, new Headers({ "x-api-key": "k", "accept-encoding": "gzip" }), [["x-api-key", "k"]] as [string, string][]]) await base("https://a.example.test/", { headers });
    await base(new Request("https://a.example.test/", { headers: { "x-api-key": "k" } }));
    await base("https://a.example.test/");
    expect(seen.map((h) => [h.get("x-api-key"), h.get("accept-encoding")])).toEqual([["k", "identity"], ["k", "identity"], ["k", "identity"], ["k", "identity"], [null, "identity"]]);
  });
});
