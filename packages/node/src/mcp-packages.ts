import type { Database } from "bun:sqlite";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  canonical,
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
  parsePackageRef,
  redact,
  type RegistrySearchView,
  type RegistryServerView,
  reviewDigest,
  sha256B64u,
} from "@invincible/core";
import type { LedgerStore, Vault } from "@invincible/ledger";
import { discoverMcpTools, fitMcpTools, installedConnector, latestVersion, mergeMcpTools, pinPackage, registryServer, RegistryError, searchRegistry, StdioMcpServer } from "@invincible/models";
import { InstallRefused, type LedgerEntryInput, type McpServerHost, type McpServerProcess } from "@invincible/sandbox";
import type { z } from "zod";

/*
 * MCP servers shipped as packages (core's mcp-packages.ts), on this node: found in the MCP Registry, reviewed by you
 * before they are ever a connector, and run in a sandbox of their own (packages/sandbox mcp-server.ts) when they are
 * called, stopped when idle.
 *
 * - A review: the package's pin from its own registry (a digest you named that it doesn't say is refused), installed in
 *   a sandbox whose one way out is that registry, held to its digest, its dependencies pinned as one digest (its lock);
 *   then started there with no way out at all, and only the secrets already entered for it, to list its tools. You see
 *   the package, who publishes it, its version, digest and lock, what it may reach, its env and its tools with the
 *   classes proposed. Your yes names that review's digest, so you approve what you saw, and only then is it written as a
 *   connector.
 * - An update is a review of its own: the version installed keeps running until you approve the new one. An install
 *   anywhere that resolves to another lock, or a tool whose definition isn't the one reviewed, is refused until you
 *   review it again: new code never slips in.
 * - Its server starts on the first call, from the volume its install filled (installed again only where it isn't, and held
 *   to the same lock), with its secrets read from the vault at that moment and given to its sandbox alone; its tools are
 *   listed and held to their pins at each start; it stops when it has been idle for its idle minutes.
 */

/** How long a search's answer is fresh, and how long the first search for something waits on the registry before saying it's on its way. */
export const REGISTRY_TTL_MS = 10 * 60_000;
const REGISTRY_WAIT_MS = 2_500;
const REGISTRY_KEPT = 200;
/** How long a server runs before it is started anew at its next call (once idle). */
export const PACKAGE_LIFE_MS = 6 * 60 * 60_000;
/** How long a review waits for you. */
export const REVIEW_TTL_MS = 60 * 60_000;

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
  /** Its tools whose live definitions aren't their pins (by their server's names). */
  changed: Set<string>;
  /** It said its tools changed: listed and held again before its next job. */
  recheck: boolean;
}

interface Review {
  view: PackageReviewView;
  tools: Record<string, McpTool>;
  expires: number;
}

export interface McpPackagesOptions {
  /** This node's Docker for packages' servers; null where it has none (search and reviews' listing still work). */
  host: McpServerHost | null;
  vault: Vault;
  store: LedgerStore;
  identity: NodeIdentity;
  /** What a crash left of packages' servers here, cleared (host.reap): nothing is started before, so it never takes one just started. */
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
}

/** What its server is started from: anything in it changed is another server, started anew. */
const runKey = (pkg: ConnectorPackage): string => {
  const { reviewed: _, source: __, ...pin } = pkg;
  return sha256B64u(canonical(pin));
};

type ToolClass = McpTool["class"];

export class McpPackages {
  private readonly now: () => number;
  private readonly fetch: typeof fetch;
  private readonly running = new Map<string, Running>();
  private readonly starting = new Map<string, Promise<Running>>();
  /** How each one's sandbox last ended, or why it couldn't start. */
  private readonly last = new Map<string, { at: number; why: string; failed: boolean; reached: Record<string, number>; refused: number }>();
  private readonly pending = new Map<string, Review>();
  /** The ids a review is being prepared for now: one at a time each (two would install into the same volume). */
  private readonly preparing = new Set<string>();
  private readonly searches = new Map<string, { at: number; view: Omit<RegistrySearchView, "stale" | "pending">; asking: Promise<void> | null }>();

