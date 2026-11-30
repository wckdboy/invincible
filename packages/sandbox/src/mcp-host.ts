import { type ConnectorPackage, OUTSIDE_JSON_DEPTH, packageOrigin, parseBoundedJson, plainText, redact } from "@invincible/core";
import type { Socket } from "node:net";
import type { DockerRunner } from "./host.ts";
import {
  egressProxy,
  type EgressCounts,
  type EgressProxy,
  giveWay,
  INSTALL_HOSTS,
  INSTALL_MAX_BYTES,
  installArgs,
  type Lookup,
  MCP_INSTALL_USER,
  MCP_LABEL,
  MCP_SERVER_USER,
  MCP_WAY_UID,
  mcpContainer,
  mcpDataVolume,
  mcpInstallVolume,
  newTag,
  type OwnAddresses,
  ownArgs,
  type PulledImage,
  proxyFolder,
  serverArgs,
  wayArgs,
} from "./mcp-server.ts";
import { DEFAULT_IMAGE } from "./spec.ts";

/*
 * A package's MCP servers on this node's Docker (mcp-server.ts says what each container is given): installing a package
 * into its volume, starting its server with its stdio held open and its way out, stopping it, and clearing what a crash
 * left. What a server says on its stdio is the MCP client's to read, bounded (models' mcp-stdio.ts). Its stderr is read for
 * a review alone, up to a cap and then no further (its docker client waits, and the review ends); a running server's goes
 * nowhere. Every other output is read with a cap.
 */

/** The most of a docker command's answer read (an install's own output is a few lines). */
const MAX_ANSWER = 256 * 1024;
/** The most of a review's server's stderr read, and of it kept, for why it didn't start. */
const STDERR_READ = 64 * 1024;
const STDERR_KEPT = 4096;

/** The kind of machine this node's images are of. */
export const IMAGE_ARCH: "amd64" | "arm64" = process.arch === "arm64" ? "arm64" : "amd64";

/** A spawned server's process, as the node holds it: its stdin, its stdout, its stderr and its exit. */
export interface ServerProcess {
  stdin: { write(chunk: string | Uint8Array): unknown; flush?(): unknown; end(): unknown };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}
/** How a server's docker client is started: `env` is that client's whole environment, its server's secrets among it. */
export type SpawnServer = (argv: string[], env: Record<string, string>) => ServerProcess;

export const spawnServer: SpawnServer = (argv, env) => {
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  return { stdin: proc.stdin, stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: (signal) => proc.kill(signal) };
};

/** A running package's server: its stdio, and how it ends. */
export interface McpServerProcess {
  /** Its container's name, and when it started (ms). */
  name: string;
  startedAt: number;
  /** One line to its stdin: a promise while it isn't read. */
  write(line: string): unknown;
  stdout: ReadableStream<Uint8Array>;
  /** A review's: the last of what it wrote on stderr, plain; "" for a running server's, which is read by no one. */
  stderr(): string;
  /** Resolves with its exit code once it has ended, however it ended. */
  exited: Promise<number>;
  /** End it, and its way out: what its proxy did. */
  stop(): Promise<EgressCounts | null>;
}

/** What it installed, as its check found it: its lock, its command, and its volume. */
export interface Installed {
  lock: { digest: string; packages: number };
  command: string;
  volume: string;
  /** The lock itself, as this node keeps it for an install made again (null where it is too long to keep). */
  pins: string | null;
}

/** One of this node's volumes: an install of a connector's package, or what one's server keeps (mcpDataVolume). */
export interface McpVolume {
  name: string;
  connector: string;
  kind: "package" | "data";
}

/** An install that isn't what was reviewed (another version, another digest): refused, and its volume taken away. */
export class InstallRefused extends Error {}

/** Its last sandbox is there still, by its name: none is started beside it. */
export class SandboxStuck extends Error {}

