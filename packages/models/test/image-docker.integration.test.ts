import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { measureImage } from "../src/index.ts";
import { CALLED_GZIP, type Layer, PLAIN, THROUGH, TWO } from "./fixtures/layers.ts";

/*
 * What an image is measured as, held to what a real Docker unpacks of it: each layer served by a registry on this machine's
 * loopback, measured, then pulled by its digest, made into a container that never starts, and read back out of it. Opt-in
 * (INVINCIBLE_DOCKER_TESTS=1), on the machine the Docker daemon runs on (DOCKER_HOST chooses which: run it once for each
 * image store, containerd's and overlay2). A daemon in a VM is given this registry on its own loopback, by a port of
 * the VM's that is forwarded to one of this machine's (INVINCIBLE_LAYERS_PORTS=here:there). It starts nothing and makes no network, and removes each image it pulled.
 */
const enabled = process.env.INVINCIBLE_DOCKER_TESTS === "1";
const [here, there] = (process.env.INVINCIBLE_LAYERS_PORTS ?? "0:0").split(":").map(Number);
const sha = (data: string | Uint8Array) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

describe.if(enabled)("what an image is measured as, and what Docker unpacks", () => {
  const blobs = new Map<string, { body: string | Uint8Array<ArrayBuffer>; type: string }>();
  const run = `it-${Math.random().toString(36).slice(2, 10)}`;
  let server: ReturnType<typeof Bun.serve>;
  let root = "";
  let store = "";
  const spawn = async (...args: string[]) => {
    const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out.trim(), err: err.trim().replaceAll(/sha256:[0-9a-f]{64}/g, "sha256:…").slice(-240) };
  };
  const answer = (pathname: string, method: string): Response => {
    if (pathname === "/v2/") return new Response("{}");
    const found = blobs.get(pathname.split("/").pop()!);
    if (!found) return new Response(null, { status: 404 });
    const headers = { "content-type": found.type, "content-length": `${found.body.length}`, "docker-content-digest": sha(found.body) };
    return new Response(method === "HEAD" ? null : found.body, { headers });
  };
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "mcpl-"));
    server = Bun.serve({ port: here, hostname: "127.0.0.1", fetch: (req) => answer(new URL(req.url).pathname, req.method) });
    store = (await spawn("docker", "info", "--format", "{{.ServerVersion}} {{.Driver}} {{.DriverStatus}} {{.Architecture}}")).out;
  }, 30_000);
  afterAll(() => {
    server?.stop(true);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /** An image of this one layer, whose config says the layer unpacks to `diff`: in the registry, and its digest. */
  function image(layer: Layer, diff: string): string {
    const put = (body: string | Uint8Array<ArrayBuffer>, type: string) => {
      blobs.set(sha(body), { body, type });
      return { mediaType: type, digest: sha(body), size: body.length };
    };
    const arch = store.includes("aarch64") || store.includes("arm64") ? "arm64" : "amd64";
    const config = JSON.stringify({ architecture: arch, os: "linux", config: { Cmd: ["/x"] }, rootfs: { type: "layers", diff_ids: [diff] }, run, diff });
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: put(config, "application/vnd.oci.image.config.v1+json"), layers: [put(layer.body, layer.mediaType)] });
    const made = put(manifest, "application/vnd.oci.image.manifest.v1+json");
    const index = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [{ ...made, platform: { os: "linux", architecture: arch } }] });
    return put(index, "application/vnd.oci.image.index.v1+json").digest;
  }
  const measured = async (digest: string, files?: number) =>
    await measureImage((async (input: string, init?: RequestInit) => answer(new URL(input).pathname, init?.method ?? "GET")) as unknown as typeof fetch, "ghcr.io/example/layers", digest, {
      arch: store.includes("aarch64") || store.includes("arm64") ? "arm64" : "amd64",
      allow: async () => true,
      max: { wire: 1 << 24, unpacked: 1 << 30, files: files ?? 10_000 },
    }).catch((error: Error) => error.message);

  /** What Docker makes of it: what is under `c` in it, how many bytes and things, or why it won't have it. */
  async function unpacked(digest: string): Promise<{ bytes: number; things: number } | string> {
    const ref = `127.0.0.1:${there || server.port}/example/layers@${digest}`;
    const name = `${run}-${digest.slice(7, 19)}`;
    try {
      const pulled = await spawn("docker", "pull", "--quiet", ref);
      if (pulled.code !== 0) return pulled.err;
      const made = await spawn("docker", "create", "--name", name, "--network", "none", ref);
      if (made.code !== 0) return made.err;
      const dir = mkdtempSync(join(root, "c-"));
      const tar = join(dir, "c.tar");
      const exported = await spawn("docker", "export", "--output", tar, name);
      if (exported.code !== 0) return exported.err;
      await spawn("tar", "-C", dir, "-xf", tar, "c");
      const sum = { bytes: 0, things: 0 };
      const seen = new Set<number>();
      const walk = (path: string): void => {
        const at = lstatSync(path, { throwIfNoEntry: false });
        if (!at) return;
        sum.things++;
        if (at.isFile() && !seen.has(at.ino)) sum.bytes += at.size;
        seen.add(at.ino);
        if (!at.isDirectory()) return;
        chmodSync(path, 0o755); // (As it was made, it may not be gone into, nor removed after.)
        for (const child of readdirSync(path)) walk(join(path, child));
      };
      walk(join(dir, "c"));
      return sum;
    } finally {
      await spawn("docker", "rm", "--force", name);
      await spawn("docker", "image", "rm", "--force", ref);
    }
  }

  const plain = (layer: Layer): Uint8Array => (layer.mediaType.endsWith("zstd") ? zstdDecompressSync(layer.body) : layer.mediaType.endsWith("gzip") ? gunzipSync(layer.body) : layer.body);

  test("a layer a tool makes is unpacked to what it is measured as", async () => {
    console.log(store);
    for (const [name, layer] of Object.entries(PLAIN)) {
      const digest = image(layer, sha(plain(layer)));
      expect([name, await measured(digest, layer.things)]).toEqual([name, expect.objectContaining({ wire: expect.any(Number) })]);
      expect([name, await unpacked(digest)]).toEqual([name, { bytes: layer.bytes, things: layer.things }]);
    }
  }, 300_000);

  test("a layer that is two things is refused, whatever Docker makes of either", async () => {
    for (const [name, layer] of Object.entries(TWO)) {
      for (const [reading, read] of [["as it is", () => layer.body], ["as a gzip", () => gunzipSync(layer.body)], ["as a zstd", () => zstdDecompressSync(layer.body)]] as const) {
        let diff: string;
        try {
          diff = sha(read());
        } catch {
          continue;
        }
        const digest = image(layer, diff);
        expect([name, await measured(digest)]).toEqual([name, expect.stringContaining("can't be read")]);
        console.log(`${name}, ${reading}: ${JSON.stringify(await unpacked(digest))}`);
      }
    }
    // (What has its folders made through a link: refused, however few or many Docker makes.)
    for (const [name, layer] of Object.entries(THROUGH)) {
      const digest = image(layer, sha(gunzipSync(layer.body)));
      expect([name, await measured(digest)]).toEqual([name, expect.stringContaining("can't be read")]);
      console.log(`${name}: ${JSON.stringify(await unpacked(digest))}`);
    }
    // (What is a gzip by its name and its bytes, and a tar as well: Docker's gzip is the gzip measured.)
    const digest = image(CALLED_GZIP, sha(gunzipSync(CALLED_GZIP.body)));
    expect(await measured(digest)).toMatchObject({ unpacked: 2 * 4096 });
    expect(await unpacked(digest)).toEqual({ bytes: 10, things: 2 });
  }, 300_000);
});
