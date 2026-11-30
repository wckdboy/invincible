import type { Database } from "bun:sqlite";
import {
  canonical,
  type Json,
  ConnectorError,
  ConnectorManifest,
  ConnectorPackage,
  isMcpTool,
  type McpTool,
  type NodeIdentity,
  PACKAGE_DEFAULTS,
  type PackageApproveInput,
  type PackageConnectorView,
  packageOrigin,
  type PackageReviewInput,
  type PackageReviewView,
  type PackageSandboxView,
  type PackageUpdateInput,
  drawnText,
  isDrawn,
  onlyDrawn,
  parsePackageRef,
  plainLine,
  proposedClass,
  randomId,
  type RegistrySearchView,
  type RegistryServerView,
  reviewDigest,
  runsDigest,
  sha256B64u,
  toolPin, type ImageRuns } from "@invincible/core";
import type { LedgerStore, Vault } from "@invincible/ledger";
import { type DiscoveredTool, discoverMcpTools, fitMcpTools, installedConnector, installedConnectors, latestVersion, type McpTransport, measureImage, mergeMcpTools, pinPackage, redactShort, registryServer, RegistryError, searchRegistry, StdioBroken, StdioMcpServer } from "@invincible/models";
import { IMAGE_ARCH, imageName, type Installed, InstallRefused, type LedgerEntryInput, type McpServerHost, type McpServerProcess, type McpVolume, pinTag, publicName, type PulledImage, SandboxStuck } from "@invincible/sandbox";
import type { z } from "zod";

/*
 * MCP servers shipped as packages (core's mcp-packages.ts), on this node: found in the MCP Registry, reviewed by you
 * before they are ever a connector, and run in a sandbox of their own (packages/sandbox mcp-server.ts) when they are
 * called, stopped when idle.
 *
 * - A review: the package's pin from its own registry (a digest you named that it doesn't say is refused), installed in
 *   a sandbox whose one way out is that registry, held to its digest, its dependencies pinned as one digest (its lock);
 *   then started there to list its tools with no way out at all, no data but memory of its own, and no secret: its env is
 *   stand-ins. You see the package, who publishes it, its version, digest and lock, what it may reach, its env, and its
 *   tools, each whole definition that is pinned, in a class that asks you until you say otherwise. Your yes names that
 *   review's digest, so you approve what you saw, and only then is it written as a connector.
 * - An update is a review of its own: the version installed keeps running until you approve the new one, and your
 *   arguments and env stay yours. An install anywhere that resolves to another lock, or a tool whose definition isn't the
 *   one reviewed, is refused until you review it again: new code never slips in.
 * - Its server starts on the first call, from the volume its install filled (recorded only once it was checked, and
 *   installed again, from its own lock, where it isn't), with its secrets read from the vault at that moment and given to
 *   its sandbox alone; its tools are listed and held to their pins at each start; it stops when it has been idle.
 * - What isn't a connector's any more goes from this node: an install no connector and no review stands on, the data of one
 *   removed (or of another package that had its id), an image it pulled (tidy).
 * - What an unreviewed package or its registry says is shown to you in its review alone: never in the ledger, a notice, a
 *   view an agent reads, or the answer of a call, which are in this node's own words.
 */

/** How long a search's answer is fresh, and how long the first search for something waits on the registry before saying it's on its way. */
export const REGISTRY_TTL_MS = 10 * 60_000;
const REGISTRY_WAIT_MS = 2_500;
const REGISTRY_KEPT = 200;
/** How long a server runs before it is started anew at its next call (once idle). */
export const PACKAGE_LIFE_MS = 6 * 60 * 60_000;
/** How long a review waits for you. */
export const REVIEW_TTL_MS = 60 * 60_000;
/** How often what nothing stands on any more is looked for (and at each start, and whenever a review or a connector goes). */
const TIDY_MS = 10 * 60_000;
/** And how soon again where Docker didn't let it be done: the first time after one that was, the second, and from then on. */
const TIDY_AGAIN_MS = [30_000, 2 * 60_000, TIDY_MS] as const;
/** How long a server has for each page of its tools. */
const PAGE_MS = 60_000;
/** What a review's server is given for each variable it takes: plainly none of yours. */
export const REVIEW_STAND_IN = "review-stand-in-not-a-secret";
/** The longest definition a tool is kept with (it is shown whole), and the most of all a review's. */
export const DEFINITION_MAX = 32 * 1024;
const DEFINITIONS_MAX = 512 * 1024;

