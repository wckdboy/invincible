/*
 * A tar read as it streams by, for what it would take on a disk (an image's layer, before this node's Docker unpacks it:
 * mcp-registry.ts). It is read as Go's archive/tar reads it, which is how Docker does, and only where no reader could read
 * it another way: a tar that says one thing to one reader and another to the next (a size in two places, an entry whose
 * kind depends on its name, a record of a record) is refused, so that what is counted here is what is unpacked there.
 * Nothing of it is kept but a pax record's bytes.
 */

/** The most of a pax record, or of a long name, read; a real one is a few hundred bytes. */
const MAX_RECORD = 64 * 1024;
/** No file in an image is larger: past it, its size is a lie or an attack. */
const MAX_FILE = 8 * 1024 * 1024 * 1024;
/** What a disk keeps a file by. */
const BLOCK = 4096;

/** What an entry is, by its type: a file, one with no content (a link, a device, a folder, a pipe), or what describes the next. */
const FILE = "0";
const EMPTY = "123456";
const ABOUT = "xgLK";

export class TarWalk {
  /** What its files come to, and what they, its folders and its links take on a disk by the block. */
  bytes = 0;
  disk = 0;
  private head = Buffer.alloc(512);
  private filled = 0;
  /** What is left of the entry it is in, its padding with it. */
  private left = 0;
  /** The pax record it is in (`x` or `g`), with how much of it is its own. */
  private record: { global: boolean; body: Buffer; size: number; filled: number } | null = null;
  /** What has been said of the next entry, by which kind of entry, and its size where a record said one. */
  private about = "";
  private nextSize: number | null = null;
  private zeros = 0;

  constructor(private readonly entry: () => void) {}

  /** Whether it stands between two entries: all it began, it ended. */
  get ended(): boolean {
    return this.left === 0 && this.filled === 0 && this.record === null && this.about === "";
  }

  /** The next of it; why it is refused, or null. */
  take(chunk: Uint8Array): string | null {
    let at = 0;
    while (at < chunk.length) {
      if (this.left > 0) {
        const n = Math.min(this.left, chunk.length - at);
        const record = this.record;
        if (record && record.filled < record.size) {
          const piece = chunk.subarray(at, at + Math.min(n, record.size - record.filled));
          record.body.set(piece, record.filled);
          record.filled += piece.length;
        }
        this.left -= n;
        at += n;
        if (this.left > 0 || !record) continue;
        this.record = null;
        const why = this.read(record.body, record.global);
        if (why) return why;
        continue;
      }
      const n = Math.min(512 - this.filled, chunk.length - at);
      this.head.set(chunk.subarray(at, at + n), this.filled);
      this.filled += n;
      at += n;
      if (this.filled < 512) return null;
      this.filled = 0;
      const why = this.header();
      if (why) return why;
    }
    return null;
  }

  private header(): string | null {
    const head = this.head;
    if (head.every((b) => b === 0)) {
      if (this.about) return "it ends in what describes a file, with no file after it";
      this.zeros++;
      return null;
    }
    if (this.zeros) return "it goes on past its end";
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : head[i]!;
    if (octal(head.subarray(148, 156)) !== sum) return "it isn't a tar";
    const magic = head.toString("latin1", 257, 265);
    if ((magic !== "ustar\x0000" && magic !== "ustar  \0") || head.toString("latin1", 508, 512) === "tar\0") return "it is a kind of tar that isn't read";
    const type = String.fromCharCode(head[156]!);
    if (type === "S") return "it has a sparse file";
    if (type !== FILE && !EMPTY.includes(type) && !ABOUT.includes(type)) return "it has an entry of a kind that isn't read";
    const own = octal(head.subarray(124, 136));
    if (own === null) return "a file's size can't be read";
    if (ABOUT.includes(type)) {
      // (What is said of one entry by two that don't go together, readers take from either.)
      const goes = type === "g" ? this.about === "" : type === "x" ? this.about === "" : !this.about.includes("x") && !this.about.includes(type);
      if (!goes) return "it says of one file what two records do";
      if (own > MAX_RECORD) return "a record of it is too long";
      if (type !== "g") this.about += type;
      if (type === "x" || type === "g") {
        if (own === 0) return "a record of it is empty";
        this.record = { global: type === "g", body: Buffer.alloc(own), size: own, filled: 0 };
      }
      this.left = Math.ceil(own / 512) * 512;
      return null;
    }
    const size = this.nextSize ?? own;
    this.about = "";
    this.nextSize = null;
    this.entry();
    if (type !== FILE) {
      // (Go reads no content of these whatever their size says, and others do.)
      if (size !== 0 || own !== 0) return "an entry with no content has a size";
      this.disk += BLOCK;
      return null;
    }
    if (size > MAX_FILE) return "a file of it is over 8 GB";
    this.bytes += size;
    this.disk += Math.ceil(size / BLOCK) * BLOCK;
    this.left = Math.ceil(size / 512) * 512;
    return null;
  }

  /** A pax record: its lines, each as long as it says it is. A size is the next entry's (a global one's is no entry's); a sparse file's are refused. */
  private read(body: Buffer, global: boolean): string | null {
    const seen = new Set<string>();
    for (let at = 0; at < body.length; ) {
      const space = body.indexOf(0x20, at);
      const length = space < 0 || space - at > 10 ? "" : body.toString("latin1", at, space);
      const end = /^[1-9]\d*$/.test(length) ? at + Number(length) : -1;
      if (end <= space + 1 || end > body.length || body[end - 1] !== 0x0a) return "a record of it can't be read";
      const line = body.toString("utf8", space + 1, end - 1);
      const equals = line.indexOf("=");
      const key = line.slice(0, Math.max(equals, 0));
      if (!key || key.includes("\0") || seen.has(key)) return "a record of it can't be read";
      seen.add(key);
      if (key.startsWith("GNU.sparse")) return "it has a sparse file";
      if (key === "size" && !global) {
        const value = line.slice(equals + 1);
        if (!/^(?:0|[1-9]\d{0,14})$/.test(value) || Number(value) > MAX_FILE) return "a file's size can't be read";
        this.nextSize = Number(value);
      }
      at = end;
    }
    return null;
  }
}

/** A header's number: octal digits alone, with the spaces or zeros a field is filled with before and after them. */
function octal(field: Uint8Array): number | null {
  const text = Buffer.from(field).toString("latin1");
  let from = 0;
  let to = text.length;
  while (from < to && (text[from] === " " || text[from] === "\0")) from++;
  while (to > from && (text[to - 1] === " " || text[to - 1] === "\0")) to--;
  const digits = text.slice(from, to);
  return digits === "" ? 0 : /^[0-7]{1,12}$/.test(digits) ? Number.parseInt(digits, 8) : null;
}
