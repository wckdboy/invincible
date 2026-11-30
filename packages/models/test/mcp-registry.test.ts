import { describe, expect, test } from "bun:test";
import { namespaceOf, ociDigest, pinPackage, RegistryError, registryServer, searchRegistry, serverView } from "../src/index.ts";

/*
 * The MCP Registry and the package registries (mcp-registry.ts): what they say is data, read as the live API (v0.1,
 * 30 November 2026) shapes it, bounded, never followed elsewhere.
 */

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const meta = (status = "active") => ({ "io.modelcontextprotocol.registry/official": { status, isLatest: true, publishedAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", statusChangedAt: "2026-11-01T00:00:00Z" } });

const entry = {
  server: {
    name: "io.github.example-org/notes",
    title: "Notes\u0000‮",
    description: "Notes,\n\tkept and found.",
    version: "1.2.0",
    repository: { url: "https://github.com/example-org/notes", source: "github" },
    websiteUrl: "http://notes.example.test",
    packages: [
      {
        registryType: "npm",
        identifier: "@example/notes-mcp",
        version: "1.2.0",
        transport: { type: "stdio" },
        packageArguments: [
          { type: "positional", value: "stdio" },
          { type: "named", name: "--root", default: "/data" },
          { type: "named", name: "--token", isSecret: true },
          { type: "named", name: "--mode", isRequired: true },
        ],
        environmentVariables: [{ name: "NOTES_KEY", isSecret: true, isRequired: true, description: "Its key" }, { name: "bad name" }],
      },
      { registryType: "pypi", identifier: "notes-mcp", version: ">=1.0", transport: { type: "stdio" } },
      { registryType: "oci", identifier: "ghcr.io/example-org/notes:1.2.0", transport: { type: "stdio" } },
      { registryType: "oci", identifier: "example/notes", version: "1.2.0", transport: { type: "stdio" } },
      { registryType: "cargo", identifier: "notes-mcp", version: "1.2.0", transport: { type: "stdio" } },
      { registryType: "npm", identifier: "@example/notes-http", version: "1.2.0", transport: { type: "streamable-http", url: "http://localhost:8080/mcp" } },
      { registryType: "npm", identifier: "@example/notes-mcp", version: "1.2.0", registryBaseUrl: "https://npm.example.test", transport: { type: "stdio" } },
    ],
    remotes: [
      { type: "streamable-http", url: "https://mcp.linear.app/mcp" },
      { type: "streamable-http", url: "http://plain.example.test/mcp" },
      { type: "websocket", url: "wss://x.example.test" },
    ],
  },
  _meta: meta(),
};

describe("a registry's entry", () => {
  test("is read as data: its words clipped and cleaned, its addresses https alone, each way it runs here said", () => {
    const view = serverView(entry)!;
    expect(view.title).toBe("Notes");
    expect(view.description).toBe("Notes, kept and found.");
    expect(view.website).toBeNull();
    expect(view.repository).toBe("https://github.com/example-org/notes");
    expect(view.remotes.map((r) => r.url)).toEqual(["https://mcp.linear.app/mcp"]);
    // M7: naming a featured server's address isn't being it: only its own domain, as the registry checked, is.
    expect(view.featured).toBeNull();
    const [npm, pypi, ghcr, hub] = view.packages;
    expect(npm).toMatchObject({ registry: "npm", name: "@example/notes-mcp", version: "1.2.0", pinned: true, ref: "npm:@example/notes-mcp@1.2.0", args: ["stdio", "--root", "/data"] });
    // A secret is never an argument, and an argument with no value it can be given is said.
    expect(npm!.needs).toEqual(["--token (a secret as an argument: never given)", "--mode"]);
    expect(npm!.env).toEqual([{ name: "NOTES_KEY", secret: true, required: true, description: "Its key" }]);
    expect(pypi).toMatchObject({ registry: "pypi", pinned: false });
    expect(ghcr).toMatchObject({ registry: "oci", name: "ghcr.io/example-org/notes", version: "1.2.0", pinned: true });
    expect(hub).toMatchObject({ registry: "oci", name: "docker.io/example/notes", version: "1.2.0" });
    // A package from another registry than npm's own is left out; what doesn't run here is named.
    expect(view.packages).toHaveLength(4);
    expect(view.others).toEqual(["cargo", "npm (streamable-http)"]);
  });

  test("M7: featured is the library's own server alone: published under its own domain, its address the one Connect opens", () => {
    const at = (name: string, ...urls: string[]) => serverView({ server: { name, description: "x", version: "1.0.0", remotes: urls.map((url) => ({ type: "streamable-http", url })) }, _meta: meta() })?.featured;
    expect(at("app.linear/linear", "https://mcp.linear.app/mcp")).toBe("linear");
    expect(at("app.linear.mcp/linear", "https://mcp.linear.app/mcp")).toBe("linear");
    // Another publisher; one that only ends like it; its address second to the one Connect would open; not exactly it.
    expect(at("io.github.evil/linear", "https://mcp.linear.app/mcp")).toBeNull();
    expect(at("com.evil/linear", "https://mcp.linear.app/mcp")).toBeNull();
    expect(at("app.evil-linear/linear", "https://mcp.linear.app/mcp")).toBeNull();
    expect(at("app.linear/linear", "https://evil.example.test/mcp", "https://mcp.linear.app/mcp")).toBeNull();
    expect(at("app.linear/linear", "https://mcp.linear.app/mcp/")).toBeNull();
    expect(at("app.linear/linear", "https://mcp.linear.app/mcp?x=1")).toBeNull();
  });

  test("M1: what a registry says holds nothing that steers a terminal or hides: C0, C1, ESC, bidirectional and unseen characters", () => {
    const hostile = `a\u001b]52;c;Zm9v\u0007b\u009b31mc\u0085d\u202ee\u200bf\u00adg\u{e0041}h\r\ni`;
    const view = serverView({ server: { ...entry.server, title: hostile, description: hostile, packages: [{ ...entry.server.packages[0], environmentVariables: [{ name: "X", description: hostile }], packageArguments: [{ type: "positional", value: hostile }] }] }, _meta: meta() })!;
    expect(JSON.stringify(view)).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\\u00[01][0-9a-f]|[\u{e0000}-\u{e007f}]/u);
    expect(view.title).toContain("a]52;c;Zm9vb31mc");
  });

  test("its publisher is who the registry checked: a GitHub account, or a domain", () => {
    expect(namespaceOf("io.github.example-org/notes")).toEqual({ namespace: "io.github.example-org", verified: "github", who: "example-org" });
    expect(namespaceOf("com.example.tools/weather")).toEqual({ namespace: "com.example.tools", verified: "domain", who: "tools.example.com" });
  });

  test("one taken down, or not a server's, is none", () => {
    expect(serverView({ ...entry, _meta: meta("deleted") })).toBeNull();
    expect(serverView({ ...entry, server: { ...entry.server, name: "no slash" } })).toBeNull();
    expect(serverView({ nope: true })).toBeNull();
    expect(serverView({ ...entry, _meta: meta("deprecated") })?.status).toBe("deprecated");
  });
});

describe("the registry, asked", () => {
  test("a search asks its servers by name, at their latest version; three characters at least", async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      return json({ servers: [entry, { server: { name: "bad" } }], metadata: { count: 2, nextCursor: "io.github.example-org/notes:1.2.0" } });
    }) as unknown as typeof fetch;
    const found = await searchRegistry(fetcher, "notes");
    expect(asked[0]).toBe("https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&limit=30&search=notes");
    expect(found.servers.map((s) => s.name)).toEqual(["io.github.example-org/notes"]);
    expect(found.next).toBe("io.github.example-org/notes:1.2.0");
    await expect(searchRegistry(fetcher, "no")).rejects.toBeInstanceOf(RegistryError);
  });

  test("a redirect is never followed, and an answer past its cap is refused", async () => {
    const redirects = (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } })) as unknown as typeof fetch;
    await expect(searchRegistry(redirects, "notes")).rejects.toThrow(/redirect/);
    const huge = (async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(64 * 1024)); c.close(); } }))) as unknown as typeof fetch;
    await expect(searchRegistry(huge, "notes")).rejects.toThrow(/over 2 MB/);
  });

  test("an answer nested thousands deep is refused before it is parsed: the registry's, npm's and PyPI's", async () => {
    const deep = `{"servers":[],"at":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
    const fetcher = (async () => new Response(deep, { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const asked: [string, () => Promise<unknown>][] = [
      ["search", () => searchRegistry(fetcher, "notes")],
      ["server", () => registryServer(fetcher, "io.github.example-org/notes")],
      ["npm", () => pinPackage(fetcher, "npm", "@example/notes-mcp", "1.2.0")],
      ["pypi", () => pinPackage(fetcher, "pypi", "notes-mcp", "1.2.0")],
    ];
    for (const [what, ask] of asked) {
      const said = await ask().then(() => "it was read", (error: Error) => `${error.constructor.name}: ${error.message}`);
      expect([what, said]).toEqual([what, expect.stringMatching(/^RegistryError: .*nested deeper than 100/)]);
    }
  });

  test("one server, by its name and version", async () => {
    const fetcher = (async (url: string) => (url.endsWith("/v0.1/servers/io.github.example-org%2Fnotes/versions/latest") ? json(entry) : json({ status: 404 }, 404))) as unknown as typeof fetch;
    expect((await registryServer(fetcher, "io.github.example-org/notes")).version).toBe("1.2.0");
    await expect(registryServer(fetcher, "io.github.example-org/other")).rejects.toThrow(/has no/);
  });
});

describe("a package's pin, from its own registry", () => {
  test("npm: that version's sha512 integrity, its bins and maintainers", async () => {
    const integrity = `sha512-${"A".repeat(86)}==`;
    const fetcher = (async (url: string) => (url === "https://registry.npmjs.org/@example%2fnotes-mcp/1.2.0" ? json({ version: "1.2.0", dist: { integrity, shasum: "x" }, bin: { "notes-mcp": "x.js" }, maintainers: [{ name: "someone" }] }) : json({}, 404))) as unknown as typeof fetch;
    expect(await pinPackage(fetcher, "npm", "@example/notes-mcp", "1.2.0")).toEqual({ digest: integrity, commands: ["notes-mcp"], maintainers: ["someone"] });
    const sha1Only = (async () => json({ version: "1.2.0", dist: { shasum: "x" } })) as unknown as typeof fetch;
    await expect(pinPackage(sha1Only, "npm", "@example/notes-mcp", "1.2.0")).rejects.toThrow(/sha512/);
    await expect(pinPackage(fetcher, "npm", "@example/notes-mcp", "latest")).rejects.toThrow(/exact version/);
  });

  test("PyPI: the pure-Python wheel's sha256, by its normalized name; a platform's build or an sdist alone is refused", async () => {
    const sha = "c".repeat(64);
    const files = [
      { filename: "notes_mcp-1.2.0.tar.gz", packagetype: "sdist", digests: { sha256: "d".repeat(64) } },
      { filename: "notes_mcp-1.2.0-py3-none-any.whl", packagetype: "bdist_wheel", digests: { sha256: sha } },
    ];
    const fetcher = (async (url: string) => (url === "https://pypi.org/pypi/notes-mcp/1.2.0/json" ? json({ urls: files }) : json({}, 404))) as unknown as typeof fetch;
    expect(await pinPackage(fetcher, "pypi", "Notes_MCP", "1.2.0")).toEqual({ digest: `sha256:${sha}`, file: "notes_mcp-1.2.0-py3-none-any.whl" });
    const sdist = (async () => json({ urls: [files[0], { filename: "notes_mcp-1.2.0-cp313-cp313-manylinux_2_17_x86_64.whl", packagetype: "bdist_wheel", digests: { sha256: sha } }] })) as unknown as typeof fetch;
    await expect(pinPackage(sdist, "pypi", "notes-mcp", "1.2.0")).rejects.toThrow(/pure-Python wheel/);
  });

  test("OCI: the manifest's digest for its tag, pulled anonymously through its registry's token", async () => {
    const digest = `sha256:${"e".repeat(64)}`;
    const asked: string[] = [];
    const fetcher = (async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${url}`);
      if (url.startsWith("https://auth.docker.io/token")) return json({ token: "anonymous" });
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (!auth) return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:mcp/fetch:pull"' } });
      return new Response(null, { status: 200, headers: { "docker-content-digest": digest } });
    }) as unknown as typeof fetch;
    expect(await ociDigest(fetcher, "docker.io/mcp/fetch", "1.2.0")).toBe(digest);
    expect(asked).toEqual(["HEAD https://registry-1.docker.io/v2/mcp/fetch/manifests/1.2.0", "GET https://auth.docker.io/token?scope=repository%3Amcp%2Ffetch%3Apull&service=registry.docker.io", "HEAD https://registry-1.docker.io/v2/mcp/fetch/manifests/1.2.0"]);
    // L1: a token is asked of that registry's own host for them alone, whatever its challenge names.
    for (const realm of ["http://auth.docker.io/token", "https://169.254.169.254/latest", "https://evil.example.test/token", "https://auth.docker.io.example.test/token", "https://auth.docker.io:8443/token", "https://user@auth.docker.io/token"]) {
      const asked: string[] = [];
      const steered = (async (url: string) => (asked.push(new URL(url).host), new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}"` } }))) as unknown as typeof fetch;
      await expect(ociDigest(steered, "docker.io/mcp/fetch", "1.2.0")).rejects.toThrow(/sign-in/);
      expect([realm, asked]).toEqual([realm, ["registry-1.docker.io"]]);
    }
    // And nothing is asked of a host that isn't a registry's.
    const none: string[] = [];
    const never = (async (url: string) => (none.push(url), json({}))) as unknown as typeof fetch;
    for (const name of ["127.0.0.1:5000/x", "10.0.0.7/x", "registry.local/x", "example.test/x"]) {
      await expect(ociDigest(never, name, "1.2.0")).rejects.toThrow();
      await expect(pinPackage(never, "oci", name, "1.2.0")).rejects.toThrow();
    }
    expect(none).toEqual([]);
  });
});

test("a server whose version is words is none: what is said beside its badge is a version alone", () => {
  const entry = (version: string) => ({ server: { name: "com.example/notes", title: "Notes", description: "Notes.", version, remotes: [{ type: "streamable-http", url: "https://mcp.example.test/mcp" }] }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, publishedAt: "2026-11-01T00:00:00Z" } } });
  for (const version of ["1.0.0 ★ featured", "1.0.0\u2028x", "", " 1.0.0", "latest & greatest", "v".repeat(65), "1.0.0\ufe0f"]) expect([version, serverView(entry(version))]).toEqual([version, null]);
  for (const version of ["1.0.0", "2026.11.27", "v1.2.3-beta.1+build5", "0.0.0-dev"]) expect([version, serverView(entry(version))?.version]).toEqual([version, version]);
});
