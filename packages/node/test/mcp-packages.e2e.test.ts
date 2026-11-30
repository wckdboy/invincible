import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorView, PackageReviewView, RegistrySearchView, RouteName } from "@invincible/core";
import { routes } from "@invincible/core";
import { installedConnector } from "@invincible/models";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import { McpServerHost, type ServerProcess } from "@invincible/sandbox";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { streamedError } from "../src/server.ts";
import { freePort } from "./ports.ts";

/*
 * An MCP server shipped as a package, end to end on a node (mcp-packages.ts): found in the MCP Registry, reviewed before
 * it is ever a connector, approved as it was shown, called from a coding agent, held to its pins, updated only by a
 * review of its own, and stopped when idle. Docker is a stand-in that answers its commands, and each "container" it
 * starts is a real MCP server over its stdio (models' fixtures/stdio-server.ts), given the env its docker client is
 * given. The sandbox itself is checked on real Docker in packages/sandbox/test/mcp-server.integration.test.ts.
 */

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "mcp-packages-test", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const FIXTURE = join(import.meta.dir, "..", "..", "models", "test", "fixtures", "stdio-server.ts");
const KEY = ["fixture", "s".repeat(24)].join("_");
const INTEGRITY = (c: string) => `sha512-${c.repeat(86)}==`;

const root = mkdtempSync(join(tmpdir(), "inv-mcpp-"));
const mcpRoot = mkdtempSync("/tmp/inv-mcpp-");
const home = new Home(join(root, "node"));
const port = freePort();
let daemon: Daemon;
let armToken: string;

/** What the stand-in registries say. */
const npm: Record<string, { integrity: string; bin: Record<string, string> }> = {
  "@example/notes-mcp@1.0.0": { integrity: INTEGRITY("A"), bin: { "notes-mcp": "dist/index.js" } },
  "@example/notes-mcp@1.1.0": { integrity: INTEGRITY("B"), bin: { "notes-mcp": "dist/index.js" } },
  "@example/other-mcp@2.0.0": { integrity: INTEGRITY("C"), bin: { "other-mcp": "index.js" } },
};
let latest = "1.0.0";
const registryEntry = (version: string) => ({
  server: {
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: "io.github.example-org/notes",
    title: "Notes",
    description: "Notes, kept and found.",
    version,
    repository: { url: "https://github.com/example-org/notes", source: "github" },
    packages: [{ registryType: "npm", identifier: "@example/notes-mcp", version, transport: { type: "stdio" }, environmentVariables: [{ name: "FIXTURE_KEY", isSecret: true, isRequired: true, description: "Its key" }] }],
  },
  _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, publishedAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", statusChangedAt: "2026-11-01T00:00:00Z" } },
});
const hosted = { server: { name: "com.example/weather", description: "Weather.", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://mcp.example.test/mcp" }] }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true, publishedAt: "2026-11-01T00:00:00Z" } } };
let registryAsked = 0;

const standInFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.host === "registry.modelcontextprotocol.io") {
    registryAsked++;
    if (url.pathname === "/v0.1/servers") return json({ servers: [registryEntry(latest), hosted], metadata: { count: 2 } });
    if (url.pathname.startsWith("/v0.1/servers/io.github.example-org%2Fnotes/versions/")) return json(registryEntry(latest));
    return json({ title: "Not Found", status: 404 }, 404);
  }
  if (url.host === "registry.npmjs.org") {
    const [encoded, version] = url.pathname.slice(1).split("/");
    const name = decodeURIComponent(encoded!);
    if (!version) return json({ "dist-tags": { latest } });
    const found = npm[`${name}@${version}`];
    return found ? json({ name, version, dist: { integrity: found.integrity }, bin: found.bin, maintainers: [{ name: "example-maintainer" }] }) : json({ error: "not found" }, 404);
  }
  return fetch(input, init);
}) as typeof fetch;

