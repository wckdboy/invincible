/*
 * A tar read as it streams by, for what it would take on a disk (an image's layer, before this node's Docker unpacks it:
 * mcp-registry.ts). It is read as Go's archive/tar reads it, which is how Docker does, and only where no reader could read
 * it another way: a tar that says one thing to one reader and another to the next (a size in two places, an entry whose
 * kind depends on its name, a record of a record) is refused, so that what is counted here is what is unpacked there. What
 * is unpacked is more than is named: the folders a file is in are made for it, so they are counted too; and nothing is
 * placed through a link, which would make them where it leads, or linked to what its own layer hasn't, which would be copied.
 * Nothing of it is kept but a pax record's bytes, and which names it has (by a hash whose key is this process's own).
 */

/** The most of a pax record, or of a long name, read; a real one is a few hundred bytes. */
const MAX_RECORD = 64 * 1024;
/** No file in an image is larger: past it, its size is a lie or an attack. */
const MAX_FILE = 8 * 1024 * 1024 * 1024;
/** What a disk keeps a file by. */
const BLOCK = 4096;
/** The deepest a file is, and the longest a name of it, as Linux has them (a name in a path is 255 bytes at most). */
const MAX_DEPTH = 100;
const MAX_PATH = 4096;
const MAX_NAME = 255;
/** What its names are hashed with: this process's own. */
const SEED = crypto.getRandomValues(Buffer.alloc(16)).toString("hex");
const hashed = (parts: string[]): bigint => Bun.CryptoHasher.hash("sha256", `${SEED}${parts.join("/")}`).readBigUInt64LE(0);

/** What an entry is, by its type: a file, one with no content (a link, a device, a folder, a pipe), or what describes the next. */
const FILE = "0";
const EMPTY = "123456";
const HARD = "1";
const LINK = "2";
const ABOUT = "xgLK";
/** What AUFS names its own by, and the one of it that says a folder is opaque. */
const AUFS = ".wh..wh.";
const OPAQUE = ".wh..wh..opq";

export class TarWalk {
  /** What its files come to, and what they, its folders and its links take on a disk by the block. */
  bytes = 0;
  disk = 0;
  private head = Buffer.alloc(512);
  private filled = 0;
  /** What is left of the entry it is in, its padding with it. */
  private left = 0;
  /** The pax record it is in (`x` or `g`), or the long name (`L`, a link's `K`), with how much of it is its own. */
  private record: { type: string; body: Buffer; size: number; filled: number } | null = null;
  /** What has been said of the next entry, by which kind of entry: its size, its name and what it links to, where one was said. */
  private about = "";
  private nextSize: number | null = null;
  private nextName: string | null = null;
  private nextLink: string | null = null;
  private zeros = 0;
  /** What it has, by its name: its folders (named in it, or made for what is in them), what isn't one, and its links. */
  private readonly folders = new Set<bigint>();
  private readonly others = new Set<bigint>();
  readonly links = new Set<bigint>();
  /**
   * Whether it is folders alone, each named before what is in it, as a WORKDIR makes: each of them takes the place of a link
   * that is where it is, so it is the same wherever it comes.
   */
  plain = true;