export interface McpServerHostOptions {
  node: string;
  /** A folder of the node's own, where each server's proxy's socket gets a folder of its own (short: a socket's path is at most 100 bytes). */
  root: string;
  /** The workshop image npm's and PyPI's packages install and run in. */
  image?: string;
  bin?: string;
  runner?: DockerRunner;
  spawn?: SpawnServer;
  /** The proxies' stand-ins in tests. */
  lookup?: Lookup;
  connect?: (address: string, port: number) => Socket;
  own?: OwnAddresses;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
}

export class McpServerHost {
  private readonly bin: string;
  private readonly image: string;
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;
  /** The data volumes given to their user since this node started: one made just before it stopped may not have been. */
  private readonly owned = new Set<string>();
  /**
   * The containers there are, or may be: each server's from before its docker client is started until Docker says its
   * container is gone, and any other that Docker wouldn't remove. `keeps`: it is on what its connector's server keeps, so no
   * second is started beside it; `end`: ends it, however it stands.
   */
  private readonly there = new Map<string, { connector: string; keeps: boolean; end: () => Promise<unknown> }>();
  /** Those of them Docker wouldn't remove: tried again (retry). */
  private readonly stuck = new Set<string>();
  /** One start of a connector's server at a time, by connector. */
  private readonly starts = new Map<string, Promise<unknown>>();
  /** What was left from before this node started, looked for: once Docker has answered, for good. */
  private looked: Promise<unknown> | null = null;

  constructor(private readonly o: McpServerHostOptions) {
    this.bin = o.bin ?? Bun.which("docker") ?? "docker";
    this.image = o.image ?? DEFAULT_IMAGE;
    this.now = o.now ?? Date.now;
    this.pause = o.pause ?? ((ms) => Bun.sleep(ms));
  }