/** The stand-in Docker: volumes it keeps, what each install's check says, and what it was asked. */
const volumes = new Set<string>();
const asked: string[][] = [];
let installs: Record<string, { lock: string; command: string } | "mismatch"> = {
  [INTEGRITY("A")]: { lock: "L".repeat(43), command: "notes-mcp" },
  [INTEGRITY("B")]: { lock: "M".repeat(43), command: "notes-mcp" },
  [INTEGRITY("C")]: { lock: "N".repeat(43), command: "other-mcp" },
};
const docker = async (args: string[]) => {
  asked.push(args);
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  if (args[0] === "info") return ok("linux\n");
  if (args[0] === "image") return ok("sha256:x\n");
  if (args[0] === "volume") {
    const name = args.at(-1)!;
    if (args[1] === "create") volumes.add(name);
    if (args[1] === "rm") return volumes.delete(name) ? ok() : { code: 1, stdout: "", stderr: "no such volume" };
    if (args[1] === "inspect") return volumes.has(name) ? ok(name) : { code: 1, stdout: "", stderr: "no such volume" };
    if (args[1] === "ls") return ok([...volumes].join("\n"));
    return ok();
  }
  if (args[0] === "run" && args.includes("/bin/bash")) {
    const digest = args.find((a) => a.startsWith("DIGEST="))!.slice("DIGEST=".length);
    const said = installs[digest];
    if (!said || said === "mismatch") return { code: 3, stdout: "", stderr: "digest mismatch: npm gave …" };
    return ok(`added 12 packages\n${JSON.stringify({ lock: { digest: said.lock, packages: 12 }, command: said.command })}\n`);
  }
  return ok();
};

/** Each server's container is the fixture over its stdio, given its docker client's env (its secrets among it). */
const spawned: { argv: string[]; env: Record<string, string>; exited: Promise<number> }[] = [];
let fixtureMode = "";
const spawn = (argv: string[], env: Record<string, string>): ServerProcess => {
  const proc = Bun.spawn([process.execPath, FIXTURE, fixtureMode], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", ...(env.FIXTURE_KEY ? { FIXTURE_KEY: env.FIXTURE_KEY } : {}) } });
  spawned.push({ argv, env, exited: proc.exited });
  return { stdin: proc.stdin, stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: (signal) => proc.kill(signal) };
};

async function as<T = any>(token: string, name: RouteName, input?: unknown): Promise<{ status: number; body: T }> {
  const route = routes[name];
  const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
  const body = (await response.json()) as T;
  // (An answer begins within a second: one that fails later says its status in it.)
  return { status: streamedError(body)?.status ?? response.status, body };
}
const admin = <T = any>(name: RouteName, input?: unknown) => as<T>(home.adminToken(), name, input);
const arm = <T = any>(name: RouteName, input?: unknown) => as<T>(armToken, name, input);
const connector = async (id: string) => (await admin<{ connectors: ConnectorView[] }>("connectors")).body.connectors.find((c) => c.id === id);

/** Until `probe` holds: what happens on its own after an answer is waited for, never slept for. */
async function until(what: string, probe: () => unknown | Promise<unknown>): Promise<void> {
  for (const end = Date.now() + 4_000; Date.now() < end; await Bun.sleep(10)) if (await probe()) return;
  throw new Error(`waited 4 s for ${what}`);
}

beforeAll(async () => {
  const { identity, keystore } = await home.createIdentity("file");
  const store = new LedgerStore(home.ledgerPath);
  const fleet = foundFleet(store, identity, { fleetName: "homelab", nodeName: "box" });
  store.close();
  home.writeConfig({ v: 1, name: "box", fleet, port, keystore, advertise: "127.0.0.1" });
  // (Short: a unix socket's path is at most 100 bytes, and a Mac's temp folder is long.)
  const mcpHost = new McpServerHost({ node: identity.id, root: mcpRoot, bin: "/usr/bin/docker", runner: docker, spawn, pause: async () => {} });
  daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, fetch: standInFetch, mcpHost });
  armToken = (await admin<{ token: string }>("mintArm", { label: "test-arm" })).body.token;
});

afterAll(async () => {
  await daemon?.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(mcpRoot, { recursive: true, force: true });
});

