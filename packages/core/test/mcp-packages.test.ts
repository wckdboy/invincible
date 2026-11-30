import { describe, expect, test } from "bun:test";
import { canonical, ConnectorManifest, ConnectorPackage, packageOrigin, parsePackageRef, type PackageReviewView, reviewDigest, runsDigest, sha256B64u, toolDigest, toolPin } from "../src/index.ts";

/*
 * A connector that is an MCP server shipped as a package (mcp-packages.ts): pinned by an exact version and its digest,
 * never a floating tag; its env named from the vault, never inline; what it may reach said as origins.
 */

const npm = {
  registry: "npm" as const,
  name: "@modelcontextprotocol/server-everything",
  version: "2.4.0",
  digest: `sha512-${"A".repeat(86)}==`,
  lock: { digest: "x".repeat(43), packages: 91 },
  args: ["stdio"],
  env: {},
  reach: [],
  install: "install-0000000000000",
  reviewed: { at: 1_764_000_000_000, by: "n_owner" },
};

const manifestOf = (id: string, pkg: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  id,
  label: "Everything",
  origin: packageOrigin(id, pkg as ConnectorPackage),
  mcp: { path: "/" },
  package: pkg,
  tools: {},
  ...more,
});

describe("a package's pin", () => {
  test("what an image runs is one digest of all of it, each part as the part it is", () => {
    const runs = { entrypoint: ["a", "b"], cmd: ["c"], env: [{ name: "X", value: "1" }] };
    const others = [{ ...runs, entrypoint: ["a"], cmd: ["b", "c"] }, { ...runs, entrypoint: ["b", "a"] }, { ...runs, cmd: [] }, { ...runs, env: [] }, { ...runs, env: [{ name: "X", value: "2" }] }, { ...runs, env: [{ name: "Y", value: "1" }] }, { ...runs, env: [...runs.env, { name: "Y", value: "" }] }];
    expect(new Set([runs, ...others].map(runsDigest)).size).toBe(others.length + 1);
    expect(runsDigest(JSON.parse(JSON.stringify(runs)))).toBe(runsDigest(runs));
  });

  test("an exact version and its digest pass, for each registry", () => {
    expect(ConnectorPackage.safeParse(npm).success).toBe(true);
    const pypi = { ...npm, registry: "pypi", name: "mcp-server-fetch", version: "2026.11.27", digest: `sha256:${"a".repeat(64)}`, file: "mcp_server_fetch-2026.11.27-py3-none-any.whl" };
    expect(ConnectorPackage.safeParse(pypi).success).toBe(true);
    const oci = { registry: "oci", name: "docker.io/mcp/fetch", version: "1.2.0", digest: `sha256:${"b".repeat(64)}`, args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: npm.reviewed };
    expect(ConnectorPackage.safeParse(oci).success).toBe(true);
    // (What an image runs where it was reviewed: an image's alone, and a digest.)
    expect([ConnectorPackage.safeParse({ ...oci, runs: "r".repeat(43) }).success, ConnectorPackage.safeParse({ ...oci, runs: "r" }).success, ConnectorPackage.safeParse({ ...npm, runs: "r".repeat(43) }).success]).toEqual([true, false, false]);
  });

  test("a floating tag or a range is refused: latest, ^1.2.3, ~1.2, 1.x, *, >=1, next, an OCI image's latest", () => {
    for (const version of ["latest", "next", "^2.4.0", "~2.4.0", "2.x", "2.4", "*", ">=2.4.0", "2.4.0 || 3", "v2.4.0", ""]) {
      expect([version, ConnectorPackage.safeParse({ ...npm, version }).success]).toEqual([version, false]);
    }
    for (const version of ["latest", "*", "~=1.0", ">=1.0", "1.0.*", "1.0,<2"]) {
      const pypi = { ...npm, registry: "pypi", name: "mcp-server-fetch", version, digest: `sha256:${"a".repeat(64)}`, file: "mcp_server_fetch-1.0-py3-none-any.whl" };
      expect([version, ConnectorPackage.safeParse(pypi).success]).toEqual([version, false]);
    }
    for (const version of ["latest", "main", "stable", "edge", "nightly"]) {
      const oci = { registry: "oci", name: "docker.io/mcp/fetch", version, digest: `sha256:${"b".repeat(64)}`, args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: npm.reviewed };
      expect([version, ConnectorPackage.safeParse(oci).success]).toEqual([version, false]);
    }
  });

  test("the digest is the registry's own kind: npm's sha512 integrity, a wheel's or an image's sha256; never a sha1 or none", () => {
    expect(ConnectorPackage.safeParse({ ...npm, digest: `sha1-${"A".repeat(27)}=` }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, digest: `sha256:${"a".repeat(64)}` }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, digest: undefined }).success).toBe(false);
    // A wheel names its file, and only a wheel: an sdist runs its own code as it installs.
    const pypi = { ...npm, registry: "pypi", name: "mcp-server-fetch", version: "1.0", digest: `sha256:${"a".repeat(64)}` };
    expect(ConnectorPackage.safeParse(pypi).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...pypi, file: "mcp-server-fetch-1.0.tar.gz" }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...pypi, file: "../mcp_server_fetch-1.0-py3-none-any.whl" }).success).toBe(false);
    // An image's name says its registry, and its lock is its digest: no dependencies are resolved for it.
    const oci = { registry: "oci", name: "mcp/fetch", version: "1.2.0", digest: `sha256:${"b".repeat(64)}`, args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: npm.reviewed };
    expect(ConnectorPackage.safeParse(oci).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...oci, name: "localhost:5000/mcp/fetch" }).success).toBe(false);
    // An npm or PyPI package's dependencies are pinned by its lock, which its review sets.
    expect(ConnectorPackage.safeParse({ ...npm, lock: undefined }).success).toBe(false);
  });

  test("a name that would read as an option to its package manager is refused", () => {
    for (const name of ["-g", "--no-ignore-scripts", "~x", "@-scope/x", "@scope/-x"]) expect([name, ConnectorPackage.safeParse({ ...npm, name }).success]).toEqual([name, false]);
    expect(() => parsePackageRef("npm:--no-ignore-scripts@1.0.0")).toThrow(/name for a package/);
  });

  test("its env is named from the vault, never a value inline, and never what steers its runtime or its way out", () => {
    expect(ConnectorPackage.safeParse({ ...npm, env: { GITHUB_TOKEN: { secret: "github-mcp.GITHUB_TOKEN" } } }).success).toBe(true);
    expect(ConnectorPackage.safeParse({ ...npm, env: { GITHUB_TOKEN: "ghp_inline" } }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, env: { GITHUB_TOKEN: { value: "x" } } }).success).toBe(false);
    for (const name of ["PATH", "HOME", "LD_PRELOAD", "NODE_OPTIONS", "PYTHONPATH", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "INVINCIBLE_TOKEN", "DOCKER_HOST", "NPM_CONFIG_REGISTRY", "PIP_INDEX_URL"]) {
      expect([name, ConnectorPackage.safeParse({ ...npm, env: { [name]: { secret: "x" } } }).success]).toEqual([name, false]);
    }
  });

  test("its arguments carry no key, and nothing that isn't one line of text", () => {
    expect(ConnectorPackage.safeParse({ ...npm, args: ["--token", `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`] }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, args: ["a\nb"] }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, args: Array.from({ length: 33 }, () => "x") }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, command: "../bin/sh" }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, command: "mcp-server-everything" }).success).toBe(true);
  });

  test("what it may reach is https origins on public names: no path, no private host, no address", () => {
    expect(ConnectorPackage.safeParse({ ...npm, reach: ["https://api.example.test", "https://example.test:8443"] }).success).toBe(true);
    for (const origin of ["http://api.example.test", "https://api.example.test/v1", "https://localhost", "https://printer.local", "https://192.0.2.10", "https://[2001:db8::1]", "https://nas.lan", "https://box.internal", `https://node.tail1234.${"ts"}.net`, "https://x.package.invalid", "https://user:pw@api.example.test"]) {
      expect([origin, ConnectorPackage.safeParse({ ...npm, reach: [origin] }).success]).toEqual([origin, false]);
    }
  });

  test("M2: the ports it may reach are https's own, or ones no system service takes (above 1023)", () => {
    for (const [origin, ok] of [["https://api.example.test", true], ["https://api.example.test:8443", true], ["https://api.example.test:1024", true], ["https://api.example.test:22", false], ["https://api.example.test:25", false], ["https://api.example.test:1023", false], ["https://api.example.test:0", false], ["https://api.example.test:70000", false]] as const) {
      expect([origin, ConnectorPackage.safeParse({ ...npm, reach: [origin] }).success]).toEqual([origin, ok]);
    }
  });

  test("L1: an image is a known public registry's, by its name: never an address, a port, or a host of yours", () => {
    const oci = { registry: "oci", version: "1.2.0", digest: `sha256:${"b".repeat(64)}`, args: [], env: {}, reach: [], install: "install-0000000000000", reviewed: npm.reviewed };
    for (const name of ["docker.io/mcp/fetch", "ghcr.io/example/notes", "quay.io/example/notes", "registry.gitlab.com/example/notes", "public.ecr.aws/example/notes", "mcr.microsoft.com/example/notes", "europe-docker.pkg.dev/example/notes/server"]) {
      expect([name, ConnectorPackage.safeParse({ ...oci, name }).success]).toEqual([name, true]);
    }
    for (const name of ["127.0.0.1/mcp/fetch", "127.0.0.1:5000/mcp/fetch", "10.0.0.7:5000/x", "127.1/x", "0x7f.1/x", "registry.local:5000/x", "nas.lan/x", "ghcr.io:8443/x", "docker.io.example.test/x", "evil-ghcr.io/x", "x.y.pkg.dev.example.test/x", "example.test/x"]) {
      expect([name, ConnectorPackage.safeParse({ ...oci, name }).success]).toEqual([name, false]);
      expect(() => parsePackageRef(`oci:${name}:1.2.0`)).toThrow();
    }
  });

  test("its caps stay within the node's: a part of a core to two, 128 MB to 2 GB, idle for a minute to two hours", () => {
    expect(ConnectorPackage.safeParse({ ...npm, limits: { cpus: 0.5, memoryMb: 256, idleMinutes: 5 } }).success).toBe(true);
    expect(ConnectorPackage.safeParse({ ...npm, limits: { cpus: 8 } }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, limits: { memoryMb: 64_000 } }).success).toBe(false);
    expect(ConnectorPackage.safeParse({ ...npm, limits: { idleMinutes: 0 } }).success).toBe(false);
  });
});