/** Text from a package, its server or its registry, as one line that steers no terminal, clipped, and with no key in it. */
const said = (value: unknown, max = 400): string => {
  const line = redactShort(plainLine(onlyDrawn(String((value as Error)?.message ?? value).slice(0, 4_000))));
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** A variable's value as a review shows it: its beginning, with no key in it and what can't be seen shown; how long it is, wherever that isn't all of it. */
const short = (value: string): string => {
  const clean = redactShort(value.slice(0, 4_000));
  const line = drawnText(clean).replaceAll("\n", "⟨U+000A⟩");
  const shown = line.slice(0, 200);
  return clean === value && shown === line ? line : `${shown}… (${value.length} characters)`;
};

const OTHER_RUNS = "runs something else on this machine than you reviewed";

export class PackageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Running {
  key: string;
  manifest: ConnectorManifest;
  process: McpServerProcess;
  channel: StdioMcpServer;
  startedAt: number;
  lastUsed: number;
  /** Its tools whose live definitions aren't their pins: their server's names, each with its own here. */
  changed: Map<string, string>;
  /** It said its tools changed: listed and held again before its next job. */
  recheck: boolean;
  /** Its tools being listed and held, now: every job waits for it. */
  holding: Promise<void> | null;
}

interface Review {
  view: PackageReviewView;
  tools: Record<string, McpTool>;
  expires: number;
  /** What was installed under its id as it was prepared, whole, which its changes are from: null where nothing was. */
  against: string | null;
}

/** A listing: what the client makes of each tool, and each tool as its server defined it. */
interface Listing {
  server: string | null;
  tools: DiscoveredTool[];
  defined: Map<string, unknown[]>;
}

/** A server on its way up: stopped (`cancelled`, with why), it never runs. */
interface Start {
  key: string;
  cancelled: string | null;
  /** What it waits on now ends with it (an install, a listing). */
  ending: AbortController;
  process: McpServerProcess | null;
  promise: Promise<Running>;
}

export interface McpPackagesOptions {
  /** This node's Docker for packages' servers; null where it has none (search and reviews' listing still work). */
  host: McpServerHost | null;
  vault: Vault;
  store: LedgerStore;
  identity: NodeIdentity;
  /** What a crash left of packages' servers here, cleared (host.reap): nothing is tidied before, and the host itself starts nothing before. */
  ready?: Promise<unknown>;
  /** This node's name, as views say where a server runs. */
  node: string;
  local: Database;
  ledger: (entry: LedgerEntryInput) => void;
  log: (message: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** Where the MCP Registry is (tests: a stand-in). */
  registry?: string;
  /** Whether a name is the internet's, where an image's layers are kept (tests: a stand-in). */
  publicName?: (host: string) => Promise<boolean>;
}

/** What its server is started from, and what each of its tools is held to: anything of it changed is another, started anew. */
const runKey = (manifest: ConnectorManifest): string => {
  const { reviewed: _, source: __, ...pin } = manifest.package!;
  const tools = Object.fromEntries(Object.entries(manifest.tools).map(([name, tool]) => [name, isMcpTool(tool) ? [tool.remote, tool.schema] : []]));
  return sha256B64u(canonical({ pin, tools }));
};

/** A connector as it stands, whole but for who may call it: what a review's changes are from. */
const standing = (manifest: ConnectorManifest | null): string | null => {
  if (!manifest) return null;
  const { access: _, ...rest } = manifest;
  return sha256B64u(canonical(rest as unknown as Json));
};

type ToolClass = McpTool["class"];

export class McpPackages {
  /** How long a server has to list its tools, all its pages together (tests: less). */
  static listMs = 120_000;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly running = new Map<string, Running>();
  private readonly starting = new Map<string, Start>();
  /** What is being prepared or started now, by connector: its volumes and images are left be (tidy). */
  private readonly busy = new Map<string, number>();
  private tidying: Promise<void> = Promise.resolve();
  private tidyQueued = false;
  /** What is removed by it, now: what begins waits for that alone, not for what Docker takes to say what there is. */
  private removing: Promise<void> = Promise.resolve();
  private tidyDue = 0;
  /** How often in a row it wasn't done, and why, as last said. */
  private untidied = { times: 0, why: "" };
  /** How each one's sandbox last ended, or why it couldn't start. */
  private readonly last = new Map<string, { at: number; why: string; failed: boolean; reached: Record<string, number>; refused: number }>();
  private readonly pending = new Map<string, Review>();
  /** The ids a review is being prepared for now, each with what ends it: one at a time each. */
  private readonly preparing = new Map<string, AbortController>();
  /** All that is being prepared or started, and each server being stopped: what this node waits for as it stops. */
  private readonly work = new Set<Promise<unknown>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private closed = false;
  /** What is asked of Docker for a tidy ends with it: the node stopping. */
  private readonly closing = new AbortController();
  private readonly closes = new Promise<void>((resolve) => this.closing.signal.addEventListener("abort", () => resolve(), { once: true }));
  private readonly searches = new Map<string, { at: number; view: Omit<RegistrySearchView, "stale" | "pending">; asking: Promise<void> | null }>();

  constructor(private readonly o: McpPackagesOptions) {
    this.now = o.now ?? Date.now;
    this.fetch = o.fetch ?? fetch;
    // An install is its volume's only once it is here, which is after its check: one cut short is nobody's (tidy).
    o.local.exec("CREATE TABLE IF NOT EXISTS mcp_package_installs (connector TEXT NOT NULL, pin TEXT NOT NULL, lock TEXT NOT NULL, volume TEXT NOT NULL, packages INTEGER NOT NULL, command TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (connector, pin, lock))");
    // Each lock itself, as its install's check said it: an install made again is made from it, by its hashes.
    o.local.exec("CREATE TABLE IF NOT EXISTS mcp_locks (lock TEXT PRIMARY KEY, pins TEXT NOT NULL, at INTEGER NOT NULL)");
    // Each package's image as it was measured on this node: the one manifest of it that runs here, the labels it would set,
    // what it runs, and whether this node pulled it (one that was here before isn't its own to remove).
    o.local.exec("CREATE TABLE IF NOT EXISTS mcp_package_images (name TEXT PRIMARY KEY, ref TEXT NOT NULL, labels TEXT NOT NULL, runs TEXT NOT NULL, pulled INTEGER NOT NULL, at INTEGER NOT NULL)");
  }

  // ---- the registry -------------------------------------------------------------------------------------------------

  /**
   * The registry searched, from the cache: a fresh answer at once; a stale one at once while a new one is asked; none
   * yet, a moment's wait, then `pending` while it is still asked. One search of a kind at a time.
   */
  async search(query: string, cursor?: string): Promise<RegistrySearchView> {
    const q = query.trim();
    if (q.length > 0 && q.length < 3) return { query: q, servers: [], next: null, fetchedAt: null, stale: false, pending: false, problem: "search for at least 3 characters" };
    const key = `${q.toLowerCase()}\n${cursor ?? ""}`;
    const hit = this.searches.get(key);
    const fresh = hit && hit.view.fetchedAt !== null && this.now() - hit.at < REGISTRY_TTL_MS && !hit.view.problem;
    if (hit && fresh) return { ...hit.view, stale: false, pending: false };
    const asking = hit?.asking ?? this.ask(key, q, cursor);
    if (hit?.view.fetchedAt) return { ...hit.view, stale: true, pending: true };
    const answered = await Promise.race([asking.then(() => true), Bun.sleep(REGISTRY_WAIT_MS).then(() => false)]);
    const now = this.searches.get(key);
    if (answered && now) return { ...now.view, stale: false, pending: false };
    return { query: q, servers: [], next: null, fetchedAt: null, stale: false, pending: true, problem: null };
  }

  private ask(key: string, query: string, cursor?: string): Promise<void> {
    const entry = this.searches.get(key) ?? { at: 0, view: { query, servers: [], next: null, fetchedAt: null, problem: null }, asking: null };
    const asking = (async () => {
      try {
        const found = await searchRegistry(this.fetch, query, { ...(cursor ? { cursor } : {}), ...(this.o.registry ? { base: this.o.registry } : {}) });
        entry.view = { query, servers: found.servers, next: found.next, fetchedAt: this.now(), problem: null };
        entry.at = this.now();
      } catch (error) {
        // A stale answer stays shown; the problem is said beside it.
        entry.view = { ...entry.view, problem: error instanceof RegistryError ? said(error) : `the MCP Registry couldn't be reached: ${said(error, 200)}` };
        entry.at = entry.view.fetchedAt ? entry.at : this.now();
      } finally {
        entry.asking = null;
      }
    })();
    entry.asking = asking;
    this.searches.set(key, entry);
    while (this.searches.size > REGISTRY_KEPT) this.searches.delete(this.searches.keys().next().value!);
    return asking;
  }

  // ---- reviews ------------------------------------------------------------------------------------------------------

  reviews(): PackageReviewView[] {
    return [...this.pending.values()].filter((r) => r.expires > this.now()).map((r) => r.view);
  }

  review(id: string): PackageReviewView | null {
    return this.reviews().find((r) => r.id === id) ?? null;
  }

  /** A review left: one waiting, or one being prepared, which ends where it stands. */
  dismiss(id: string): void {
    const preparing = this.preparing.get(id);
    preparing?.abort(new PackageError(409, `you left ${id}'s review as it was prepared`));
    if (!this.pending.delete(id) && !preparing) throw new PackageError(404, `no review of ${id} waits`);
    void this.tidy();
  }

  /**
   * A review prepared: its pin from its registry, installed and held to it, started with no way out to list its tools.
   */
  prepare(input: PackageReviewInput): Promise<PackageReviewView> {
    return this.reviewing(input.id, (signal) => this.prepareNow(input, "new", signal));
  }

  /** A review being prepared, from its first step: one at a time of a connector's, which may be left at any. */
  private async reviewing(id: string, work: (signal: AbortSignal) => Promise<PackageReviewView>): Promise<PackageReviewView> {
    if (this.closed) throw new PackageError(503, "the node is stopping");
    if (this.preparing.has(id)) throw new PackageError(409, `a review of ${id} is being prepared already`);
    const leaving = new AbortController();
    this.preparing.set(id, leaving);
    try {
      return await this.working(id, () => work(leaving.signal));
    } catch (error) {
      // (What it was doing as it was left says so in its own words: it was left.)
      throw leaving.signal.aborted ? leaving.signal.reason : error;
    } finally {
      this.preparing.delete(id);
      // (The review it took the place of, or what it installed and couldn't be listed from.)
      void this.tidy();
    }
  }

  /** Work that a connector's volumes or image stand under: tidy leaves them be while it goes on, and has removed what it does before it begins. */
  private async working<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
    const done = (async () => {
      await this.removing.catch(() => {});
      return await work();
    })();
    this.work.add(done);
    try {
      return await done;
    } finally {
      this.work.delete(done);
      const left = this.busy.get(id)! - 1;
      if (left) this.busy.set(id, left);
      else this.busy.delete(id);
    }
  }

  /** `kind`: an update of the connector installed, whose classes it keeps for the tools it still has. */
  private async prepareNow(input: PackageReviewInput, kind: "new" | "update", signal: AbortSignal): Promise<PackageReviewView> {
    const host = this.o.host;
    if (!host) throw new PackageError(424, "this node runs no package's server (it has no Docker for its sandboxes): review it on a node that has");
    const previous = installedConnector(this.o.store, input.id);
    if (previous && !previous.package) throw new PackageError(409, `${input.id} is a connector already, and not a package's: remove it first, or choose another id`);
    if (kind === "new" && previous) throw new PackageError(409, `${input.id} is installed: update it (invincible connector update ${input.id})`);

    // What to install: a package you named, or the one a server of the registry's ships.
    let spec: { registry: ConnectorPackage["registry"]; name: string; version: string; digest?: string };
    let source: ConnectorPackage["source"];
    let namespace: RegistryServerView["publisher"] | null = null;
    // An update is of your connector: its name, its arguments and its env stay as they are, but where you say otherwise.
    const yours = kind === "update" ? previous : null;
    let args = input.args ?? yours?.package?.args;
    let env = input.env ?? yours?.package?.env;
    let label = input.label ?? yours?.label;
    let description = input.description ?? yours?.description;
    const offers: string[] = [];
    try {
      if (input.server) {
        const view = await registryServer(this.fetch, input.server.name, input.server.version ?? "latest", { signal, ...(this.o.registry ? { base: this.o.registry } : {}) });
        const ships = view.packages.filter((p) => !input.server!.registry || p.registry === input.server!.registry);
        const chosen = ships[0];
        if (!chosen) throw new PackageError(422, `${view.name} ships no package that runs here${view.others.length ? ` (it ships: ${view.others.join(", ")})` : ""}${view.remotes.length ? `; it is hosted: add it by its address (${view.remotes[0]!.url})` : ""}`);
        if (!chosen.pinned) throw new PackageError(422, `${view.name}'s package names no exact version (${chosen.version || "none"}): it can't be pinned`);
        if (chosen.needs.length && !args) throw new PackageError(422, `${view.name}'s package needs arguments it can't be given here: ${chosen.needs.join(", ")}. Name it yourself (${chosen.ref}) with its arguments`);
        spec = { registry: chosen.registry, name: chosen.name, version: chosen.version };
        source = { server: view.name, version: view.version };
        namespace = view.publisher;
        if (yours?.package) {
          if (JSON.stringify(chosen.args) !== JSON.stringify(args)) offers.push(`arguments: ${drawnText(JSON.stringify(chosen.args))}`);
          for (const e of chosen.env) if (!Object.hasOwn(yours.package.env, e.name)) offers.push(`${said(e.name, 64)}${e.required ? ", which it says it needs" : ""}`);
        }
        args ??= chosen.args;
        env ??= Object.fromEntries(chosen.env.map((e) => [e.name, { secret: `${input.id}.${e.name}`, ...(e.required ? {} : { optional: true }) }]));
        label ??= view.title.slice(0, 64);
        description ??= view.description.slice(0, 500);
      } else {
        spec = parsePackageRef(input.ref!);
      }
    } catch (error) {
      if (error instanceof PackageError) throw error;
      throw new PackageError(error instanceof RegistryError ? 502 : 400, said(error));
    }
    if (kind === "update" && previous?.package && (previous.package.registry !== spec.registry || previous.package.name !== spec.name)) {
      throw new PackageError(409, `${input.id} is ${previous.package.registry}:${previous.package.name}; another package is another connector`);
    }

    // Its pin, as its own registry says; a digest you expect that it doesn't say is refused.
    let pinned: Awaited<ReturnType<typeof pinPackage>>;
    try {
      pinned = await pinPackage(this.fetch, spec.registry, spec.name, spec.version, signal);
    } catch (error) {
      throw new PackageError(502, said(error));
    }
    signal.throwIfAborted();
    const expected = input.digest ?? spec.digest;
    if (expected && expected !== pinned.digest) {
      this.o.ledger({ class: "read", resource: "connector.mcp", target: input.id, verdict: "deny", reason: "a package's digest wasn't the one expected", detail: `${spec.registry}:${spec.name} ${spec.version}: its registry says ${pinned.digest.slice(0, 24)}…, not ${expected.slice(0, 24)}…` });
      throw new PackageError(409, `digest mismatch: ${spec.registry} says ${spec.name} ${spec.version} is ${pinned.digest}, not ${expected}`);
    }
    const old = previous?.package;
    const draft = {
      registry: spec.registry,
      name: spec.name,
      version: spec.version,
      digest: pinned.digest,
      ...(pinned.file ? { file: pinned.file } : {}),
      ...((input.command ?? (kind === "update" ? old?.command : undefined)) ? { command: input.command ?? old?.command } : {}),
      args: args ?? [],
      env: env ?? {},
      reach: input.reach ?? (kind === "update" ? (old?.reach ?? []) : []),
      ...((input.limits ?? old?.limits) ? { limits: input.limits ?? old?.limits } : {}),
      ...((source ?? old?.source) ? { source: source ?? old?.source } : {}),
    };
    // Checked as it will be kept (its lock and your word aside, which come next).
    const install = kind === "update" && old ? old.install : randomId(16);
    const shaped = ConnectorPackage.safeParse({ ...draft, ...(draft.registry !== "oci" ? { lock: { digest: "x".repeat(43), packages: 1 } } : {}), install, reviewed: { at: 0, by: "review" } });
    if (!shaped.success) throw new PackageError(400, shaped.error.issues.map((i) => `${i.path.join(".") || "package"}: ${i.message}`).join("; "));

    signal.throwIfAborted();
    const unavailable = await host.unavailable(draft);
    signal.throwIfAborted();
    if (unavailable) throw new PackageError(424, unavailable);
    let pkg: ConnectorPackage;
    let volume: string | null = null;
    let image: Awaited<ReturnType<McpPackages["image"]>> | null = null;
    try {
      if (draft.registry === "oci") {
        image = await this.image(draft, signal);
        pkg = { ...shaped.data, runs: runsDigest(image.runs) };
      } else {
        // The same pin installed and checked here before (its server may be running from it): that install, as it was.
        const row = this.installsOf(input.id, draft).find((r) => (!draft.command || draft.command === r.command) && (!old?.lock || pinTag(old) !== pinTag(draft) || old.lock.digest === r.lock));
        if (row && (await host.hasVolume(row.volume))) {
          volume = row.volume;
          pkg = { ...shaped.data, lock: { digest: row.lock, packages: row.packages }, command: row.command };
        } else {
          const installed = await host.install(input.id, draft, { signal, ...(draft.command ? { command: draft.command } : {}) });
          this.recordInstall(input.id, draft, installed);
          volume = installed.volume;
          pkg = { ...shaped.data, lock: installed.lock, command: installed.command };
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      const refused = error instanceof InstallRefused;
      // (What its install said is yours to read, here: the ledger has this node's words for it.)
      this.o.ledger({ class: "modify", resource: "connector.mcp", target: input.id, verdict: "deny", reason: refused ? "a package's install wasn't what its registry pinned" : "a package couldn't be installed for its review", detail: `${spec.registry}:${spec.name} ${spec.version}` });
      throw new PackageError(refused ? 409 : 502, refused ? said(error, 600) : `it couldn't be installed: ${said(error, 600)}`);
    }

    // Its tools, listed in its sandbox with no way out, no data and no secret. Each variable it needs is a stand-in, and so
    // is an optional one whose secret is here for it: it is listed as it would run.
    const origin = packageOrigin(input.id, pkg);
    const probe = ConnectorManifest.parse({ id: input.id, label: (label ?? input.id).slice(0, 64), origin, mcp: { path: "/" }, package: { ...pkg, reach: [] }, tools: {} });
    const standIns = Object.fromEntries(Object.entries(pkg.env).flatMap(([name, ref]) => (!ref.optional || this.entered(input.id, origin, ref.secret) ? [[name, REVIEW_STAND_IN]] : [])));
    let server: string | null = null;
    let problem: string | null = null;
    let found: Listing = { server: null, tools: [], defined: new Map() };
    let process: McpServerProcess | null = null;
    signal.throwIfAborted();
    try {
      process = await host.probe(input.id, { ...pkg, reach: [] }, { volume, image, env: standIns, signal });
      // (A stand-in it says back reads as its secret's would where it runs: its definitions are the same either way.)
      const channel = new StdioMcpServer(process, [REVIEW_STAND_IN], this.now);
      const left = () => channel.fail("you left its review");
      signal.addEventListener("abort", left, { once: true });
      try {
        signal.throwIfAborted();
        await channel.open(60_000);
        found = await this.list(channel, probe);
        server = found.server === null ? null : said(found.server, 128);
      } finally {
        signal.removeEventListener("abort", left);
        await channel.close();
      }
    } catch (error) {
      const needs = Object.keys(standIns);
      problem = `it didn't list its tools in its sandbox: ${said(error)}${needs.length ? ` (a review gives it no secret: ${needs.join(", ")} ${needs.length === 1 ? "was a stand-in" : "were stand-ins"}, and one that needs a real one to list its tools can't be reviewed)` : ""}`;
    } finally {
      await process?.stop();
    }

    signal.throwIfAborted();
    const { kept, leftOut, shown: definitions } = whole(found);
    const before = kind === "update" ? (previous?.tools ?? {}) : {};
    const { tools, report } = mergeMcpTools(kept, before, {});
    // A tool you haven't classed asks you, whatever it claims of itself: its claim is shown beside it, yours to take.
    const claims = Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, proposedClass(tool.hints)]));
    for (const name of report.added) if (tools[name]!.class !== "delete") tools[name] = { ...tools[name]!, class: "outward" };
    if (Object.keys(tools).length > 64) problem ??= `it lists ${Object.keys(tools).length} tools; a connector keeps 64 at most`;
    const listed: PackageReviewView["tools"] = Object.entries(tools).map(([name, tool]) => ({
      name,
      remote: tool.remote,
      description: drawnText(tool.description),
      class: tool.class,
      claims: claims[name]!,
      hints: tool.hints ?? null,
      params: Object.entries(tool.params ?? {}).map(([p, param]) => (param.required ? p : `[${p}]`)),
      change: kind === "update" ? (report.added.includes(name) ? "added" : report.changed.includes(name) ? "changed" : null) : null,
      definition: definitions.get(tool.remote)!,
      pin: tool.schema,
    }));
    const changes: PackageReviewView["changes"] =
      kind === "update" && old
        ? {
            version: old.version === pkg.version ? null : [old.version, pkg.version],
            digest: old.digest !== pkg.digest,
            lock: (old.lock?.digest ?? null) !== (pkg.lock?.digest ?? null),
            reach: { added: pkg.reach.filter((r) => !old.reach.includes(r)), removed: old.reach.filter((r) => !pkg.reach.includes(r)) },
            env: {
              added: Object.keys(pkg.env).filter((e) => !Object.hasOwn(old.env, e)),
              removed: Object.keys(old.env).filter((e) => !Object.hasOwn(pkg.env, e)),
              changed: Object.keys(pkg.env).filter((e) => Object.hasOwn(old.env, e) && canonical(old.env[e]!) !== canonical(pkg.env[e]!)),
            },
            command: (old.command ?? null) === (pkg.command ?? null) ? null : [old.command ?? null, pkg.command ?? null],
            args: canonical(old.args) === canonical(pkg.args) ? null : [old.args, pkg.args],
            limits: canonical({ ...PACKAGE_DEFAULTS, ...old.limits }) !== canonical({ ...PACKAGE_DEFAULTS, ...pkg.limits }),
            added: report.added,
            changed: report.changed,
            removed: report.removed,
          }
        : null;
    const { reviewed: _, install: __, ...shown } = pkg;
    const view: PackageReviewView = {
      id: input.id,
      review: "",
      kind,
      label: plainLine(onlyDrawn(label ?? spec.name.split("/").pop() ?? input.id)).slice(0, 64) || input.id,
      description: description == null ? null : onlyDrawn(description),
      package: shown,
      publisher: { registry: spec.registry === "oci" ? spec.name.split("/")[0]! : spec.registry, maintainers: (pinned.maintainers ?? []).map((m) => said(m, 64)), namespace },
      origin,
      tools: listed,
      leftOut,
      changes,
      offers,
      server,
      runs: image ? { entrypoint: image.runs.entrypoint.map(drawnText), cmd: image.runs.cmd.map(drawnText), env: image.runs.env.map(({ name, value }) => ({ name, value: short(value) })) } : null,
      problem,
      preparedAt: this.now(),
      node: this.o.node,
    };
    view.review = reviewDigest(view);
    this.pending.set(input.id, { view, tools, expires: this.now() + REVIEW_TTL_MS, against: standing(previous) });
    this.o.ledger({ class: "read", resource: "connector.mcp", target: input.id, verdict: "allow", reason: kind === "update" ? "prepared a package's update for your review" : "prepared a package for your review", detail: `${spec.registry}:${spec.name} ${spec.version} ${pkg.digest.slice(0, 24)}…${pkg.lock ? ` · lock of ${pkg.lock.packages}` : ""} · ${listed.length} tools${problem ? " · its tools couldn't all be listed" : ""}` });
    return view;
  }

  /** An update's review: its newest version (the registry entry's, else its package registry's) or the one you named. */
  async update(input: z.infer<typeof PackageUpdateInput>): Promise<PackageReviewView> {
    const pkg = installedConnector(this.o.store, input.id)?.package;
    if (!pkg) throw new PackageError(404, `${input.id} isn't a package's connector`);
    return await this.reviewing(input.id, (signal) => this.updateNow(input, pkg, signal));
  }

  private async updateNow(input: z.infer<typeof PackageUpdateInput>, pkg: ConnectorPackage, signal: AbortSignal): Promise<PackageReviewView> {
    let version = input.version;
    let server: PackageReviewInput["server"];
    try {
      if (!version && pkg.source) {
        const view = await registryServer(this.fetch, pkg.source.server, "latest", { signal, ...(this.o.registry ? { base: this.o.registry } : {}) });
        const same = view.packages.find((p) => p.registry === pkg.registry && p.name === pkg.name);
        if (same?.pinned) {
          version = same.version;
          server = { name: view.name, version: view.version, registry: pkg.registry };
        }
      }
      version ??= (await latestVersion(this.fetch, pkg.registry, pkg.name, signal)) ?? undefined;
    } catch (error) {
      throw new PackageError(502, said(error));
    }
    if (!version) throw new PackageError(422, `${pkg.name} has no newest version its registry says: name one (--version)`);
    const { id: _, version: __, ...yours } = input;
    if (version === pkg.version && !input.version && !Object.keys(yours).length) {
      const pinned = await pinPackage(this.fetch, pkg.registry, pkg.name, version, signal).catch(() => null);
      if (pinned?.digest === pkg.digest) throw new PackageError(409, `${input.id} is up to date: ${pkg.name} ${pkg.version}`);
    }
    const sep = pkg.registry === "pypi" ? "==" : pkg.registry === "oci" ? ":" : "@";
    return await this.prepareNow({ id: input.id, ...yours, ...(server ? { server } : { ref: `${pkg.registry}:${pkg.name}${sep}${version}` }) }, "update", signal);
  }

  /** Your yes to the review waiting, as it was shown: its connector written as reviewed. */
  approve(input: z.infer<typeof PackageApproveInput>, by: string): ConnectorManifest {
    const waiting = this.pending.get(input.id);
    if (!waiting || waiting.expires <= this.now()) throw new PackageError(404, `no review of ${input.id} waits: prepare one`);
    if (waiting.view.review !== input.review) throw new PackageError(409, "that isn't the review waiting (it was prepared again since): look at it again");
    if (!Object.keys(waiting.tools).length && waiting.view.problem) throw new PackageError(409, `its tools weren't listed, so there is nothing to approve: ${waiting.view.problem}`);
    const tools: Record<string, McpTool> = {};
    const classes = new Map(Object.entries(input.classes ?? {}));
    for (const [name, tool] of Object.entries(waiting.tools)) tools[name] = { ...tool, class: (classes.get(name) ?? classes.get("*") ?? tool.class) as ToolClass };
    for (const name of classes.keys()) if (name !== "*" && !Object.hasOwn(waiting.tools, name)) throw new PackageError(400, `the review has no tool ${said(name, 48)}`);
    const previous = installedConnector(this.o.store, input.id);
    // (Another node of yours approved, changed or removed it meanwhile: what this review says is new isn't what is.)
    if (standing(previous) !== waiting.against) throw new PackageError(409, `${input.id} changed since this review was prepared: prepare it again`);
    const draft = {
      id: input.id,
      label: waiting.view.label,
      ...(waiting.view.description ? { description: waiting.view.description } : {}),
      origin: waiting.view.origin,
      mcp: { path: "/" },
      // (An update is the same install of it; one added, or added again, another.)
      package: { ...waiting.view.package, install: previous?.package?.install ?? randomId(16), reviewed: { at: this.now(), by: by.slice(0, 64) } },
      tools,
      ...(previous?.access ? { access: previous.access } : {}),
      ...(previous?.private ? { private: true } : {}),
    };
    const fitted = fitMcpTools(tools, (t) => JSON.stringify({ ...draft, tools: t }).length);
    if (!fitted) throw new PackageError(413, `${waiting.view.label}'s tools are too many to keep in the mind, even in short`);
    const parsed = ConnectorManifest.safeParse({ ...draft, tools: fitted });
    if (!parsed.success) throw new PackageError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 5).join("; "));
    this.o.store.emit(this.o.identity, "connector.set", { id: input.id, manifest: parsed.data as unknown as Record<string, unknown> });
    this.pending.delete(input.id);
    const pkg = parsed.data.package!;
    this.o.ledger({
      class: "modify",
      resource: "connector.mcp",
      target: input.id,
      verdict: "approved",
      reason: waiting.view.kind === "update" ? "you approved a package's update, as reviewed" : "you approved a package's MCP server, as reviewed",
      detail: `${pkg.registry}:${pkg.name} ${pkg.version} ${pkg.digest}${pkg.lock ? ` · lock ${pkg.lock.digest} (${pkg.lock.packages})` : ""} · reach: ${pkg.reach.join(", ") || "none"} · ${Object.keys(fitted).length} tools · review ${input.review}`.slice(0, 2000),
    });
    // An older version running (or starting) stops now; what it stood on goes once nothing does.
    void this.stop(input.id, "you approved another version").then(() => this.tidy()).catch(() => {});
    return parsed.data;
  }

  /** A package's connector removed: its sandbox stopped, and its volumes, its image and the record of its installs gone from this node. */
  async removed(id: string): Promise<void> {
    await this.stop(id, "removed");
    this.pending.delete(id);
    await this.tidy();
  }

  // ---- what this node keeps of them -----------------------------------------------------------------------------------

  private installsOf(id: string, pkg: Parameters<typeof pinTag>[0]): { lock: string; volume: string; packages: number; command: string }[] {
    return this.o.local.query<{ lock: string; volume: string; packages: number; command: string }, [string, string]>("SELECT lock, volume, packages, command FROM mcp_package_installs WHERE connector = ? AND pin = ? ORDER BY at DESC").all(id, pinTag(pkg));
  }

  private recordInstall(id: string, pkg: Parameters<typeof pinTag>[0], installed: Installed): void {
    if (installed.pins !== null) this.o.local.query("INSERT OR REPLACE INTO mcp_locks (lock, pins, at) VALUES (?, ?, ?)").run(installed.lock.digest, installed.pins, this.now());
    this.o.local.query("INSERT OR REPLACE INTO mcp_package_installs (connector, pin, lock, volume, packages, command, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, pinTag(pkg), installed.lock.digest, installed.volume, installed.lock.packages, installed.command, this.now());
  }

  /**
   * A package's image on this node: the one manifest of it this kind of machine runs, measured before it is ever pulled or
   * run here (one that was here already too), and pulled by its own digest. `approved`: held to what it runs as it was
   * approved (one approved before that was kept, to what this node measured it as), before it is pulled.
   */
  private async image(pkg: Pick<ConnectorPackage, "name" | "digest">, signal?: AbortSignal, approved?: ConnectorManifest): Promise<PulledImage & { runs: ImageRuns }> {
    const host = this.o.host!;
    const row = this.o.local.query<{ ref: string; labels: string; runs: string }, [string]>("SELECT ref, labels, runs FROM mcp_package_images WHERE name = ?").get(imageName(pkg));
    const was = row ? (JSON.parse(row.runs) as ImageRuns) : null;
    const held = approved ? (approved.package!.runs ?? (was ? runsDigest(was) : null)) : undefined;
    if (held === null) throw this.otherRuns(approved!, "was approved before what it runs was kept, and this node never measured it");
    if (row && (await host.hasImage(row.ref))) {
      if (held !== undefined && runsDigest(was!) !== held) throw this.otherRuns(approved!, OTHER_RUNS);
      return { ref: row.ref, labels: JSON.parse(row.labels) as string[], runs: was! };
    }
    const measured = await measureImage(this.fetch, pkg.name, pkg.digest, { arch: IMAGE_ARCH, allow: this.o.publicName ?? publicName, ...(signal ? { signal } : {}) });
    if (held !== undefined && runsDigest(measured.runs) !== held) throw this.otherRuns(approved!, OTHER_RUNS);
    const image = { ref: `${pkg.name}@${measured.manifest}`, labels: measured.labels, runs: measured.runs };
    const here = await host.hasImage(image.ref);
    signal?.throwIfAborted();
    if (!here) await host.pull(image.ref, signal);
    this.o.local.query("INSERT OR REPLACE INTO mcp_package_images (name, ref, labels, runs, pulled, at) VALUES (?, ?, ?, ?, ?, ?)").run(imageName(pkg), image.ref, JSON.stringify(image.labels), JSON.stringify(image.runs), here ? 0 : 1, this.now());
    return image;
  }

  /** An image that isn't known to run here what you approved: neither pulled nor run, and said so. */
  private otherRuns(manifest: ConnectorManifest, why: string): ConnectorError {
    const pkg = manifest.package!;
    const again = `invincible connector update ${manifest.id} --version ${pkg.version}`;
    this.notice(`mcp-runs:${manifest.id}`, `${manifest.label}'s image isn't what you reviewed on ${this.o.node}`, `${imageName(pkg)} ${why}. It isn't run there until you review it there: ${again}`);
    return new ConnectorError(`${manifest.label}'s image ${why}: it isn't run until you review it on ${this.o.node} (${again})`);
  }

  /** Whether a secret is in the vault for this connector, pinned to its origin. */
  private entered(id: string, origin: string, secret: string): boolean {
    const info = this.o.vault.info(secret);
    return info !== null && info !== undefined && info.provider === id && info.origin === origin;
  }

  /**
   * What nothing stands on any more, gone from this node: each install no connector and no review waiting is of, its lock
   * with it; the data of a connector removed, or of another package than the one its id is now; and an image this node
   * pulled that none of them runs. What is being prepared or started is left be, and one Docker won't remove yet is tried
   * again. Where Docker doesn't let it be done, it is tried ever later, and said once. One at a time; asked again while one
   * is waiting to run, it is that one.
   */
  tidy(): Promise<void> {
    if (this.tidyQueued) return this.tidying;
    this.tidyQueued = true;
    this.tidying = this.tidying.then(async () => {
      await Promise.race([this.o.ready, this.closes]);
      this.tidyQueued = false;
      if (this.closed) return;
      try {
        await this.tidyNow(this.closing.signal);
        this.untidied = { times: 0, why: "" };
      } catch (error) {
        if (this.closed) return;
        this.tidyDue = this.now() + TIDY_AGAIN_MS[Math.min(this.untidied.times, TIDY_AGAIN_MS.length - 1)]!;
        const why = said(error);
        if (why !== this.untidied.why) this.o.log(`mcp tidy: ${why}`);
        this.untidied = { times: this.untidied.times + 1, why };
      }
    });
    return this.tidying;
  }

  private async tidyNow(signal: AbortSignal): Promise<void> {
    const host = this.o.host;
    if (!host) return;
    this.tidyDue = this.now() + TIDY_MS;
    await host.retry(signal);
    if (this.closed) return;
    for (const [id, review] of this.pending) if (review.expires <= this.now()) this.pending.delete(id);
    const volumes = await host.volumes(signal);
    if (this.closed) return;
    await (this.removing = this.removeNow(host, volumes, signal));
  }

  private async removeNow(host: McpServerHost, volumes: McpVolume[], signal: AbortSignal): Promise<void> {
    // From here to the removals nothing is awaited: what stands is judged as it is now.
    const kept = new Set<string>();
    const locks = new Set<string>();
    const unread = new Set<string>();
    const stand = (id: string, pkg: Omit<ConnectorPackage, "reviewed" | "install">) => {
      if (!pkg.lock) return;
      kept.add(`${id}\n${pinTag(pkg)}\n${pkg.lock.digest}`);
      locks.add(pkg.lock.digest);
    };
    for (const c of installedConnectors(this.o.store)) {
      if (c.manifest?.package) stand(c.id, c.manifest.package);
      // (One this node can't read, written by a newer one, is left as it is. One removed has no manifest to read.)
      else if (!c.manifest && this.o.store.lww(`connector:${c.id}`)?.value) unread.add(c.id);
    }
    for (const [id, review] of this.pending) stand(id, review.view.package);
    const live = new Set<string>();
    for (const row of this.o.local.query<{ connector: string; pin: string; lock: string; volume: string }, []>("SELECT connector, pin, lock, volume FROM mcp_package_installs").all()) {
      if (kept.has(`${row.connector}\n${row.pin}\n${row.lock}`) || this.busy.has(row.connector) || unread.has(row.connector)) {
        live.add(row.volume);
        locks.add(row.lock);
      } else this.o.local.query("DELETE FROM mcp_package_installs WHERE volume = ?").run(row.volume);
    }
    for (const { lock } of this.o.local.query<{ lock: string }, []>("SELECT lock FROM mcp_locks").all()) if (!locks.has(lock) && !this.busy.size) this.o.local.query("DELETE FROM mcp_locks WHERE lock = ?").run(lock);
    for (const volume of volumes) {
      // (Asked again for each: a start begun meanwhile waits for this to be done, and then finds its own.)
      if (this.busy.has(volume.connector) || unread.has(volume.connector)) continue;
      if (volume.kind === "package" ? live.has(volume.name) : !this.over(volume)) continue;
      await host.removeVolume(volume.name, signal);
      if (this.closed) return;
    }
    for (const { name, ref, pulled } of this.o.local.query<{ name: string; ref: string; pulled: number }, []>("SELECT name, ref, pulled FROM mcp_package_images").all()) {
      if (this.busy.size || unread.size) break;
      const runs = [...installedConnectors(this.o.store).flatMap((c) => (c.manifest?.package ? [c.manifest.package] : [])), ...[...this.pending.values()].map((r) => r.view.package)];
      if (runs.some((pkg) => pkg.registry === "oci" && imageName(pkg) === name)) continue;
      const gone = !pulled || (await host.removeImage(ref, signal));
      if (this.closed) return;
      if (gone) this.o.local.query("DELETE FROM mcp_package_images WHERE name = ?").run(name);
    }
  }

  /** Whether what a server kept is over: its connector was removed, or is another package's, another install's or none's now. */
  private over(volume: McpVolume): boolean {
    const entry = this.o.store.lww<unknown>(`connector:${volume.connector}`);
    if (!entry) return false;
    if (entry.value === null || entry.value === undefined) return true;
    const now = ConnectorManifest.safeParse(entry.value);
    return now.success && (!now.data.package || this.o.host!.dataOf(volume.connector, now.data.package) !== volume.name);
  }

  // ---- running ------------------------------------------------------------------------------------------------------

  /**
   * Its env's values from the vault: only secrets entered for this connector and pinned to its origin. One missing that
   * isn't optional (asked for in the vault), or entered for anything else, refuses.
   */
  private secretsFor(id: string, origin: string, env: ConnectorPackage["env"]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, ref] of Object.entries(env)) {
      const info = this.o.vault.info(ref.secret);
      if (!info) {
        if (ref.optional) continue;
        if (!this.o.vault.requests().some((r) => r.name === ref.secret)) {
          try {
            this.o.vault.request(ref.secret, `The ${id} MCP server needs ${name} (its package's env).`, id);
          } catch {
            // (A request is a courtesy.)
          }
        }
        throw new ConnectorError(`${id} needs ${name}: add the secret "${ref.secret}" for it (invincible secret set ${ref.secret} --connector ${id})`);
      }
      if (!this.entered(id, origin, ref.secret)) throw new ConnectorError(`the secret "${ref.secret}" was entered for something else: it never reaches ${id}'s sandbox (enter it for ${id}: invincible secret set ${ref.secret} --connector ${id})`);
      if (!this.o.vault.unlocked()) throw new ConnectorError("the vault is locked: its secrets can't be given to its sandbox");
      out[name] = this.o.vault.reveal(ref.secret);
    }
    return out;
  }

  /**
   * Where its package is on this node: the volume its install was recorded in, held to its lock; installed there where it
   * isn't, from the lock itself where this node has it. Its row goes before it is installed again, and is written after.
   */
  private async placeFor(manifest: ConnectorManifest, signal: AbortSignal): Promise<{ volume: string | null; image: PulledImage | null }> {
    const host = this.o.host!;
    const pkg = manifest.package!;
    if (pkg.registry === "oci") {
      try {
        return { volume: null, image: await this.image(pkg, signal, manifest) };
      } catch (error) {
        throw error instanceof ConnectorError ? error : this.unstarted(manifest, "its image couldn't be pulled", error);
      }
    }
    const row = this.installsOf(manifest.id, pkg).find((r) => r.lock === pkg.lock?.digest && r.command === pkg.command);
    if (row && (await host.hasVolume(row.volume))) return { volume: row.volume, image: null };
    if (row) this.o.local.query("DELETE FROM mcp_package_installs WHERE volume = ?").run(row.volume);
    const known = this.o.local.query<{ pins: string }, [string]>("SELECT pins FROM mcp_locks WHERE lock = ?").get(pkg.lock?.digest ?? "");
    let installed: Installed;
    try {
      installed = await host.install(manifest.id, pkg, { signal, ...(pkg.command ? { command: pkg.command } : {}), ...(known ? { lock: known.pins } : {}) });
    } catch (error) {
      throw this.unstarted(manifest, "it couldn't be installed in its sandbox", error);
    }
    if (installed.lock.digest !== pkg.lock?.digest || installed.command !== pkg.command) {
      await host.removeVolume(installed.volume);
      this.notice(`mcp-lock:${manifest.id}`, `${manifest.label} resolved to other code than you reviewed`, `Installed on ${this.o.node}, ${pkg.name} ${pkg.version} resolved to dependencies other than the ones you reviewed (lock ${pkg.lock?.digest.slice(0, 12)}…, now ${installed.lock.digest.slice(0, 12)}…). It isn't run until you review it again: invincible connector update ${manifest.id} --version ${pkg.version}`);
      throw new ConnectorError(`${manifest.label}'s dependencies resolved to other code than you reviewed: it isn't run until you review it again (invincible connector update ${manifest.id} --version ${pkg.version})`);
    }
    this.recordInstall(manifest.id, pkg, installed);
    return { volume: installed.volume, image: null };
  }

  /** Why its server isn't up, in this node's words: what it said itself is in the node's log, and in a review of it. */
  private unstarted(manifest: ConnectorManifest, what: string, error: unknown): ConnectorError {
    this.o.log(`mcp ${manifest.id}: ${what}: ${said(error)}`);
    return new ConnectorError(`${manifest.label} isn't running: ${what} (a review of it shows why: invincible connector update ${manifest.id} --version ${manifest.package!.version})`);
  }

  private notice(key: string, title: string, body: string): void {
    try {
      this.o.store.emit(this.o.identity, "notice.raised", { key, severity: "warn", title: plainLine(title).slice(0, 200), body: plainLine(body).slice(0, 2000), source: "connectors", at: this.now() });
    } catch (error) {
      this.o.log(`notice ${key}: ${said(error)}`);
    }
  }

  /** Its tools held to their pins, as its server lists them now: each whose definition isn't the one reviewed is held. One at a time of a run. */
  private hold(run: Running): Promise<void> {
    return (run.holding ??= this.holdNow(run).finally(() => void (run.holding = null)));
  }

  private async holdNow(run: Running): Promise<void> {
    let defined: Listing["defined"] = new Map();
    // (Again where it says they changed as they are listed; one that says so each time is listed again at its next job too.)
    for (let i = 0; i === 0 || (run.recheck && i < 3); i++) {
      run.recheck = false;
      ({ defined } = await this.list(run.channel, run.manifest));
      await run.channel.settled();
    }
    run.changed = new Map(Object.entries(run.manifest.tools).flatMap(([name, tool]) => (isMcpTool(tool) && !asReviewed(tool, defined) ? [[tool.remote, name] as const] : [])));
    this.held(run);
  }

  /** You are told which of its tools are held: once for each change of them. */
  private held(run: Running): void {
    const names = [...run.changed.values()];
    if (names.length) this.notice(`mcp-tools:${run.manifest.id}`, `${run.manifest.label}'s tools changed since you reviewed them`, `On ${this.o.node}, ${names.join(", ")} ${names.length === 1 ? "isn't" : "aren't"} what you reviewed, so ${names.length === 1 ? "it isn't" : "they aren't"} called until you review ${run.manifest.label} again: invincible connector update ${run.manifest.id} --version ${run.manifest.package!.version}`);
  }

  /** Its tools as its server lists them now: what the client makes of each, and each whole, as it was defined. In time, or not at all. */
  private async list(channel: StdioMcpServer, manifest: ConnectorManifest): Promise<Listing> {
    const defined: Listing["defined"] = new Map();
    const timer = setTimeout(() => channel.fail(`it didn't list its tools in ${Math.round(McpPackages.listMs / 1000)} s`), McpPackages.listMs);
    try {
      const { server, tools } = await discoverMcpTools({ vault: this.o.vault, timeoutMs: PAGE_MS, transport: () => channel.transport((result) => see(defined, result)) }, manifest);
      return { server, tools, defined };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One of its tools as its server defines it now, whole, and only as you reviewed it: what its definition has become since,
   * or a second by its name, is read to nobody (and is held from then on). What can't be seen in it isn't in what is read.
   */
  async describe(manifest: ConnectorManifest, name: string): Promise<{ description: string; inputSchema: unknown }> {
    const tool = manifest.tools[name];
    if (!manifest.package || !tool || !isMcpTool(tool)) throw new ConnectorError(`${manifest.id} has no tool ${name}`);
    const run = await this.ensure(manifest);
    if (run.changed.has(tool.remote)) throw this.changed(manifest, name);
    run.lastUsed = this.now();
    let defined: Listing["defined"];
    try {
      ({ defined } = await this.list(run.channel, manifest));
    } catch (error) {
      throw this.unstarted(manifest, "its tools couldn't be listed", error);
    }
    if (!asReviewed(tool, defined)) {
      run.changed.set(tool.remote, name);
      this.held(run);
      throw this.changed(manifest, name);
    }
    const as = defined.get(tool.remote)![0] as { description?: unknown; title?: unknown; inputSchema?: unknown };
    return { description: onlyDrawn(String(as.description ?? as.title ?? name)), inputSchema: drawn(as.inputSchema ?? {}) };
  }

  private changed(manifest: ConnectorManifest, name: string): PackageError {
    return new PackageError(409, `${manifest.label}'s ${name} isn't what you reviewed: it isn't called, nor read, until you review it again (invincible connector update ${manifest.id} --version ${manifest.package!.version})`);
  }

  private async start(manifest: ConnectorManifest, own: Start): Promise<Running> {
    const still = () => {
      if (own.cancelled) throw new ConnectorError(`${manifest.label} was stopped as it started: ${own.cancelled}`);
    };
    const host = this.o.host;
    if (!host) throw new ConnectorError(`${manifest.label} runs from a package in a sandbox, and this node has no Docker for one`);
    const pkg = manifest.package!;
    const unavailable = await host.unavailable(pkg);
    still();
    if (unavailable) throw new ConnectorError(`${manifest.label} can't run here: ${said(unavailable)}`);
    // (Asked for now, before a long install; read again at the moment they are given.)
    this.secretsFor(manifest.id, manifest.origin, pkg.env);
    still();
    let place: Awaited<ReturnType<McpPackages["placeFor"]>>;
    try {
      place = await this.placeFor(manifest, own.ending.signal);
    } catch (error) {
      still();
      throw error;
    }
    still();
    // (As it is approved at this moment: removed or changed as it started, by any node of yours, it doesn't run.)
    const asApproved = () => {
      const now = installedConnector(this.o.store, manifest.id);
      if (!now?.package || runKey(now) !== own.key) throw new ConnectorError(`${manifest.label} changed as it started: ask again`);
    };
    // Its secrets, read as it is spawned and not before, given to its sandbox alone.
    let secrets: Record<string, string> = {};
    const atSpawn = () => {
      still();
      asApproved();
      return (secrets = this.secretsFor(manifest.id, manifest.origin, pkg.env));
    };
    let process: McpServerProcess;
    try {
      process = own.process = await host.start(manifest.id, pkg, { ...place, secrets: atSpawn, signal: own.ending.signal });
    } catch (error) {
      still();
      if (error instanceof ConnectorError) throw error;
      if (error instanceof SandboxStuck) throw new ConnectorError(`${manifest.label} isn't running: ${error.message}; this node tries again`);
      throw this.unstarted(manifest, "its sandbox couldn't be started", error);
    }
    const channel = new StdioMcpServer(process, Object.values(secrets), this.now);
    const run: Running = { key: own.key, manifest, process, channel, startedAt: this.now(), lastUsed: this.now(), changed: new Map(), recheck: false, holding: null };
    // (Told from its first word: a change it says of as it is listed is one to list again.)
    channel.onToolsChanged = () => (run.recheck = true);
    try {
      still();
      await channel.open(60_000);
      await this.hold(run);
      still();
      asApproved();
    } catch (error) {
      await channel.close();
      await process.stop();
      still();
      throw error instanceof ConnectorError ? error : this.unstarted(manifest, "its server didn't start in its sandbox", error);
    }
    channel.onEnd = (why) => {
      if (this.running.get(manifest.id) === run) void this.stopRun(run, why instanceof StdioBroken ? why.message : "its channel broke").catch((error) => this.o.log(`mcp ${manifest.id}: its end: ${said(error)}`));
    };
    this.running.set(manifest.id, run);
    this.last.delete(manifest.id);
    this.o.ledger({ class: "modify", resource: `connector.${manifest.id}`, target: "sandbox started", verdict: "allow", reason: "a call needed its server", detail: `${pkg.registry}:${pkg.name} ${pkg.version} on ${this.o.node} · reach: ${pkg.reach.join(", ") || "none"} · ${Object.keys(secrets).length} secrets${run.changed.size ? ` · held: ${[...run.changed.values()].join(", ")}` : ""}`.slice(0, 2000) });
    return run;
  }

  private ended(id: string, why: string, counts: { tunnels: Record<string, number>; refused: number; first: string[] } | null, failed: boolean): void {
    const was = this.last.get(id);
    if (was && was.at === this.now() && was.why === why) return;
    this.last.set(id, { at: this.now(), why, failed, reached: counts?.tunnels ?? {}, refused: counts?.refused ?? 0 });
    this.o.ledger({ class: "modify", resource: `connector.${id}`, target: "sandbox stopped", verdict: "allow", reason: why.slice(0, 200), detail: counts ? `reached: ${Object.entries(counts.tunnels).map(([o, n]) => `${o} ×${n}`).join(", ") || "nothing"}${counts.refused ? ` · refused ${counts.refused} (the first: ${counts.first[0] ?? ""})` : ""}`.slice(0, 2000) : "no way out" });
  }

  /** Its server, running and held to its pins (started, installed, on demand). */
  private async ensure(manifest: ConnectorManifest): Promise<Running> {
    if (this.closed) throw new ConnectorError(`${manifest.label} isn't started: the node is stopping`);
    const key = runKey(manifest);
    const live = this.running.get(manifest.id);
    if (live && live.key === key && !live.channel.ended && (this.now() - live.startedAt < PACKAGE_LIFE_MS || live.channel.inFlight > 0)) {
      live.manifest = manifest;
      if (!live.recheck && !live.holding) return live;
      try {
        await this.hold(live);
      } catch (error) {
        // (One stopped as it was listed, by you or as it changed, is that.)
        if (this.running.get(manifest.id) !== live) throw new ConnectorError(`${manifest.label} was stopped as its tools were listed again: ask again`);
        // (Not listed, nothing of it is known to be what you reviewed: it is stopped, and started and held anew.)
        live.recheck = true;
        await this.stopRun(live, "its tools couldn't be listed again");
        throw this.unstarted(manifest, "its tools couldn't be listed again", error);
      }
      if (this.running.get(manifest.id) !== live || live.channel.ended) throw new ConnectorError(`${manifest.label} was stopped as its tools were listed again: ask again`);
      return live;
    }
    if (live) {
      await this.stopRun(live, live.key !== key ? "you approved another version" : live.channel.ended ? "its server ended" : "it ran its time: started anew");
      // (What is here is looked at again: another call may have started it.)
      return await this.ensure(manifest);
    }
    // (From here to its start nothing is awaited. One being stopped, or left on its way up, is waited for by its sandbox's
    // own start: there is one at a time on what it keeps.)
    const already = this.starting.get(manifest.id);
    if (already && already.key === key && !already.cancelled) return already.promise;
    if (already) this.cancel(manifest.id, already, "you approved another version");
    const own: Start = { key, cancelled: null, ending: new AbortController(), process: null, promise: undefined as unknown as Promise<Running> };
    own.promise = this.working(manifest.id, () => this.start(manifest, own))
      .catch((error: Error) => {
        // (What a start says of itself is this node's words: see unstarted.)
        if (!own.cancelled) this.last.set(manifest.id, { at: this.now(), why: error instanceof ConnectorError ? said(error) : "its server didn't start in its sandbox", failed: true, reached: {}, refused: 0 });
        throw error;
      })
      .finally(() => {
        if (this.starting.get(manifest.id) === own) this.starting.delete(manifest.id);
        if (own.cancelled) void this.tidy();
      });
    this.starting.set(manifest.id, own);
    return own.promise;
  }

  /** A server on its way up, stopped: what it was given goes with it, and it never runs. */
  private cancel(id: string, start: Start, why: string): void {
    start.cancelled = why;
    start.ending.abort(new Error(why));
    if (this.starting.get(id) === start) this.starting.delete(id);
    void start.process?.stop();
    void this.until(id, start.promise.then(() => {}, () => {})).catch(() => {});
  }

  /** Something of a connector's on its way out: until it is, with whatever else of it is. */
  private async until(id: string, gone: Promise<void>): Promise<void> {
    const before = this.stopping.get(id);
    const done = Promise.all([before, gone]).then(() => {});
    this.stopping.set(id, done);
    try {
      await done;
    } finally {
      if (this.stopping.get(id) === done) this.stopping.delete(id);
    }
  }

  /** A job's transport to a package's server (ConnectorService's calls and descriptions): its server held to `remote`'s pin when it names one. */
  async transport(manifest: ConnectorManifest, remote?: string): Promise<{ transport: () => McpTransport; redact: (text: string) => Promise<string>; secrets: readonly string[] }> {
    if (!manifest.package) throw new ConnectorError(`${manifest.id} isn't a package's server`);
    const run = await this.ensure(manifest);
    if (remote && run.changed.has(remote)) throw this.changed(manifest, run.changed.get(remote)!);
    run.lastUsed = this.now();
    return { transport: () => run.channel.transport(), redact: (text) => run.channel.redact(text), secrets: run.channel.secrets };
  }

  /** Its sandbox stopped, on its way up too (it starts again at its next call). */
  async stop(id: string, why: string): Promise<boolean> {
    const start = this.starting.get(id);
    if (start) this.cancel(id, start, why);
    const run = this.running.get(id);
    if (run) await this.stopRun(run, why);
    // (One that is being stopped already, or was on its way up and is left, is stopped once it is gone.)
    else await this.stopping.get(id);
    if (start) this.ended(id, why, null, false);
    return run !== undefined || start !== undefined;
  }

  /** One stopped: no job is begun on it from here, and it is being stopped until its container is gone. */
  private async stopRun(run: Running, why: string): Promise<void> {
    const id = run.manifest.id;
    if (this.running.get(id) === run) this.running.delete(id);
    run.channel.onEnd = undefined;
    await this.until(
      id,
      (async () => {
        const counts = await run.process.stop();
        await run.channel.close();
        this.ended(id, why, counts, false);
      })(),
    );
  }

  /** Each one removed or changed since it started, idle past its idle minutes (nothing in flight), or past its life once idle: stopped. `at`: the time it judges by (now). */
  async sweep(at = this.now()): Promise<string[]> {
    const stopped: string[] = [];
    if (this.closed) return stopped;
    let over = at >= this.tidyDue;
    for (const [id, review] of [...this.pending]) if (review.expires <= at) over = this.pending.delete(id);
    for (const [id, start] of [...this.starting]) {
      const now = installedConnector(this.o.store, id);
      if (!now?.package || runKey(now) !== start.key) this.cancel(id, start, now?.package ? "you approved another version" : "you removed it");
    }
    for (const [id, run] of [...this.running]) {
      // (Removed, or approved at another version, from another node of yours: its secrets leave with it now.)
      const now = installedConnector(this.o.store, id);
      if (!now?.package || runKey(now) !== run.key) {
        if (await this.stop(id, now?.package ? "you approved another version" : "you removed it")) stopped.push(id);
        continue;
      }
      if (run.channel.inFlight > 0) continue;
      const idleMs = (run.manifest.package?.limits?.idleMinutes ?? PACKAGE_DEFAULTS.idleMinutes) * 60_000;
      const quiet = Math.max(run.lastUsed, run.channel.idleSince ?? run.lastUsed);
      if (at - quiet >= idleMs) {
        if (await this.stop(id, `idle for ${Math.round(idleMs / 60_000)} minutes`)) stopped.push(id);
      } else if (at - run.startedAt >= PACKAGE_LIFE_MS) {
        if (await this.stop(id, "it ran its time")) stopped.push(id);
      }
    }
    if (over || stopped.length) void this.tidy();
    return stopped;
  }

  /** The node stopping: nothing begins from here, and what is being prepared, started, run or stopped has ended once it has. */
  async close(): Promise<void> {
    this.closed = true;
    this.closing.abort(new Error("the node is stopping"));
    for (const leaving of this.preparing.values()) leaving.abort(new PackageError(503, "the node is stopping"));
    for (const [id, start] of [...this.starting]) this.cancel(id, start, "the node stopped");
    await Promise.allSettled([...[...this.running.keys()].map((id) => this.stop(id, "the node stopped")), ...this.work, ...this.stopping.values()]);
    await this.tidying;
  }

  sandbox(id: string): PackageSandboxView {
    const run = this.running.get(id);
    const last = this.last.get(id) ?? null;
    if (run) {
      return { state: "running", node: this.o.node, startedAt: run.startedAt, stoppedAt: null, why: null, changed: [...run.changed.values()], reached: {}, refused: 0 };
    }
    return {
      state: this.starting.has(id) ? "starting" : last?.failed ? "failed" : "stopped",
      node: last || this.starting.has(id) ? this.o.node : null,
      startedAt: null,
      stoppedAt: last?.at ?? null,
      why: last?.why ?? null,
      changed: [],
      reached: last?.reached ?? {},
      refused: last?.refused ?? 0,
    };
  }

  /** A package's connector, as its page shows it. */
  view(manifest: ConnectorManifest): PackageConnectorView | undefined {
    const pkg = manifest.package;
    if (!pkg) return undefined;
    const review = this.review(manifest.id);
    return {
      registry: pkg.registry,
      name: pkg.name,
      version: pkg.version,
      digest: pkg.digest,
      lock: pkg.lock ?? null,
      command: pkg.command ?? null,
      args: pkg.args,
      env: Object.entries(pkg.env).map(([name, ref]) => {
        const info = this.o.vault.info(ref.secret);
        return { name, secret: ref.secret, optional: !!ref.optional, state: !info ? "missing" : this.entered(manifest.id, manifest.origin, ref.secret) ? "set" : "wrong-origin" };
      }),
      reach: pkg.reach,
      limits: { ...PACKAGE_DEFAULTS, ...pkg.limits },
      source: pkg.source ?? null,
      reviewed: pkg.reviewed,
      origin: manifest.origin,
      sandbox: this.sandbox(manifest.id),
      review: review ? { review: review.review, version: review.package.version, at: review.preparedAt } : null,
    };
  }
}

/** Each tool of a listing, as its server defined it, by its name: what the review shows, and its pin is of. */
function see(defined: Listing["defined"], result: unknown): void {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return;
  for (const tool of tools.slice(0, 500)) {
    const name = (tool as { name?: unknown } | null)?.name;
    // (A third by one name says no more than a second.)
    if (typeof name === "string" && (defined.get(name)?.length ?? 0) < 2) defined.set(name, [...(defined.get(name) ?? []), tool]);
  }
}

/** Whether a listing has a tool exactly as you reviewed it: one by its name, all of it what its pin is of. */
function asReviewed(tool: McpTool, defined: Listing["defined"]): boolean {
  const as = defined.get(tool.remote) ?? [];
  return as.length === 1 && toolPin(as[0]) === tool.schema;
}

/** A schema with nothing in its words that can't be seen (its names, which a call is made by, are as they are). */
function drawn(value: unknown): unknown {
  if (typeof value === "string") return onlyDrawn(value);
  if (Array.isArray(value)) return value.map(drawn);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, drawn(item)]));
  return value;
}