  constructor(private readonly o: McpPackagesOptions) {
    this.now = o.now ?? Date.now;
    this.fetch = o.fetch ?? fetch;
    o.local.exec("CREATE TABLE IF NOT EXISTS mcp_installs (volume TEXT PRIMARY KEY, connector TEXT NOT NULL, lock TEXT NOT NULL, packages INTEGER NOT NULL, command TEXT NOT NULL, at INTEGER NOT NULL)");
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
        entry.view = { ...entry.view, problem: error instanceof RegistryError ? error.message : `the MCP Registry couldn't be reached: ${redact(String((error as Error).message ?? error)).slice(0, 200)}` };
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
    for (const [id, review] of this.pending) if (review.expires <= this.now()) this.pending.delete(id);
    return [...this.pending.values()].map((r) => r.view);
  }

  review(id: string): PackageReviewView | null {
    return this.reviews().find((r) => r.id === id) ?? null;
  }

  dismiss(id: string): void {
    if (!this.pending.delete(id)) throw new PackageError(404, `no review of ${id} waits`);
  }

  /** The origin a connector's secrets are pinned to: its own, or, before it is installed, its review's. */
  originFor(id: string): string | null {
    const installed = installedConnector(this.o.store, id);
    if (installed) return installed.origin;
    return this.review(id)?.origin ?? null;
  }

  /**
   * A review prepared: its pin from its registry, installed and held to it, started with no way out to list its tools.
   * `kind`: an update of the connector installed, whose classes it keeps for the tools it still has.
   */
  async prepare(input: PackageReviewInput, kind: "new" | "update" = "new"): Promise<PackageReviewView> {
    if (this.preparing.has(input.id)) throw new PackageError(409, `a review of ${input.id} is being prepared already`);
    this.preparing.add(input.id);
    try {
      return await this.prepareNow(input, kind);
    } finally {
      this.preparing.delete(input.id);
    }
  }

  private async prepareNow(input: PackageReviewInput, kind: "new" | "update"): Promise<PackageReviewView> {
    const host = this.o.host;
    if (!host) throw new PackageError(424, "this node runs no package's server (it has no Docker for its sandboxes): review it on a node that has");
    const previous = installedConnector(this.o.store, input.id);
    if (previous && !previous.package) throw new PackageError(409, `${input.id} is a connector already, and not a package's: remove it first, or choose another id`);
    if (kind === "new" && previous) throw new PackageError(409, `${input.id} is installed: update it (invincible connector update ${input.id})`);

    // What to install: a package you named, or the one a server of the registry's ships.
    let spec: { registry: ConnectorPackage["registry"]; name: string; version: string; digest?: string };
    let source: ConnectorPackage["source"];
    let namespace: RegistryServerView["publisher"] | null = null;
    let args = input.args;
    let env = input.env;
    let label = input.label;
    let description = input.description;
    try {
      if (input.server) {
        const view = await registryServer(this.fetch, input.server.name, input.server.version ?? "latest", this.o.registry ? { base: this.o.registry } : {});
        const ships = view.packages.filter((p) => !input.server!.registry || p.registry === input.server!.registry);
        const chosen = ships[0];
        if (!chosen) throw new PackageError(422, `${view.name} ships no package that runs here${view.others.length ? ` (it ships: ${view.others.join(", ")})` : ""}${view.remotes.length ? `; it is hosted: add it by its address (${view.remotes[0]!.url})` : ""}`);
        if (!chosen.pinned) throw new PackageError(422, `${view.name}'s package names no exact version (${chosen.version || "none"}): it can't be pinned`);
        if (chosen.needs.length && !input.args) throw new PackageError(422, `${view.name}'s package needs arguments it can't be given here: ${chosen.needs.join(", ")}. Name it yourself (${chosen.ref}) with its arguments`);
        spec = { registry: chosen.registry, name: chosen.name, version: chosen.version };
        source = { server: view.name, version: view.version };
        namespace = view.publisher;
        args ??= chosen.args;
        env ??= Object.fromEntries(chosen.env.map((e) => [e.name, { secret: `${input.id}.${e.name}`, ...(e.required ? {} : { optional: true }) }]));
        label ??= view.title.slice(0, 64);
        description ??= view.description.slice(0, 500);
      } else {
        spec = parsePackageRef(input.ref!);
      }
    } catch (error) {
      if (error instanceof PackageError) throw error;
      throw new PackageError(error instanceof RegistryError ? 502 : 400, (error as Error).message);
    }
    if (kind === "update" && previous?.package && (previous.package.registry !== spec.registry || previous.package.name !== spec.name)) {
      throw new PackageError(409, `${input.id} is ${previous.package.registry}:${previous.package.name}; another package is another connector`);
    }

    // Its pin, as its own registry says; a digest you expect that it doesn't say is refused.
    let pinned: Awaited<ReturnType<typeof pinPackage>>;
    try {
      pinned = await pinPackage(this.fetch, spec.registry, spec.name, spec.version);
    } catch (error) {
      throw new PackageError(502, (error as Error).message);
    }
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
      args: args ?? (kind === "update" ? (old?.args ?? []) : []),
      env: env ?? (kind === "update" ? (old?.env ?? {}) : {}),
      reach: input.reach ?? (kind === "update" ? (old?.reach ?? []) : []),
      ...((input.limits ?? old?.limits) ? { limits: input.limits ?? old?.limits } : {}),
      ...((source ?? old?.source) ? { source: source ?? old?.source } : {}),
    };
    // Checked as it will be kept (its lock and your word aside, which come next).
    const shaped = ConnectorPackage.safeParse({ ...draft, ...(draft.registry !== "oci" ? { lock: { digest: "x".repeat(43), packages: 1 } } : {}), reviewed: { at: 0, by: "review" } });
    if (!shaped.success) throw new PackageError(400, shaped.error.issues.map((i) => `${i.path.join(".") || "package"}: ${i.message}`).join("; "));

