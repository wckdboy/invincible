import { z } from "zod";
import { b64u, utf8 } from "./bytes.ts";
import { canonical, type Json } from "./canonical.ts";
import { sha256Bytes } from "./crypto.ts";
import { isDrawn } from "./plain.ts";
import { findSecrets } from "./secret-scan.ts";

/*
 * A connector that is an MCP server shipped as a package: an npm or PyPI package, or an OCI image, run over stdio in a
 * sandbox of its own on a node that makes sandboxes, never on the host (packages/sandbox/src/mcp-server.ts). Most MCP
 * servers ship this way.
 *
 * What is pinned here, and only here, is what you reviewed (packages/node/src/mcp-packages.ts):
 * - the package by its exact version and the registry's digest of it (npm's sha512 integrity, a wheel's sha256, an
 *   image's manifest digest), never a tag or a range, and for npm and PyPI the digest of every dependency it resolved
 *   to (`lock`), so new code in a dependency is a new review too;
 * - what an image runs on the kind of machine it was reviewed on (`runs`): its digest is of every kind's;
 * - the command it is started with and its arguments, which hold no key;
 * - its env, each value a vault secret by name, pinned to this connector, never a value inline;
 * - the origins it may reach (https, public names), through the node's proxy and nowhere else; none: no network at all;
 * - its caps: CPU, memory, and how long it may sit idle before it is stopped.
 *
 * Its tools are an MCP connector's (connectors.ts McpTool): listed from it in its review, each with the class you gave
 * it and the digest of its definition, and held to that digest whenever it starts.
 */

/**
 * As deep as JSON from a package's server or a registry may nest, before it is parsed, digested, stored or shown: far past
 * any real answer or schema. Past it, an indented JSON.stringify of 40 KB is 800 M characters, and canonical() has no
 * stack left (json-bounded.ts).
 */
export const OUTSIDE_JSON_DEPTH = 100;

export const PACKAGE_REGISTRIES = ["npm", "pypi", "oci"] as const;
export const PackageRegistry = z.enum(PACKAGE_REGISTRIES);
export type PackageRegistry = z.infer<typeof PackageRegistry>;

/** npm's names (lowercase, a scope or none), each part beginning with a letter or a digit: never one that reads as an option. */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** PyPI's names (PEP 508's, which PyPI takes). */
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/**
 * The registries an image comes from, by their hosts: public ones alone, so neither this node nor its Docker is ever sent
 * to an address, a port, or a host of yours by an image's name. Each with where its anonymous token is asked (ociAuth).
 */
const OCI_HOSTS: Readonly<Record<string, string | null>> = {
  "docker.io": "auth.docker.io",
  "ghcr.io": "ghcr.io",
  "quay.io": "quay.io",
  "gcr.io": "gcr.io",
  "public.ecr.aws": "public.ecr.aws",
  "registry.gitlab.com": "gitlab.com",
  "mcr.microsoft.com": null,
};
/** (Google's, by region: us.gcr.io, europe-docker.pkg.dev.) */
const OCI_REGIONAL = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.gcr\.io|-docker\.pkg\.dev)$/;
/** Where an image registry's anonymous pull token is asked, whatever its challenge says: null where it asks for none, undefined where it is no registry of these. */
export const ociAuth = (host: string): string | null | undefined => (Object.hasOwn(OCI_HOSTS, host) ? OCI_HOSTS[host] : OCI_REGIONAL.test(host) ? host : undefined);
/** An image's name with its registry's host first, one of OCI_HOSTS': never one Docker would fill in. */
const OCI_PATH = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;
const ociName = (name: string): boolean => {
  const at = name.indexOf("/");
  return at > 0 && ociAuth(name.slice(0, at)) !== undefined && OCI_PATH.test(name.slice(at + 1));
};

/** An exact version: semver's for npm (no range, no tag), PEP 440's public one for PyPI, and a version-like tag for an image. */
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PEP440 = /^(?:\d+!)?\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/;
/** An image's tag is a label, its digest the pin: still, a tag that names no version (latest, main, stable…) is refused. */
const OCI_TAG = /^v?\d[A-Za-z0-9_.-]{0,127}$/;