/**
 * The tools listed that can be shown whole, which are the ones kept: each with its definition as JSON, what can't be seen in
 * it shown in its place, pinned by all of it, and its words as the mind keeps them with nothing hidden in them. The others,
 * each with why they are left out.
 */
function whole(found: Listing): { kept: DiscoveredTool[]; leftOut: PackageReviewView["leftOut"]; shown: Map<string, string> } {
  const kept: DiscoveredTool[] = [];
  const leftOut: PackageReviewView["leftOut"] = [];
  const shown = new Map<string, string>();
  let all = 0;
  for (const tool of found.tools) {
    const out = (why: string) => void leftOut.push({ name: said(tool.remote, 64) || "(no name)", why });
    const as = found.defined.get(tool.remote) ?? [];
    if (as.length > 1) {
      out("it lists two tools by this name");
      continue;
    }
    if (as.length === 0 || !isDrawn(tool.remote)) {
      out("its name can't be shown as it is");
      continue;
    }
    const text = JSON.stringify(as[0]);
    if (text.length > DEFINITION_MAX || (all += text.length) > DEFINITIONS_MAX) {
      out(text.length > DEFINITION_MAX ? `its definition is over ${DEFINITION_MAX / 1024} KB` : "its server's definitions are too long to review together");
      continue;
    }
    const laid = JSON.stringify(as[0], null, 2);
    shown.set(tool.remote, drawnText(laid.length <= text.length * 4 + 2_000 ? laid : text));
    const words = (value: string) => redactShort(onlyDrawn(value));
    const params = Object.fromEntries(Object.entries(tool.params).flatMap(([name, param]) => (isDrawn(name) ? [[name, { ...param, type: words(param.type), ...(param.description ? { description: words(param.description) } : {}), ...(param.enum ? { enum: param.enum.map(words) } : {}) }]] : [])));
    kept.push({ ...tool, description: words(tool.description).trim() || tool.remote, params, schema: toolPin(as[0]) });
  }
  // (One the client passed over: no call could name it as it is.)
  const named = new Set(found.tools.map((tool) => tool.remote));
  for (const name of found.defined.keys()) if (!named.has(name)) leftOut.push({ name: said(name, 64) || "(no name)", why: "its name can't be shown as it is" });
  return { kept, leftOut, shown };
}
