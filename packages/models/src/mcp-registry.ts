import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { z } from "zod";
import { TarWalk } from "./tar-walk.ts";
import { MCP_LIBRARY, OUTSIDE_JSON_DEPTH, nestsWithin, ociAuth, PACKAGE_RULES, parseStrictJson, plainLine, type PackageRegistry, type RegistryServerView, type ImageRuns } from "@invincible/core";

/*
 * The official MCP Registry (registry.modelcontextprotocol.io, API v0.1, checked against its live OpenAPI on 30 November
 * 2026), and the package registries its packages are pinned from. Everything any of them says is data: clipped, stripped
 * of control characters, its addresses https alone, and never followed anywhere a request didn't ask.
 *
 * - search: GET /v0.1/servers?search=<name, ≥3 characters>&version=latest&limit&cursor, a page of servers, each with its
 *   remotes (streamable HTTP, SSE) and its packages (npm, PyPI, OCI, …: stdio among them).
 * - one server: GET /v0.1/servers/{name}/versions/{version|latest}.
 * - a package's digest, from its own registry: npm's dist.integrity, a wheel's sha256 on PyPI (a pure-Python wheel: a
 *   build for one platform may not be the sandbox's), an image's manifest digest from its registry (anonymous pull).
 *
 * The registry checked who publishes under a name before it took it: io.github.<user>/… by that GitHub account's sign-in,
 * a reverse domain (com.example/…) by that domain's DNS or a file it serves. That is the namespace a server's view says.
 */

export const MCP_REGISTRY = "https://registry.modelcontextprotocol.io";
/** The most of any one answer read. */
const MAX_ANSWER = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

export class RegistryError extends Error {}

/** Text from a registry, as data: one line with nothing in it that steers a terminal, hides or reorders (core's plainLine), clipped. */
const said = (text: unknown, max: number): string => {
  const clean = plainLine(String(text ?? "").slice(0, 10_000));
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
/** An https address with no one's name in it: as it is shown (clipped), or whole up to `max` where it is one to ask. */
const httpsUrl = (value: unknown, max?: number): string | null => {
  try {
    const url = new URL(String(value));
    const text = url.toString();
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return max === undefined ? text.slice(0, 300) : text.length <= max ? text : null;
  } catch {
    return null;
  }
};

/**
 * One ask of a registry's: never redirected, and never decoded. Bun decodes a compressed body before a byte of it is
 * counted (657 bytes of brotli held 919 MB here, 30 November 2026), so none is asked for, none is decoded, and an answer
 * that says it is encoded all the same is refused unread.
 */
async function asked(fetcher: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal, ms = TIMEOUT_MS): Promise<Response> {
  const timeout = AbortSignal.timeout(ms);
  const response = await fetcher(url, { ...init, headers: { "user-agent": "invincible/0.1 (+https://invincible.sh)", ...(init.headers as Record<string, string> | undefined), "accept-encoding": "identity" }, redirect: "manual", decompress: false, signal: signal ? AbortSignal.any([signal, timeout]) : timeout } as RequestInit);
  const encoding = response.headers.get("content-encoding");
  if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
    await response.body?.cancel().catch(() => {});
    throw new RegistryError(`${new URL(url).host} answered encoded (${plainLine(encoding).slice(0, 20)}); an encoded answer is never read`);
  }
  return response;
}

/** One answer of a registry's, as JSON, bounded, never redirected, never decoded. */
async function getJson(fetcher: typeof fetch, url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<{ status: number; body: unknown; headers: Headers; bytes: Uint8Array }> {
  const response = await asked(fetcher, url, { headers: { accept: "application/json", ...headers } }, signal);
  if (response.status >= 300 && response.status < 400) throw new RegistryError(`${new URL(url).host} redirected (${response.status}); redirects are never followed`);
  const bytes = response.body ? await bounded(response, MAX_ANSWER, `${new URL(url).host}'s answer`) : new Uint8Array();
  const text = new TextDecoder().decode(bytes);
  if (!nestsWithin(text, OUTSIDE_JSON_DEPTH)) throw new RegistryError(`${new URL(url).host} answered JSON nested deeper than ${OUTSIDE_JSON_DEPTH} levels`);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, headers: response.headers, bytes };
}

// ---- the MCP Registry -------------------------------------------------------------------------------------------------

