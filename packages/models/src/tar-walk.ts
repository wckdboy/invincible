/*
 * A tar read as it streams by, for what it would take on a disk (an image's layer, before this node's Docker unpacks it:
 * mcp-registry.ts). Each header is read as Go's archive/tar reads it, which is how Docker does: a size in octal, in base
 * 256 or in a pax record, and none for a link, a folder or a device. Nothing of it is kept but a pax record's text.
 */

/** The most of a pax record (or a long name) read; a real one is a few hundred bytes. */
const MAX_PAX = 64 * 1024;
/** No file in an image is larger: past it, its size is a lie or an attack. */
const MAX_FILE = 8 * 1024 * 1024 * 1024;

export class TarWalk {
  private head = Buffer.alloc(512);
  private filled = 0;
  /** What is left of the entry it is in, its padding with it. */
  private left = 0;
  private pax: Buffer | null = null;
  private paxFilled = 0;
  private paxSize = 0;
  /** The size a pax record said the next entry has. */
  private nextSize: number | null = null;
  private zeros = 0;

  constructor(private readonly entry: () => void) {}

  /** Whether it stands between two entries: all it began, it ended. */
  get ended(): boolean {
    return this.left === 0 && this.filled === 0 && this.nextSize === null;
  }

  /** The next of it; why it is refused, or null. */
  take(chunk: Uint8Array): string | null {
    let at = 0;
    while (at < chunk.length) {
      if (this.left > 0) {
        const n = Math.min(this.left, chunk.length - at);
        if (this.pax && this.paxFilled < this.paxSize) {
          const piece = chunk.subarray(at, at + Math.min(n, this.paxSize - this.paxFilled));
          this.pax.set(piece, this.paxFilled);
          this.paxFilled += piece.length;
        }
        this.left -= n;
        at += n;
        if (this.left === 0 && this.pax) {
          const why = this.record(this.pax.toString("utf8"));
          this.pax = null;
          if (why) return why;
        }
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
      this.zeros++;
      return null;
    }
    // (Two blocks of zeros end a tar: what Docker wouldn't read, nothing here reads past.)
    if (this.zeros >= 2) return "it goes on past its tar's end";
    this.zeros = 0;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : head[i]!;
    if (octal(head.subarray(148, 156)) !== sum) return "it isn't a tar";
    const type = String.fromCharCode(head[156]!);
    if (type === "S") return "it has a sparse file";
    const own = number(head.subarray(124, 136));
    if (own === null) return "a file's size can't be read";
    const size = "xgLK".includes(type) ? own : (this.nextSize ?? own);
    if (!"xgLK".includes(type)) {
      this.nextSize = null;
      this.entry();
    }
    if (size > MAX_FILE) return "a file of it is over 8 GB";
    if ("123456".includes(type) && type !== "0") return null; // a link, a device, a folder, a pipe: no content
    if (type === "x" || type === "g") {
      if (size > MAX_PAX) return "a record of it is too long";
      this.pax = Buffer.alloc(size);
      this.paxFilled = 0;
      this.paxSize = size;
      if (size === 0) this.pax = null;
    } else if ((type === "L" || type === "K") && size > MAX_PAX) return "a name of it is too long";
    this.left = Math.ceil(size / 512) * 512;
    return null;
  }

  /** A pax record's lines: a size is the next entry's; a sparse file's are refused. */
  private record(text: string): string | null {
    if (text.includes("GNU.sparse.")) return "it has a sparse file";
    for (const line of text.split("\n")) {
      const said = line.match(/^\d{1,10} size=(.{0,64})$/);
      if (!said) continue;
      if (!/^\d{1,15}$/.test(said[1]!) || Number(said[1]) > MAX_FILE) return "a file's size can't be read";
      this.nextSize = Number(said[1]);
    }
    return null;
  }
}

function octal(field: Uint8Array): number | null {
  const text = Buffer.from(field).toString("latin1").replace(/^[ \0]+/, "").replace(/[ \0][\s\S]*$/, "");
  return text === "" ? 0 : /^[0-7]{1,14}$/.test(text) ? Number.parseInt(text, 8) : null;
}

/** A header's number: octal, or base 256 where its first bit is set (a negative one is none). */
function number(field: Uint8Array): number | null {
  if (!(field[0]! & 0x80)) return octal(field);
  if (field[0]! & 0x40) return null;
  let value = 0;
  for (let i = 0; i < field.length; i++) {
    value = value * 256 + (i === 0 ? field[i]! & 0x3f : field[i]!);
    if (value > Number.MAX_SAFE_INTEGER) return null;
  }
  return value;
}