describe("a package's connector", () => {
  test("is an MCP server at its own origin, which names the package (its secrets are pinned there), with no key of its own", () => {
    const parsed = ConnectorManifest.safeParse(manifestOf("everything", npm));
    expect(parsed.success).toBe(true);
    expect(packageOrigin("everything", npm as ConnectorPackage)).toMatch(/^https:\/\/everything\.npm-[0-9a-f]{32}\.package\.invalid$/);
    // Another package under the same id is another origin: a key entered for the one never reaches the other.
    expect(packageOrigin("everything", { ...npm, name: "everything-else" } as ConnectorPackage)).not.toBe(packageOrigin("everything", npm as ConnectorPackage));
    // A new version of the same package keeps its origin, so its keys stay its.
    expect(packageOrigin("everything", { ...npm, version: "2.5.0" } as ConnectorPackage)).toBe(packageOrigin("everything", npm as ConnectorPackage));
  });

  test("its origin is its package's alone, and no other connector may take a package's name", () => {
    expect(ConnectorManifest.safeParse({ ...manifestOf("everything", npm), origin: "https://everything.package.invalid" }).success).toBe(false);
    expect(ConnectorManifest.safeParse({ ...manifestOf("everything", npm), id: "other" }).success).toBe(false);
    expect(ConnectorManifest.safeParse({ id: "sneaky", label: "x", origin: packageOrigin("everything", npm as ConnectorPackage), mcp: { path: "/" }, tools: {} }).success).toBe(false);
    expect(ConnectorManifest.safeParse({ ...manifestOf("everything", npm), mcp: undefined }).success).toBe(false);
    expect(ConnectorManifest.safeParse(manifestOf("everything", npm, { auth: { secret: "everything", scheme: "bearer" } })).success).toBe(false);
    expect(ConnectorManifest.safeParse(manifestOf("everything", npm, { headers: { "x-thing": "1" } })).success).toBe(false);
  });
});