const SRI_SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
/** A wheel's file name (PEP 427): an sdist builds, so it runs its own code as it installs, and is refused. */
const WHEEL = /^[A-Za-z0-9_.]+-[A-Za-z0-9_.!+]+(?:-[0-9][A-Za-z0-9_.]*)?-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+\.whl$/;

export const PACKAGE_RULES: Record<PackageRegistry, { name: { test(name: string): boolean }; version: RegExp; digest: RegExp; example: string }> = {
  npm: { name: NPM_NAME, version: SEMVER, digest: SRI_SHA512, example: "npm:@modelcontextprotocol/server-everything@2.4.0" },
  pypi: { name: PYPI_NAME, version: PEP440, digest: SHA256, example: "pypi:mcp-server-fetch==2026.11.27" },
  oci: { name: { test: ociName }, version: OCI_TAG, digest: SHA256, example: "oci:docker.io/mcp/fetch:1.2.0" },
};

/** A bin's or a console script's name (never a path), as the package names it. */
const CommandName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a command's name, as the package names it (no path)");

/** A variable a package's server is given. */
export const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "an environment variable's name");
/**
 * What steers the server's runtime, its way out or the node, never a package's to be given: the sandbox sets them, or
 * nothing does.
 */
const RESERVED_ENV = /^(path|home|user|logname|shell|pwd|tmpdir|hostname|term|lang|lc_.*|ld_.*|dyld_.*|node_.*|npm_.*|python.*|pip_.*|uv_.*|virtual_env|.*_proxy|ssl_cert_.*|requests_ca_bundle|curl_ca_bundle|invincible_.*|docker_.*)$/i;
const SecretRef = z.strictObject({
  /** The vault secret holding its value: one entered for this connector, pinned to its origin (packageOrigin). */
  secret: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/),
  /** Started without it when it isn't set (else a call asks you for it, in the vault). */
  optional: z.boolean().optional(),
});

/** Names no package may reach: this machine's, your network's, your tailnet's, and names that resolve nowhere. */
const INTERNAL_NAME = /(^|\.)(localhost|local|lan|internal|intranet|home|corp|home\.arpa|ts\.net|invalid|onion)$/i;

/** An origin a package's server may reach: https, a public name and a port; no path, no credentials, no address. */
export const ReachOrigin = z
  .string()
  .max(256)
  .regex(/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/i, "an https origin such as https://api.example.com (no path, no address)")
  .refine((origin) => {
    try {
      const url = new URL(origin);
      const host = url.hostname;
      const port = Number(url.port || 443);
      return url.origin === origin.toLowerCase() && host.includes(".") && !/(^|\.)[0-9]+$/.test(host) && !INTERNAL_NAME.test(host) && (port === 443 || port > 1023);
    } catch {
      return false;
    }
  }, "a public name (not this machine, your network or your tailnet, and not an address), at 443 or a port above 1023");

export const PackageLimits = z.strictObject({
  /** CPUs (a part of one is fine). Default 1. */
  cpus: z.number().min(0.25).max(2).optional(),
  /** Memory, swap none. Default 512 MB. */
  memoryMb: z.number().int().min(128).max(2048).optional(),
  /** How long it may sit idle before its sandbox is stopped. Default 10 minutes. */
  idleMinutes: z.number().int().min(1).max(120).optional(),
});
export type PackageLimits = z.infer<typeof PackageLimits>;
export const PACKAGE_DEFAULTS = { cpus: 1, memoryMb: 512, idleMinutes: 10 } as const;

