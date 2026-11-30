import { describe, expect, test } from "bun:test";
import { TarWalk } from "../src/tar-walk.ts";
import GO from "./fixtures/tars-go.json" with { type: "json" };
import { THROUGH } from "./fixtures/layers.ts";
import { END, entry, long, pax, TARS } from "./fixtures/tars.ts";

/*
 * What a layer's tar would take on a disk (tar-walk.ts), held to what Go's archive/tar makes of the same bytes, which is
 * how Docker reads them (fixtures/tars-go.json): whatever is not refused holds exactly the entries and bytes Go reads.
 */

const go = GO as Record<string, { bytes: number; files: number; made: number; error?: string }>;

/** The walk over a tar, in pieces of `step` bytes: why it was refused (null: it wasn't), how many things it puts on a disk and their bytes. */
function walked(tar: Uint8Array, step = tar.length): { why: string | null; things: number; bytes: number; disk: number } {
  let things = 0;
  const walk = new TarWalk((n) => void (things += n));
  let why: string | null = null;
  for (let at = 0; at < tar.length && why === null; at += step) why = walk.take(tar.subarray(at, at + step));
  if (why === null && !walk.ended) why = "it was cut short";
  return { why, things, bytes: walk.bytes, disk: walk.disk };
}

/** What tools really write is read, not refused. */
const PLAIN = ["files, a folder, links", "a long name, gnu's", "a long name and a long link", "a long name, pax's", "a size in a pax record", "a global record", "no end", "a name with a prefix", "gnu's, with times", "a global record in folders", "names that are no text", "a long name that is no text", "names in folders, named and not", "extended attributes"];