describe("a package as you name it", () => {
  test("npm, PyPI and OCI, each with its exact version", () => {
    expect(parsePackageRef("npm:@modelcontextprotocol/server-everything@2.4.0")).toEqual({ registry: "npm", name: "@modelcontextprotocol/server-everything", version: "2.4.0" });
    expect(parsePackageRef("pypi:mcp-server-fetch==2026.11.27")).toEqual({ registry: "pypi", name: "mcp-server-fetch", version: "2026.11.27" });
    expect(parsePackageRef("oci:docker.io/mcp/fetch:1.2.0")).toEqual({ registry: "oci", name: "docker.io/mcp/fetch", version: "1.2.0" });
    expect(parsePackageRef(`oci:docker.io/mcp/fetch:1.2.0@sha256:${"b".repeat(64)}`)).toEqual({ registry: "oci", name: "docker.io/mcp/fetch", version: "1.2.0", digest: `sha256:${"b".repeat(64)}` });
  });

  test("without a version, or with a floating one, it says why", () => {
    expect(() => parsePackageRef("npm:@modelcontextprotocol/server-everything")).toThrow(/exact version/);
    expect(() => parsePackageRef("npm:@modelcontextprotocol/server-everything@latest")).toThrow(/exact version/);
    expect(() => parsePackageRef("pypi:mcp-server-fetch>=1.0")).toThrow(/exact version/);
    expect(() => parsePackageRef("oci:docker.io/mcp/fetch:latest")).toThrow(/exact version/);
    expect(() => parsePackageRef("cargo:thing@1.0.0")).toThrow(/npm, pypi or oci/);
  });
});