  /** `entry`: how many more things of it are on a disk. `before`: the links of the layers under it. */
  constructor(
    private readonly entry: (n: number) => void,
    private readonly before: ReadonlySet<bigint> = new Set(),
  ) {}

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
        const why = record.type === "L" || record.type === "K" ? this.named(record.body, record.type) : this.read(record.body, record.type === "g");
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
    // (Where gnu's has times that are none, Go takes them for a prefix of its name, as tools once wrote it.)
    if (magic === "ustar  \0" && (octal(head.subarray(345, 357)) === null || octal(head.subarray(357, 369)) === null)) return "it is a kind of tar that isn't read";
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
      if (own === 0) return "a record of it is empty";
      // (A global record is an entry to Go: nothing is made of it but the folders it is in.)
      const why = type === "g" ? this.placed(this.name(magic), type, "") : null;
      if (why) return why;
      this.record = { type, body: Buffer.alloc(own), size: own, filled: 0 };
      this.left = Math.ceil(own / 512) * 512;
      return null;
    }
    const size = this.nextSize ?? own;
    const name = this.nextName ?? this.name(magic);
    const link = this.nextLink ?? this.field(157, 257);
    this.about = "";
    this.nextSize = this.nextName = this.nextLink = null;
    const why = this.placed(name, type, link);
    if (why) return why;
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

  /** Its name as its header has it: with its prefix, where its kind of tar has one. */
  private name(magic: string): string {
    const prefix = magic === "ustar\x0000" ? this.field(345, 500) : "";
    return prefix ? `${prefix}/${this.field(0, 100)}` : this.field(0, 100);
  }

  /** A header's text, each character of it a byte, up to a nul. */
  private field(from: number, to: number): string {
    const text = this.head.toString("latin1", from, to);
    const end = text.indexOf("\0");
    return end < 0 ? text : text.slice(0, end);
  }

  /** A long name, or a long link's, gnu's: up to its end, which is a nul, or all of it. */
  private named(body: Buffer, type: "L" | "K"): string | null {
    const end = body.indexOf(0);
    const text = body.toString("latin1", 0, end < 0 ? body.length : end);
    if (type === "L") this.nextName = text;
    else this.nextLink = text;
    return text ? null : "a name of it can't be read";
  }

  /** One more entry, where it is named: itself, and each folder it is in that isn't there yet, which is made for it. */
  private placed(name: string, type: string, to: string): string | null {
    const parts = placeOf(name);
    if (!parts) return "a name of it can't be read";
    const target = type === HARD ? placeOf(to) : null;
    // (Opaque, a folder's: the one name of AUFS's that layers have. The rest is its own: a hard link to what it keeps is a
    // copy to a Docker that applies a layer itself.)
    if (parts.some((part, i) => part.startsWith(AUFS) && !(part === OPAQUE && i === parts.length - 1)) || target?.some((part) => part.startsWith(AUFS))) return "it has what AUFS keeps of its own";
    const own = hashed(parts);
    if (type === "g") {
      // (Nothing of its own.)
    } else if (type === "5") {
      this.folders.add(own);
    } else {
      // (A link in a folder's place has what is in that folder go, and what comes after it be placed through it.)
      if (type === LINK || type === HARD) {
        if (this.folders.has(own)) return "a name of it is a folder's and a link's";
        if (type === HARD && !(target && this.others.has(hashed(target)))) return "a link of it is to what it hasn't";
        this.links.add(own);
      }
      // (A whiteout, or a folder's being opaque, is no file: it takes away what is there.)
      if (!parts.at(-1)?.startsWith(".wh.")) this.others.add(own);
    }
    let made = 0;
    for (let depth = parts.length - 1; depth > 0; depth--) {
      const at = hashed(parts.slice(0, depth));
      if (this.folders.has(at)) break;
      // (A hard link to a link is one too; a link of a layer before it is there still, where this one names no folder.)
      if (this.links.has(at) || this.before.has(at)) return "a file of it is placed through a link";
      this.folders.add(at);
      made++;
    }
    if (type !== "5" || made > 0 || parts.some((part) => part.startsWith(".wh."))) this.plain = false;
    this.disk += made * BLOCK;
    this.entry(made + (type === "g" ? 0 : 1));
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
      // (Byte by byte, as a file's name is kept: read as text, two names that are no text would be one.)
      const line = body.toString("latin1", space + 1, end - 1);
      const equals = line.indexOf("=");
      const key = line.slice(0, Math.max(equals, 0));
      if (!key || key.includes("\0") || seen.has(key)) return "a record of it can't be read";
      seen.add(key);
      if (key.startsWith("GNU.sparse")) return "it has a sparse file";
      // (Kept beside a file's content, by the block where it is more than a little.)
      if (key.startsWith("SCHILY.xattr.") && !global) this.disk += Math.ceil((end - at) / BLOCK) * BLOCK;
      if (key === "path" || key === "linkpath") {
        const value = line.slice(equals + 1);
        if (global || !value || value.includes("\0")) return "a name of it can't be read";
        if (key === "path") this.nextName = value;
        else this.nextLink = value;
      }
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

/** Where a name places what it names, under the layer's root; null: nowhere that is read. */
function placeOf(name: string): string[] | null {
  const parts = name.length > MAX_PATH ? null : name.split("/").filter((part) => part !== "" && part !== ".");
  return !parts || parts.length > MAX_DEPTH || parts.some((part) => part === ".." || part.length > MAX_NAME) ? null : parts;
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