    await this.o.ready;
    const unavailable = await host.unavailable(draft);
    if (unavailable) throw new PackageError(424, unavailable);
    let pkg: ConnectorPackage;
    try {
      if (draft.registry === "oci") {
        await host.pull(draft);
        pkg = { ...shaped.data };
      } else {
        // The same pin installed and checked here before (its server may be running from it): that install, as it was.
        const volume = host.packageVolume(input.id, draft);
        const row = this.o.local.query<{ lock: string; packages: number; command: string }, [string]>("SELECT lock, packages, command FROM mcp_installs WHERE volume = ?").get(volume);
        if (row && (!draft.command || draft.command === row.command) && (await host.hasVolume(volume))) {
          pkg = { ...shaped.data, lock: { digest: row.lock, packages: row.packages }, command: row.command };
        } else {
          const installed = await host.install(input.id, draft, draft.command);
          this.recordInstall(input.id, installed.volume, installed.lock, installed.command);
          pkg = { ...shaped.data, lock: installed.lock, command: installed.command };
        }
      }
    } catch (error) {
      const why = redact(String((error as Error).message ?? error)).slice(0, 600);
      this.o.ledger({ class: "modify", resource: "connector.mcp", target: input.id, verdict: "deny", reason: error instanceof InstallRefused ? "a package's install wasn't what its registry pinned" : "a package couldn't be installed for its review", detail: `${spec.registry}:${spec.name} ${spec.version}: ${why}` });
      throw new PackageError(error instanceof InstallRefused ? 409 : 502, error instanceof InstallRefused ? why : `it couldn't be installed: ${why}`);
    }

    // Its tools, listed in its sandbox with no way out and only the secrets already entered for it.
    const origin = packageOrigin(input.id, pkg);
    const probe = ConnectorManifest.parse({ id: input.id, label: (label ?? previous?.label ?? input.id).slice(0, 64), origin, mcp: { path: "/" }, package: { ...pkg, reach: [] }, tools: {} });
    let server: string | null = null;
    let problem: string | null = null;
    let discovered: Awaited<ReturnType<typeof discoverMcpTools>>["tools"] = [];
    const secrets = this.secretsFor(input.id, origin, pkg.env, false);
    let process: McpServerProcess | null = null;
    try {
      process = await host.start(input.id, { ...pkg, reach: [] }, secrets);
      const channel = new StdioMcpServer(process, Object.values(secrets), this.now);
      try {
        await channel.open(60_000);
        const listed = await discoverMcpTools({ vault: this.o.vault, transport: () => channel.transport() }, probe);
        server = listed.server;
        discovered = listed.tools;
      } finally {
        await channel.close();
      }
    } catch (error) {
      const unset = Object.entries(pkg.env).filter(([name]) => !Object.hasOwn(secrets, name)).map(([name]) => name);
      problem = `it didn't start in its sandbox: ${redact(String((error as Error).message ?? error)).slice(0, 400)}${unset.length ? ` (it may need its env first: ${unset.join(", ")}; set each with invincible secret set <secret> --connector ${input.id}, then review it again)` : ""}`;
    } finally {
      await process?.stop();
    }