const Input = z.looseObject({ name: z.string().optional(), description: z.string().optional(), isRequired: z.boolean().optional(), isSecret: z.boolean().optional(), value: z.string().optional(), default: z.string().optional(), type: z.string().optional(), format: z.string().optional() });
const Package = z.looseObject({
  registryType: z.string(),
  identifier: z.string(),
  version: z.string().optional(),
  registryBaseUrl: z.string().optional(),
  transport: z.looseObject({ type: z.string() }).optional(),
  packageArguments: z.array(Input).nullish(),
  environmentVariables: z.array(Input).nullish(),
});
const Remote = z.looseObject({ type: z.string(), url: z.string().optional(), headers: z.array(Input).nullish() });
const ServerEntry = z.looseObject({
  server: z.looseObject({
    name: z.string(),
    description: z.string().optional(),
    title: z.string().optional(),
    version: z.string(),
    websiteUrl: z.string().optional(),
    repository: z.looseObject({ url: z.string().optional() }).optional(),
    packages: z.array(Package).nullish(),
    remotes: z.array(Remote).nullish(),
  }),
  _meta: z.looseObject({ "io.modelcontextprotocol.registry/official": z.looseObject({ status: z.string().optional(), updatedAt: z.string().optional(), publishedAt: z.string().optional() }).optional() }).optional(),
});
const ServerList = z.looseObject({ servers: z.array(z.unknown()).nullish(), metadata: z.looseObject({ nextCursor: z.string().optional() }).optional() });

/** Who a name's namespace is, as the registry checked it: a GitHub account, or a domain. */
export function namespaceOf(name: string): RegistryServerView["publisher"] {
  const namespace = name.split("/")[0] ?? name;
  const github = namespace.match(/^io\.github\.(.+)$/i);
  if (github) return { namespace, verified: "github", who: github[1]! };
  return { namespace, verified: "domain", who: namespace.split(".").reverse().join(".") };
}

/** A registry's entry as the node shows it: what it is, who published it, and how each way of running it is reached. */
export function serverView(raw: unknown): RegistryServerView | null {
  const parsed = ServerEntry.safeParse(raw);
  if (!parsed.success) return null;
  const { server, _meta } = parsed.data;
  if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(server.name) || server.name.length > 200) return null;
  // (A version is said beside a server's name and its badge: one that is words is none.)
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(server.version)) return null;
  const official = _meta?.["io.modelcontextprotocol.registry/official"];
  const status = official?.status === "deprecated" ? "deprecated" : official?.status === "deleted" ? null : "active";
  if (!status) return null;
  const remotes = (server.remotes ?? []).flatMap((remote) => {
    const url = httpsUrl(remote.url);
    if (!url || (remote.type !== "streamable-http" && remote.type !== "sse")) return [];
    return [{ url, transport: remote.type as "streamable-http" | "sse", headers: (remote.headers ?? []).flatMap((h) => (h.name ? [{ name: said(h.name, 64), secret: h.isSecret === true, required: h.isRequired === true }] : [])).slice(0, 8) }];
  });
  const others: string[] = [];
  const packages = (server.packages ?? []).flatMap((pkg) => {
    const kind = pkg.registryType as PackageRegistry;
    const supported = (kind === "npm" || kind === "pypi" || kind === "oci") && (pkg.transport?.type ?? "stdio") === "stdio";
    if (!supported) {
      others.push(said(`${pkg.registryType}${pkg.transport?.type && pkg.transport.type !== "stdio" ? ` (${pkg.transport.type})` : ""}`, 40));
      return [];
    }
    // An image's identifier may carry its tag; its version field says it otherwise.
    let name = pkg.identifier;
    let version = pkg.version ?? "";
    if (kind === "oci") {
      const at = name.lastIndexOf(":");
      if (at > name.lastIndexOf("/")) [name, version] = [name.slice(0, at), version || name.slice(at + 1)];
      if (!/^[^/]+\.[^/]+\//.test(name) && !/^[^/]+:\d+\//.test(name)) name = `docker.io/${name.includes("/") ? name : `library/${name}`}`;
    }
    if (kind === "npm" && pkg.registryBaseUrl && httpsUrl(pkg.registryBaseUrl)?.replace(/\/$/, "") !== "https://registry.npmjs.org") return [];
    if (kind === "pypi" && pkg.registryBaseUrl && httpsUrl(pkg.registryBaseUrl)?.replace(/\/$/, "") !== "https://pypi.org") return [];
    const rules = PACKAGE_RULES[kind];
    const pinned = rules.name.test(name) && rules.version.test(version);
    const args: string[] = [];
    const needs: string[] = [];
    for (const arg of pkg.packageArguments ?? []) {
      const value = arg.value ?? arg.default;
      if (arg.isSecret) {
        needs.push(`${said(arg.name ?? "an argument", 60)} (a secret as an argument: never given)`);
        continue;
      }
      if (value === undefined) {
        if (arg.isRequired) needs.push(said(arg.name ?? arg.description ?? "an argument", 60));
        continue;
      }
      if (arg.type === "named" && arg.name) args.push(said(arg.name, 100), said(value, 300));
      else args.push(said(value, 300));
    }
    const env = (pkg.environmentVariables ?? []).flatMap((v) => (v.name && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v.name) ? [{ name: v.name, secret: v.isSecret === true, required: v.isRequired === true, description: said(v.description ?? "", 200) }] : [])).slice(0, 16);
    return [{ registry: kind, name: said(name, 255), version: said(version, 128), pinned, ref: `${kind}:${name}${kind === "pypi" ? "==" : kind === "oci" ? ":" : "@"}${version}`.slice(0, 400), args: args.slice(0, 32), env, needs }];
  });
  const updated = Date.parse(official?.updatedAt ?? official?.publishedAt ?? "");
  // The library's own server, and no one else's that names its address: published under its own domain, as the registry
  // checked, and at exactly its address, the one Connect opens.
  const publisher = namespaceOf(server.name);
  const own = (site: string) => publisher.verified === "domain" && (publisher.who === site || publisher.who.endsWith(`.${site}`));
  const featured = MCP_LIBRARY.find((entry) => remotes[0]?.url === entry.url && own(entry.site))?.id ?? null;
  return {
    name: server.name,
    title: said(server.title || server.name.split("/")[1], 100),
    description: said(server.description, 300),
    version: said(server.version, 64),
    publisher,
    repository: httpsUrl(server.repository?.url),
    website: httpsUrl(server.websiteUrl),
    status,
    updatedAt: Number.isFinite(updated) ? updated : null,
    remotes: remotes.slice(0, 4),
    packages: packages.slice(0, 6),
    others: [...new Set(others)].slice(0, 6),
    featured,
  };
}

