import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { measureImage } from "../src/index.ts";
import { join } from "node:path";
import { createBrotliCompress, createGzip } from "node:zlib";
import { spawned } from "../../../bench/spawned.ts";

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
  bodies = { gzip: await bomb(createGzip()), br: await bomb(createBrotliCompress()) };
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

  test("none is asked for: every ask says identity", () => {
    expect(asked.length).toBeGreaterThan(0);
    expect([...new Set(asked)]).toEqual(["identity"]);
  });
});

describe("an image's layers", () => {
  const sha = (bytes: Uint8Array | string) => `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
  /** A registry that holds one image, of these layers; `serve` answers a blob another way. */
  function image(layers: { body: Uint8Array<ArrayBuffer>; mediaType?: string; digest?: string; size?: number }[], serve?: (digest: string) => Response | null, elsewhere?: (url: string) => Response) {
    const child = JSON.stringify({ layers: layers.map((l) => ({ digest: l.digest ?? sha(l.body), size: l.size ?? l.body.length, mediaType: l.mediaType ?? "application/vnd.oci.image.layer.v1.tar+gzip" })) });
    const index = JSON.stringify({ manifests: [{ digest: sha("another"), platform: { os: "linux", architecture: "arm64" } }, { digest: sha(child), platform: { os: "linux", architecture: "amd64" } }] });
    const hosts: string[] = [];
    const fetcher = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      hosts.push(url.host);
      if (url.host !== "ghcr.io" && elsewhere) return elsewhere(input);
      const at = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/blobs/")) return serve?.(at) ?? new Response(layers.find((l) => (l.digest ?? sha(l.body)) === at)!.body);
      const body = at === sha(index) ? index : at === sha(child) ? child : "{}";
      return new Response(init?.method === "HEAD" ? null : body);
    }) as unknown as typeof fetch;
    return { fetcher, digest: sha(index), hosts };
  }
  const gz = (tar: Uint8Array<ArrayBuffer>) => new Uint8Array(Bun.gzipSync(tar));
  /** A tar of these entries, as tar writes it; `type` and `size` are the header's own words, whatever its body is. */
  function tar(...entries: { name?: string; body?: string | number; type?: string; size?: number | Buffer }[]): Uint8Array<ArrayBuffer> {
    const blocks: Buffer[] = [];
    for (const e of entries) {
      const body = typeof e.body === "number" ? Buffer.alloc(e.body, "a") : Buffer.from(e.body ?? "");
      const head = Buffer.alloc(512);
      head.write(e.name ?? "a", 0);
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
    expect(await ask(image([{ body: a }, { body: b, mediaType: "application/vnd.oci.image.layer.v1.tar" }]))).toEqual({ wire: a.length + b.length, unpacked: ofA + ofB });
    expect(await ask(image([{ body: a }, { body: a }]))).toEqual({ wire: a.length, unpacked: ofA });
  });

  test("one past its cap, of another digest, of a kind that isn't read, or no gzip at all is refused", async () => {
    const a = gz(tar({ body: 5_000 }));
    expect(await ask(image([{ body: a }]), { max: { wire: 1 << 20, unpacked: 4_999 } })).toContain("unpacks to over");
    // (A manifest that says a layer is small, and a layer that isn't.)
    expect(await ask(image([{ body: a, size: 1 }]), { max: { wire: a.length - 1, unpacked: 1 << 20 } })).toContain("is over");
    expect(await ask(image([{ body: a, size: 1 << 30 }, { body: gz(tar({ body: "b" })), size: 1 }]))).toContain("is over");
    expect(await ask(image([{ body: a, digest: sha("other") }], () => new Response(a)))).toContain("gave another layer");
    expect(await ask(image([{ body: a, mediaType: "application/vnd.oci.image.layer.v1.tar+lzma" }]))).toContain("isn't read");
    expect(await ask(image([{ body: new Uint8Array(Buffer.from("not gzip")) }]))).toContain("can't be read");
    expect(await ask(image([{ body: a }], () => new Response(a, { headers: { "content-encoding": "gzip" } })))).toContain("encoded");
    const fine = image([{ body: a }]);
    expect(await measureImage(fine.fetcher, "ghcr.io/example/notes", sha("nothing here"), { arch: "amd64", allow: async () => true }).catch((e: Error) => e.message)).toContain("another manifest");
  });

  test("what Docker makes of a layer is what is counted: by what its bytes are, whatever its manifest calls it", async () => {
    // (Docker looks at a layer's first bytes: a gzip called a plain tar is inflated all the same.)
    const a = gz(tar({ body: 50_000 }));
    expect(await ask(image([{ body: a, mediaType: "application/vnd.oci.image.layer.v1.tar" }]), { max: { wire: 1 << 20, unpacked: 49_999 } })).toContain("unpacks to over");
    expect(await ask(image([{ body: tar({ body: 700 }) }]))).toEqual({ wire: 512 + 1024 + 1024, unpacked: 512 + 1024 + 1024 });
    for (const [magic, name] of [["BZh91AY", "bzip2"], ["\u00fd7zXZ\0", "xz"]] as const) expect([name, await ask(image([{ body: new Uint8Array(Buffer.from(magic + "x".repeat(600), "latin1")), mediaType: "application/vnd.oci.image.layer.v1.tar" }]))]).toEqual([name, expect.stringContaining("can't be read")]);
  });

  test("one whose files are larger on a disk than in it (sparse), that says another size than it holds, or of too many files is refused", async () => {
    const said = (...entries: Parameters<typeof tar>) => ask(image([{ body: gz(tar(...entries)) }]));
    expect(await said({ type: "S", body: 512 })).toContain("sparse");
    const pax = "25 GNU.sparse.major=1\n";
    for (const type of ["x", "g"]) expect([type, await said({ type, body: pax }, { body: 600 })]).toEqual([type, expect.stringContaining("sparse")]);
    // (A size in a pax record is the next file's; one past any image, or that isn't a number, is refused.)
    expect(await said({ type: "x", body: "12 size=700\n" }, { body: 700, size: 0 })).toMatchObject({ wire: expect.any(Number) });
    for (const size of ["20 size=99999999999\n", "11 size=-1\n", "12 size=0x9\n"]) expect([size, await said({ type: "x", body: size }, { body: 10, size: 0 })]).toEqual([size, expect.stringContaining("can't be read")]);
    const huge = Buffer.alloc(12);
    huge[0] = 0x80;
    huge[6] = 0x7f;
    expect(await said({ body: 10, size: huge })).toContain("can't be read");
    expect(await said({ type: "x", body: 2 * 1024 * 1024 }, { body: 1 })).toContain("can't be read");
    expect(await ask(image([{ body: gz(tar(...Array.from({ length: 40 }, () => ({ body: "" })))) }]), { max: { wire: 1 << 20, unpacked: 1 << 20, files: 39 } })).toContain("files");
    // Cut short: the file it was in never ended.
    expect(await ask(image([{ body: gz(tar({ body: 5_000 }).slice(0, 1_000)) }]))).toContain("can't be read");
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
    expect(await ask(kept)).toMatchObject({ wire: a.length });
    expect(await ask(to(`https://cdn.example.test/${"x".repeat(9_000)}`))).toContain("isn't read");
    const refused = to("https://nas.example.test/x");
    expect([await ask(refused, { allow: async () => false }), refused.hosts.includes("nas.example.test")]).toEqual([expect.stringContaining("isn't read"), false]);
  });

  test("one of 400 KB that unpacks to 400 MB is refused at its cap, with under 96 MB held", async () => {
    const child = JSON.stringify({ layers: [{ digest: sha(bodies.gzip!), size: bodies.gzip!.length, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" }] });
    const registry = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname.includes("/blobs/") ? new Response(bodies.gzip) : new Response(req.method === "HEAD" ? null : child)) });
    const run = await spawned([process.execPath, FIXTURE, "image", `http://127.0.0.1:${registry.port}`, sha(child)], { timeout: 60_000 });
    registry.stop(true);
    const { said, grewMb } = JSON.parse(new TextDecoder().decode(run.stdout)) as { said: string; grewMb: number };
    expect(said).toContain("unpacks to over 100 MB");
    expect(grewMb < 96 ? "under 96 MB" : `${grewMb} MB`).toBe("under 96 MB");
  }, 60_000);
});
