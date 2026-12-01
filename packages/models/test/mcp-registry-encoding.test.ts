import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { measureImage } from "../src/index.ts";
import { join } from "node:path";
import { constants, createBrotliCompress, createGzip, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { spawned } from "../../../bench/spawned.ts";
import { CALLED_GZIP, PLAIN, THROUGH, TWO } from "./fixtures/layers.ts";
import { END, entry } from "./fixtures/tars.ts";

/*
 * What a registry answers is never decoded: a body of a few hundred bytes that expands to 400 MB is refused by its
 * content-encoding, before anything makes memory of it. Measured: each ask in a process of its own, and the most it held.
 */

const FIXTURE = join(import.meta.dir, "fixtures", "registry-bomb.ts");
const EXPANDS = 400 * 1024 * 1024;

/** 400 MB of zeros, compressed as it is made. */
async function bomb(zip: ReturnType<typeof createGzip> | ReturnType<typeof createBrotliCompress>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  zip.on("data", (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise((resolve) => zip.on("end", resolve));
  const zeros = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < EXPANDS / zeros.length; i++) if (!zip.write(zeros)) await new Promise((resolve) => zip.once("drain", resolve));
  zip.end();
  await ended;
  return new Uint8Array(Buffer.concat(chunks));
}

let bodies: Record<string, Uint8Array<ArrayBuffer>>;
let server: ReturnType<typeof Bun.serve>;
let encoding = "gzip";
const asked: (string | null)[] = [];

beforeAll(async () => {
  // (Brotli at its best packs 400 MB into no fewer bytes, in thirteen times as long.)
  bodies = { gzip: await bomb(createGzip()), br: await bomb(createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })) };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      asked.push(req.headers.get("accept-encoding"));
      const { pathname } = new URL(req.url);
      // (An image's manifest asks for a token; the token's answer is the body.)
      if (pathname.startsWith("/registry-1.docker.io/")) return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' } });
      return new Response(bodies[encoding], { headers: { "content-type": "application/json", "content-encoding": encoding } });
    },
  });
}, 60_000);
afterAll(() => server.stop(true));

describe("a registry's compressed answer", () => {
  for (const what of ["search", "server", "npm", "npm-latest", "pypi", "oci-token"]) {
    test(`${what}: refused by its encoding, in gzip and in brotli, with under 48 MB held`, async () => {
      for (encoding of ["gzip", "br"]) {
        expect(bodies[encoding]!.length).toBeLessThan(500 * 1024);
        const run = await spawned([process.execPath, FIXTURE, what, `http://127.0.0.1:${server.port}`], { timeout: 60_000 });
        const { said, grewMb } = JSON.parse(new TextDecoder().decode(run.stdout)) as { said: string; grewMb: number };
        expect([what, encoding, said]).toEqual([what, encoding, expect.stringContaining("encoded")]);
        expect([what, encoding, grewMb < 48 ? "under 48 MB" : `${grewMb} MB`]).toEqual([what, encoding, "under 48 MB"]);
      }
    }, 60_000);
  }

  test("the measure itself: one that is decoded shows as all it expands to, whatever the process that asked is", async () => {
    // (As heavy as a run of every test is, when it spawns this: none of that is the child's.)
    const heavy = Buffer.alloc(200 * 1024 * 1024, 1);
    for (encoding of ["gzip", "br"]) {
      const measured = async (what: string) => JSON.parse(new TextDecoder().decode((await spawned([process.execPath, FIXTURE, what, `http://127.0.0.1:${server.port}`], { timeout: 60_000 })).stdout)) as { said: string; grewMb: number };
      const decoded = await measured("decoded");
      expect([encoding, decoded.said, decoded.grewMb > 300 ? "over 300 MB" : `${decoded.grewMb} MB`]).toEqual([encoding, "it was read", "over 300 MB"]);
      const refused = await measured("npm");
      expect([encoding, refused.grewMb < 48 ? "under 48 MB" : `${refused.grewMb} MB`]).toEqual([encoding, "under 48 MB"]);
    }
    expect(heavy.length).toBe(200 * 1024 * 1024);
  }, 60_000);

  test("none is asked for: every ask says identity", () => {
    expect(asked.length).toBeGreaterThan(0);
    expect([...new Set(asked)]).toEqual(["identity"]);
  });
});

