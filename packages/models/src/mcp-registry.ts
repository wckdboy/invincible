import { z } from "zod";
import { MCP_LIBRARY, OUTSIDE_JSON_DEPTH, nestsWithin, ociAuth, PACKAGE_RULES, plainLine, type PackageRegistry, type RegistryServerView } from "@invincible/core";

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
const httpsUrl = (value: unknown): string | null => {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" && !url.username && !url.password ? url.toString().slice(0, 300) : null;
  } catch {
    return null;
  }
};

/** One answer of a registry's, as JSON, bounded, never redirected. */
async function getJson(fetcher: typeof fetch, url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<{ status: number; body: unknown; headers: Headers }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetcher(url, { headers: { accept: "application/json", "user-agent": "invincible/0.1 (+https://invincible.sh)", ...headers }, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status >= 300 && response.status < 400) throw new RegistryError(`${new URL(url).host} redirected (${response.status}); redirects are never followed`);
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_ANSWER) {
        await reader.cancel().catch(() => {});
        throw new RegistryError(`${new URL(url).host}'s answer was over ${MAX_ANSWER / 1024 / 1024} MB`);
      }
      chunks.push(value);
    }
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  if (!nestsWithin(text, OUTSIDE_JSON_DEPTH)) throw new RegistryError(`${new URL(url).host} answered JSON nested deeper than ${OUTSIDE_JSON_DEPTH} levels`);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, headers: response.headers };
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
  const accept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
  const head = async (token?: string) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    return fetcher(url, { method: "HEAD", headers: { accept, ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
  let response = await head();
  if (response.status === 401) {
    const challenge = response.headers.get("www-authenticate") ?? "";
    const realm = challenge.match(/realm="([^"]{1,300})"/)?.[1];
    const service = challenge.match(/service="([^"]{1,200})"/)?.[1];
    const at = realm ? httpsUrl(realm) : null;
    const asks = at ? new URL(at) : null;
    if (!asks || asks.host !== ociAuth(host)) throw new RegistryError(`${host} asks for a sign-in an image isn't pulled with`);
    const query = new URLSearchParams({ scope: `repository:${repo}:pull`, ...(service ? { service } : {}) });
    const { status, body } = await getJson(fetcher, `https://${asks.host}${asks.pathname}?${query}`, {}, signal);
    const token = (body as { token?: unknown; access_token?: unknown })?.token ?? (body as { access_token?: unknown })?.access_token;
    if (status !== 200 || typeof token !== "string") throw new RegistryError(`${host} gave no token to pull ${repo}`);
    response = await head(token);
  }
  if (response.status === 404) throw new RegistryError(`${host} has no ${repo}:${tag}`);
  if (response.status !== 200) throw new RegistryError(`${host} answered ${response.status} for ${repo}:${tag}`);
  const digest = response.headers.get("docker-content-digest") ?? "";
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new RegistryError(`${host} said no digest for ${repo}:${tag}`);
  return digest;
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
