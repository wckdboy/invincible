import { deflateRawSync, gzipSync, zstdCompressSync } from "node:zlib";
import { END, entry, long, pax } from "./tars.ts";

/*
 * Image layers as they may be made (mcp-registry-encoding.test.ts; image-docker.integration.test.ts pulls each into a real
 * Docker): the plain ones tools make, and the ones that are two things, a tar to one reader and a compression to another.
 * Each has a file or folder under `c/` for what it is meant to show, and `hidden` is what the other reading holds.
 */

export const TAR = "application/vnd.oci.image.layer.v1.tar";
export const DOCKER_TAR = "application/vnd.docker.image.rootfs.diff.tar";

export interface Layer {
  mediaType: string;
  body: Uint8Array<ArrayBuffer>;
}
const bytes = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);
const file = (name: string, n: number) => entry({ name, body: "x".repeat(n) });
const tar = (...parts: Buffer[]): Buffer => Buffer.concat([...parts, END]);

/** What tools make: read, and unpacked to what it is measured as (its files' bytes, and how many things they are on a disk). */
export const PLAIN: Record<string, Layer & { bytes: number; things: number }> = (() => {
  const some = tar(entry({ name: "c", type: "5" }), file("c/a", 700), file("c/b", 5_000), entry({ name: "c/l", type: "2", link: "a" }), entry({ name: "c/h", type: "1", link: "c/a" }));
  const deep = tar(file("c/x/y/z/a", 10), file("c/x/y/z/b", 10), file("c/w/v/a", 10));
  const named = tar(long(`c/${"n".repeat(150)}/${"m".repeat(149)}`), entry({ body: "x".repeat(30), magic: "gnu" }), pax({ path: `c/${"p".repeat(200)}/q` }), file("q", 40));
  return {
    "a plain tar": { mediaType: TAR, body: bytes(some), bytes: 5_700, things: 5 },
    "a plain tar, docker's": { mediaType: DOCKER_TAR, body: bytes(some), bytes: 5_700, things: 5 },
    gzip: { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(some)), bytes: 5_700, things: 5 },
    "gzip, docker's": { mediaType: `${DOCKER_TAR}.gzip`, body: bytes(gzipSync(some)), bytes: 5_700, things: 5 },
    "gzip, in two members": { mediaType: `${TAR}+gzip`, body: bytes(Buffer.concat([gzipSync(some.subarray(0, 1024)), gzipSync(some.subarray(1024))])), bytes: 5_700, things: 5 },
    zstd: { mediaType: `${TAR}+zstd`, body: bytes(zstdCompressSync(some)), bytes: 5_700, things: 5 },
    "folders made for what is in them": { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(deep)), bytes: 30, things: 9 },
    "long names": { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(named)), bytes: 70, things: 5 },
  };
})();

/** A zstd skippable frame of `n` bytes, its header. */
const skip = (n: number): Buffer => {
  const b = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
  b.writeUInt32LE(n, 4);
  return b;
};
/** A tar that is a zstd stream too: its first name begins as a skippable frame that goes on to a frame of `hidden`, in a file of it. */
function skipped(hidden: Buffer): Buffer {
  const frame = zstdCompressSync(hidden);
  const after = skip(0);
  const inside = Buffer.concat([frame, after]);
  const body = Buffer.alloc(Math.ceil(inside.length / 512) * 512);
  inside.copy(body);
  const second = entry({ name: "c/shown", body });
  const before = 512 + 512; // the first entry's header, and the second's
  const first = entry({ name: skip(before - 8).toString("latin1") });
  // (A name is written as UTF-8 and a header's checksum made of it: its raw bytes are put back, and the checksum again.)
  skip(before - 8).copy(first, 0);
  first.fill(0x20, 148, 156);
  first.write(`${[...first.subarray(0, 512)].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  const whole = Buffer.concat([first, second, END]);
  // What follows the hidden frame to the stream's end is one skippable frame.
  const at = before + frame.length;
  skip(whole.length - at - 8).copy(whole, at);
  return whole;
}

/** A tar that is a gzip stream too: its first name begins as a gzip header whose extra field goes on to a deflate of `inside`, in a file of it. */
function wrapped(shown: Buffer, inside: Buffer): Buffer {
  const deflated = deflateRawSync(inside);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(Bun.hash.crc32(inside), 0);
  trailer.writeUInt32LE(inside.length, 4);
  // (A second member, empty, whose own extra field is what the file is padded by: the stream ends where the tar does.)
  const empty = gzipSync(Buffer.alloc(0)).subarray(10);
  const member = (n: number) => Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 0xff, n & 255, n >> 8]), Buffer.alloc(n), empty]);
  const least = deflated.length + 8 + member(0).length;
  const size = Math.ceil(least / 512) * 512;
  const body = Buffer.concat([deflated, trailer, member(size - least)]);
  const first = entry({ name: "x" });
  const second = entry({ name: "c/gz", body });
  const extra = 512 + shown.length + 512 - 12; // to where the deflate begins: after the second's header
  Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 0xff, extra & 255, extra >> 8]).copy(first, 0);
  first.fill(0x20, 148, 156);
  first.write(`${[...first.subarray(0, 512)].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([first, shown, second]);
}

const FIFTY = Buffer.concat(Array.from({ length: 50 }, (_, i) => file(`c/hidden-${i}`, 100)));
const LITTLE = tar(file("c/little", 10));
/** A gzip that is a tar too, called a gzip: to every reader it is the gzip. */
export const CALLED_GZIP: Layer = { mediaType: `${TAR}+gzip`, body: bytes(wrapped(FIFTY, LITTLE)) };

/** Two things each, or called another thing than it is: refused, and what Docker makes of each is the integration test's to say. */
export const TWO: Record<string, Layer> = (() => {
  const hidden = tar(...Array.from({ length: 50 }, (_, i) => file(`c/hidden-${i}`, 20_000)));
  return {
    "a tar that is a zstd stream": { mediaType: TAR, body: bytes(skipped(hidden)) },
    "the same, docker's": { mediaType: DOCKER_TAR, body: bytes(skipped(hidden)) },
    "a tar that is a gzip stream": { mediaType: TAR, body: bytes(wrapped(FIFTY, LITTLE)) },
    "a gzip called a tar": { mediaType: TAR, body: bytes(gzipSync(hidden)) },
    "a zstd called a gzip": { mediaType: `${TAR}+gzip`, body: bytes(zstdCompressSync(hidden)) },
    "a tar called a gzip": { mediaType: `${TAR}+gzip`, body: bytes(hidden) },
  };
})();

const FAR = Array.from({ length: 40 }, (_, i) => `${i}`).join("/");
/** Each makes more folders than it names, by a link to where nothing is: refused, as what is placed through a link is. */
export const THROUGH: Record<string, Layer> = {
  "a file through a link": { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(tar(entry({ name: "c", type: "5" }), entry({ name: "c/s", type: "2", link: `t/${FAR}` }), file("c/s/f", 1)))) },
  "a file through a hard link to a link": { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(tar(entry({ name: "c", type: "5" }), entry({ name: "c/s", type: "2", link: `t/${FAR}` }), entry({ name: "c/h", type: "1", link: "c/s" }), file("c/h/f", 1)))) },
  "a file through a folder that is a link since": { mediaType: `${TAR}+gzip`, body: bytes(gzipSync(tar(file("c/s/e", 1), entry({ name: "c/s", type: "2", link: `t/${FAR}` }), file("c/s/f", 1)))) },
};