    const before = kind === "update" ? (previous?.tools ?? {}) : {};
    const { tools, report } = mergeMcpTools(discovered, before, {});
    if (Object.keys(tools).length > 64) problem ??= `it lists ${Object.keys(tools).length} tools; a connector keeps 64 at most`;
    const listed: PackageReviewView["tools"] = Object.entries(tools).map(([name, tool]) => ({
      name,
      remote: tool.remote,
      description: tool.description,
      class: tool.class,
      hints: tool.hints ?? null,
      params: Object.entries(tool.params ?? {}).map(([p, param]) => (param.required ? p : `[${p}]`)),
      change: kind === "update" ? (report.added.includes(name) ? "added" : report.changed.includes(name) ? "changed" : null) : null,
    }));
    const changes: PackageReviewView["changes"] =
      kind === "update" && old
        ? {
            version: old.version === pkg.version ? null : [old.version, pkg.version],
            digest: old.digest !== pkg.digest,
            lock: (old.lock?.digest ?? null) !== (pkg.lock?.digest ?? null),
            reach: { added: pkg.reach.filter((r) => !old.reach.includes(r)), removed: old.reach.filter((r) => !pkg.reach.includes(r)) },
            env: { added: Object.keys(pkg.env).filter((e) => !Object.hasOwn(old.env, e)), removed: Object.keys(old.env).filter((e) => !Object.hasOwn(pkg.env, e)) },
            removed: report.removed,
          }
        : null;
    const { reviewed: _, ...shown } = pkg;
    const view: PackageReviewView = {
      id: input.id,
      review: reviewDigest({ id: input.id, package: shown, tools }),
      kind,
      label: (label ?? previous?.label ?? spec.name.split("/").pop() ?? input.id).slice(0, 64),
      description: description ?? previous?.description ?? null,
      package: shown,
      publisher: { registry: spec.registry === "oci" ? spec.name.split("/")[0]! : spec.registry, maintainers: pinned.maintainers ?? [], namespace },
      origin,
      tools: listed,
      changes,
      server,
      problem,
      preparedAt: this.now(),
      node: this.o.node,
    };
    this.pending.set(input.id, { view, tools, expires: this.now() + REVIEW_TTL_MS });
    this.o.ledger({ class: "read", resource: "connector.mcp", target: input.id, verdict: "allow", reason: kind === "update" ? "prepared a package's update for your review" : "prepared a package for your review", detail: `${spec.registry}:${spec.name} ${spec.version} ${pkg.digest.slice(0, 24)}…${pkg.lock ? ` · lock of ${pkg.lock.packages}` : ""} · ${listed.length} tools${problem ? ` · ${problem.slice(0, 200)}` : ""}` });
    return view;
  }

  /** An update's review: its newest version (the registry entry's, else its package registry's) or the one you named. */
  async update(input: z.infer<typeof PackageUpdateInput>): Promise<PackageReviewView> {
    const installed = installedConnector(this.o.store, input.id);
    if (!installed?.package) throw new PackageError(404, `${input.id} isn't a package's connector`);
    const pkg = installed.package;
    let version = input.version;
    let server: PackageReviewInput["server"];
    try {
      if (!version && pkg.source) {
        const view = await registryServer(this.fetch, pkg.source.server, "latest", this.o.registry ? { base: this.o.registry } : {});
        const same = view.packages.find((p) => p.registry === pkg.registry && p.name === pkg.name);
        if (same?.pinned) {
          version = same.version;
          server = { name: view.name, version: view.version, registry: pkg.registry };
        }
      }
      version ??= (await latestVersion(this.fetch, pkg.registry, pkg.name)) ?? undefined;
    } catch (error) {
      throw new PackageError(502, (error as Error).message);
    }
    if (!version) throw new PackageError(422, `${pkg.name} has no newest version its registry says: name one (--version)`);
    if (version === pkg.version && !input.version) {
      const pinned = await pinPackage(this.fetch, pkg.registry, pkg.name, version).catch(() => null);
      if (pinned?.digest === pkg.digest) throw new PackageError(409, `${input.id} is up to date: ${pkg.name} ${pkg.version}`);
    }
    const sep = pkg.registry === "pypi" ? "==" : pkg.registry === "oci" ? ":" : "@";
    return this.prepare(server ? { id: input.id, server } : { id: input.id, ref: `${pkg.registry}:${pkg.name}${sep}${version}` }, "update");
  }

  /** Your yes to the review waiting, as it was shown: its connector written as reviewed. */
  approve(input: z.infer<typeof PackageApproveInput>, by: string): ConnectorManifest {
    const waiting = this.pending.get(input.id);
    if (!waiting || waiting.expires <= this.now()) throw new PackageError(404, `no review of ${input.id} waits: prepare one`);
    if (waiting.view.review !== input.review) throw new PackageError(409, "that isn't the review waiting (it was prepared again since): look at it again");
    if (!Object.keys(waiting.tools).length && waiting.view.problem) throw new PackageError(409, `its tools weren't listed, so there is nothing to approve: ${waiting.view.problem}`);
    const tools: Record<string, McpTool> = {};
    for (const [name, tool] of Object.entries(waiting.tools)) tools[name] = { ...tool, class: (input.classes?.[name] ?? tool.class) as ToolClass };
    for (const name of Object.keys(input.classes ?? {})) if (!Object.hasOwn(waiting.tools, name)) throw new PackageError(400, `the review has no tool ${name}`);
    const previous = installedConnector(this.o.store, input.id);
    const draft = {
      id: input.id,
      label: waiting.view.label,
      ...(waiting.view.description ? { description: waiting.view.description } : {}),
      origin: waiting.view.origin,
      mcp: { path: "/" },
      package: { ...waiting.view.package, reviewed: { at: this.now(), by: by.slice(0, 64) } },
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
    // An older version running stops now; its volume goes once nothing uses it.
    void this.stop(input.id, "you approved another version").then(() => (pkg.registry === "oci" ? null : this.o.host?.removeVolumes(input.id, [this.o.host.packageVolume(input.id, pkg)]))).catch(() => {});
    return parsed.data;
  }

  /** A package's connector removed: its sandbox stopped, its volumes and the record of its installs gone from this node. */
  async removed(id: string): Promise<void> {
    await this.stop(id, "removed");
    this.pending.delete(id);
    this.o.local.query("DELETE FROM mcp_installs WHERE connector = ?").run(id);
    await this.o.host?.removeVolumes(id, [], true).catch(() => []);
  }

  // ---- running ------------------------------------------------------------------------------------------------------

  private recordInstall(id: string, volume: string, lock: { digest: string; packages: number }, command: string): void {
    this.o.local.query("INSERT OR REPLACE INTO mcp_installs (volume, connector, lock, packages, command, at) VALUES (?, ?, ?, ?, ?, ?)").run(volume, id, lock.digest, lock.packages, command, this.now());
  }

  /**
   * Its env's values from the vault: only secrets entered for this connector and pinned to its origin. `strict`: a
   * missing one that isn't optional, or one entered for anything else, refuses (and asks for it in the vault); else it is
   * left out (a review's listing).
   */
  private secretsFor(id: string, origin: string, env: ConnectorPackage["env"], strict: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, ref] of Object.entries(env)) {
      const info = this.o.vault.info(ref.secret);
      if (!info) {
        if (ref.optional || !strict) continue;
        if (!this.o.vault.requests().some((r) => r.name === ref.secret)) {
          try {
            this.o.vault.request(ref.secret, `The ${id} MCP server needs ${name} (its package's env).`, id);
          } catch {
            // (A request is a courtesy.)
          }
        }
        throw new ConnectorError(`${id} needs ${name}: add the secret "${ref.secret}" for it (invincible secret set ${ref.secret} --connector ${id})`);
      }
      if (info.provider !== id || info.origin !== origin) {
        if (!strict) continue;
        throw new ConnectorError(`the secret "${ref.secret}" was entered for something else: it never reaches ${id}'s sandbox (enter it for ${id}: invincible secret set ${ref.secret} --connector ${id})`);
      }
      if (!this.o.vault.unlocked()) throw new ConnectorError("the vault is locked: its secrets can't be given to its sandbox");
      out[name] = this.o.vault.reveal(ref.secret);
    }
    return out;
  }

  /** Its install on this node, held to its lock: installed where it isn't (or its record says another lock). */
  private async installedFor(manifest: ConnectorManifest): Promise<void> {
    const host = this.o.host!;
    const pkg = manifest.package!;
    if (pkg.registry === "oci") return host.pull(pkg);
    const volume = host.packageVolume(manifest.id, pkg);
    const row = this.o.local.query<{ lock: string; command: string }, [string]>("SELECT lock, command FROM mcp_installs WHERE volume = ?").get(volume);
    if (row && row.lock === pkg.lock?.digest && row.command === pkg.command && (await host.hasVolume(volume))) return;
    let installed: Awaited<ReturnType<McpServerHost["install"]>>;
    try {
      installed = await host.install(manifest.id, pkg, pkg.command);
    } catch (error) {
      throw new ConnectorError(`${manifest.label} couldn't be installed in its sandbox: ${redact(String((error as Error).message ?? error)).slice(0, 400)}`);
    }
    if (installed.lock.digest !== pkg.lock?.digest || installed.command !== pkg.command) {
      await host.removeVolumes(manifest.id, []).catch(() => []);
      this.notice(`mcp-lock:${manifest.id}`, `${manifest.label} resolved to other code than you reviewed`, `Installed on ${this.o.node}, ${pkg.name} ${pkg.version} resolved to dependencies other than the ones you reviewed (lock ${pkg.lock?.digest.slice(0, 12)}…, now ${installed.lock.digest.slice(0, 12)}…). It isn't run until you review it again: invincible connector update ${manifest.id} --version ${pkg.version}`);
      throw new ConnectorError(`${manifest.label}'s dependencies resolved to other code than you reviewed: it isn't run until you review it again (invincible connector update ${manifest.id} --version ${pkg.version})`);
    }
    this.recordInstall(manifest.id, installed.volume, installed.lock, installed.command);
  }

  private notice(key: string, title: string, body: string): void {
    try {
      this.o.store.emit(this.o.identity, "notice.raised", { key, severity: "warn", title: title.slice(0, 200), body: body.slice(0, 2000), source: "connectors", at: this.now() });
    } catch (error) {
      this.o.log(`notice ${key}: ${(error as Error).message}`);
    }
  }

  /** Its tools held to their pins, as its server lists them now: each whose definition isn't the one reviewed is held. */
  private async hold(run: Running): Promise<void> {
    const listed = await discoverMcpTools({ vault: this.o.vault, transport: () => run.channel.transport() }, run.manifest);
    const live = new Map(listed.tools.map((t) => [t.remote, t.schema]));
    run.changed = new Set(Object.values(run.manifest.tools).flatMap((tool) => (isMcpTool(tool) && live.get(tool.remote) !== tool.schema ? [tool.remote] : [])));
    run.recheck = false;
    if (run.changed.size) this.notice(`mcp-tools:${run.manifest.id}`, `${run.manifest.label}'s tools changed since you reviewed them`, `On ${this.o.node}, ${[...run.changed].join(", ")} ${run.changed.size === 1 ? "isn't" : "aren't"} what you reviewed, so ${run.changed.size === 1 ? "it isn't" : "they aren't"} called until you review ${run.manifest.label} again: invincible connector update ${run.manifest.id} --version ${run.manifest.package!.version}`);
  }

  private async start(manifest: ConnectorManifest, key: string): Promise<Running> {
    const host = this.o.host;
    if (!host) throw new ConnectorError(`${manifest.label} runs from a package in a sandbox, and this node has no Docker for one`);
    const pkg = manifest.package!;
    await this.o.ready;
    const unavailable = await host.unavailable(pkg);
    if (unavailable) throw new ConnectorError(`${manifest.label} can't run here: ${unavailable}`);
    // Read at this moment, given to its sandbox alone.
    const secrets = this.secretsFor(manifest.id, manifest.origin, pkg.env, true);
    await this.installedFor(manifest);
    const process = await host.start(manifest.id, pkg, secrets);
    const channel = new StdioMcpServer(process, Object.values(secrets), this.now);
    const run: Running = { key, manifest, process, channel, startedAt: this.now(), lastUsed: this.now(), changed: new Set(), recheck: false };
    try {
      await channel.open(60_000);
      await this.hold(run);
    } catch (error) {
      await process.stop();
      throw new ConnectorError(`${manifest.label} didn't start in its sandbox: ${redact(String((error as Error).message ?? error)).slice(0, 400)}`);
    }
    channel.onToolsChanged = () => (run.recheck = true);
    channel.onEnd = (why) => {
      if (this.running.get(manifest.id) === run) this.running.delete(manifest.id);
      void process.stop().then((counts) => this.ended(manifest.id, why.message, counts, false));
    };
    this.running.set(manifest.id, run);
    this.last.delete(manifest.id);
    this.o.ledger({ class: "modify", resource: `connector.${manifest.id}`, target: "sandbox started", verdict: "allow", reason: "a call needed its server", detail: `${pkg.registry}:${pkg.name} ${pkg.version} on ${this.o.node} · reach: ${pkg.reach.join(", ") || "none"} · ${Object.keys(secrets).length} secrets${run.changed.size ? ` · held: ${[...run.changed].join(", ")}` : ""}` });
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
    const key = runKey(manifest.package!);
    const live = this.running.get(manifest.id);
    if (live && live.key === key && !live.channel.ended && (this.now() - live.startedAt < PACKAGE_LIFE_MS || live.channel.inFlight > 0)) {
      live.manifest = manifest;
      if (live.recheck) await this.hold(live);
      return live;
    }
    if (live) await this.stop(manifest.id, live.key !== key ? "you approved another version" : "it ran its time: started anew");
    const already = this.starting.get(manifest.id);
    if (already) return already;
    const starting = this.start(manifest, key)
      .catch((error: Error) => {
        this.last.set(manifest.id, { at: this.now(), why: error.message, failed: true, reached: {}, refused: 0 });
        throw error;
      })
      .finally(() => this.starting.delete(manifest.id));
    this.starting.set(manifest.id, starting);
    return starting;
  }

  /** A job's transport to a package's server (ConnectorService's calls and descriptions): its server held to `remote`'s pin when it names one. */
  async transport(manifest: ConnectorManifest, remote?: string): Promise<() => Transport> {
    if (!manifest.package) throw new ConnectorError(`${manifest.id} isn't a package's server`);
    const run = await this.ensure(manifest);
    if (remote && run.changed.has(remote)) {
      throw new PackageError(409, `${manifest.label}'s ${remote} isn't what you reviewed: it isn't called until you review it again (invincible connector update ${manifest.id} --version ${manifest.package.version})`);
    }
    run.lastUsed = this.now();
    return () => run.channel.transport();
  }

  /** Its sandbox stopped (it starts again at its next call). */
  async stop(id: string, why: string): Promise<boolean> {
    const run = this.running.get(id);
    if (!run) return false;
    this.running.delete(id);
    run.channel.onEnd = undefined;
    const counts = await run.process.stop();
    await run.channel.close();
    this.ended(id, why, counts, false);
    return true;
  }

  /** Each one removed or changed since it started, idle past its idle minutes (nothing in flight), or past its life once idle: stopped. `at`: the time it judges by (now). */
  async sweep(at = this.now()): Promise<string[]> {
    const stopped: string[] = [];
    for (const [id, run] of [...this.running]) {
      // (Removed, or approved at another version, from another node of yours: its secrets leave with it now.)
      const now = installedConnector(this.o.store, id)?.package;
      if (!now || runKey(now) !== run.key) {
        if (await this.stop(id, now ? "you approved another version" : "you removed it")) stopped.push(id);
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
    return stopped;
  }

  async close(): Promise<void> {
    for (const id of [...this.running.keys()]) await this.stop(id, "the node stopped");
  }

  sandbox(id: string): PackageSandboxView {
    const run = this.running.get(id);
    const last = this.last.get(id) ?? null;
    if (run) {
      return { state: "running", node: this.o.node, startedAt: run.startedAt, stoppedAt: null, why: null, changed: [...run.changed], reached: {}, refused: 0 };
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
        return { name, secret: ref.secret, optional: !!ref.optional, state: !info ? "missing" : info.provider === manifest.id && info.origin === manifest.origin ? "set" : "wrong-origin" };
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
