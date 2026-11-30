import { describe, expect, test } from "bun:test";
import { TarWalk } from "../src/tar-walk.ts";
import GO from "./fixtures/tars-go.json" with { type: "json" };
import { TARS } from "./fixtures/tars.ts";

/*
 * What a layer's tar would take on a disk (tar-walk.ts), held to what Go's archive/tar makes of the same bytes, which is
 * how Docker reads them (fixtures/tars-go.json): whatever is not refused holds exactly the entries and bytes Go reads.
 */

const go = GO as Record<string, { bytes: number; files: number; error?: string }>;

/** The walk over a tar, in pieces of `step` bytes: why it was refused (null: it wasn't), its entries and their bytes. */
function walked(tar: Uint8Array, step = tar.length): { why: string | null; files: number; made: number; bytes: number; disk: number } {
  let files = 0;
  let named = 0;
  const walk = new TarWalk((n) => ((files += n), named++));
  let why: string | null = null;
  for (let at = 0; at < tar.length && why === null; at += step) why = walk.take(tar.subarray(at, at + step));
  if (why === null && !walk.ended) why = "it was cut short";
  return { why, files: named, made: files - named, bytes: walk.bytes, disk: walk.disk };
}

/** What tools really write is read, not refused. */
const PLAIN = ["files, a folder, links", "a long name, gnu's", "a long name and a long link", "a long name, pax's", "a size in a pax record", "a global record", "no end"];

describe("a layer's tar", () => {
  for (const [name, tar] of Object.entries(TARS)) {
    test(`${name}: refused, or exactly what Go makes of it`, () => {
      const walk = walked(tar);
      if (walk.why === null) expect([name, walk.files, walk.bytes, "read"]).toEqual([name, go[name]!.files, go[name]!.bytes, go[name]!.error ?? "read"]);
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
      ["a checksum of signed bytes", "a contiguous file", "a folder with a size, and a file", "a kind no one knows", "a link with a size, and a file", "a long name and a pax record", "a long name, and then a global record", "a record with nothing after it", "a size below none", "a size in base 256", "a size that ends at a nul", "a size twice", "a size with a plus", "a size with zeros before it", "a volume's name", "an empty size", "an old file", "an old file, v7's", "past its end", "sparse, in a global record", "sparse, old gnu's", "star's", "two long names", "v7's"].filter((name) => !go[name]!.error).sort(),
    );
    for (const name of ["a folder with a size", "a link with a size", "a size of a folder's"]) expect([name, walked(TARS[name]!).why]).toEqual([name, expect.any(String)]);
  });

  test("a global record's size is the next file's to no one, as it is to Go's", () => {
    expect(walked(TARS["a global size of none"]!)).toMatchObject({ why: null, files: 1, bytes: 700 });
  });

  test("what it takes on a disk is counted by the block, its folders too", () => {
    // (A file of 700 bytes, a folder and two links: a block each, where they are 2.5 KB of a tar.)
    expect(walked(TARS["files, a folder, links"]!).disk).toBe(4 * 4096);
  });
});