  private async docker(args: string[], timeoutMs = 60_000, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.o.runner) return this.o.runner(args, timeoutMs, signal);
    const proc = Bun.spawn([this.bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const end = () => proc.kill("SIGKILL");
    const timer = setTimeout(end, timeoutMs);
    signal?.addEventListener("abort", end, { once: true });
    if (signal?.aborted) end();
    const [stdout, stderr, code] = await Promise.all([capped(proc.stdout, MAX_ANSWER), capped(proc.stderr, MAX_ANSWER), proc.exited]);
    clearTimeout(timer);
    signal?.removeEventListener("abort", end);
    return { code, stdout, stderr };
  }

  /** Whether something is on this node's Docker, as Docker says it is or isn't: its trouble is neither. */
  private async is(args: string[], missing: RegExp, signal?: AbortSignal): Promise<boolean> {
    const asked = await this.docker(args, 10_000, signal);
    signal?.throwIfAborted();
    if (asked.code === 0) return true;
    if (missing.test(asked.stderr)) return false;
    throw trouble(asked);
  }

  /** A container of its own removed, whether it is there yet or not (one being made as its client ended is there a moment after). */
  private async removed(name: string, signal?: AbortSignal): Promise<boolean> {
    const rm = () => this.docker(["rm", "--force", "--volumes", name], 30_000, signal).catch(() => null);
    if ((await rm())?.stdout.includes(name)) return true;
    if (signal?.aborted) return false;
    await this.pause(500);
    if ((await rm())?.stdout.includes(name)) return true;
    if (signal?.aborted) return false;
    const listed = await this.docker(["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"], 10_000, signal).catch(() => null);
    return listed !== null && listed.code === 0 && !listed.stdout.split("\n").some((line) => line.trim().split("\t")[0] === name);
  }

  /** The same, kept in mind where Docker won't, or where it was left (`signal`). */
  private async clear(name: string, connector: string, keeps: boolean, signal?: AbortSignal): Promise<boolean> {
    if (await this.removed(name, signal)) {
      this.stuck.delete(name);
      this.there.delete(name);
      return true;
    }
    this.stuck.add(name);
    this.there.set(name, { connector, keeps, end: () => this.clear(name, connector, keeps) });
    return false;
  }

  /** Each container Docker wouldn't remove, tried again: those it still won't. Left (`signal`), it goes no further. */
  async retry(signal?: AbortSignal): Promise<string[]> {
    for (const name of [...this.stuck]) {
      const one = this.there.get(name);
      if (signal?.aborted) break;
      if (one) await this.clear(name, one.connector, one.keeps, signal);
    }
    return [...this.stuck];
  }

  /** The way-out container's user: the node's own, or one of its own where the node is root. */
  private wayUser(): { user: string; uid?: number } {
    const uid = process.getuid?.();
    return uid === 0 || uid === undefined ? { user: `${MCP_WAY_UID}:${MCP_WAY_UID}`, uid: MCP_WAY_UID } : { user: `${uid}:${process.getgid!()}` };
  }

  /** Null where this node can run a package's server; else why not. */
  async unavailable(pkg?: Pick<ConnectorPackage, "registry">): Promise<string | null> {
    if (!this.o.runner && !Bun.which(this.bin)) return "this node has no Docker to run a package's server in";
    const info = await this.docker(["info", "--format", "{{.OSType}}"], 10_000).catch(() => null);
    if (!info || info.code !== 0) return "this node's Docker isn't answering";
    if (info.stdout.trim() !== "linux") return "a package's server runs on a node whose sandboxes are Docker's on Linux";
    if (pkg?.registry !== "oci") {
      const image = await this.docker(["image", "inspect", "--format", "{{.Id}}", this.image], 10_000);
      if (image.code !== 0) return `this node hasn't built its sandbox image (${this.image}): invincible sandbox build`;
    }
    return null;
  }

  /** The proxy and the way-out container for one install or one server: to `allowed`, and nowhere else. */
  private async wayOut(id: string, tag: string, allowed: readonly { host: string; port: number }[], maxBytes?: number, signal?: AbortSignal): Promise<{ way: string; proxy: EgressProxy; end(): Promise<EgressCounts> }> {
    const folder = proxyFolder(this.o.root, tag);
    let proxy: EgressProxy | null = null;
    const way = mcpContainer(id, "way", tag);
    const end = async (): Promise<EgressCounts> => {
      await this.clear(way, id, false);
      const counts = proxy?.close() ?? { tunnels: {}, refused: 0, first: [] };
      folder.remove();
      return counts;
    };
    try {
      proxy = await egressProxy(folder.socket, allowed, { ...(this.o.lookup ? { lookup: this.o.lookup } : {}), ...(this.o.connect ? { connect: this.o.connect } : {}), ...(this.o.own ? { own: this.o.own } : {}), ...(maxBytes ? { maxBytes } : {}) });
      const user = this.wayUser();
      if (user.uid !== undefined) giveWay(folder, user.uid);
      const started = await this.docker(wayArgs({ id, node: this.o.node, tag, image: this.image, user: user.user, proxyDir: folder.dir }), 60_000, signal);
      signal?.throwIfAborted();
      if (started.code !== 0) throw new Error(`its way out couldn't be started: ${plainly(started.stderr)}`);
      // Ready once its forwarder listens (it says so with a file in its /tmp).
      for (let tries = 0; ; tries++) {
        const ready = await this.docker(["exec", way, "test", "-e", "/tmp/forwarding"], 10_000, signal);
        signal?.throwIfAborted();
        if (ready.code === 0) break;
        if (tries >= 50) throw new Error("its way out didn't open in 10 s");
        await this.pause(200);
      }
      return { way, proxy, end };
    } catch (error) {
      await end();
      throw error;
    }
  }

  /** A volume of this node's, labelled with what it is (one that is there already is as it was: Docker makes no second). */
  private async makeVolume(id: string, volume: string, kind: McpVolume["kind"], signal?: AbortSignal): Promise<void> {
    const made = await this.docker(["volume", "create", "--label", `${MCP_LABEL}=${id}`, "--label", `${MCP_LABEL}.node=${this.o.node}`, "--label", `${MCP_LABEL}.kind=${kind}`, volume], 30_000, signal);
    if (made.code !== 0 && !signal?.aborted) throw new Error(`its volume couldn't be made: ${plainly(made.stderr)}`);
  }

  /** Given to its user (ownArgs). */
  private async own(volume: string, user: string, signal?: AbortSignal): Promise<void> {
    const owned = await this.docker(ownArgs({ volume, image: this.image, user }), 60_000, signal);
    if (owned.code !== 0 && !signal?.aborted) throw new Error(`its volume couldn't be given to its user: ${plainly(owned.stderr)}`);
  }

  /** The volume a connector's server keeps what it keeps in, on this node. */
  dataOf(id: string, pkg: Pick<ConnectorPackage, "registry" | "name" | "install">): string {
    return mcpDataVolume(this.o.node, packageOrigin(id, pkg), pkg.install);
  }

  /**
   * Where a server keeps what it keeps, made where it isn't, and given to its user (again, after this node started). Nothing
   * that goes wrong here removes it: it may hold all that was kept, whatever Docker just said.
   */
  private async dataVolume(id: string, volume: string, signal?: AbortSignal): Promise<void> {
    if (this.owned.has(volume)) return;
    if (!(await this.hasVolume(volume, signal))) await this.makeVolume(id, volume, "data", signal);
    signal?.throwIfAborted();
    await this.own(volume, MCP_SERVER_USER, signal);
    signal?.throwIfAborted();
    this.owned.add(volume);
  }

  /**
   * An npm or PyPI package installed by its pin, into a volume of its own made now and never used before: through a way out
   * to its registry alone, with no secret, held to its digest by the install's check, from `lock` where this node kept it.
   * The volume is live once its caller records it, after this: an install cut short leaves one nothing refers to (tidied).
   */
  async install(id: string, pkg: Omit<ConnectorPackage, "reviewed" | "lock" | "install"> & { lock?: unknown; reviewed?: unknown; install?: unknown }, opts: { command?: string; lock?: string; signal?: AbortSignal } = {}): Promise<Installed> {
    if (pkg.registry === "oci") throw new Error("an image is pulled, not installed");
    const tag = newTag();
    const volume = mcpInstallVolume(this.o.node, id, tag);
    const { signal, ...made } = opts;
    await this.seen(signal);
    let ran: { code: number; stdout: string; stderr: string };
    // (Left at any step of it, it ends there: the docker client it waits on is ended, its container goes, and its volume.)
    try {
      await this.makeVolume(id, volume, "package", signal);
      signal?.throwIfAborted();
      await this.own(volume, MCP_INSTALL_USER, signal);
      signal?.throwIfAborted();
      const out = await this.wayOut(id, tag, INSTALL_HOSTS[pkg.registry], INSTALL_MAX_BYTES, signal);
      let counts: EgressCounts | null = null;
      try {
        ran = await this.docker(installArgs({ id, node: this.o.node, tag, image: this.image, way: out.way, volume, pkg: pkg as ConnectorPackage, ...made }), 10 * 60_000, signal);
      } finally {
        // (Its time up, or its leaving, ends docker's client and not its container: it goes by its own name, as it may be there still.)
        await this.clear(mcpContainer(id, "install", tag), id, false);
        counts = await out.end();
      }
      signal?.throwIfAborted();
      if (counts.past) throw new InstallRefused(`it fetched over ${INSTALL_MAX_BYTES / 1024 / 1024} MB`);
      const said = plainly(ran.stderr, 600);
      if (ran.code === 3) throw new InstallRefused(said || "what was installed isn't what was reviewed");
      if (ran.code !== 0) throw new Error(said || `its install ended with ${ran.code}`);
      const found = (() => {
        try {
          return parseBoundedJson(ran.stdout.trim().split("\n").at(-1) ?? "", OUTSIDE_JSON_DEPTH) as { lock?: { digest?: unknown; packages?: unknown }; command?: unknown; pins?: unknown };
        } catch {
          return {};
        }
      })();
      if (typeof found.command !== "string" || typeof found.lock?.digest !== "string" || typeof found.lock.packages !== "number") throw new Error("its install's check said nothing it can be held to");
      return { lock: { digest: found.lock.digest, packages: found.lock.packages }, command: found.command, volume, pins: typeof found.pins === "string" ? found.pins : null };
    } catch (error) {
      await this.removeVolume(volume);
      throw error;
    }
  }

  /** Whether an image is on this node's Docker. */
  async hasImage(ref: string): Promise<boolean> {
    return await this.is(["image", "inspect", "--format", "{{.Id}}", ref], /no such image|not found/i);
  }

  /** An image's one manifest pulled by its digest (Docker checks what it pulls against it), for this node's kind of machine. */
  async pull(ref: string, signal?: AbortSignal): Promise<void> {
    const pulled = await this.docker(["pull", "--quiet", "--platform", `linux/${IMAGE_ARCH}`, ref], 10 * 60_000, signal);
    signal?.throwIfAborted();
    if (pulled.code !== 0) throw new Error(`${ref} couldn't be pulled: ${plainly(pulled.stderr)}`);
  }

  /** An image this node pulled for a package, gone, or gone already (Docker keeps one a container uses, and this says so). */
  async removeImage(ref: string, signal?: AbortSignal): Promise<boolean> {
    const asked = await this.docker(["image", "rm", ref], 60_000, signal);
    return asked.code === 0 || /no such image/i.test(asked.stderr);
  }

  /** Whether a volume of this node's is here. */
  async hasVolume(volume: string, signal?: AbortSignal): Promise<boolean> {
    return await this.is(["volume", "inspect", "--format", "{{.Name}}", volume], /no such volume/i, signal);
  }

  /** This node's volumes of packages' servers, each with what it is. */
  async volumes(signal?: AbortSignal): Promise<McpVolume[]> {
    const label = (key: string) => `{{.Label "${MCP_LABEL}${key}"}}`;
    const listed = await this.docker(["volume", "ls", "--filter", `label=${MCP_LABEL}.node=${this.o.node}`, "--format", `{{.Name}}\t${label("")}\t${label(".kind")}`], 30_000, signal);
    if (listed.code !== 0) throw trouble(listed);
    return listed.stdout.split("\n").flatMap((line) => {
      const [name, connector, kind] = line.trim().split("\t");
      return name && connector && (kind === "package" || kind === "data") ? [{ name, connector, kind }] : [];
    });
  }

  /** A volume gone; false where Docker wouldn't (a container uses it), and it is tried again. */
  async removeVolume(volume: string, signal?: AbortSignal): Promise<boolean> {
    this.owned.delete(volume);
    return (await this.docker(["volume", "rm", volume], 30_000, signal)).code === 0;
  }

  /** The client's own environment: what docker needs to find its daemon, and the server's variables. */
  private spawnWith(argv: string[], env: Record<string, string>): ServerProcess {
    const passed = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
    return (this.o.spawn ?? spawnServer)([this.bin, ...argv], { ...passed, ...env });
  }

  /**
   * A server you approved, started: its way out first (when it declares origins), then its container with its stdio held
   * open, its package read-only from `volume` (where its install was recorded; an image has none), its own data, and its
   * secrets in its docker client's environment alone (`secrets`: name → value, as they are at the moment it is spawned, or
   * why it isn't to be). One at a time of a connector's: one there is, running or on its way out, is ended and gone first.
   * Left (`signal`) at any step of it, it ends there.
   */
  async start(id: string, pkg: ConnectorPackage, o: { volume: string | null; image?: PulledImage | null; secrets: Record<string, string> | (() => Record<string, string>); signal?: AbortSignal }): Promise<McpServerProcess> {
    const before = this.starts.get(id);
    const mine = (async () => {
      await before?.catch(() => {});
      return await this.startNow(id, pkg, o);
    })();
    this.starts.set(id, mine);
    try {
      return await mine;
    } finally {
      if (this.starts.get(id) === mine) this.starts.delete(id);
    }
  }

  private async startNow(id: string, pkg: ConnectorPackage, o: Parameters<McpServerHost["start"]>[2]): Promise<McpServerProcess> {
    const { signal } = o;
    await this.seen(signal);
    for (const [name, of] of [...this.there]) {
      if (of.connector !== id || !of.keeps) continue;
      await of.end();
      signal?.throwIfAborted();
      // (It may run still, with its secrets, on what this one would be on: no second is started. Tried as it was ended, it is
      // again at the next start of its, and as this node tidies.)
      if (this.there.has(name)) throw new SandboxStuck(`its last sandbox is still there: Docker wouldn't remove it (${name})`);
      signal?.throwIfAborted();
    }
    const tag = newTag();
    const data = this.dataOf(id, pkg);
    await this.dataVolume(id, data, signal);
    const allowed = pkg.reach.map((at) => ({ host: new URL(at).hostname, port: Number(new URL(at).port || 443) }));
    const out = allowed.length ? await this.wayOut(id, tag, allowed, undefined, signal) : null;
    try {
      // (From here to its spawning nothing is awaited.)
      signal?.throwIfAborted();
      const secrets = typeof o.secrets === "function" ? o.secrets() : o.secrets;
      const proc = this.spawnWith(serverArgs({ id, node: this.o.node, tag, pkg, workshop: this.image, env: Object.keys(secrets), way: out?.way ?? null, volume: o.volume, data, image: o.image ?? null }), secrets);
      return this.held(id, mcpContainer(id, "server", tag), proc, out, null);
    } catch (error) {
      await out?.end();
      throw error;
    }
  }

  /**
   * A server being reviewed, started to list its tools: with no way out, no secret (`env` holds stand-ins for the variables
   * it takes), no data but memory of its own, which goes with it, and its stderr read for why it doesn't start.
   */
  async probe(id: string, pkg: ConnectorPackage, o: { volume: string | null; image?: PulledImage | null; env: Record<string, string>; signal?: AbortSignal }): Promise<McpServerProcess> {
    await this.seen(o.signal);
    const tag = newTag();
    const proc = this.spawnWith(serverArgs({ id, node: this.o.node, tag, pkg, workshop: this.image, env: Object.keys(o.env), way: null, volume: o.volume, data: null, image: o.image ?? null }), o.env);
    return this.held(id, mcpContainer(id, "server", tag), proc, null, STDERR_READ);
  }

  /** A spawned server as it is held. `read`: how much of its stderr is read (a review's, which keeps nothing); null: its client's own words alone. */
  private held(id: string, name: string, proc: ServerProcess, out: { end(): Promise<EgressCounts> } | null, read: number | null): McpServerProcess {
    const keeps = read === null;
    let tail = "";
    let ended: Promise<EgressCounts | null> | null = null;
    const stop = (): Promise<EgressCounts | null> => {
      if (ended) return ended;
      ended = (async () => {
        try {
          // (What it didn't read goes with it.)
          void Promise.resolve(proc.stdin.end()).catch(() => {});
        } catch {
          // (Already closed.)
        }
        // Its client first: Docker waits for a client that reads no more of what its container writes (one that floods) before
        // it removes that container, and the client is what it was started with, not what keeps it.
        proc.kill("SIGKILL");
        await Promise.race([proc.exited, this.pause(5_000)]);
        await this.clear(name, id, keeps);
        return out ? await out.end() : null;
      })();
      // (Told to whoever waits for it; where nobody does, it is nobody's failure, never the node's.)
      ended.catch(() => {});
      return ended;
    };
    this.there.set(name, { connector: id, keeps, end: stop });
    // Read up to its cap, then no further: what is past it stays in the pipe, so its client waits, and it is ended. (A
    // running server's stderr isn't attached: this is docker's own words, a line or two.)
    void (async () => {
      const reader = proc.stderr.getReader();
      const decoder = new TextDecoder();
      let size = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          size += value.length;
          if (read !== null) tail = (tail + decoder.decode(value.subarray(-STDERR_KEPT), { stream: true })).slice(-STDERR_KEPT);
          if (size > (read ?? STDERR_READ)) {
            if (read !== null) tail = `it wrote over ${STDERR_READ / 1024} KB on stderr before it answered`;
            await stop();
            return;
          }
        }
      } catch {
        // (Its stderr ended with it.)
      }
    })();
    // However it ends, its way out ends with it.
    void proc.exited.then(() => stop()).catch(() => {});
    return {
      name,
      startedAt: this.now(),
      write: (line) => {
        const held = [proc.stdin.write(line), proc.stdin.flush?.()].filter((one) => one instanceof Promise);
        if (!held.length) return undefined;
        const read = Promise.all(held);
        // (One that is never read is told to whoever wrote it, and to nobody else.)
        read.catch(() => {});
        return read;
      },
      stdout: proc.stdout,
      stderr: () => plainly(tail),
      exited: proc.exited,
      stop,
    };
  }

  /** Once what was left from before this node started was looked for and cleared; nothing is started until it was. */
  private async seen(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const looked = (this.looked ??= this.reap());
    await Promise.race([looked, ...(signal ? [new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))] : [])]);
    signal?.throwIfAborted();
  }

  /**
   * Every container of a package's server this node left running (a crash's): removed, or kept in mind where Docker won't.
   * Where Docker doesn't say what there is, that is so, and it is asked again before anything is started.
   */
  reap(): Promise<string[]> {
    const looked = this.reapNow();
    this.looked = looked;
    looked.catch(() => {
      if (this.looked === looked) this.looked = null;
    });
    return looked;
  }

  private async reapNow(): Promise<string[]> {
    const listed = await this.docker(["ps", "-a", "--filter", `label=${MCP_LABEL}.node=${this.o.node}`, "--format", `{{.Names}}\t{{.Label "${MCP_LABEL}"}}`], 30_000);
    if (listed.code !== 0) throw trouble(listed);
    const left = listed.stdout.split("\n").flatMap((line) => {
      const [name, connector] = line.trim().split("\t");
      return name ? [{ name, connector: connector ?? "" }] : [];
    });
    if (left.length) await this.docker(["rm", "--force", "--volumes", ...left.map((c) => c.name)], 60_000);
    for (const { name, connector } of left) await this.clear(name, connector, name.includes("-server-"));
    return left.map((c) => c.name);
  }
}

/** Docker's trouble, as a command that ended with it says it. */
const trouble = (asked: { code: number; stderr: string }): Error => new Error(`this node's Docker isn't answering: ${plainly(asked.stderr) || `it ended with ${asked.code}`}`);

/** What a docker command, or what ran under it, said last: plain, with no key in it, and no more of it read than its end. */
function plainly(text: string, max = 300): string {
  // (Redacted before it is cut, so a cut leaves no part of a key.)
  return redact(plainText(text.slice(-STDERR_READ)).trim()).slice(-max);
}

/** A docker command's output, at most `max` bytes of it (the rest drained, never kept). */
async function capped(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of stream) {
    if (size >= max) continue;
    const piece = chunk.length > max - size ? chunk.subarray(0, max - size) : chunk;
    text += decoder.decode(piece, { stream: true });
    size += piece.length;
  }
  return text + decoder.decode();
}