export const ConnectorPackage = z
  .strictObject({
    registry: PackageRegistry,
    name: z.string().min(1).max(255),
    version: z.string().max(128),
    /** The registry's digest of exactly that version (an image's of its manifest): what is installed is checked against it. */
    digest: z.string().max(100),
    /** PyPI's: the wheel the digest is of. */
    file: z.string().max(200).regex(WHEEL, "a wheel (.whl): an sdist runs its own code as it installs").optional(),
    /**
     * npm's and PyPI's: every package its install resolved to, by name, version and digest, as one digest (and how many
     * there were), set by its review. An install that resolves to anything else is refused: that is new code to review.
     */
    lock: z.strictObject({ digest: z.string().regex(/^[A-Za-z0-9_-]{43}$/), packages: z.number().int().min(1).max(10_000) }).optional(),
    /**
     * An image's: the digest of what it runs (runsDigest) on the kind of machine it was reviewed on. Its one digest is of
     * every kind's, each of which may run something else: that is another review. Absent: reviewed before this was kept.
     */
    runs: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    /** npm's bin or PyPI's console script; an image's own entrypoint when absent. */
    command: CommandName.optional(),
    args: z
      .array(z.string().min(1).max(400).refine(isDrawn, "one line of text, every character of it one that can be seen"))
      .max(32)
      .refine((args) => !args.some((arg) => findSecrets(arg).length), "keys go in the vault (env), never in its arguments"),
    env: z
      .record(EnvName, SecretRef)
      .refine((env) => Object.keys(env).length <= 16, "at most 16 variables")
      .refine((env) => !Object.keys(env).some((name) => RESERVED_ENV.test(name)), "that variable steers its runtime or its way out: the sandbox sets it"),
    reach: z.array(ReachOrigin).max(16),
    limits: PackageLimits.optional(),
    /**
     * Which install of it this is, made up at your first yes and kept by its updates: what a server keeps is this install's
     * alone, so one removed and added again (by any node, in any order) starts with nothing.
     */
    install: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
    /** Where you found it: the MCP Registry's entry (its server's name, and that entry's version). */
    source: z.strictObject({ server: z.string().min(3).max(200), version: z.string().min(1).max(255) }).optional(),
    /** Whose word installed this pin, and when: the manifest holds a package only as you reviewed it. */
    reviewed: z.strictObject({ at: z.number().int().min(0), by: z.string().min(1).max(64) }),
  })
  .superRefine((pkg, issue) => {
    const rules = PACKAGE_RULES[pkg.registry];
    if (!rules.name.test(pkg.name)) {
      issue.addIssue({ code: "custom", message: pkg.registry === "oci" ? "an image's name with its public registry first, such as docker.io/mcp/fetch or ghcr.io/example/notes" : `not ${pkg.registry}'s name for a package`, path: ["name"] });
    }
    if (!rules.version.test(pkg.version)) issue.addIssue({ code: "custom", message: `an exact version (${rules.example}), never a tag or a range`, path: ["version"] });
    if (!rules.digest.test(pkg.digest)) issue.addIssue({ code: "custom", message: pkg.registry === "npm" ? "npm's sha512 integrity (sha512-…)" : "a sha256 digest (sha256:…)", path: ["digest"] });
    if ((pkg.registry === "pypi") !== Boolean(pkg.file)) issue.addIssue({ code: "custom", message: pkg.registry === "pypi" ? "PyPI's: the wheel its digest is of" : "only PyPI's names a file", path: ["file"] });
    if ((pkg.registry === "oci") === Boolean(pkg.lock)) issue.addIssue({ code: "custom", message: pkg.registry === "oci" ? "an image's lock is its digest" : "its review pins what its dependencies resolved to (lock)", path: ["lock"] });
    if (pkg.registry !== "oci" && pkg.runs) issue.addIssue({ code: "custom", message: "an image's alone", path: ["runs"] });
    if (pkg.registry === "oci" && pkg.command) issue.addIssue({ code: "custom", message: "an image starts as its entrypoint says", path: ["command"] });
    if (new Set(pkg.reach).size !== pkg.reach.length) issue.addIssue({ code: "custom", message: "each origin once", path: ["reach"] });
  });
export type ConnectorPackage = z.infer<typeof ConnectorPackage>;

/** The name every package's origin ends in: one no DNS resolves, so nothing ever reaches it. */
export const PACKAGE_ORIGIN_SUFFIX = ".package.invalid";