/** A page of the registry's servers whose names hold `search` (at least 3 characters), each at its latest version. */
export async function searchRegistry(fetcher: typeof fetch, search: string, opts: { cursor?: string; limit?: number; signal?: AbortSignal; base?: string } = {}): Promise<{ servers: RegistryServerView[]; next: string | null }> {
  const query = new URLSearchParams({ version: "latest", limit: String(Math.min(Math.max(opts.limit ?? 30, 1), 100)) });
  if (search.trim()) {
    if (search.trim().length < 3) throw new RegistryError("search for at least 3 characters");
    query.set("search", search.trim().slice(0, 100));
  }
  if (opts.cursor) query.set("cursor", opts.cursor.slice(0, 300));
  const { status, body } = await getJson(fetcher, `${opts.base ?? MCP_REGISTRY}/v0.1/servers?${query}`, {}, opts.signal);
  if (status !== 200) throw new RegistryError(`the MCP Registry answered ${status}${(body as { detail?: unknown })?.detail ? `: ${said((body as { detail: unknown }).detail, 200)}` : ""}`);
  const list = ServerList.safeParse(body);
  if (!list.success) throw new RegistryError("the MCP Registry answered something it can't read");
  return { servers: (list.data.servers ?? []).map(serverView).filter((s): s is RegistryServerView => s !== null), next: list.data.metadata?.nextCursor ? said(list.data.metadata.nextCursor, 300) : null };
}

/** One server of the registry's, at `version` (an exact one, or its latest). */
export async function registryServer(fetcher: typeof fetch, name: string, version = "latest", opts: { signal?: AbortSignal; base?: string } = {}): Promise<RegistryServerView> {
  if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(name)) throw new RegistryError("a registry server's name, such as io.github.example/server");
  const { status, body } = await getJson(fetcher, `${opts.base ?? MCP_REGISTRY}/v0.1/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`, {}, opts.signal);
  if (status === 404) throw new RegistryError(`the MCP Registry has no ${name}${version === "latest" ? "" : ` ${version}`}`);
  if (status !== 200) throw new RegistryError(`the MCP Registry answered ${status}`);
  const view = serverView(body);
  if (!view) throw new RegistryError(`the MCP Registry's entry for ${name} can't be read, or it was taken down`);
  return view;
}

// ---- a package's pin, from its own registry -----------------------------------------------------------------------------

/** PEP 503's name: lowercase, every run of - _ . one -. */
export const pypiName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

export interface Pinned {
  digest: string;
  /** PyPI's: the wheel the digest is of. */
  file?: string;
  /** npm's bins, PyPI's unknown until installed (its console scripts): what may be started. */
  commands?: string[];
  /** Who the registry says publishes it (npm's maintainers), when it says. */
  maintainers?: string[];
}