describe("an MCP server shipped as a package", () => {
  test("the registry is searched from the node: packages and hosted servers, who publishes each, and the library first", async () => {
    const found = await admin<RegistrySearchView>("connectorRegistry", { query: "notes" });
    expect(found.status).toBe(200);
    expect(found.body.pending).toBe(false);
    const notes = found.body.servers.find((s) => s.name === "io.github.example-org/notes")!;
    expect(notes.publisher).toEqual({ namespace: "io.github.example-org", verified: "github", who: "example-org" });
    expect(notes.packages[0]).toMatchObject({ registry: "npm", name: "@example/notes-mcp", version: "1.0.0", pinned: true, ref: "npm:@example/notes-mcp@1.0.0" });
    expect(found.body.servers.find((s) => s.name === "com.example/weather")?.remotes[0]?.url).toBe("https://mcp.example.test/mcp");
    // Asked again within its time, the cache answers.
    const before = registryAsked;
    expect((await admin<RegistrySearchView>("connectorRegistry", { query: "notes" })).body.servers.length).toBe(2);
    expect(registryAsked).toBe(before);
    expect((await admin("connectorRegistry", { query: "no" })).body.problem).toContain("at least 3");
  });

  test("searching it is yours: what is searched for leaves your node, so an agent's is refused", async () => {
    const before = registryAsked;
    expect((await arm("connectorRegistry", { query: "what an agent read" })).status).toBe(403);
    expect(registryAsked).toBe(before);
  });

  test("a label or description that holds a key is refused: a manifest replicates in plaintext", async () => {
    const key = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`;
    for (const input of [{ label: key }, { description: `with ${key}` }]) expect((await admin("reviewPackage", { id: "notes", ref: "npm:@example/notes-mcp@1.0.0", ...input })).status).toBe(422);
  });

  test("a floating tag or a range is refused before anything is installed", async () => {
    for (const ref of ["npm:@example/notes-mcp@latest", "npm:@example/notes-mcp@^1.0.0", "npm:@example/notes-mcp"]) {
      const refused = await admin("reviewPackage", { id: "notes", ref });
      expect([ref, refused.status]).toEqual([ref, 400]);
    }
    expect(asked.filter((a) => a[0] === "run")).toEqual([]);
  });

  test("a digest you name that its registry doesn't say is refused, and so is an install that isn't what its registry pinned", async () => {
    const named = await admin("reviewPackage", { id: "notes", ref: "npm:@example/notes-mcp@1.0.0", digest: INTEGRITY("Z") });
    expect([named.status, named.body.error]).toEqual([409, expect.stringContaining("digest mismatch")]);
    installs[INTEGRITY("A")] = "mismatch";
    const installed = await admin("reviewPackage", { id: "notes", ref: "npm:@example/notes-mcp@1.0.0" });
    expect([installed.status, installed.body.error]).toEqual([409, expect.stringContaining("digest mismatch")]);
    installs[INTEGRITY("A")] = { lock: "L".repeat(43), command: "notes-mcp" };
    expect((await admin<{ reviews: PackageReviewView[] }>("packageReviews")).body.reviews).toEqual([]);
  });

  test("a review shows the package, its publisher, version, digest, lock, reach and tools with their classes; nothing is installed until you approve it as shown", async () => {
    const prepared = await admin<{ review: PackageReviewView }>("reviewPackage", { id: "notes", server: { name: "io.github.example-org/notes" } });
    expect(prepared.status).toBe(200);
    const review = prepared.body.review;
    expect(review.package).toMatchObject({ registry: "npm", name: "@example/notes-mcp", version: "1.0.0", digest: INTEGRITY("A"), lock: { digest: "L".repeat(43), packages: 12 }, command: "notes-mcp", reach: [], env: { FIXTURE_KEY: { secret: "notes.FIXTURE_KEY" } }, source: { server: "io.github.example-org/notes", version: "1.0.0" } });
    expect(review.publisher).toMatchObject({ registry: "npm", maintainers: ["example-maintainer"], namespace: { verified: "github", who: "example-org" } });
    // Its tools were listed in its sandbox with no way out, and no secret it wasn't given (none is set yet).
    expect(review.server).toBe("fixture 1.0.0");
    expect(Object.fromEntries(review.tools.map((t) => [t.name, t.class]))).toEqual({ echo: "read", slow: "outward", whoami: "outward", ask: "outward" });
    expect(spawned.at(-1)!.env.FIXTURE_KEY).toBeUndefined();
    expect(spawned.at(-1)!.argv.join(" ")).toContain("--network none");
    expect(await connector("notes")).toBeUndefined();
    expect(installedConnector(daemon.store, "notes")).toBeNull();

    // Your yes names the review you saw: another digest is refused.
    expect((await admin("approvePackage", { id: "notes", review: "x".repeat(43) })).status).toBe(409);
    // An agent can't approve one.
    expect((await arm("approvePackage", { id: "notes", review: review.review })).status).toBe(403);
    const approved = await admin<{ connector: ConnectorView }>("approvePackage", { id: "notes", review: review.review, classes: { whoami: "read" } });
    expect(approved.status).toBe(200);
    expect(approved.body.connector).toMatchObject({ id: "notes", kind: "mcp", url: null, installed: true, key: "missing", package: { registry: "npm", name: "@example/notes-mcp", version: "1.0.0", digest: INTEGRITY("A"), env: [{ name: "FIXTURE_KEY", secret: "notes.FIXTURE_KEY", state: "missing" }], sandbox: { state: "stopped" } } });
    expect(Object.fromEntries(approved.body.connector.tools.map((t) => [t.name, t.class]))).toMatchObject({ echo: "read", whoami: "read", slow: "outward" });
    // A manifest that skips its review is refused.
    const manifest = installedConnector(daemon.store, "notes")!;
    expect((await admin("setConnector", { id: "notes2", manifest: { ...manifest, id: "notes2" } })).status).toBe(400);
  });

  test("a call starts its sandbox on demand, with its secret given to it alone; its secret never comes back", async () => {
    // Without its secret, its call asks for it in the vault.
    const missing = await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "hi" } });
    expect([missing.status, missing.body.error]).toEqual([424, expect.stringContaining("notes.FIXTURE_KEY")]);
    expect((await admin("setSecret", { name: "notes.FIXTURE_KEY", value: KEY, connector: "notes" })).status).toBe(200);
    const echoed = await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "hi" } });
    expect(echoed.body).toMatchObject({ status: "done", result: { ok: true, body: "echo: hi", mcp: true } });
    const started = spawned.at(-1)!;
    expect(started.env.FIXTURE_KEY).toBe(KEY);
    expect(started.argv.join(" ")).not.toContain(KEY);
    const whoami = await arm("callConnector", { connector: "notes", tool: "whoami" });
    expect(whoami.body.result.body).not.toContain(KEY);
    expect((await connector("notes"))!.package!.sandbox.state).toBe("running");
    // One server for both calls.
    expect(spawned.at(-1)).toBe(started);
  });

  test("a secret entered for one package's server never reaches another's sandbox", async () => {
    const prepared = await admin<{ review: PackageReviewView }>("reviewPackage", { id: "other", ref: "npm:@example/other-mcp@2.0.0", env: { FIXTURE_KEY: { secret: "notes.FIXTURE_KEY" } } });
    expect(prepared.status).toBe(200);
    // Its review's listing wasn't given it either.
    expect(spawned.at(-1)!.env.FIXTURE_KEY).toBeUndefined();
    expect((await admin("approvePackage", { id: "other", review: prepared.body.review.review })).status).toBe(200);
    expect((await connector("other"))!.package!.env[0]!.state).toBe("wrong-origin");
    const count = spawned.length;
    const refused = await arm("callConnector", { connector: "other", tool: "echo", args: { text: "x" } });
    expect([refused.status, refused.body.error]).toEqual([424, expect.stringContaining("never reaches other's sandbox")]);
    expect(spawned.length).toBe(count);
    for (const s of spawned) if (s.argv.some((a) => a.includes("invincible-mcp-other-"))) expect(s.env.FIXTURE_KEY).toBeUndefined();
  });

  test("an update is a review of its own: the version installed runs until you approve the new one", async () => {
    latest = "1.1.0";
    const prepared = await admin<{ review: PackageReviewView }>("updatePackage", { id: "notes" });
    expect(prepared.status).toBe(200);
    const review = prepared.body.review;
    expect(review).toMatchObject({ kind: "update", package: { version: "1.1.0", digest: INTEGRITY("B"), lock: { digest: "M".repeat(43) } }, changes: { version: ["1.0.0", "1.1.0"], digest: true, lock: true } });
    // Your classes carry over to the tools it still has.
    expect(review.tools.find((t) => t.name === "whoami")?.class).toBe("read");
    // Until you approve it, the connector is the version you reviewed before, and calls go to it.
    expect((await connector("notes"))!.package).toMatchObject({ version: "1.0.0", review: { version: "1.1.0" } });
    expect((await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "still" } })).body.result.body).toBe("echo: still");
    const approved = await admin<{ connector: ConnectorView }>("approvePackage", { id: "notes", review: review.review });
    expect(approved.body.connector.package).toMatchObject({ version: "1.1.0", digest: INTEGRITY("B"), review: null });
    // The old version's sandbox stops; the next call starts the new one.
    await until("the old version's sandbox to stop", async () => (await connector("notes"))!.package!.sandbox.state === "stopped");
    const before = spawned.length;
    expect((await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "new" } })).body.result.body).toBe("echo: new");
    expect(spawned.length).toBe(before + 1);
  });

  test("an install that resolves to other dependencies than reviewed is refused until you review it again", async () => {
    await admin("stopPackage", { id: "notes" });
    // This node lost its install (another node, a wiped volume): installed again, it resolves to another lock.
    for (const v of [...volumes]) if (v.includes("-notes-pkg-")) volumes.delete(v);
    installs[INTEGRITY("B")] = { lock: "Q".repeat(43), command: "notes-mcp" };
    const refused = await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "x" } });
    expect([refused.status, refused.body.error]).toEqual([424, expect.stringContaining("other code than you reviewed")]);
    expect((await admin<{ notices: { key: string }[] }>("notices")).body.notices.map((n) => n.key)).toContain("mcp-lock:notes");
    installs[INTEGRITY("B")] = { lock: "M".repeat(43), command: "notes-mcp" };
  });

  test("a tool whose definition isn't the one reviewed isn't called", async () => {
    fixtureMode = "changed";
    await admin("stopPackage", { id: "notes" });
    const held = await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "x" } });
    expect([held.status, held.body.error]).toEqual([409, expect.stringContaining("isn't what you reviewed")]);
    expect((await connector("notes"))!.package!.sandbox.changed).toEqual(["echo"]);
    expect((await admin<{ notices: { key: string }[] }>("notices")).body.notices.map((n) => n.key)).toContain("mcp-tools:notes");
    // The tools it still has as reviewed are called as ever.
    expect((await arm("callConnector", { connector: "notes", tool: "whoami" })).status).toBe(200);
    // Reviewed again while it runs: its install, the same pin's, is the one checked before (its volume in use is left be),
    // and the review shows what changed.
    const installs = asked.filter((a) => a[0] === "run" && a.includes("/bin/bash")).length;
    const again = await admin<{ review: PackageReviewView }>("updatePackage", { id: "notes", version: "1.1.0" });
    expect(again.status).toBe(200);
    expect(again.body.review.package.lock).toEqual({ digest: "M".repeat(43), packages: 12 });
    expect(again.body.review.tools.find((t) => t.name === "echo")?.change).toBe("changed");
    expect(asked.filter((a) => a[0] === "run" && a.includes("/bin/bash")).length).toBe(installs);
    // One review of it at a time.
    const [one, two] = await Promise.all([admin("updatePackage", { id: "notes", version: "1.1.0" }), admin("updatePackage", { id: "notes", version: "1.1.0" })]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    await admin("dismissPackageReview", { id: "notes" });
    fixtureMode = "";
    await admin("stopPackage", { id: "notes" });
  });

  test("its sandbox stops when it has been idle for its idle minutes, and starts again at its next call", async () => {
    expect((await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "a" } })).status).toBe(200);
    const server = spawned.at(-1)!;
    expect((await connector("notes"))!.package!.sandbox.state).toBe("running");
    // Not yet idle for its 10 minutes: it runs on.
    expect(await daemon.packages.sweep(Date.now() + 9 * 60_000)).toEqual([]);
    expect(await daemon.packages.sweep(Date.now() + 11 * 60_000)).toEqual(["notes"]);
    expect(await server.exited).not.toBe(0);
    const stopped = (await connector("notes"))!.package!.sandbox;
    expect(stopped).toMatchObject({ state: "stopped", why: "idle for 10 minutes" });
    expect((await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "b" } })).body.result.body).toBe("echo: b");
  });

  test("a text answer that is JSON nested past the bound is withheld, whole or over its parts; other text is as it came", async () => {
    fixtureMode = "deeptext";
    const prepared = await admin<{ review: PackageReviewView }>("reviewPackage", { id: "deep", ref: "npm:@example/other-mcp@2.0.0" });
    expect(prepared.status).toBe(200);
    expect((await admin("approvePackage", { id: "deep", review: prepared.body.review.review, classes: { whole: "read", parts: "read", code: "read" } })).status).toBe(200);
    for (const tool of ["whole", "parts"]) {
      const answered = await arm("callConnector", { connector: "deep", tool });
      expect([tool, answered.body.result?.ok, answered.body.result?.body]).toEqual([tool, false, expect.stringContaining("nested deeper than 100")]);
    }
    expect((await arm("callConnector", { connector: "deep", tool: "code" })).body.result.body).toStartWith("[log] { {");
    fixtureMode = "";
    await admin("removeConnector", { id: "deep" });
  });

  test("one that can't start without its env says which is missing, and that secret is entered for it before it is a connector", async () => {
    fixtureMode = "exits";
    const ask = async () => (await admin<{ review: PackageReviewView }>("reviewPackage", { id: "needy", ref: "npm:@example/other-mcp@2.0.0", env: { FIXTURE_KEY: { secret: "needy.FIXTURE_KEY" } } })).body.review;
    const first = await ask();
    expect(first.problem).toContain("may need its env first: FIXTURE_KEY");
    expect((await admin("approvePackage", { id: "needy", review: first.review })).status).toBe(409);
    expect((await admin("setSecret", { name: "needy.FIXTURE_KEY", value: KEY, connector: "needy" })).status).toBe(200);
    const second = await ask();
    expect(second.problem).not.toContain("may need its env");
    expect(second.problem).not.toContain(KEY);
    expect(spawned.at(-1)!.env.FIXTURE_KEY).toBe(KEY);
    fixtureMode = "";
    await admin("dismissPackageReview", { id: "needy" });
  });

  test("a connector removed, or approved at another version, from another node of yours: its sandbox here stops at the next look", async () => {
    expect((await arm("callConnector", { connector: "notes", tool: "echo", args: { text: "a" } })).status).toBe(200);
    const server = spawned.at(-1)!;
    const manifest = installedConnector(daemon.store, "notes")!;
    // (As another node's event arrives: no call of this node's own.)
    daemon.store.emit(daemon.identity, "connector.removed", { id: "notes" });
    expect(await daemon.packages.sweep()).toEqual(["notes"]);
    expect(await server.exited).not.toBe(0);
    daemon.store.emit(daemon.identity, "connector.set", { id: "notes", manifest: manifest as unknown as Record<string, unknown> });
  });

  test("removed, its sandbox stops and its volumes go", async () => {
    expect((await admin("removeConnector", { id: "notes" })).status).toBe(200);
    await until("its volumes to go", () => ![...volumes].some((v) => v.includes("-notes-")));
  });
});