/**
 * A package's connector's origin: nothing is ever sent there (its calls go over its sandbox's stdio), but its secrets are
 * pinned to it as any connector's key is pinned to its origin (the vault's provider and origin), so a secret entered for
 * it reaches that package's sandbox alone. It names the connector and the package (not its version): an update keeps its
 * secrets, and another package installed under the same id gets none of them.
 */
export function packageOrigin(id: string, pkg: Pick<ConnectorPackage, "registry" | "name">): string {
  // (128 bits of the name's hash: no other name can be found that shares it, and with it this one's secrets and data.)
  const tag = [...sha256Bytes(utf8(`${pkg.registry}:${pkg.name}`)).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `https://${id}.${pkg.registry}-${tag}${PACKAGE_ORIGIN_SUFFIX}`;
}

export const isPackageOrigin = (origin: string): boolean => {
  try {
    return new URL(origin).hostname.endsWith(PACKAGE_ORIGIN_SUFFIX);
  } catch {
    return false;
  }
};

/** A package as you name it: `npm:<name>@<version>`, `pypi:<name>==<version>` (or @), `oci:<registry>/<name>:<tag>[@sha256:…]`. */
export function parsePackageRef(text: string): { registry: PackageRegistry; name: string; version: string; digest?: string } {
  const at = text.trim().match(/^([a-z]+):(.+)$/);
  const registry = at?.[1];
  if (!at || !PackageRegistry.safeParse(registry).success) throw new Error("name a package as npm, pypi or oci: npm:<name>@<version>, pypi:<name>==<version>, oci:<registry>/<name>:<tag>");
  const kind = registry as PackageRegistry;
  const rest = at[2]!;
  let name: string;
  let version: string;
  let digest: string | undefined;
  if (kind === "oci") {
    const pinned = rest.match(/^(.+?)(?:@(sha256:[a-f0-9]{64}))?$/)!;
    digest = pinned[2];
    const colon = pinned[1]!.lastIndexOf(":");
    const slash = pinned[1]!.lastIndexOf("/");
    if (colon <= slash) throw new Error(`an exact version: ${PACKAGE_RULES.oci.example}`);
    name = pinned[1]!.slice(0, colon);
    version = pinned[1]!.slice(colon + 1);
  } else if (kind === "pypi") {
    const parts = rest.match(/^([A-Za-z0-9._-]+)(?:==|@)(.*)$/);
    if (!parts) throw new Error(`an exact version: ${PACKAGE_RULES.pypi.example}`);
    [name, version] = [parts[1]!, parts[2]!];
  } else {
    const split = rest.lastIndexOf("@");
    if (split <= 0) throw new Error(`an exact version: ${PACKAGE_RULES.npm.example}`);
    [name, version] = [rest.slice(0, split), rest.slice(split + 1)];
  }
  const rules = PACKAGE_RULES[kind];
  if (!rules.name.test(name)) throw new Error(`not ${kind}'s name for a package: ${name}`);
  if (!rules.version.test(version)) throw new Error(`an exact version, never a tag or a range: ${rules.example}`);
  return { registry: kind, name, version, ...(digest ? { digest } : {}) };
}

/** What a package's tool is pinned by: all its server says of it (its schemas, its title, its hints), which is what its review shows. */
export const toolPin = (tool: unknown): string => b64u(sha256Bytes(utf8(canonical(tool as Json))));

/**
 * A review's own digest: of all it shows. What you approve names it, so you approve exactly what you saw: anything prepared
 * since is another review.
 */
export function reviewDigest(review: Omit<PackageReviewView, "review" | "preparedAt" | "node">): string {
  const { review: _, preparedAt: __, node: ___, ...shown } = review as PackageReviewView;
  return b64u(sha256Bytes(utf8(canonical(shown as unknown as Json))));
}

// ---- what the node shows, and what it is asked ------------------------------------------------------------------------

/** A server of the MCP Registry's, as the node shows it (models' mcp-registry.ts): its words are the registry's, as data. */
export interface RegistryServerView {
  /** Its registry name: <namespace>/<server>. */
  name: string;
  title: string;
  description: string;
  version: string;
  /** Who publishes it, as the registry checked before it took the name: a GitHub account's sign-in, or a domain's. */
  publisher: { namespace: string; verified: "github" | "domain"; who: string };
  repository: string | null;
  website: string | null;
  status: "active" | "deprecated";
  updatedAt: number | null;
  /** Hosted: reached where it is, signed in to as the remote MCP connectors are. */
  remotes: { url: string; transport: "streamable-http" | "sse"; headers: { name: string; secret: boolean; required: boolean }[] }[];
  /** Packages run over stdio in a sandbox of its own: `pinned` when its version is an exact one; `needs`, arguments it can't be given. */
  packages: {
    registry: PackageRegistry;
    name: string;
    version: string;
    pinned: boolean;
    ref: string;
    args: string[];
    env: { name: string; secret: boolean; required: boolean; description: string }[];
    needs: string[];
  }[];
  /** Ways it ships that aren't run here (cargo, nuget, a package over HTTP…). */
  others: string[];
  /** The library's own (mcp-library.ts) when it is one of the hosted servers shown first. */
  featured: string | null;
}

/** A search of the registry, as the node has it: from its cache, and whether a fresh one is on its way. */
export interface RegistrySearchView {
  query: string;
  servers: RegistryServerView[];
  next: string | null;
  /** When the registry said this (ms); null when it hasn't yet. */
  fetchedAt: number | null;
  /** Older than the cache keeps an answer fresh: a new one is being asked. */
  stale: boolean;
  /** Asked and not answered yet: ask again in a moment. */
  pending: boolean;
  problem: string | null;
}

/** A package's server's sandbox on the node that runs it. */
export interface PackageSandboxView {
  state: "stopped" | "starting" | "running" | "failed";
  /** The node that runs it, when one does (its name). */
  node: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  /** Why it stopped last, or why it can't start, in this node's words: never in its. */
  why: string | null;
  /** Its tools (by their names here) whose definitions aren't what you reviewed: none is called until you review it again. */
  changed: string[];
  /** Where it reached through its proxy since it started, and how many asks were refused. */
  reached: Record<string, number>;
  refused: number;
}

/** A package's connector, as its page shows it. */
export interface PackageConnectorView {
  registry: PackageRegistry;
  name: string;
  version: string;
  digest: string;
  lock: { digest: string; packages: number } | null;
  command: string | null;
  args: string[];
  /** Each variable it is given, and whether its secret is in the vault for it. */
  env: { name: string; secret: string; optional: boolean; state: "set" | "missing" | "wrong-origin" }[];
  reach: string[];
  limits: { cpus: number; memoryMb: number; idleMinutes: number };
  source: { server: string; version: string } | null;
  reviewed: { at: number; by: string };
  /** The origin its secrets are pinned to (nothing is ever sent there). */
  origin: string;
  sandbox: PackageSandboxView;
  /** A review of it waits for you (an update). */
  review: { review: string; version: string; at: number } | null;
}

/** What a review shows before you confirm: the package, who publishes it, its pin, what it may reach, its tools and their classes. */
export interface PackageReviewView {
  id: string;
  /** Its digest (reviewDigest): what you approve names it. */
  review: string;
  kind: "new" | "update";
  label: string;
  description: string | null;
  package: Omit<ConnectorPackage, "reviewed" | "install">;
  publisher: { registry: string; maintainers: string[]; namespace: RegistryServerView["publisher"] | null };
  origin: string;
  /**
   * The tools it listed in its sandbox, with no secret and no way out. `class`: yours, where you gave it one before; else
   * one that asks you, whatever it claims of itself (`claims`: the class its hints propose). `definition`: what its pin is
   * of, whole (all its server says of it, as JSON), with what can't be seen in it shown as ⟨U+XXXX⟩; `pin`: its digest.
   */
  tools: { name: string; remote: string; description: string; class: PackageToolClass; claims: PackageToolClass; hints: { readOnly?: boolean; destructive?: boolean } | null; params: string[]; change: "added" | "changed" | null; definition: string; pin: string }[];
  /** Tools it listed that aren't kept, whatever you approve, each with why. */
  leftOut: { name: string; why: string }[];
  /** An update's: everything that is another thing than what you reviewed before. Its tools are by their names here. */
  changes: {
    version: [string, string] | null;
    digest: boolean;
    lock: boolean;
    command: [string | null, string | null] | null;
    args: [string[], string[]] | null;
    limits: boolean;
    reach: { added: string[]; removed: string[] };
    env: { added: string[]; removed: string[]; changed: string[] };
    added: string[];
    changed: string[];
    removed: string[];
  } | null;
  /** An update's: what its registry's entry suggests that isn't yours (an update keeps your arguments and env). */
  offers: string[];
  /** It started, and said what it is; or why it didn't (and what to do). */
  server: string | null;
  /**
   * An image's: what it runs (its Entrypoint, then your arguments, or its Cmd where you give none), each part whole, and
   * the variables it sets, their values short; what can't be seen in any of it shown as ⟨U+XXXX⟩. Null: no image's.
   */
  runs: ImageRuns | null;
  problem: string | null;
  preparedAt: number;
  node: string;
}

/** What an image runs, as its config says it. */
export interface ImageRuns {
  entrypoint: string[];
  cmd: string[];
  env: { name: string; value: string }[];
}

/** What an image runs, as its package keeps it: its Entrypoint, its Cmd and its variables whole. */
export const runsDigest = (runs: ImageRuns): string => b64u(sha256Bytes(utf8(canonical({ entrypoint: runs.entrypoint, cmd: runs.cmd, env: runs.env.map(({ name, value }) => [name, value]) }))));

const ToolClassName = z.enum(["read", "create", "modify", "outward", "delete"]);
export type PackageToolClass = z.infer<typeof ToolClassName>;

/** A review asked for: a package you name, or a server of the MCP Registry's (a package of it, at its version or the latest). */
export const PackageReviewInput = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "lowercase letters, digits and - (max 40)"),
    /** npm:<name>@<version>, pypi:<name>==<version>, oci:<registry>/<name>:<tag>[@sha256:…]. */
    ref: z.string().min(5).max(400).optional(),
    /** A server of the MCP Registry's, and which of its packages (by registry) when it has several. */
    server: z.strictObject({ name: z.string().min(3).max(200), version: z.string().min(1).max(255).optional(), registry: PackageRegistry.optional() }).optional(),
    /** The digest you expect: refused when its registry says another. */
    digest: z.string().max(100).optional(),
    command: z.string().max(64).optional(),
    args: z.array(z.string().max(400)).max(32).optional(),
    env: z.record(EnvName, SecretRef).optional(),
    reach: z.array(z.string().max(256)).max(16).optional(),
    limits: PackageLimits.optional(),
    label: z.string().min(1).max(64).optional(),
    description: z.string().max(500).optional(),
  })
  .refine((input) => Boolean(input.ref) !== Boolean(input.server), "name a package (ref) or a server of the registry's, one of them");
export type PackageReviewInput = z.infer<typeof PackageReviewInput>;

export const PackageApproveInput = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  /** The review's digest, as it was shown. */
  review: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  /** Your class for a tool (its name here), where you chose another than the one shown; "*" for every one you don't name. */
  classes: z.record(z.string().min(1).max(48), ToolClassName).optional(),
});

export const PackageUpdateInput = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  /** The version to review; absent: its newest (the registry's entry's, else its package registry's). */
  version: z.string().min(1).max(128).optional(),
  /** What you change of yours with it: absent, each stays as it is. */
  command: z.string().max(64).optional(),
  args: z.array(z.string().max(400)).max(32).optional(),
  env: z.record(EnvName, SecretRef).optional(),
  reach: z.array(z.string().max(256)).max(16).optional(),
  limits: PackageLimits.optional(),
});
