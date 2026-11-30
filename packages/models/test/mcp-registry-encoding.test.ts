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
  function image(layers: { body: Uint8Array<ArrayBuffer>; mediaType?: string; digest?: string; size?: number }[], serve?: (digest: string) => Response | null) {
    const child = JSON.stringify({ layers: layers.map((l) => ({ digest: l.digest ?? sha(l.body), size: l.size ?? l.body.length, mediaType: l.mediaType ?? "application/vnd.oci.image.layer.v1.tar+gzip" })) });
    const index = JSON.stringify({ manifests: [{ digest: sha("another"), platform: { os: "linux", architecture: "arm64" } }, { digest: sha(child), platform: { os: "linux", architecture: "amd64" } }] });
    const hosts: string[] = [];
    const fetcher = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      hosts.push(url.host);
      const at = url.pathname.split("/").pop()!;
      if (url.pathname.includes("/blobs/")) return serve?.(at) ?? new Response(layers.find((l) => (l.digest ?? sha(l.body)) === at)!.body);
      const body = at === sha(index) ? index : at === sha(child) ? child : "{}";
      return new Response(init?.method === "HEAD" ? null : body);
    }) as unknown as typeof fetch;
    return { fetcher, digest: sha(index), hosts };
  }
  const gz = (text: string) => new Uint8Array(Bun.gzipSync(Buffer.from(text)));
  const ask = (i: ReturnType<typeof image>, o: Partial<Parameters<typeof measureImage>[3]> = {}) => measureImage(i.fetcher, "ghcr.io/example/notes", i.digest, { arch: "amd64", allow: async () => true, ...o }).catch((error: Error) => error.message);

  test("are counted as they stream by, on the wire and unpacked, each held to its digest", async () => {
    const [a, b] = [gz("a".repeat(5_000)), new Uint8Array(Buffer.from("b".repeat(700)))];
    expect(await ask(image([{ body: a }, { body: b, mediaType: "application/vnd.oci.image.layer.v1.tar" }]))).toEqual({ wire: a.length + 700, unpacked: 5_700 });
    expect(await ask(image([{ body: a }, { body: a }]))).toEqual({ wire: a.length, unpacked: 5_000 });
  });

  test("one past its cap, of another digest, of a kind that isn't read, or no gzip at all is refused", async () => {
    const a = gz("a".repeat(5_000));
    expect(await ask(image([{ body: a }]), { max: { wire: 1 << 20, unpacked: 4_999 } })).toContain("unpacks to over");
    // (A manifest that says a layer is small, and a layer that isn't.)
    expect(await ask(image([{ body: a, size: 1 }]), { max: { wire: a.length - 1, unpacked: 1 << 20 } })).toContain("is over");
    expect(await ask(image([{ body: a, size: 1 << 30 }, { body: gz("b"), size: 1 }]))).toContain("is over");
    expect(await ask(image([{ body: a, digest: sha("other") }], () => new Response(a)))).toContain("gave another layer");
    expect(await ask(image([{ body: a, mediaType: "application/vnd.oci.image.layer.v1.tar+lzma" }]))).toContain("isn't read");
    expect(await ask(image([{ body: new Uint8Array(Buffer.from("not gzip")) }]))).toContain("can't be read");
    expect(await ask(image([{ body: a }], () => new Response(a, { headers: { "content-encoding": "gzip" } })))).toContain("encoded");
    const fine = image([{ body: a }]);
    expect(await measureImage(fine.fetcher, "ghcr.io/example/notes", sha("nothing here"), { arch: "amd64", allow: async () => true }).catch((e: Error) => e.message)).toContain("another manifest");
  });

  test("a layer kept elsewhere is read there once, at a name that is the internet's, with no token", async () => {
    const a = gz("a".repeat(100));
    const to = (location: string) => image([{ body: a }], () => new Response(null, { status: 307, headers: { location } }));
    for (const location of ["http://cdn.example.test/x", "https://cdn.example.test:8443/x", "https://user@cdn.example.test/x", "nowhere"]) {
      const i = to(location);
      expect([location, await ask(i), i.hosts.filter((h) => h !== "ghcr.io")]).toEqual([location, expect.stringContaining("isn't read"), []]);
    }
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
