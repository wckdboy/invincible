import { type ConnectorPackage, OUTSIDE_JSON_DEPTH, parseBoundedJson, redact } from "@invincible/core";
import type { Socket } from "node:net";
import type { DockerRunner } from "./host.ts";
import {
  egressProxy,
  type EgressCounts,
  type EgressProxy,
  giveWay,
  INSTALL_HOSTS,
  installArgs,
  type Lookup,
  MCP_LABEL,
  MCP_WAY_UID,
  mcpContainer,
  mcpDataVolume,
  mcpPackageVolume,
  newTag,
  ownArgs,
  proxyFolder,
  runImage,
  serverArgs,
  wayArgs,
} from "./mcp-server.ts";
import { DEFAULT_IMAGE } from "./spec.ts";

/*
 * A package's MCP servers on this node's Docker (mcp-server.ts says what each container is given): installing a package
 * into its volume, starting its server with its stdio held open and its way out, stopping it, and clearing what a crash
 * left. What a server says on its stdio is the MCP client's to read, bounded (models' mcp-stdio.ts); this reads its
 * stderr into a small ring, and every other output with a cap.
 */

/** The most of a docker command's answer read (an install's own output is a few lines). */
const MAX_ANSWER = 256 * 1024;
/** The last of a server's stderr kept, for why it stopped. */
const STDERR_KEPT = 4096;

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
  /** One line to its stdin. */
  write(line: string): void;
  stdout: ReadableStream<Uint8Array>;
  /** The last of what it wrote on stderr, redacted with its secrets. */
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
}

/** An install that isn't what was reviewed (another version, another digest): refused, and its volume taken away. */
export class InstallRefused extends Error {}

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
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
}

export class McpServerHost {
  private readonly bin: string;
  private readonly image: string;
  private readonly now: () => number;
  private readonly pause: (ms: number) => Promise<void>;

  constructor(private readonly o: McpServerHostOptions) {
    this.bin = o.bin ?? Bun.which("docker") ?? "docker";
    this.image = o.image ?? DEFAULT_IMAGE;
    this.now = o.now ?? Date.now;
    this.pause = o.pause ?? ((ms) => Bun.sleep(ms));
  }

