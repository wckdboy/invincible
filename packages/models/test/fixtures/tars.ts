/*
 * Tars as an image's layer may be made, in the ways readers have differed over (tar-walk.test.ts): what a size is a size
 * of, whose record a record is, where an entry ends. `tars-go.json` is what Go's archive/tar makes of each, which is how
 * Docker reads them (Go 1.27.3, 30 November 2026): how many entries and bytes, and how many folders are made for them where
 * their names place them (a global record's too, as containerd makes them), or why it stopped.
 */

export interface Entry {
  name?: string;
  /** The entry's body, as its bytes; its size field says otherwise where `size` is given. */
  body?: string | Uint8Array;
  type?: string;
  size?: string | Uint8Array;
  /** "ustar" (POSIX's), "gnu", "v7" (none), "star". */
  magic?: "ustar" | "gnu" | "v7" | "star";
  prefix?: string;
  /** Its checksum as it is written, where it isn't the one it has. */
  signed?: boolean;
  link?: string;
}

export function entry(e: Entry): Buffer {
  const body = Buffer.from(e.body ?? "");
  const head = Buffer.alloc(512);
  head.write(e.name ?? "a", 0, 100);
  head.write("0000644\0", 100);
  head.write("0000000\0", 108);
  head.write("0000000\0", 116);
  if (e.size instanceof Uint8Array) head.set(e.size, 124);
  else head.write(e.size ?? `${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "latin1");
  head.write("00000000000\0", 136);
  head.write(e.type ?? "0", 156, 1, "latin1");
  head.write(e.link ?? "", 157, 100);
  const magic = e.magic ?? "ustar";
  if (magic === "ustar" || magic === "star") head.write("ustar\x0000", 257, "latin1");
  if (magic === "gnu") head.write("ustar  \0", 257, "latin1");
  if (magic === "star") head.write("tar\0", 508, "latin1");
  if (e.prefix) head.write(e.prefix, 345, 155);
  head.write("        ", 148);
  const sum = e.signed ? [...head].reduce((s, b) => s + (b > 127 ? b - 256 : b), 0) : [...head].reduce((s, b) => s + b, 0);
  head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([head, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

export const END = Buffer.alloc(1024);
/** A pax record of these lines, each written by its own length; or its text as it is. */
export const record = (lines: Record<string, string> | string): string =>
  typeof lines === "string"
    ? lines
    : Object.entries(lines)
        .map(([key, value]) => {
          const rest = ` ${key}=${value}\n`;
          let n = Buffer.byteLength(rest) + 1;
          while (`${n}`.length + Buffer.byteLength(rest) !== n) n = `${n}`.length + Buffer.byteLength(rest);
          return `${n}${rest}`;
        })
        .join("");
export const pax = (lines: Record<string, string> | string, type = "x"): Buffer => entry({ name: "PaxHeaders/a", type, body: record(lines) });
export const long = (name: string, type = "L"): Buffer => entry({ name: "././@LongLink", type, magic: "gnu", body: `${name}\0` });
/** A pax record of one line with a byte in it that is no text. */
function untext(before: string, byte: number, after: string): Buffer {
  const value = Buffer.concat([Buffer.from(before), Buffer.from([byte]), Buffer.from(`${after}\n`)]);
  return Buffer.concat([Buffer.from(`${value.length + 3} `), value]);
}
const tar = (...parts: Buffer[]): Buffer => Buffer.concat([...parts, END]);
const file = (n: number, more: Entry = {}): Buffer => entry({ body: "x".repeat(n), ...more });
const base256 = (n: number): Uint8Array => {
  const b = new Uint8Array(12);
  b[0] = 0x80;
  for (let i = 11, v = n; i > 0; i--, v = Math.floor(v / 256)) b[i] = v % 256;
  return b;
};
/** 20 GB of holes: an old GNU sparse entry, as nothing but its header (its map says one hole). */
const holes = entry({ name: "s", type: "S", magic: "gnu", body: "" });
/** A file whose body is another tar's headers: hidden from a reader that takes the body for a body. */
const hidden = Buffer.concat([pax({ "GNU.sparse.major": "1", "GNU.sparse.minor": "0", "GNU.sparse.name": "s", "GNU.sparse.realsize": "20000000000" }), entry({ name: "s", body: "0\n".padEnd(512, "\0") })]);
const sized = (n: number) => `${n.toString(8).padStart(11, "0")}\0`;

/** Each with its name; `refuse`: Go reads it, and it is refused all the same (a reading other readers differ over). */
export const TARS: Record<string, Buffer> = {
  "files, a folder, links": tar(file(700), entry({ name: "d/", type: "5" }), entry({ name: "l", type: "2", link: "a" }), entry({ name: "h", type: "1", link: "a" }), file(0)),
  "a long name, gnu's": tar(long(`${"n".repeat(150)}/${"n".repeat(149)}`), file(700, { magic: "gnu" })),
  "a long name and a long link": tar(long(`${"n".repeat(150)}/${"n".repeat(149)}`), long(`${"l".repeat(150)}/${"l".repeat(149)}`, "K"), entry({ type: "2", magic: "gnu" })),
  "a long name, pax's": tar(pax({ path: `${"n".repeat(150)}/${"n".repeat(149)}`, mtime: "1.5" }), file(700)),
  "a size in a pax record": tar(pax({ size: "700" }), entry({ body: "x".repeat(700), size: sized(0) })),
  "a global record": tar(pax({ comment: "made by a tool" }, "g"), file(700)),
  "no end": file(700),
  "an old file named as a folder, with a size": tar(entry({ name: "d/", type: "\0", body: hidden })),
  "an old file named as a folder by a long name": tar(long("d/"), entry({ name: "d", type: "\0", magic: "gnu", body: hidden })),
  "an old file named as a folder by a pax record": tar(pax({ path: "d/" }), entry({ name: "d", type: "\0", body: hidden })),
  "an old file named as a folder by its prefix": tar(entry({ name: "", prefix: "d", type: "\0", body: hidden })),
  "an old file": tar(file(700, { type: "\0" })),
  "an old file, v7's": tar(file(700, { type: "\0", magic: "v7" })),
  "v7's": tar(file(700, { magic: "v7" })),
  "star's": tar(file(700, { magic: "star" })),
  "a global size": tar(pax({ size: `${hidden.length}` }, "g"), entry({ name: "b", size: sized(0) }), hidden),
  "a global size of none": tar(pax({ size: "0" }, "g"), file(700)),
  "a size, and then a global record": tar(pax({ size: `${hidden.length}` }), pax({ comment: "c" }, "g"), entry({ name: "b", size: sized(0) }), hidden),
  "a size, and then another record without one": tar(pax({ size: `${hidden.length}` }), pax({ mtime: "1" }), entry({ name: "b", size: sized(0) }), hidden),
  "a size in another record's value": tar(pax({ comment: `a\n${"12 size=2048\n"}` }), entry({ name: "b", size: sized(0) }), hidden),
  "a size in another record's value, its lines the right length": tar(pax(record({ comment: `a\n${record({ size: `${hidden.length}` })}` })), entry({ name: "b", size: sized(0) }), hidden),
  "an empty size": tar(pax({ size: "" }), file(700)),
  "a size with a plus": tar(pax({ size: "+700" }), entry({ body: "x".repeat(700), size: sized(0) })),
  "a size with zeros before it": tar(pax({ size: "000700" }), entry({ body: "x".repeat(700), size: sized(0) })),
  "a size below none": tar(pax({ size: "-1" }), file(700)),
  "a size that is no number": tar(pax({ size: "0x2bc" }), file(700)),
  "a size twice": tar(pax(record({ size: "0" }) + record({ size: "700" })), entry({ body: "x".repeat(700), size: sized(0) })),
  "a size of a folder's": tar(pax({ size: `${hidden.length}` }), entry({ name: "d", type: "5" }), hidden),
  "a folder with a size": tar(entry({ name: "d", type: "5", size: sized(hidden.length) }), hidden),
  "a link with a size": tar(entry({ name: "l", type: "1", link: "a", size: sized(hidden.length) }), hidden),
  "a folder with a size, and a file": tar(entry({ name: "d", type: "5", size: sized(1024) }), file(10), file(10)),
  "a link with a size, and a file": tar(entry({ name: "l", type: "2", link: "a", size: sized(1024) }), file(10), file(10)),
  "sparse, old gnu's": tar(holes),
  "sparse, pax's 1.0": tar(hidden),
  "sparse, pax's 0.1": tar(pax({ "GNU.sparse.size": "20000000000", "GNU.sparse.numblocks": "1", "GNU.sparse.map": "0,512" }), file(512)),
  "sparse, pax's 0.0": tar(pax({ "GNU.sparse.size": "20000000000", "GNU.sparse.numblocks": "1", "GNU.sparse.offset": "0", "GNU.sparse.numbytes": "512" }), file(512)),
  "sparse, in a global record": tar(pax({ "GNU.sparse.major": "1", "GNU.sparse.minor": "0" }, "g"), file(700)),
  "a contiguous file": tar(file(700, { type: "7" })),
  "a kind no one knows": tar(file(700, { type: "Q" })),
  "a volume's name": tar(entry({ name: "v", type: "V", magic: "gnu" }), file(700)),
  "a size in base 256": tar(entry({ body: "x".repeat(700), size: base256(700), magic: "gnu" })),
  "a size below none in base 256": tar(entry({ body: "", size: new Uint8Array(12).fill(0xff), magic: "gnu" })),
  "a size with spaces about it": tar(entry({ body: "x".repeat(448), size: "       700 \0" })),
  "a size with a space in it": tar(entry({ body: "x".repeat(448), size: "0000007 0000" })),
  "a size that isn't octal": tar(entry({ body: "x".repeat(448), size: "00000000780\0" })),
  "a size that ends at a nul": tar(entry({ body: "x".repeat(56), size: "70\x00000000000" })),
  "one block of zeros, and more": Buffer.concat([file(700), Buffer.alloc(512), file(700), END]),
  "past its end": Buffer.concat([file(700), END, file(700)]),
  "a checksum of signed bytes": tar(file(700, { name: "éé", signed: true })),
  "a checksum that isn't its": tar(Buffer.concat([file(700)]).fill("9", 148, 154)),
  "a record of no length": tar(pax("size=700\n"), file(700)),
  "a record past its end": tar(pax("99 size=700\n"), file(700)),
  "a record with no line's end": tar(pax("12 size=700x"), file(700)),
  "a record with no equals": tar(pax("9 size70\n"), file(700)),
  "a record of zeros after": tar(entry({ name: "p", type: "x", body: `${record({ mtime: "1" })}\0\0\0` }), file(700)),
  "two long names": tar(long(`${"n".repeat(150)}/${"n".repeat(149)}`), long(`${"m".repeat(150)}/${"m".repeat(149)}`), file(700, { magic: "gnu" })),
  "a long name and a pax record": tar(long(`${"n".repeat(150)}/${"n".repeat(149)}`), pax({ size: "700" }), entry({ body: "x".repeat(700), size: sized(0), magic: "gnu" })),
  "a long name, and then a global record": tar(long(`${"n".repeat(150)}/${"n".repeat(149)}`), pax({ comment: "c" }, "g"), file(700)),
  "a record with nothing after it": tar(pax({ size: "700" })),
  "a name with a prefix": tar(file(700, { prefix: "1/a/b" }), file(10, { prefix: "1/a", name: "c/d" })),
  "gnu's, with times": tar(file(700, { magic: "gnu", prefix: "14000000000\x0014000000000\0" })),
  "gnu's, with no times where its times are": tar(file(700, { magic: "gnu", prefix: "1/a/b/c" })),
  "gnu's, with a time, and no time where the next is": tar(file(700, { magic: "gnu", prefix: "14000000000\0/a/b/c" })),
  "a global record in folders": tar(entry({ name: "1/a/b/c", type: "g", body: record({ comment: "c" }) }), file(700)),
  "a global record in folders, by its prefix": tar(entry({ name: "c", prefix: "1/a/b", type: "g", body: record({ comment: "c" }) }), file(700)),
  "a global record with a path": tar(pax({ path: "1/a/b/c" }, "g"), file(700)),
  "names that are no text": tar(...[0x80, 0x81, 0x82].flatMap((byte) => [entry({ name: "PaxHeaders/a", type: "x", body: untext("path=", byte, "/a/b/f") }), file(10)])),
  "a long name that is no text": tar(...[0x80, 0x81].flatMap((byte) => [entry({ name: "././@LongLink", type: "L", magic: "gnu", body: Buffer.concat([Buffer.from([byte]), Buffer.from("/a/b/f\0")]) }), file(10, { magic: "gnu" })])),
  "names in folders, named and not": tar(entry({ name: "a/b", type: "5" }), file(1, { name: "a/b/c" }), file(1, { name: "./a//d" }), file(1, { name: "/e/f/" + "g/h" }), entry({ name: "e/f/l", type: "2", link: "x" })),
  "extended attributes": tar(pax({ "SCHILY.xattr.user.a": "b".repeat(300) }), file(0)),
  "a file cut short": file(5_000).subarray(0, 1_000),
  "a header cut short": Buffer.concat([file(700), file(1)]).subarray(0, 1_536 + 100),
};