/** What a package's own registry says that exact version's digest is. */
export async function pinPackage(fetcher: typeof fetch, registry: PackageRegistry, name: string, version: string, signal?: AbortSignal): Promise<Pinned> {
  const rules = PACKAGE_RULES[registry];
  if (!rules.name.test(name) || !rules.version.test(version)) throw new RegistryError(`an exact version: ${rules.example}`);
  if (registry === "npm") {
    const at = `https://registry.npmjs.org/${name.replace("/", "%2f")}/${encodeURIComponent(version)}`;
    const { status, body } = await getJson(fetcher, at, {}, signal);
    if (status === 404) throw new RegistryError(`npm has no ${name}@${version}`);
    if (status !== 200) throw new RegistryError(`npm answered ${status}`);
    const meta = body as { version?: unknown; dist?: { integrity?: unknown }; bin?: unknown; maintainers?: unknown };
    if (meta.version !== version) throw new RegistryError(`npm answered another version than ${version}`);
    const integrity = String(meta.dist?.integrity ?? "");
    if (!PACKAGE_RULES.npm.digest.test(integrity)) throw new RegistryError(`npm has no sha512 digest for ${name}@${version}`);
    const bins = typeof meta.bin === "string" ? [name.split("/").pop()!] : meta.bin && typeof meta.bin === "object" ? Object.keys(meta.bin) : [];
    const maintainers = Array.isArray(meta.maintainers) ? meta.maintainers.flatMap((m) => (typeof (m as { name?: unknown })?.name === "string" ? [said((m as { name: string }).name, 64)] : [])).slice(0, 8) : [];
    return { digest: integrity, commands: bins.filter((b) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b)).slice(0, 20), ...(maintainers.length ? { maintainers } : {}) };
  }
  if (registry === "pypi") {
    const { status, body } = await getJson(fetcher, `https://pypi.org/pypi/${pypiName(name)}/${encodeURIComponent(version)}/json`, {}, signal);
    if (status === 404) throw new RegistryError(`PyPI has no ${name}==${version}`);
    if (status !== 200) throw new RegistryError(`PyPI answered ${status}`);
    const files = ((body as { urls?: unknown }).urls ?? []) as { filename?: unknown; packagetype?: unknown; digests?: { sha256?: unknown }; yanked?: unknown }[];
    // A pure-Python wheel alone: the one pip takes for the sandbox whatever its platform, and the one the digest is of.
    const wheel = (Array.isArray(files) ? files : []).find((f) => f.packagetype === "bdist_wheel" && typeof f.filename === "string" && /-(py3|py2\.py3)-none-any\.whl$/.test(f.filename) && f.yanked !== true);
    if (!wheel) throw new RegistryError(`${name}==${version} has no pure-Python wheel on PyPI: a build for one platform, or an sdist (which runs its own code as it installs), isn't installed`);
    const sha = String(wheel.digests?.sha256 ?? "");
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new RegistryError(`PyPI has no sha256 for ${String(wheel.filename)}`);
    return { digest: `sha256:${sha}`, file: String(wheel.filename) };
  }
  return { digest: await ociDigest(fetcher, name, version, signal) };
}

/**
 * An image's manifest digest for a tag, from its registry, pulled anonymously. Its name is one of the public registries'
 * before anything is asked, and its token is asked of that registry's own host for them alone (ociAuth): a challenge that
 * names another steers nothing.
 */
export async function ociDigest(fetcher: typeof fetch, name: string, tag: string, signal?: AbortSignal): Promise<string> {
  if (!PACKAGE_RULES.oci.name.test(name) || !PACKAGE_RULES.oci.version.test(tag)) throw new RegistryError(`an image of a public registry's, at an exact version: ${PACKAGE_RULES.oci.example}`);
  const host = name.split("/")[0]!;
  const repo = name.slice(host.length + 1);
  const registry = host === "docker.io" ? "registry-1.docker.io" : host;
  const url = `https://${registry}/v2/${repo}/manifests/${encodeURIComponent(tag)}`;
  const { response } = await withToken(fetcher, host, repo, (token) => asked(fetcher, url, { method: "HEAD", headers: { accept: OCI_ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) } }, signal), signal);
  if (response.status === 404) throw new RegistryError(`${host} has no ${repo}:${tag}`);
  if (response.status !== 200) throw new RegistryError(`${host} answered ${response.status} for ${repo}:${tag}`);
  const digest = response.headers.get("docker-content-digest") ?? "";
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new RegistryError(`${host} said no digest for ${repo}:${tag}`);
  return digest;
}

const OCI_ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