  private async docker(args: string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.o.runner) return this.o.runner(args, timeoutMs);
    const proc = Bun.spawn([this.bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([capped(proc.stdout, MAX_ANSWER), capped(proc.stderr, MAX_ANSWER), proc.exited]);
    clearTimeout(timer);
    return { code, stdout, stderr };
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
  private async wayOut(id: string, tag: string, allowed: readonly { host: string; port: number }[]): Promise<{ way: string; proxy: EgressProxy; end(): Promise<EgressCounts> }> {
    const folder = proxyFolder(this.o.root, tag);
    let proxy: EgressProxy | null = null;
    const way = mcpContainer(id, "way", tag);
    const end = async (): Promise<EgressCounts> => {
      await this.docker(["rm", "--force", way], 30_000).catch(() => null);
      const counts = proxy?.close() ?? { tunnels: {}, refused: 0, first: [] };
      folder.remove();
      return counts;
    };
    try {
      proxy = await egressProxy(folder.socket, allowed, { ...(this.o.lookup ? { lookup: this.o.lookup } : {}), ...(this.o.connect ? { connect: this.o.connect } : {}) });
      const user = this.wayUser();
      if (user.uid !== undefined) giveWay(folder, user.uid);
      const started = await this.docker(wayArgs({ id, node: this.o.node, tag, image: this.image, user: user.user, proxyDir: folder.dir }), 60_000);
      if (started.code !== 0) throw new Error(`its way out couldn't be started: ${redact(started.stderr.trim()).slice(-300)}`);
      // Ready once its forwarder listens (it says so with a file in its /tmp).
      for (let tries = 0; ; tries++) {
        const ready = await this.docker(["exec", way, "test", "-e", "/tmp/forwarding"], 10_000);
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

  /** A volume of its own, made and given to the server's user (ownArgs). `fresh`: whatever was there before is gone first. */
  private async volume(id: string, volume: string, fresh: boolean): Promise<void> {
    if (fresh) await this.docker(["volume", "rm", volume], 30_000);
    else if (await this.hasVolume(volume)) return;
    const made = await this.docker(["volume", "create", "--label", `${MCP_LABEL}=${id}`, "--label", `${MCP_LABEL}.node=${this.o.node}`, volume], 30_000);
    if (made.code !== 0) throw new Error(`its volume couldn't be made: ${redact(made.stderr.trim()).slice(-300)}`);
    const owned = await this.docker(ownArgs({ volume, image: this.image }), 60_000);
    if (owned.code !== 0) {
      await this.docker(["volume", "rm", volume], 30_000);
      throw new Error(`its volume couldn't be given to its user: ${redact(owned.stderr.trim()).slice(-300)}`);
    }
  }

  /**
   * An npm or PyPI package installed into its own volume (packageVolume), by its pin, through a way out to its registry
   * alone, with no secret; held to its digest by the install's check. `command`: the one its review named, if it did.
   */
  async install(id: string, pkg: Omit<ConnectorPackage, "reviewed" | "lock"> & { lock?: unknown; reviewed?: unknown }, command?: string): Promise<Installed> {
    if (pkg.registry === "oci") throw new Error("an image is pulled, not installed");
    const volume = this.packageVolume(id, pkg);
    const tag = newTag();
    await this.volume(id, volume, true);
    const out = await this.wayOut(id, tag, INSTALL_HOSTS[pkg.registry]);
    let ran: { code: number; stdout: string; stderr: string };
    try {
      ran = await this.docker(installArgs({ id, node: this.o.node, tag, image: this.image, way: out.way, volume, pkg: pkg as ConnectorPackage, ...(command ? { command } : {}) }), 10 * 60_000);
    } finally {
      // (Its time up kills docker's client, not its container: it goes by its own name, as it may be there still.)
      await this.docker(["rm", "--force", mcpContainer(id, "install", tag)], 30_000).catch(() => null);
      await out.end();
    }
    const said = redact(ran.stderr.trim()).slice(-600);
    if (ran.code !== 0) {
      await this.docker(["volume", "rm", volume], 30_000).catch(() => null);
      if (ran.code === 3) throw new InstallRefused(said || "what was installed isn't what was reviewed");
      throw new Error(said || `its install ended with ${ran.code}`);
    }
    const last = ran.stdout.trim().split("\n").at(-1) ?? "";
    try {
      const found = parseBoundedJson(last, OUTSIDE_JSON_DEPTH) as { lock?: { digest?: unknown; packages?: unknown }; command?: unknown };
      if (typeof found.command !== "string" || typeof found.lock?.digest !== "string" || typeof found.lock.packages !== "number") throw new Error("unread");
      return { lock: { digest: found.lock.digest, packages: found.lock.packages }, command: found.command, volume };
    } catch {
      throw new Error("its install's check said nothing it can be held to");
    }
  }

  /** An image pulled by its digest (Docker checks what it pulls against it). */
  async pull(pkg: Pick<ConnectorPackage, "registry" | "name" | "digest">): Promise<void> {
    const ref = runImage(pkg);
    const pulled = await this.docker(["pull", "--quiet", ref], 10 * 60_000);
    if (pulled.code !== 0) throw new Error(`${ref} couldn't be pulled: ${redact(pulled.stderr.trim()).slice(-300)}`);
  }

  /** Where a package of a connector's is installed on this node, by its pin. */
  packageVolume(id: string, pkg: Parameters<typeof mcpPackageVolume>[2]): string {
    return mcpPackageVolume(this.o.node, id, pkg);
  }

  /** Whether a volume of this node's is here. */
  async hasVolume(volume: string): Promise<boolean> {
    return (await this.docker(["volume", "inspect", "--format", "{{.Name}}", volume], 10_000)).code === 0;
  }

  /**
   * Its server started: its way out first (when it declares origins), then its container with its stdio held open, its
   * secrets in its docker client's environment alone (`secrets`: name → value). It has the package's volume read-only,
   * which must be installed already (or the image pulled).
   */
  async start(id: string, pkg: ConnectorPackage, secrets: Record<string, string>): Promise<McpServerProcess> {
    const tag = newTag();
    const allowed = pkg.reach.map((origin) => {
      const url = new URL(origin);
      return { host: url.hostname, port: Number(url.port || 443) };
    });
    await this.volume(id, mcpDataVolume(this.o.node, id), false);
    const out = allowed.length ? await this.wayOut(id, tag, allowed) : null;
    const name = mcpContainer(id, "server", tag);
    let proc: ServerProcess;
    try {
      // The client's own environment: what docker needs to find its daemon, and the server's secrets.
      const passed = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
      const argv = [this.bin, ...serverArgs({ id, node: this.o.node, tag, pkg, workshop: this.image, secrets: Object.keys(secrets), way: out?.way ?? null })];
      proc = (this.o.spawn ?? spawnServer)(argv, { ...passed, ...secrets });
    } catch (error) {
      await out?.end();
      throw error;
    }
    const known = Object.values(secrets);
    let tail = "";
    void (async () => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of proc.stderr) tail = (tail + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEPT);
      } catch {
        // (Its stderr ended with it.)
      }
    })();
    let ended: Promise<EgressCounts | null> | null = null;
    const stop = (): Promise<EgressCounts | null> =>
      (ended ??= (async () => {
        try {
          proc.stdin.end();
        } catch {
          // (Already closed.)
        }
        await this.docker(["rm", "--force", name], 30_000).catch(() => null);
        proc.kill("SIGKILL");
        // Its client stopped as it started may have had its container made after that: once it has ended, by name again.
        await Promise.race([proc.exited, this.pause(5_000)]);
        await this.docker(["rm", "--force", name], 30_000).catch(() => null);
        return out ? await out.end() : null;
      })());
    // However it ends, its way out ends with it.
    void proc.exited.then(() => stop());
    return {
      name,
      startedAt: this.now(),
      write: (line) => {
        proc.stdin.write(line);
        proc.stdin.flush?.();
      },
      stdout: proc.stdout,
      stderr: () => redact(tail, known),
      exited: proc.exited,
      stop,
    };
  }

  /** A connector's package volumes that aren't `keep`'s (an old version's), removed where nothing uses them; `data` too, when it is removed. */
  async removeVolumes(id: string, keep: readonly string[], data = false): Promise<string[]> {
    const listed = await this.docker(["volume", "ls", "--quiet", "--filter", `label=${MCP_LABEL}=${id}`, "--filter", `label=${MCP_LABEL}.node=${this.o.node}`], 30_000);
    const removed: string[] = [];
    for (const volume of listed.stdout.split("\n").map((v) => v.trim()).filter(Boolean)) {
      if (keep.includes(volume) || volume === mcpDataVolume(this.o.node, id)) continue;
      if ((await this.docker(["volume", "rm", volume], 30_000)).code === 0) removed.push(volume);
    }
    if (data && (await this.docker(["volume", "rm", mcpDataVolume(this.o.node, id)], 30_000)).code === 0) removed.push(mcpDataVolume(this.o.node, id));
    return removed;
  }

  /** Every container of a package's server this node left running (a crash's): removed. */
  async reap(): Promise<string[]> {
    const listed = await this.docker(["ps", "-a", "--quiet", "--filter", `label=${MCP_LABEL}.node=${this.o.node}`], 30_000);
    const ids = listed.stdout.split("\n").map((v) => v.trim()).filter(Boolean);
    if (ids.length) await this.docker(["rm", "--force", ...ids], 60_000);
    return ids;
  }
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