describe("a layer's tar", () => {
  for (const [name, tar] of Object.entries(TARS)) {
    test(`${name}: refused, or exactly what Go makes of it`, () => {
      const walk = walked(tar);
      if (walk.why === null) expect([name, walk.things, walk.bytes, "read"]).toEqual([name, go[name]!.files + go[name]!.made, go[name]!.bytes, go[name]!.error ?? "read"]);
      // (And the same however its bytes come.)
      for (const step of [1, 7, 512, 513]) expect([step, walked(tar, step)]).toEqual([step, walk]);
    });
  }

  test("what tools write is read, and nothing else a reader could differ over", () => {
    expect(PLAIN.filter((name) => walked(TARS[name]!).why !== null)).toEqual([]);
    expect(Object.keys(TARS).filter((name) => go[name]!.bytes > TARS[name]!.length && walked(TARS[name]!).why === null)).toEqual([]);
    expect(Object.keys(TARS).filter((name) => go[name]!.error && walked(TARS[name]!).why === null)).toEqual([]);
  });

  test("what Go reads one way and another reader may read another is refused, though Go reads it", () => {
    const refused = Object.keys(TARS).filter((name) => !go[name]!.error && walked(TARS[name]!).why !== null);
    expect(refused.filter((name) => go[name]!.bytes <= TARS[name]!.length).sort()).toEqual(
      ["a checksum of signed bytes", "a contiguous file", "a folder with a size, and a file", "a global record with a path", "gnu's, with a time, and no time where the next is", "gnu's, with no times where its times are", "a kind no one knows", "a link with a size, and a file", "a long name and a pax record", "a long name, and then a global record", "a record with nothing after it", "a size below none", "a size in base 256", "a size that ends at a nul", "a size twice", "a size with a plus", "a size with zeros before it", "a volume's name", "an empty size", "an old file", "an old file, v7's", "past its end", "sparse, in a global record", "sparse, old gnu's", "star's", "two long names", "v7's"].filter((name) => !go[name]!.error).sort(),
    );
    for (const name of ["a folder with a size", "a link with a size", "a size of a folder's"]) expect([name, walked(TARS[name]!).why]).toEqual([name, expect.any(String)]);
  });

  test("a global record's size is the next file's to no one, as it is to Go's, and it is in folders", () => {
    expect(walked(TARS["a global size of none"]!)).toMatchObject({ why: null, things: 2, bytes: 700 });
    // (Its own folders are made, as containerd makes them.)
    expect(walked(TARS["a global record in folders"]!)).toMatchObject({ why: null, things: 4, bytes: 700 });
  });

  test("what it takes on a disk is counted by the block, its folders too", () => {
    // (A file of 700 bytes, a folder and two links: a block each, where they are 2.5 KB of a tar.)
    expect(walked(TARS["files, a folder, links"]!).disk).toBe(4 * 4096);
    // (And what is said of a file beside its content: a block at least.)
    expect(walked(TARS["extended attributes"]!).disk).toBe(4096);
  });

  test("nothing is placed through a link, which makes folders where it leads", () => {
    for (const [name, layer] of Object.entries(THROUGH)) expect([name, walked(Bun.gunzipSync(layer.body)).why]).toEqual([name, expect.stringContaining("link")]);
    const link = entry({ name: "s", type: "2", link: "t/a/b" });
    for (const after of ["s/f", "./s//f", "/s/f", "s/d/e/f"]) expect([after, walked(Buffer.concat([link, entry({ name: after }), END])).why]).toEqual([after, "a file of it is placed through a link"]);
    expect(walked(Buffer.concat([link, entry({ name: "s/d", type: "5" }), END])).why).toBe("a file of it is placed through a link");
    expect(walked(Buffer.concat([link, long("s/f"), entry({ magic: "gnu" }), END])).why).toBe("a file of it is placed through a link");
    expect(walked(Buffer.concat([link, pax({ path: "s/f" }), entry({}), END])).why).toBe("a file of it is placed through a link");
    // (A folder named where the link was takes its place; a file of its own name beside it is no file through it.)
    expect(walked(Buffer.concat([link, entry({ name: "s", type: "5" }), entry({ name: "s/f" }), END]))).toMatchObject({ why: null, things: 3 });
    expect(walked(Buffer.concat([link, entry({ name: "s.f" }), entry({ name: "t/a/b/f" }), END]))).toMatchObject({ why: null, things: 6 });
  });

  test("nothing is placed through a link of a layer before it, unless it names a folder there", () => {
    const first = new TarWalk(() => {});
    expect(first.take(Buffer.concat([entry({ name: "s", type: "2", link: "t/a/b" }), END]))).toBeNull();
    const next = (...entries: Buffer[]) => new TarWalk(() => {}, first.links).take(Buffer.concat([...entries, END]));
    expect(next(entry({ name: "s/f" }))).toBe("a file of it is placed through a link");
    expect(next(entry({ name: "s/d/f" }))).toBe("a file of it is placed through a link");
    expect(next(entry({ name: "s", type: "5" }), entry({ name: "s/f" }))).toBeNull();
    expect(next(entry({ name: "s", type: "5" }), entry({ name: "s", type: "2", link: "u" }))).toBe("a name of it is a folder's and a link's");
    expect(next(entry({ name: "s", type: "2", link: "u" }), entry({ name: "r/f" }))).toBeNull();
  });

  test("a link is to what its own layer has", () => {
    // (To another layer's, some ways of keeping layers copy what it links to, however large.)
    expect(walked(Buffer.concat([entry({ name: "d/a", body: "x" }), entry({ name: "h", type: "1", link: "./d/a" }), entry({ name: "i", type: "1", link: "/h" }), END]))).toMatchObject({ why: null, things: 4 });
    for (const to of ["d/b", "d", "", "../d/a"]) expect([to, walked(Buffer.concat([entry({ name: "d/a", body: "x" }), entry({ name: "h", type: "1", link: to }), END])).why]).toEqual([to, "a link of it is to what it hasn't"]);
    expect(walked(Buffer.concat([entry({ name: "h", type: "1", link: "d/a" }), entry({ name: "d/a" }), END])).why).toBe("a link of it is to what it hasn't");
    // (By a long name, or a record's.)
    const far = `d/${"n".repeat(150)}`;
    const named = [long(far), entry({ magic: "gnu" })];
    expect(walked(Buffer.concat([...named, long(far, "K"), entry({ name: "h", type: "1", magic: "gnu" }), END]))).toMatchObject({ why: null, things: 3 });
    expect(walked(Buffer.concat([...named, long(`${far}m`, "K"), entry({ name: "h", type: "1", link: far, magic: "gnu" }), END])).why).toBe("a link of it is to what it hasn't");
    expect(walked(Buffer.concat([...named, pax({ linkpath: far }), entry({ name: "h", type: "1", link: "d/b" }), END]))).toMatchObject({ why: null, things: 3 });
  });
});