/** An ask of an image registry's, made again with its anonymous pull token where it asks for one: of that registry's own host for them alone (ociAuth). */
async function withToken(fetcher: typeof fetch, host: string, repo: string, ask: (token?: string) => Promise<Response>, signal?: AbortSignal): Promise<{ response: Response; token?: string }> {
  const response = await ask();
  if (response.status !== 401) return { response };
  await response.body?.cancel().catch(() => {});
  const challenge = response.headers.get("www-authenticate") ?? "";
  const realm = challenge.match(/realm="([^"]{1,300})"/)?.[1];
  const service = challenge.match(/service="([^"]{1,200})"/)?.[1];
  const at = realm ? httpsUrl(realm) : null;
  const asks = at ? new URL(at) : null;
  if (!asks || asks.host !== ociAuth(host)) throw new RegistryError(`${host} asks for a sign-in an image isn't pulled with`);
  const query = new URLSearchParams({ scope: `repository:${repo}:pull`, ...(service ? { service } : {}) });
  const { status, body } = await getJson(fetcher, `https://${asks.host}${asks.pathname}?${query}`, {}, signal);
  const token = (body as { token?: unknown; access_token?: unknown })?.token ?? (body as { access_token?: unknown })?.access_token;
  if (status !== 200 || typeof token !== "string" || !/^[\x21-\x7e]{1,16384}$/.test(token)) throw new RegistryError(`${host} gave no token to pull ${repo}`);
  return { response: await ask(token), token };
}

/** What a layer's bytes begin with, by what its manifest calls it; and what a plain tar's never do, whoever tells by them. */
const BEGINS: Record<"gzip" | "zstd", RegExp> = { gzip: /^1f8b08/, zstd: /^28b52ffd/ };
const COMPRESSED = /^(?:1f8b|1f9d|1fa0|28b52ffd|5[0-9a-f]2a4d18|425a68|fd377a|04224d18|4c5a4950|894c5a4f|504b)/;

/**
 * A layer's tar out of what it comes as: what its manifest calls it, and what its bytes are, which must be the same. Docker
 * goes by one of them and containerd by the other (and by a zstd skippable frame, which a tar's first name can be), so a
 * layer that is two things is refused, and one that begins as any compression does is no plain tar. All of it is that one
 * stream: bytes after it, which another reader may go on to, are refused.
 */