describe("an image's layers", () => {
  const sha = (bytes: Uint8Array | string) => `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  const CONFIG = JSON.stringify({ os: "linux", architecture: "amd64", config: { Env: ["PATH=/bin"], Labels: { "org.opencontainers.image.title": "Notes", maintainer: "someone" } }, rootfs: { type: "layers", diff_ids: [] } });
  type Layer = { body: Uint8Array<ArrayBuffer>; mediaType?: string; digest?: string; size?: number; more?: object };
  /** A registry that holds one image, of these layers; `serve` answers a blob another way; `as` makes its documents otherwise. */
  function image(layers: Layer[], serve?: (digest: string) => Response | null, elsewhere?: (url: string) => Response, as: { config?: string; child?: (made: string) => string; index?: (made: string, child: string) => string; configSize?: number; docs?: string[] } = {}) {
    const config = as.config ?? CONFIG;
    const made = JSON.stringify({ config: { digest: sha(config), size: as.configSize ?? Buffer.byteLength(config), mediaType: "application/vnd.oci.image.config.v1+json" }, layers: layers.map((l) => ({ digest: l.digest ?? sha(l.body), size: l.size ?? l.body.length, mediaType: l.mediaType ?? "application/vnd.oci.image.layer.v1.tar+gzip", ...l.more })) });
    const child = as.child?.(made) ?? made;
    const indexed = JSON.stringify({ manifests: [{ digest: sha("another"), platform: { os: "linux", architecture: "arm64" } }, { digest: sha(child), platform: { os: "linux", architecture: "amd64" } }] });
    const index = as.index?.(indexed, child) ?? indexed;
    const docs = new Map([index, child, ...(as.docs ?? [])].map((doc) => [sha(doc), doc]));
    const hosts: string[] = [];
    const fetcher = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      hosts.push(url.host);
      if (url.host !== "ghcr.io" && elsewhere) return elsewhere(input);
      const at = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/blobs/")) return at === sha(config) ? new Response(config) : (serve?.(at) ?? new Response(layers.find((l) => (l.digest ?? sha(l.body)) === at)!.body));
      return new Response(init?.method === "HEAD" ? null : (docs.get(at) ?? "{}"));
    }) as unknown as typeof fetch;
    return { fetcher, digest: sha(index), child: sha(child), hosts };
  }
  const gz = (tar: Uint8Array<ArrayBuffer>) => new Uint8Array(Bun.gzipSync(tar));
  /** A tar of these entries, as tar writes it; `type` and `size` are the header's own words, whatever its body is. */
  function tar(...entries: { name?: string; body?: string | number; type?: string; size?: number | Buffer }[]): Uint8Array<ArrayBuffer> {
    const blocks: Buffer[] = [];
    for (const e of entries) {
      const body = typeof e.body === "number" ? Buffer.alloc(e.body, "a") : Buffer.from(e.body ?? "");
      const head = Buffer.alloc(512);
      head.write(e.name ?? "a", 0, 100, "latin1");
      head.write("0000644\0", 100);
      if (typeof e.size === "object") e.size.copy(head, 124);
      else head.write(`${(e.size ?? body.length).toString(8).padStart(11, "0")}\0`, 124);
      head.write(e.type ?? "0", 156);
      head.write("ustar\0" + "00", 257);
      head.write("        ", 148);
      head.write(`${[...head].reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
      blocks.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    return new Uint8Array(Buffer.concat([...blocks, Buffer.alloc(1024)]));
  }
  const ask = (i: ReturnType<typeof image>, o: Partial<Parameters<typeof measureImage>[3]> = {}) => measureImage(i.fetcher, "ghcr.io/example/notes", i.digest, { arch: "amd64", allow: async () => true, ...o }).catch((error: Error) => error.message);

  test("are counted as they stream by, on the wire and unpacked, each held to its digest", async () => {
    const [a, b] = [gz(tar({ body: 5_000 })), tar({ body: 700 }, { name: "dir", type: "5" })];
    const [ofA, ofB] = [512 + 5_120 + 1024, 512 + 1024 + 512 + 1024];
    const both = image([{ body: a }, { body: b, mediaType: "application/vnd.oci.image.layer.v1.tar" }]);
    // (On a disk, by the block: where it comes to more than its tar does.)
    expect(await ask(both)).toEqual({ wire: a.length + b.length + CONFIG.length, unpacked: Math.max(ofA, 8_192) + Math.max(ofB, 8_192), manifest: both.child, labels: ["org.opencontainers.image.title", "maintainer"], runs: { entrypoint: [], cmd: [], env: [{ name: "PATH", value: "/bin" }] } });
    // (A layer twice comes once, and is unpacked twice.)
    expect(await ask(image([{ body: a }, { body: a }]))).toMatchObject({ wire: a.length + CONFIG.length, unpacked: 2 * Math.max(ofA, 8_192) });
  });

  test("one past its cap, of another digest, of a kind that isn't read, or no gzip at all is refused", async () => {
    const a = gz(tar({ body: 5_000 }));
    expect(await ask(image([{ body: a }]), { max: { wire: 1 << 20, unpacked: 4_999 } })).toContain("unpacks to over");
    // (A manifest that says a layer is small, and a layer that isn't.)
    expect(await ask(image([{ body: a, size: 1 }]), { max: { wire: a.length + CONFIG.length - 1, unpacked: 1 << 20 } })).toContain("is over");
    expect(await ask(image([{ body: a, size: a.length + 1 }]))).toContain("another size");
    expect(await ask(image([{ body: a, size: 1 << 30 }, { body: gz(tar({ body: "b" })), size: 1 }]))).toContain("is over");
    expect(await ask(image([{ body: a, digest: sha("other") }], () => new Response(a)))).toContain("gave another layer");
    expect(await ask(image([{ body: a, mediaType: "application/vnd.oci.image.layer.v1.tar+lzma" }]))).toContain("isn't read");
    expect(await ask(image([{ body: new Uint8Array(Buffer.from("not gzip")) }]))).toContain("can't be read");
    expect(await ask(image([{ body: a }], () => new Response(a, { headers: { "content-encoding": "gzip" } })))).toContain("encoded");
    const fine = image([{ body: a }]);
    expect(await measureImage(fine.fetcher, "ghcr.io/example/notes", sha("nothing here"), { arch: "amd64", allow: async () => true }).catch((e: Error) => e.message)).toContain("another manifest");
  });

  test("one whose files are larger on a disk than in it (sparse), that says another size than it holds, or of too many files is refused", async () => {
    const said = (...entries: Parameters<typeof tar>) => ask(image([{ body: gz(tar(...entries)) }]));
    expect(await said({ type: "S", body: 512 })).toContain("sparse");
    const pax = "22 GNU.sparse.major=1\n";
    for (const type of ["x", "g"]) expect([type, await said({ type, body: pax }, { body: 600 })]).toEqual([type, expect.stringContaining("sparse")]);
    // (A size in a pax record is the next file's; one past any image, or that isn't a number, is refused.)
    expect(await said({ type: "x", body: "12 size=700\n" }, { body: 700, size: 0 })).toMatchObject({ wire: expect.any(Number) });
    for (const size of ["20 size=99999999999\n", "11 size=-1\n", "12 size=0x9\n"]) expect([size, await said({ type: "x", body: size }, { body: 10, size: 0 })]).toEqual([size, expect.stringContaining("can't be read")]);
    const huge = Buffer.alloc(12);
    huge[0] = 0x80;
    huge[6] = 0x7f;
    expect(await said({ body: 10, size: huge })).toContain("can't be read");
    expect(await said({ type: "x", body: 2 * 1024 * 1024 }, { body: 1 })).toContain("too long");
    expect(await ask(image([{ body: gz(tar(...Array.from({ length: 40 }, () => ({ body: "" })))) }]), { max: { wire: 1 << 20, unpacked: 1 << 20, files: 39 } })).toContain("files");
    // (A layer's files again, where it is there twice.)
    expect(await ask(image([{ body: gz(tar(...Array.from({ length: 20 }, () => ({ body: "" })))) }, { body: gz(tar(...Array.from({ length: 20 }, () => ({ body: "" })))) }]), { max: { wire: 1 << 20, unpacked: 1 << 20, files: 39 } })).toContain("files");
    // Files of a byte are a block each: of 12 KB here, 40 KB there.
    const small = gz(tar(...Array.from({ length: 10 }, () => ({ body: "x" }))));
    expect(await ask(image([{ body: small }]), { max: { wire: 1 << 20, unpacked: 40_959 } })).toContain("unpacks to over");
    // Cut short: the file it was in never ended.
    expect(await ask(image([{ body: gz(tar({ body: 5_000 }).slice(0, 1_000)) }]))).toContain("can't be read");
  });

  test("a layer's bytes are what its manifest calls them, and no other reading of them is another's: no polyglot of a tar and a compression", async () => {
    const T = "application/vnd.oci.image.layer.v1.tar";
    const D = "application/vnd.docker.image.rootfs.diff.tar";
    const raw = tar({ body: 700 });
    const [gzipped, zstd] = [gz(raw), new Uint8Array(zstdCompressSync(raw))];
    const said = async (mediaType: string, body: Uint8Array<ArrayBuffer>) => ((r) => (typeof r === "string" ? r : "read"))(await ask(image([{ body, mediaType }])));
    // Each as it is, and as nothing else.
    for (const [mediaType, body] of [[T, raw], [D, raw], [`${T}+gzip`, gzipped], [`${D}.gzip`, gzipped], [`${T}+zstd`, zstd]] as const) expect([mediaType, await said(mediaType, body as Uint8Array<ArrayBuffer>)]).toEqual([mediaType, "read"]);
    for (const [mediaType, body] of [[T, gzipped], [T, zstd], [D, gzipped], [`${T}+gzip`, raw], [`${T}+gzip`, zstd], [`${T}+zstd`, raw], [`${T}+zstd`, gzipped]] as const) expect([mediaType, await said(mediaType, body as Uint8Array<ArrayBuffer>)]).toEqual([mediaType, expect.stringContaining("can't be read")]);
    // A plain tar whose first file's name begins as a zstd skippable frame does (Docker and containerd inflate what follows
    // it), or as any other compression does.
    for (let low = 0x50; low <= 0x5f; low++) {
      const name = `${String.fromCharCode(low)}\x2a\x4d\x18\x00\x04\x00\x00`;
      expect([low, await said(T, tar({ name, body: 700 }))]).toEqual([low, expect.stringContaining("can't be read")]);
    }
    for (const magic of ["\x1f\x8b\x08", "\x1f\x9d", "\x28\u00b5\x2f\u00fd", "BZh9", "\u00fd7zXZ", "\x04\x22\x4d\x18", "LZIP", "\u0089LZO", "PK\x03\x04"]) expect([magic, await said(T, tar({ name: magic, body: 700 }))]).toEqual([magic, expect.stringContaining("can't be read")]);
    // The skippable frame the other way: a zstd layer that begins with one.
    const skip = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 4, 0, 0, 0, 1, 2, 3, 4]);
    expect(await said(`${T}+zstd`, new Uint8Array(Buffer.concat([skip, zstd])))).toContain("can't be read");
  });

  test("nothing is placed through a link, of its own layer or of one before it", async () => {
    for (const [name, layer] of Object.entries(THROUGH)) expect([name, await ask(image([layer]))]).toEqual([name, expect.stringMatching(/placed through a link|a folder's and a link's/)]);
    const layer = (...entries: Buffer[]) => ({ body: gz(new Uint8Array(Buffer.concat([...entries, END]))) });
    const [link, through] = [layer(entry({ name: "s", type: "2", link: "t/a/b/c" })), layer(entry({ name: "s/f" }))];
    expect(await ask(image([link, through]))).toContain("placed through a link");
    expect(await ask(image([link, layer(entry({ name: "g" })), link, through]))).toContain("placed through a link");
    expect(await ask(image([through, link]))).toMatchObject({ unpacked: 2 * 4096 });
    expect(await ask(image([link, layer(entry({ name: "s", type: "5" }), entry({ name: "s/f" }))]))).toMatchObject({ unpacked: 4096 * 2 });
  });

  test("what its image runs is said: its Entrypoint, its Cmd and its variables, each whole; what can't be is refused", async () => {
    const of = (config: unknown) => ask(image([{ body: gz(tar({ body: "a" })) }], undefined, undefined, { config: JSON.stringify({ os: "linux", architecture: "amd64", config }) }));
    expect(await of({ Entrypoint: ["/bin/sh", "-c", "run  it\u202e"], Cmd: ["--all", ""], Env: ["PATH=/bin", "A=b=c", "EMPTY=", "NODE_OPTIONS=--require /x.js"] })).toMatchObject({
      runs: { entrypoint: ["/bin/sh", "-c", "run  it\u202e"], cmd: ["--all", ""], env: [{ name: "PATH", value: "/bin" }, { name: "A", value: "b=c" }, { name: "EMPTY", value: "" }, { name: "NODE_OPTIONS", value: "--require /x.js" }] },
    });
    for (const none of [null, undefined, {}, { Entrypoint: null, Cmd: null, Env: null }, { Entrypoint: [], Cmd: [], Env: [] }]) expect(await of(none)).toMatchObject({ runs: { entrypoint: [], cmd: [], env: [] } });
    // (A string, which Docker takes for one of it; another case, which is the same key to it; too much; a variable with no name.)
    for (const config of [{ Entrypoint: "/bin/sh" }, { entrypoint: ["/x"] }, { CMD: ["/x"] }, { env: ["A=b"] }, { Cmd: [1] }, { Env: ["NOEQUALS"] }, { Env: ["=x"] }, { Env: ["A B=x"] }, { Env: ["A\u200b=x"] }, { Env: ["A=1", "A=2"] }, { Env: Array.from({ length: 200 }, (_, i) => `A${i}=x`) }, { Cmd: Array.from({ length: 100 }, () => "x") }, { Entrypoint: ["x".repeat(20_000)] }, { Cmd: ["x".repeat(9_000), "y".repeat(9_000)] }]) {
      expect([JSON.stringify(config).slice(0, 40), await of(config)]).toEqual([JSON.stringify(config).slice(0, 40), expect.stringMatching(/can't be (read|shown)/)]);
    }
  });

  test("a layer again is the same again only where no link came between: what it places could go through one", async () => {
    const layer = (...entries: Buffer[]) => ({ body: gz(new Uint8Array(Buffer.concat([...entries, END]))) });
    const files = layer(...Array.from({ length: 20 }, (_, i) => entry({ name: `s/${i}/x/y/z` })));
    const link = layer(entry({ name: "s", type: "2", link: "t/a/b/c" }));
    const other = layer(entry({ name: "g" }));
    const empty = layer();
    const unlinked = layer(entry({ name: "k", type: "2", link: "t" }), entry({ name: "own" }));
    expect(await ask(image([files, link, files]))).toContain("a layer of it again");
    expect(await ask(image([files, unlinked, files]))).toContain("a layer of it again");
    expect(await ask(image([files, files, link, files]))).toContain("a layer of it again");
    // Again at once, or with no link between; one with a link of its own; and one that holds nothing, however often.
    const once = (await ask(image([files]))) as { unpacked: number };
    expect(await ask(image([files, files]))).toMatchObject({ unpacked: 2 * once.unpacked });
    expect(await ask(image([files, other, files]))).toMatchObject({ unpacked: 2 * once.unpacked + 1536 });
    expect(await ask(image([unlinked, unlinked, other, unlinked]))).toMatchObject({ unpacked: expect.any(Number) });
    expect(await ask(image([empty, files, empty, link, empty, empty]))).toMatchObject({ unpacked: expect.any(Number) });
  });

  test("N6: a layer of plainly named folders alone, as a WORKDIR makes, is the same again whatever came between; one with anything more to it isn't", async () => {
    const layer = (...entries: Buffer[]) => ({ body: gz(new Uint8Array(Buffer.concat([...entries, END]))) });
    const dir = (name: string) => entry({ name, type: "5" });
    const folders = layer(dir("./"), dir("app/"), dir("app/data/"), dir("app/data/in/"));
    const once = ((await ask(image([folders]))) as { unpacked: number }).unpacked;
    for (const [where, link] of Object.entries({ elsewhere: "s", "at one of them": "app/data", "at the first of them": "app" })) {
      const between = layer(entry({ name: link, type: "2", link: "t/a/b" }));
      const alone = ((await ask(image([between]))) as { unpacked: number }).unpacked;
      expect([where, await ask(image([folders, between, folders, folders]))]).toEqual([where, expect.objectContaining({ unpacked: 3 * once + alone })]);
    }
    // (A folder made for what is in it, a file, a link, a name that takes away, a record of them all, or a folder named after what is in it.)
    const link = layer(entry({ name: "s", type: "2", link: "t" }));
    const more: Record<string, ReturnType<typeof layer>> = {
      "a folder it doesn't name": layer(dir("app/"), dir("app/data/in/")),
      "a file": layer(dir("app/"), entry({ name: "app/a" })),
      "a link": layer(dir("app/"), entry({ name: "app/l", type: "2", link: "t" })),
      "a name that takes away": layer(dir("app/"), dir("app/.wh.data/")),
      "a folder's being opaque": layer(dir("app/"), entry({ name: "app/.wh..wh..opq" })),
      "a folder named after what is in it": layer(dir("app/data/"), dir("app/")),
      "a record of them all": layer(entry({ name: "pax", type: "g", body: "10 a=bcde\n" }), dir("app/")),
    };
    for (const [what, one] of Object.entries(more)) {
      expect([what, await ask(image([one, one]))]).toEqual([what, expect.objectContaining({ unpacked: expect.any(Number) })]);
      expect([what, await ask(image([one, link, one]))]).toEqual([what, expect.stringContaining("a layer of it again")]);
    }
  });

  test("each layer a tool makes is measured as what it unpacks to; each that is two things is refused", async () => {
    for (const [name, layer] of Object.entries(PLAIN)) {
      const asked = (files: number) => ask(image([layer]), { max: { wire: 1 << 22, unpacked: 1 << 30, files } });
      expect([name, await asked(layer.things)]).toEqual([name, expect.objectContaining({ wire: layer.body.length + CONFIG.length })]);
      expect([name, await asked(layer.things - 1)]).toEqual([name, expect.stringContaining("files")]);
    }
    for (const [name, layer] of Object.entries(TWO)) expect([name, await ask(image([layer]))]).toEqual([name, expect.stringContaining("can't be read")]);
    // (They are each two things: a compression's own reader takes the first of them whole, as a tar's does.)
    expect(zstdDecompressSync(TWO["a tar that is a zstd stream"]!.body).length).toBeGreaterThan(50 * 20_000);
    expect(Bun.gunzipSync(TWO["a tar that is a gzip stream"]!.body).length).toBe(512 + 512 + 1024);
    // (Called a gzip, the second is one to every reader: what is in it is what is measured.)
    expect(await ask(image([CALLED_GZIP]))).toMatchObject({ unpacked: 2 * 4096 });
  });

  test("the folders its files are in are counted, named in it or not, and no file is deeper than any is", async () => {
    const deep = (n: number, depth: number) => gz(tar(...Array.from({ length: n }, (_, i) => ({ name: `${Array.from({ length: depth }, (_, d) => `${i}-${d}`.slice(0, 1)).join("/")}/${i}`, body: "" }))));
    const asked = (body: Uint8Array<ArrayBuffer>, files: number) => ask(image([{ body }]), { max: { wire: 1 << 22, unpacked: 1 << 30, files } });
    // One file, forty folders deep: 41 of them. Named, they are counted once.
    expect(await asked(deep(1, 40), 41)).toMatchObject({ unpacked: 40 * 4096 });
    expect(await asked(deep(1, 40), 40)).toContain("files");
    const named = gz(tar({ name: "a", type: "5" }, { name: "./a/b/", type: "5" }, { name: "a/b/c", body: "x" }, { name: "/a/b/d", body: "x" }));
    expect(await asked(named, 4)).toMatchObject({ unpacked: 4 * 4096 });
    // Many, each in folders of its own.
    const apart = gz(tar(...Array.from({ length: 30 }, (_, i) => ({ name: `${i}/x/y/z/f`, body: "" }))));
    expect(await asked(apart, 150)).toMatchObject({ unpacked: 120 * 4096 });
    expect(await asked(apart, 149)).toContain("files");
    // Past any real depth, a name too long, and one that climbs out, are refused.
    expect(await asked(gz(tar({ name: "a/../../b", body: "" })), 10)).toContain("can't be read");
    const pax = (path: string) => {
      const rest = ` path=${path}\n`;
      let n = rest.length + 1;
      while (`${n}`.length + rest.length !== n) n = `${n}`.length + rest.length;
      return `${n}${rest}`;
    };
    expect(await asked(gz(tar({ type: "x", body: pax(`${"d/".repeat(90)}f`) }, { body: "" })), 91)).toMatchObject({ unpacked: 90 * 4096 });
    expect(await asked(gz(tar({ type: "x", body: pax(`${"d/".repeat(99)}f`) }, { body: "" })), 100)).toMatchObject({ unpacked: 99 * 4096 });
    for (const depth of [100, 1_990]) expect([depth, await asked(gz(tar({ type: "x", body: pax(`${"d/".repeat(depth)}f`) }, { body: "" })), 10_000)]).toEqual([depth, expect.stringContaining("can't be read")]);
    expect(await asked(gz(tar({ type: "x", body: pax("n".repeat(300)) }, { body: "" })), 10)).toContain("can't be read");
    // (A path is 4,096 characters at most, however few folders that is.)
    for (const [n, read] of [[16, true], [17, false]] as const) expect([n, (await asked(gz(tar({ type: "x", body: pax(Array(n).fill("n".repeat(250)).join("/")) }, { body: "" })), 100)).toString().includes("can't be read")]).toEqual([n, !read]);
    // (A layer's folders are its own: another layer's are made again in its place.)
    expect(await ask(image([{ body: apart }, { body: gz(tar({ name: "0/x/y/z/g", body: "" })) }]), { max: { wire: 1 << 22, unpacked: 1 << 30, files: 154 } })).toContain("files");
  });

  test("nothing of a layer is past what was counted: no bytes after it, and no second one another reader would go on to", async () => {
    const a = gz(tar({ body: 100 }));
    const more = new Uint8Array(Buffer.concat([a, Buffer.alloc(64), gz(tar({ body: 50_000 }))]));
    expect(await ask(image([{ body: more }]))).toContain("can't be read");
    expect(await ask(image([{ body: new Uint8Array(Buffer.concat([a, Buffer.alloc(64)])) }]))).toContain("can't be read");
    // (One right after another is the same stream to every reader: counted whole.)
    const two = new Uint8Array(Buffer.concat([new Uint8Array(Bun.gzipSync(tar({ body: 100 }).slice(0, 1024))), new Uint8Array(Bun.gzipSync(tar({ body: 8_000 })))]));
    expect(await ask(image([{ body: two }]))).toMatchObject({ unpacked: 12_288 });
  });

  test("what is measured is the one manifest that is pulled: no index under it, and no document another reader would read another way", async () => {
    const a = gz(tar({ body: 100 }));
    const nested = JSON.stringify({ manifests: [{ digest: sha("big"), platform: { os: "linux", architecture: "amd64" } }] });
    const as = (o: Parameters<typeof image>[3]) => ask(image([{ body: a }], undefined, undefined, o));
    // An index where a manifest should be, alone or beside the one that is measured.
    expect(await as({ docs: [nested], index: () => JSON.stringify({ manifests: [{ digest: sha(nested), platform: { os: "linux", architecture: "amd64" } }] }) })).toContain("can't be read");
    expect(await as({ child: () => JSON.stringify({ layers: [] }) })).toContain("can't be read");
    expect(await as({ child: (made) => made.replace('{"config"', '{"manifests":[],"config"') })).toContain("can't be read");
    expect(await as({ index: (made) => made.replace('{"manifests"', '{"layers":[],"manifests"') })).toContain("can't be read");
    // A key twice, or in another case (Go reads a key in any), is refused in each.
    expect(await as({ child: (made) => made.replace('"layers":', '"layers":[],"layers":') })).toContain("can't be read");
    for (const key of ["Layers", "LAYERS", "layer\u017f"]) expect([key, await as({ child: (made) => made.replace(/}$/, `,"${key}":[]}`) })]).toEqual([key, expect.stringContaining("can't be read")]);
    expect(await as({ index: (made) => made.replace(/}$/, ',"Manifests":[]}') })).toContain("can't be read");
    // A layer that names an address of its own, or is one for another system.
    expect(await ask(image([{ body: a, more: { urls: ["https://nas.example.test/x"] } }]))).toContain("can't be read");
    for (const mediaType of ["application/vnd.docker.image.rootfs.foreign.diff.tar.gzip", "application/vnd.oci.image.layer.nondistributable.v1.tar+gzip"]) expect([mediaType, await ask(image([{ body: a, mediaType }]))]).toEqual([mediaType, expect.stringContaining("isn't read")]);
    // It is the one of this kind of machine, by its own digest, that is pulled.
    const fine = image([{ body: a }]);
    expect(await ask(fine)).toMatchObject({ manifest: fine.child });
  });

  test("its config is read before it is pulled, bounded and held to its digest: an image that keeps a volume, or says it is this node's, is refused", async () => {
    const a = gz(tar({ body: 100 }));
    const config = (text: string, more: Parameters<typeof image>[3] = {}) => ask(image([{ body: a }], undefined, undefined, { config: text, ...more }));
    const of = (c: object) => JSON.stringify({ os: "linux", architecture: "amd64", config: c });
    expect(await config(of({ Volumes: { "/var/lib/x": {} } }))).toContain("keeps a volume");
    // (Docker reads a key in any case, and the entries of one given twice are both kept.)
    expect(await config(of({ volumes: { "/x": {} } }))).toContain("can't be read");
    expect(await config('{"os":"linux","architecture":"amd64","config":{"Volumes":{"/x":{}},"Volumes":{}}}')).toContain("can't be read");
    expect(await config('{"os":"linux","architecture":"amd64","config":{},"Config":{"Volumes":{"/x":{}}}}')).toContain("can't be read");
    expect(await config(of({ Volumes: {} }))).toMatchObject({ wire: expect.any(Number) });
    for (const label of ["dev.invincible", "dev.invincible.mcp", "Dev.Invincible.run"]) expect([label, await config(of({ Labels: { [label]: "x" } }))]).toEqual([label, expect.stringContaining("this node's own")]);
    expect(await config(of({ Labels: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`l${i}`, "x"])) }))).toContain("labels");
    expect(await config(of({ Labels: { "a=b": "x" } }))).toContain("labels");
    // (Its labels' own names are an image's to choose: two that differ in case are two, to Docker too.)
    expect(await config(of({ Labels: { Name: "a", name: "b", config: "c", Size: "d" } }))).toMatchObject({ labels: ["Name", "name", "config", "Size"] });
    expect(await config('{"os":"linux","architecture":"amd64","config":{"Labels":{"a":"1"},"labels":{"dev.invincible.mcp":"x"}}}')).toContain("can't be read");
    expect(await config(JSON.stringify({ os: "windows", architecture: "amd64", config: {} }))).toContain("linux");
    // Its size is what it says, and at most 1 MB: one that says 500 GB is never asked for.
    const asked: string[] = [];
    const huge = image([{ body: a }], undefined, undefined, { configSize: 500_000_000_000 });
    const watching = (async (input: string, init?: RequestInit) => (asked.push(input), huge.fetcher(input, init))) as unknown as typeof fetch;
    expect(await measureImage(watching, "ghcr.io/example/notes", huge.digest, { arch: "amd64", allow: async () => true }).catch((e: Error) => e.message)).toContain("config");
    expect(asked.filter((u) => u.includes("/blobs/"))).toEqual([]);
    expect(await config(CONFIG, { configSize: CONFIG.length - 1 })).toContain("config");
    const lies = image([{ body: a }], undefined, undefined, {});
    const other = (async (input: string, init?: RequestInit) => (input.includes(`/blobs/${sha(CONFIG)}`) ? new Response(CONFIG.replace("Notes", "Other")) : lies.fetcher(input, init))) as unknown as typeof fetch;
    expect(await measureImage(other, "ghcr.io/example/notes", lies.digest, { arch: "amd64", allow: async () => true }).catch((e: Error) => e.message)).toContain("config");
  });

  test("a layer kept elsewhere is read there once, at a name that is the internet's, with no token", async () => {
    const a = gz(tar({ body: 100 }));
    const to = (location: string) => image([{ body: a }], () => new Response(null, { status: 307, headers: { location } }));
    for (const location of ["http://cdn.example.test/x", "https://cdn.example.test:8443/x", "https://user@cdn.example.test/x", "nowhere"]) {
      const i = to(location);
      expect([location, await ask(i), i.hosts.filter((h) => h !== "ghcr.io")]).toEqual([location, expect.stringContaining("isn't read"), []]);
    }
    // (Read where it says, whole: a signed address is longer than any that is shown. Past 8 KB it is none.)
    const signed = `https://cdn.example.test/layer?Policy=${"p".repeat(900)}&Signature=${"s".repeat(900)}`;
    const kept = image([{ body: a }], () => new Response(null, { status: 307, headers: { location: signed } }), (url) => (url === signed ? new Response(a) : new Response(null, { status: 403 })));
    expect(await ask(kept)).toMatchObject({ wire: a.length + CONFIG.length });
    expect(await ask(to(`https://cdn.example.test/${"x".repeat(9_000)}`))).toContain("isn't read");
    const refused = to("https://nas.example.test/x");
    expect([await ask(refused, { allow: async () => false }), refused.hosts.includes("nas.example.test")]).toEqual([expect.stringContaining("isn't read"), false]);
  });

  test("one of 400 KB that unpacks to 400 MB is refused at its cap, with under 96 MB held", async () => {
    const child = JSON.stringify({ config: { digest: sha(CONFIG), size: CONFIG.length, mediaType: "application/vnd.oci.image.config.v1+json" }, layers: [{ digest: sha(bodies.gzip!), size: bodies.gzip!.length, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" }] });
    const registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname.includes("/blobs/") ? new Response(req.url.includes(sha(CONFIG)) ? CONFIG : bodies.gzip) : new Response(req.method === "HEAD" ? null : child)) });
    const run = await spawned([process.execPath, FIXTURE, "image", `http://127.0.0.1:${registry.port}`, sha(child)], { timeout: 60_000 });
    registry.stop(true);
    const { said, grewMb } = JSON.parse(new TextDecoder().decode(run.stdout)) as { said: string; grewMb: number };
    expect(said).toContain("unpacks to over 100 MB");
    expect(grewMb < 96 ? "under 96 MB" : `${grewMb} MB`).toBe("under 96 MB");
  }, 60_000);
});