describe("a review", () => {
  const { reviewed: _, install: __, ...shown } = npm;
  const view: PackageReviewView = {
    id: "everything",
    review: "x",
    kind: "new",
    label: "Everything",
    description: null,
    package: shown,
    publisher: { registry: "npm", maintainers: ["someone"], namespace: null },
    origin: packageOrigin("everything", npm),
    tools: [{ name: "echo", remote: "echo", description: "Echo.", class: "outward", claims: "read", hints: { readOnly: true }, params: ["text"], change: null, definition: "{}", pin: "s1" }],
    leftOut: [],
    changes: null,
    offers: [],
    server: "everything 2",
    runs: null,
    problem: null,
    preparedAt: 1,
    node: "box",
  };
  test("is known by all it shows: anything in it another thing is another review", () => {
    const digest = reviewDigest(view);
    // (When it was prepared, and where, is said beside it.)
    expect(reviewDigest({ ...view, review: "y", preparedAt: 2, node: "another" } as PackageReviewView)).toBe(digest);
    const tool = view.tools[0]!;
    const others: Partial<PackageReviewView>[] = [
      { package: { ...shown, digest: `sha512-${"B".repeat(86)}==` } },
      { package: { ...shown, reach: ["https://api.example.test"] } },
      { package: { ...shown, args: ["stdio", "more"] } },
      { label: "Other" },
      { runs: { entrypoint: ["/x"], cmd: [], env: [] } },
      { description: "Words." },
      { publisher: { ...view.publisher, maintainers: [] } },
      { server: "everything 3" },
      { problem: "one" },
      { offers: ["arguments: --all"] },
      { leftOut: [{ name: "x", why: "y" }] },
      { tools: [] },
      ...([{ class: "read" }, { claims: "modify" }, { pin: "s2" }, { definition: "{} " }, { description: "Echo?" }, { hints: null }, { params: [] }, { change: "added" }] as Partial<typeof tool>[]).map((change) => ({ tools: [{ ...tool, ...change }] })),
    ];
    for (const other of others) expect([other, reviewDigest({ ...view, ...other }) === digest]).toEqual([other, false]);
  });
});

describe("what a tool of a package's is held to", () => {
  const manifest = (over: Partial<ConnectorPackage> = {}) => ConnectorManifest.parse({ id: "everything", label: "Everything", origin: packageOrigin("everything", npm), mcp: { path: "/" }, package: { ...npm, ...over }, tools: { echo: { remote: "echo", description: "Echo.", class: "outward", schema: "s".repeat(43) } } });

  test("an order over it is for its code, how it is started and where it may reach: any of them changed is another", () => {
    const digest = toolDigest(manifest(), "echo");
    const changes: Partial<ConnectorPackage>[] = [{ version: "9.9.9" }, { digest: `sha512-${"B".repeat(86)}==` }, { lock: { digest: "Z".repeat(43), packages: 1 } }, { args: ["other"] }, { env: { OTHER: { secret: "everything.OTHER" } } }, { reach: ["https://api.example.com"] }];
    for (const change of changes) expect([change, toolDigest(manifest(change), "echo") === digest]).toEqual([change, false]);
    // (Reviewed again as it was, or given other caps, it is what you signed for.)
    expect(toolDigest(manifest({ reviewed: { at: 99, by: "another" }, limits: { cpus: 2 } }), "echo")).toBe(digest);
  });

  test("its pin is of all its server says of it: its schemas, its title, its hints", () => {
    const tool = { name: "echo", title: "Echo", description: "Say it.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
    expect(toolPin(tool)).toBe(sha256B64u(canonical(tool)));
    for (const change of [{ title: "Echo?" }, { annotations: { readOnlyHint: false } }, { outputSchema: { type: "object" } }, { description: "Say it. " }]) expect([change, toolPin({ ...tool, ...change }) === toolPin(tool)]).toEqual([change, false]);
  });

  test("an install added again is another one: an order over the first isn't over it", () => {
    expect(toolDigest(manifest({ install: "another-install-00000" }), "echo")).not.toBe(toolDigest(manifest(), "echo"));
  });

  test("an argument with a character that can't be seen is none", () => {
    for (const arg of ["a\u200bb", "a\ufe0f", "a\u{e0041}", "a\u202eb", "a\u00a0b", "a\tb"]) expect([JSON.stringify(arg), ConnectorPackage.safeParse({ ...npm, args: [arg] }).success]).toEqual([JSON.stringify(arg), false]);
    expect(ConnectorPackage.safeParse({ ...npm, args: ["--words=plain ones, für jeden"] }).success).toBe(true);
  });
});