async function* inflated(source: AsyncIterable<Buffer>, mediaType: string): AsyncGenerator<Buffer> {
  const from = source[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  let done = false;
  while (head.length < 8 && !done) {
    const next = await from.next();
    done = Boolean(next.done);
    if (!next.done) head = Buffer.concat([head, next.value]);
  }
  const begins = head.subarray(0, 8).toString("hex");
  const called = /[.+]gzip$/.test(mediaType) ? "gzip" : /\+zstd$/.test(mediaType) ? "zstd" : "tar";
  if (called === "tar" ? COMPRESSED.test(begins) : !BEGINS[called].test(begins)) throw new Error("it isn't what its manifest calls it");
  let came = 0;
  const rest = async function* () {
    if (head.length) yield ((came += head.length), head);
    for (let next = done ? null : await from.next(); next && !next.done; next = await from.next()) yield ((came += next.value.length), next.value);
  };
  const zip = called === "gzip" ? createGunzip() : called === "zstd" ? createZstdDecompress() : null;
  if (!zip) return yield* rest();
  const read = Readable.from(rest());
  read.on("error", (error) => zip.destroy(error));
  yield* read.pipe(zip) as AsyncIterable<Buffer>;
  if (zip.bytesWritten !== came) throw new Error("it goes on past its end");
}

/** The most an image may be: its layers as they come, and as they unpack on this node's disk. */
export const IMAGE_MAX_BYTES = 1024 * 1024 * 1024;
export const IMAGE_MAX_UNPACKED = 3 * 1024 * 1024 * 1024;
const IMAGE_MAX_FILES = 500_000;
const IMAGE_MAX_LAYERS = 128;
const IMAGE_MAX_CONFIG = 1024 * 1024;
const IMAGE_MAX_LABELS = 64;
/** The most an image runs that a review shows: how many parts, their length in all, and how many variables it sets. */
const IMAGE_MAX_PARTS = 64;
const IMAGE_MAX_RUNS = 16 * 1024;
const IMAGE_MAX_ENV = 128;
/** How long one layer may take to come. */
const LAYER_MS = 10 * 60_000;

const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The kinds of layer that are read: a tar, plain, gzip or zstd. Never one kept at an address of its own (a foreign one). */
const LAYER_TYPES = ["application/vnd.oci.image.layer.v1.tar", "application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.oci.image.layer.v1.tar+zstd", "application/vnd.docker.image.rootfs.diff.tar", "application/vnd.docker.image.rootfs.diff.tar.gzip"];
const Descriptor = z.looseObject({ digest: z.string().regex(IMAGE_DIGEST), size: z.number().int().min(0), mediaType: z.string().optional() });
const Index = z.looseObject({ manifests: z.array(z.looseObject({ digest: z.string(), platform: z.looseObject({ os: z.string(), architecture: z.string() }).optional() })).max(64), layers: z.never().optional(), config: z.never().optional() });
const Manifest = z.looseObject({ config: Descriptor, layers: z.array(Descriptor.extend({ mediaType: z.string(), urls: z.never().optional() })).min(1).max(IMAGE_MAX_LAYERS), manifests: z.never().optional() });
const Config = z.looseObject({ os: z.string(), architecture: z.string(), config: z.looseObject({ Volumes: z.record(z.string(), z.unknown()).nullish(), Labels: z.record(z.string(), z.unknown()).nullish(), Entrypoint: z.array(z.string()).nullish(), Cmd: z.array(z.string()).nullish(), Env: z.array(z.string()).nullish() }).nullish() });

/** A key as Go's JSON compares it with a field's name: in any case. */
const folded = (key: string): string => key.toUpperCase().toLowerCase();
/** Whether every key of it, at any depth, is one to Go's JSON, which reads a key in any case, and says a known name as it is written. */
function oneReading(value: unknown, known: ReadonlySet<string>, names = false, depth = 0): boolean {
  if (depth > OUTSIDE_JSON_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => oneReading(item, known, false, depth + 1));
  if (!value || typeof value !== "object") return true;
  const seen = new Set<string>();
  for (const [key, item] of Object.entries(value)) {
    const as = folded(key);
    // (`names`: an object of names someone chose, which Go reads as they are: labels, and what else is a map of its.)
    if (!names && (seen.has(as) || (known.has(as) && !KNOWN_KEYS.includes(key)))) return false;
    seen.add(as);
    if (!oneReading(item, known, !names && MAPS.includes(key), depth + 1)) return false;
  }
  return true;
}
const MAPS = ["Labels", "Volumes", "ExposedPorts", "annotations"];
const KNOWN_KEYS = ["manifests", "layers", "config", "digest", "size", "mediaType", "urls", "platform", "os", "architecture", "Volumes", "Labels", "Entrypoint", "Cmd", "Env"];
const KNOWN = new Set(KNOWN_KEYS.map(folded));

/** What an image runs, as its config says it, where a review can show all of it. */
function runsOf(repo: string, config: { Entrypoint?: string[] | null; Cmd?: string[] | null; Env?: string[] | null } | null | undefined): ImageRuns {
  const [entrypoint, cmd, set] = [config?.Entrypoint ?? [], config?.Cmd ?? [], config?.Env ?? []];
  const env = set.map((one) => ({ name: one.slice(0, Math.max(one.indexOf("="), 0)), value: one.slice(one.indexOf("=") + 1) }));
  const shown = entrypoint.length <= IMAGE_MAX_PARTS && cmd.length <= IMAGE_MAX_PARTS && [...entrypoint, ...cmd].join("").length <= IMAGE_MAX_RUNS && env.length <= IMAGE_MAX_ENV && new Set(env.map((one) => one.name)).size === env.length && env.every((one) => /^[\x21-\x3c\x3e-\x7e]{1,128}$/.test(one.name));
  if (!shown) throw new RegistryError(`${repo}'s image runs what can't be shown for your review (its Entrypoint, its Cmd or its Env)`);
  return { entrypoint, cmd, env };
}

/** What an image came to, the manifest of it that is pulled (by its own digest), the labels it sets on what runs from it, and what that is. */
export interface MeasuredImage {
  wire: number;
  unpacked: number;
  manifest: string;
  labels: string[];
  runs: ImageRuns;
}

/**
 * An image measured before this node's Docker is asked to pull it, which unpacks whatever its layers hold. One manifest of
 * it is chosen, the one for this kind of machine, and that one is what is pulled, by its own digest: no index is left for
 * Docker to choose from. Its documents are read only where every reader reads them alike (a key twice, or in another case,
 * is refused: Docker's JSON takes a key in any case). Its config is read for what its image would ask of a node: one that
 * keeps a volume (real disk, outside every cap) or sets one of this node's own labels is refused. Each layer is read as it
 * comes (never decoded whole, never kept), its bytes counted and held to its own digest and size, and what it unpacks to
 * counted as it streams by: what its manifest calls it and what its bytes are must be the same (inflated), and it is walked
 * as a tar (tar-walk.ts), by what it takes on a disk, the folders its files are in with them. Past IMAGE_MAX_BYTES on
 * the wire, IMAGE_MAX_UNPACKED unpacked or IMAGE_MAX_FILES it is refused, where it stands. A layer is read where its
 * registry keeps it: one redirect, to an https name `allow` says is the internet's, with no token.
 */
export async function measureImage(fetcher: typeof fetch, name: string, digest: string, o: { arch: "amd64" | "arm64"; allow: (host: string) => Promise<boolean>; max?: { wire: number; unpacked: number; files?: number }; signal?: AbortSignal }): Promise<MeasuredImage> {
  if (!PACKAGE_RULES.oci.name.test(name) || !IMAGE_DIGEST.test(digest)) throw new RegistryError("an image of a public registry's, by its digest");
  const max = { files: IMAGE_MAX_FILES, ...(o.max ?? { wire: IMAGE_MAX_BYTES, unpacked: IMAGE_MAX_UNPACKED }) };
  const host = name.split("/")[0]!;
  const repo = name.slice(host.length + 1);
  const base = `https://${host === "docker.io" ? "registry-1.docker.io" : host}/v2/${repo}`;
  const held = (what: string, bytes: Uint8Array, to: string) => {
    if (`sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}` !== to) throw new RegistryError(`${host} gave another ${what} than ${to}`);
  };
  /** A document of it as JSON every reader reads alike. */
  const read = <T>(schema: z.ZodType<T>, bytes: Uint8Array, what: string): T => {
    let parsed: z.ZodSafeParseResult<T> | null = null;
    try {
      const value = parseStrictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
      if (oneReading(value, KNOWN)) parsed = schema.safeParse(value);
    } catch {
      // (Said below, with every other way it can't be read.)
    }
    if (!parsed?.success) throw new RegistryError(`${repo}'s ${what} can't be read`);
    return parsed.data;
  };
  let token: string | undefined;
  /** A manifest by its digest, held to it. */
  const manifest = async (at: string): Promise<Uint8Array> => {
    const url = `${base}/manifests/${at}`;
    const first = token ? null : await withToken(fetcher, host, repo, (t) => asked(fetcher, url, { method: "HEAD", headers: { accept: OCI_ACCEPT, ...(t ? { authorization: `Bearer ${t}` } : {}) } }, o.signal), o.signal);
    token ??= first?.token;
    const { status, bytes } = await getJson(fetcher, url, { accept: OCI_ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) }, o.signal);
    if (status !== 200) throw new RegistryError(`${host} answered ${status} for ${repo}'s manifest`);
    held("manifest", bytes, at);
    return bytes;
  };
  /** A blob of it, where its registry keeps it. */
  const blob = async (at: string, what: string): Promise<Response> => {
    let response = await asked(fetcher, `${base}/blobs/${at}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }, o.signal, LAYER_MS);
    if (response.status >= 300 && response.status < 400) {
      const to = httpsUrl(response.headers.get("location"), 8192);
      await response.body?.cancel().catch(() => {});
      if (!to || new URL(to).port || !(await o.allow(new URL(to).hostname))) throw new RegistryError(`${host} sends ${what}'s reader somewhere that isn't read`);
      response = await asked(fetcher, to, {}, o.signal, LAYER_MS);
    }
    if (response.status !== 200 || !response.body) throw new RegistryError(`${host} answered ${response.status} for ${what} of ${repo}`);
    return response;
  };
  let wire = 0;
  let unpacked = 0;
  let files = 0;
  const past = (): RegistryError | null =>
    wire > max.wire ? new RegistryError(`${repo} is over ${Math.round(max.wire / 1024 / 1024)} MB`) : unpacked > max.unpacked ? new RegistryError(`${repo} unpacks to over ${Math.round(max.unpacked / 1024 / 1024)} MB`) : files > max.files ? new RegistryError(`${repo} has over ${max.files} files`) : null;

  // The one manifest: what its digest is of, or the one of this kind of machine in the index its digest is of.
  let one = digest;
  let bytes = await manifest(digest);
  if ("manifests" in (read(z.looseObject({}), bytes, "manifest") as object)) {
    const own = read(Index, bytes, "index").manifests.find((m) => m.platform?.os === "linux" && m.platform.architecture === o.arch);
    if (!own || !IMAGE_DIGEST.test(own.digest)) throw new RegistryError(`${repo} has no image for linux/${o.arch}`);
    one = own.digest;
    bytes = await manifest(one);
  }
  const image = read(Manifest, bytes, "manifest");
  if (image.config.size > IMAGE_MAX_CONFIG) throw new RegistryError(`${repo}'s config is over ${IMAGE_MAX_CONFIG / 1024 / 1024} MB`);
  if (image.layers.reduce((sum, layer) => sum + layer.size, image.config.size) > max.wire) throw new RegistryError(`${repo} is over ${Math.round(max.wire / 1024 / 1024)} MB`);

  // Its config, for what it would have of a node.
  const said = await bounded(await blob(image.config.digest, "the config"), image.config.size, `${repo}'s config`);
  if (said.length !== image.config.size) throw new RegistryError(`${repo}'s config is another size than it says`);
  held("config", said, image.config.digest);
  wire += said.length;
  const config = read(Config, said, "config");
  if (config.os !== "linux" || config.architecture !== o.arch) throw new RegistryError(`${repo}'s image isn't for linux/${o.arch}`);
  if (Object.keys(config.config?.Volumes ?? {}).length) throw new RegistryError(`${repo}'s image keeps a volume of its own (VOLUME), which is disk outside its caps`);
  const labels = Object.keys(config.config?.Labels ?? {});
  if (labels.length > IMAGE_MAX_LABELS || labels.some((label) => !/^[\x21-\x3c\x3e-\x7e]{1,200}$/.test(label))) throw new RegistryError(`${repo}'s image has labels that can't be read`);
  if (labels.some((label) => folded(label).startsWith("dev.invincible"))) throw new RegistryError(`${repo}'s image sets a label that is this node's own`);
  const runs = runsOf(repo, config.config);

  const measured = new Map<string, { unpacked: number; files: number; links: number; plain: boolean }>();
  /** The links of every layer so far: a later one's files aren't placed through them. */
  const links = new Set<bigint>();
  for (const layer of image.layers) {
    if (!LAYER_TYPES.includes(layer.mediaType)) throw new RegistryError(`${repo} has a layer of a kind that isn't read (${plainLine(layer.mediaType).slice(0, 60)})`);
    // (The same one again comes once, and is unpacked again.)
    const again = measured.get(layer.digest);
    if (again) {
      // (With links since, what it places could go through one, and make more than it did: it isn't read a second time.)
      if (again.files > 0 && !again.plain && links.size !== again.links) throw new RegistryError(`${repo} has a layer of it again after links it could go through`);
      unpacked += again.unpacked;
      files += again.files;
      const why = past();
      if (why) throw why;
      continue;
    }
    const response = await blob(layer.digest, "a layer");
    const hash = new Bun.CryptoHasher("sha256");
    const walk = new TarWalk((n) => void (files += n), links);
    const before = { unpacked, files, wire };
    let tar = 0;
    const count = new Writable({
      highWaterMark: 256 * 1024,
      write: (chunk: Buffer, _enc, done) => {
        tar += chunk.length;
        const why = walk.take(chunk);
        unpacked = before.unpacked + Math.max(tar, walk.disk);
        done(past() ?? (why ? new Error(why) : null));
      },
      final: (done) => done(walk.ended ? null : new Error("its tar is cut short")),
    });
    const met = new Transform({ transform: (chunk: Uint8Array, _enc, done) => ((wire += chunk.length), hash.update(chunk), done(past(), chunk)) });
    const body = Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    try {
      await pipeline(body, met, (source) => inflated(source as AsyncIterable<Buffer>, layer.mediaType), count);
    } catch (error) {
      throw error instanceof RegistryError ? error : new RegistryError(`a layer of ${repo} can't be read: ${plainLine(String((error as Error).message)).slice(0, 120)}`);
    }
    if (`sha256:${hash.digest("hex")}` !== layer.digest) throw new RegistryError(`${host} gave another layer than ${layer.digest}`);
    if (wire - before.wire !== layer.size) throw new RegistryError(`a layer of ${repo} is another size than it says`);
    for (const link of walk.links) links.add(link);
    measured.set(layer.digest, { unpacked: unpacked - before.unpacked, files: files - before.files, links: links.size, plain: walk.plain });
  }
  return { wire, unpacked, manifest: one, labels, runs };
}

/** An answer's bytes, at most `most` of them. */
async function bounded(response: Response, most: number, what: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body!.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    size += value.length;
    if (size > most) {
      await reader.cancel().catch(() => {});
      throw new RegistryError(`${what} was over ${most >= 1024 * 1024 ? `${Math.round(most / 1024 / 1024)} MB` : `${most} bytes`}`);
    }
    chunks.push(value);
  }
}

/** A package's newest version as its own registry says (npm's latest tag, PyPI's); an image's has none to say. */
export async function latestVersion(fetcher: typeof fetch, registry: PackageRegistry, name: string, signal?: AbortSignal): Promise<string | null> {
  if (registry === "npm") {
    const { status, body } = await getJson(fetcher, `https://registry.npmjs.org/${name.replace("/", "%2f")}`, { accept: "application/vnd.npm.install-v1+json" }, signal);
    const latest = status === 200 ? (body as { "dist-tags"?: { latest?: unknown } })["dist-tags"]?.latest : null;
    return typeof latest === "string" && PACKAGE_RULES.npm.version.test(latest) ? latest : null;
  }
  if (registry === "pypi") {
    const { status, body } = await getJson(fetcher, `https://pypi.org/pypi/${pypiName(name)}/json`, {}, signal);
    const latest = status === 200 ? (body as { info?: { version?: unknown } }).info?.version : null;
    return typeof latest === "string" && PACKAGE_RULES.pypi.version.test(latest) ? latest : null;
  }
  return null;
}
