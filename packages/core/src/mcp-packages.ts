import { z } from "zod";
import { b64u, utf8 } from "./bytes.ts";
import { canonical, type Json } from "./canonical.ts";
import { sha256Bytes } from "./crypto.ts";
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
 * - the command it is started with and its arguments, which hold no key;
 * - its env, each value a vault secret by name, pinned to this connector, never a value inline;
 * - the origins it may reach (https, public names), through the node's proxy and nowhere else; none: no network at all;
 * - its caps: CPU, memory, and how long it may sit idle before it is stopped.
 *
 * Its tools are an MCP connector's (connectors.ts McpTool): listed from it in its review, each with the class you gave
 * it and the digest of its definition, and held to that digest whenever it starts.
 */

export const PACKAGE_REGISTRIES = ["npm", "pypi", "oci"] as const;
export const PackageRegistry = z.enum(PACKAGE_REGISTRIES);
export type PackageRegistry = z.infer<typeof PackageRegistry>;

/** npm's names (lowercase, a scope or none). */
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
/** PyPI's names (PEP 508's, which PyPI takes). */
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** An image's name with its registry's host first (docker.io/…, ghcr.io/…): never one Docker would fill in, nor this machine's. */
const OCI_NAME = /^(?<host>[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::[0-9]{1,5})?)\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/;

/** An exact version: semver's for npm (no range, no tag), PEP 440's public one for PyPI, and a version-like tag for an image. */
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PEP440 = /^(?:\d+!)?\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/;
/** An image's tag is a label, its digest the pin: still, a tag that names no version (latest, main, stable…) is refused. */
const OCI_TAG = /^v?\d[A-Za-z0-9_.-]{0,127}$/;

const SRI_SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
/** A wheel's file name (PEP 427): an sdist builds, so it runs its own code as it installs, and is refused. */
const WHEEL = /^[A-Za-z0-9_.]+-[A-Za-z0-9_.!+]+(?:-[0-9][A-Za-z0-9_.]*)?-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+-[A-Za-z0-9_.]+\.whl$/;

export const PACKAGE_RULES: Record<PackageRegistry, { name: RegExp; version: RegExp; digest: RegExp; example: string }> = {
  npm: { name: NPM_NAME, version: SEMVER, digest: SRI_SHA512, example: "npm:@modelcontextprotocol/server-everything@2.4.0" },
  pypi: { name: PYPI_NAME, version: PEP440, digest: SHA256, example: "pypi:mcp-server-fetch==2026.11.27" },
  oci: { name: OCI_NAME, version: OCI_TAG, digest: SHA256, example: "oci:docker.io/mcp/fetch:1.2.0" },
};

/** A bin's or a console script's name (never a path), as the package names it. */
const CommandName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a command's name, as the package names it (no path)");

/** A variable a package's server is given. */
export const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "an environment variable's name");
/**
 * What steers the server's runtime, its way out or the node, never a package's to be given: the sandbox sets them, or
 * nothing does.
 */
const RESERVED_ENV = /^(path|home|user|shell|pwd|tmpdir|hostname|term|lang|lc_.*|ld_.*|dyld_.*|node_.*|npm_.*|python.*|pip_.*|uv_.*|virtual_env|.*_proxy|ssl_cert_.*|requests_ca_bundle|curl_ca_bundle|invincible_.*|docker_.*)$/i;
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
      return url.origin === origin.toLowerCase() && host.includes(".") && !/^[0-9.]+$/.test(host) && !INTERNAL_NAME.test(host);
    } catch {
      return false;
    }
  }, "a public name: not this machine, your network or your tailnet, and not an address");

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
    /** npm's bin or PyPI's console script; an image's own entrypoint when absent. */
    command: CommandName.optional(),
    args: z
      .array(z.string().min(1).max(400).regex(/^[^\u0000-\u001f\u007f]*$/, "one line of text"))
      .max(32)
      .refine((args) => !args.some((arg) => findSecrets(arg).length), "keys go in the vault (env), never in its arguments"),
    env: z
      .record(EnvName, SecretRef)
      .refine((env) => Object.keys(env).length <= 16, "at most 16 variables")
      .refine((env) => !Object.keys(env).some((name) => RESERVED_ENV.test(name)), "that variable steers its runtime or its way out: the sandbox sets it"),
    reach: z.array(ReachOrigin).max(16),
    limits: PackageLimits.optional(),
    /** Where you found it: the MCP Registry's entry (its server's name, and that entry's version). */
    source: z.strictObject({ server: z.string().min(3).max(200), version: z.string().min(1).max(255) }).optional(),
    /** Whose word installed this pin, and when: the manifest holds a package only as you reviewed it. */
    reviewed: z.strictObject({ at: z.number().int().min(0), by: z.string().min(1).max(64) }),
  })
  .superRefine((pkg, issue) => {
    const rules = PACKAGE_RULES[pkg.registry];
    if (!rules.name.test(pkg.name) || (pkg.registry === "oci" && /^localhost(:|$)/.test(pkg.name))) {
      issue.addIssue({ code: "custom", message: pkg.registry === "oci" ? "an image's name with its registry first, such as docker.io/mcp/fetch" : `not ${pkg.registry}'s name for a package`, path: ["name"] });
    }
    if (pkg.registry === "oci" && pkg.name.split("/")[0]?.match(INTERNAL_NAME)) issue.addIssue({ code: "custom", message: "an image from a public registry", path: ["name"] });
    if (!rules.version.test(pkg.version)) issue.addIssue({ code: "custom", message: `an exact version (${rules.example}), never a tag or a range`, path: ["version"] });
    if (!rules.digest.test(pkg.digest)) issue.addIssue({ code: "custom", message: pkg.registry === "npm" ? "npm's sha512 integrity (sha512-…)" : "a sha256 digest (sha256:…)", path: ["digest"] });
    if ((pkg.registry === "pypi") !== Boolean(pkg.file)) issue.addIssue({ code: "custom", message: pkg.registry === "pypi" ? "PyPI's: the wheel its digest is of" : "only PyPI's names a file", path: ["file"] });
    if ((pkg.registry === "oci") === Boolean(pkg.lock)) issue.addIssue({ code: "custom", message: pkg.registry === "oci" ? "an image's lock is its digest" : "its review pins what its dependencies resolved to (lock)", path: ["lock"] });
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
  const tag = [...sha256Bytes(utf8(`${pkg.registry}:${pkg.name}`)).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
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

/** The tools a review shows, as the manifest keeps them (connectors.ts McpTool). */
interface ReviewedTool {
  remote: string;
  description: string;
  class: string;
  schema: string;
  params?: unknown;
  hints?: unknown;
}

/**
 * A review's own digest: of the package's pin, its command, arguments, env, reach and caps, and of each tool with its
 * definition's digest and the class shown. What you approve names it, so you approve exactly what you saw: anything
 * prepared since is another review.
 */
export function reviewDigest(review: { id: string; package: Omit<ConnectorPackage, "reviewed"> & { reviewed?: unknown }; tools: Record<string, ReviewedTool> }): string {
  const { reviewed: _, ...pin } = review.package;
  const tools = Object.fromEntries(Object.entries(review.tools).map(([name, tool]) => [name, { remote: tool.remote, class: tool.class, schema: tool.schema }]));
  return b64u(sha256Bytes(utf8(canonical({ id: review.id, package: pin as unknown as Json, tools }))));
}
