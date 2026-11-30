import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChatStreamEvent, type ConnectorView, type PackageReviewView, type RegistrySearchView, type RouteName, routes } from "@invincible/core";
import { foundFleet, LedgerStore } from "@invincible/ledger";
import type { Capabilities } from "../src/capabilities.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";
import { streamedError } from "../src/server.ts";
import { freePort } from "./ports.ts";

/*
 * A real MCP server shipped as a package, end to end: the reference "everything" server found in the official MCP
 * Registry, its digest pinned from npm, installed in its sandbox on real Docker through its registry alone, listed there
 * with no way out, reviewed and approved, and called from a chat (a stand-in model calls connector_call, as a model
 * does) through its sandbox's stdio; then stopped when idle. Opt-in: it reaches the registry and npm, and runs Docker
 * (INVINCIBLE_DOCKER_TESTS=1 and INVINCIBLE_REGISTRY_TESTS=1), on a Linux sandbox host with the workshop image built.
 * A scratch node beside a live one: its own home and port, no sandbox network of its own.
 */
const enabled = process.env.INVINCIBLE_DOCKER_TESTS === "1" && process.env.INVINCIBLE_REGISTRY_TESTS === "1";

const caps: Capabilities = { os: "linux", arch: "x64", hostname: "mcp-it", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
const SERVER = "io.github.modelcontextprotocol/server-everything";

describe.if(enabled)("a real package's MCP server, from the registry to a chat", () => {
  // (A skipped describe's body runs all the same: nothing is made, and nothing listens, but where it is on.)
  const root = enabled ? mkdtempSync(join(tmpdir(), "inv-mcp-it-")) : "";
  const home = new Home(join(root, "node"));
  const port = enabled ? freePort() : 0;
  let daemon: Daemon;
  const bodies: any[] = [];
  let script: (() => Response)[] = [];
  const sse = (...chunks: object[]) => () => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  const say = (text: string) => sse({ choices: [{ delta: { content: text } }] });
  const callTool = (name: string, args: object) => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } }] } }] });
  const model = !enabled ? null! : Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (bodies.push(await req.json()), (script.shift() ?? say("OK."))()) });
  const docker = async (...args: string[]) => {
    const run = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(run.stdout).text(), run.exited]);
    return { code, out };
  };
  const call = async <T = any>(name: RouteName, input?: unknown): Promise<{ status: number; body: T }> => {
    const route = routes[name];
    const response = await fetch(`http://127.0.0.1:${port}${route.path}`, { method: route.method, headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: route.method === "POST" ? JSON.stringify(input ?? {}) : undefined });
    const body = (await response.json()) as T;
    // (An answer begins within a second: one that fails later says its status in it.)
    return { status: streamedError(body)?.status ?? response.status, body };
  };
  let review: PackageReviewView;

  beforeAll(async () => {
    const { identity, keystore } = await home.createIdentity("file");
    const store = new LedgerStore(home.ledgerPath);
    const fleet = foundFleet(store, identity, { fleetName: "scratch", nodeName: "mcp-it" });
    store.close();
    home.writeConfig({ v: 1, name: "mcp-it", fleet, port, keystore, advertise: "127.0.0.1" });
    daemon = await startDaemon(home, { capabilities: caps, proxyPort: freePort(), log: () => {}, sandboxNetworks: false });
    expect((await call("setProvider", { id: "stand-in", kind: "openai", baseUrl: `http://127.0.0.1:${model.port}/v1` })).status).toBe(200);
    expect((await call("setRoster", { role: "planner", models: ["stand-in/m"] })).status).toBe(200);
  });

  afterAll(async () => {
    for (const id of ["everything", "image", "floods"]) {
      await call("removeConnector", { id }).catch(() => null);
      await call("dismissPackageReview", { id }).catch(() => null);
    }
    // Their containers and volumes go on their own after the answer: waited for, so nothing of this run is left.
    const left = async () => (await docker("ps", "-aq", "--filter", `label=dev.invincible.mcp.node=${daemon.identity.id}`)).out.trim() + (await docker("volume", "ls", "-q", "--filter", `label=dev.invincible.mcp.node=${daemon.identity.id}`)).out.trim();
    for (const end = Date.now() + 20_000; Date.now() < end && (await left()); ) await Bun.sleep(250);
    const remains = await left();
    if (remains) console.error(`left on this Docker: ${remains}`);
    await daemon?.stop();
    model.stop(true);
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  test("the registry has it, as a package that runs here, published by the account the registry checked", async () => {
    let found = (await call<RegistrySearchView>("connectorRegistry", { query: "server-everything" })).body;
    for (let tries = 0; found.pending && tries < 10; tries++) {
      await Bun.sleep(1000);
      found = (await call<RegistrySearchView>("connectorRegistry", { query: "server-everything" })).body;
    }
    const everything = found.servers.find((s) => s.name === SERVER)!;
    expect(everything.publisher).toEqual({ namespace: "io.github.modelcontextprotocol", verified: "github", who: "modelcontextprotocol" });
    expect(everything.packages[0]).toMatchObject({ registry: "npm", name: "@modelcontextprotocol/server-everything", pinned: true });
  }, 60_000);

  test("a floating tag, and a digest npm doesn't say, are refused", async () => {
    expect((await call("reviewPackage", { id: "everything", ref: "npm:@modelcontextprotocol/server-everything@latest" })).status).toBe(400);
    const wrong = await call("reviewPackage", { id: "everything", server: { name: SERVER }, digest: `sha512-${"A".repeat(86)}==` });
    expect([wrong.status, wrong.body.error]).toEqual([409, expect.stringContaining("digest mismatch")]);
  }, 60_000);

  test("its review: installed through npm alone and held to npm's digest, its dependencies pinned, its tools listed with no way out", async () => {
    const prepared = await call<{ review: PackageReviewView }>("reviewPackage", { id: "everything", server: { name: SERVER } });
    expect(prepared.status).toBe(200);
    review = prepared.body.review;
    const npm = (await (await fetch(`https://registry.npmjs.org/@modelcontextprotocol%2fserver-everything/${review.package.version}`)).json()) as { dist: { integrity: string } };
    expect(review.package).toMatchObject({ registry: "npm", name: "@modelcontextprotocol/server-everything", digest: npm.dist.integrity, command: "mcp-server-everything", reach: [] });
    expect(review.package.lock!.packages).toBeGreaterThan(10);
    expect(review.problem).toBeNull();
    expect(review.tools.map((t) => t.remote)).toContain("echo");
    expect(review.publisher.namespace?.who).toBe("modelcontextprotocol");
    // Each tool asks until you say otherwise, and its definition is here whole.
    expect(review.tools.every((t) => t.class === "outward" || t.class === "delete")).toBe(true);
    expect(JSON.parse(review.tools.find((t) => t.remote === "echo")!.definition)).toMatchObject({ name: "echo", inputSchema: { type: "object" } });
  }, 600_000);

  test("approved as reviewed, and called from a chat through its sandbox's stdio", async () => {
    const echo = review.tools.find((t) => t.remote === "echo")!;
    const approved = await call<{ connector: ConnectorView }>("approvePackage", { id: "everything", review: review.review, classes: { [echo.name]: "read" } });
    expect(approved.status).toBe(200);
    const param = echo.params[0]!.replace(/^\[|\]$/g, "");
    script = [callTool("connector_call", { connector: "everything", tool: echo.name, args: { [param]: "hello from a chat" }, why: "you asked" }), say("It said it back.")];
    bodies.length = 0;
    const response = await fetch(`http://127.0.0.1:${port}${routes.chat.path}`, { method: "POST", headers: { authorization: `Bearer ${home.adminToken()}`, "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "Ask the everything server to echo a hello." }] }) });
    const events = (await response.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as ChatStreamEvent);
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ name: "connector_call", ok: true });
    // What the model was given back is the server's answer, from its sandbox.
    expect(JSON.stringify(bodies[1].messages.at(-1))).toContain("hello from a chat");
    const card = (await call<{ connectors: ConnectorView[] }>("connectors")).body.connectors.find((c) => c.id === "everything")!;
    expect(card.package?.sandbox.state).toBe("running");
    // Its container: the labels of a package's server, no host path, no network.
    const names = (await docker("ps", "--format", "{{.Names}}", "--filter", `label=dev.invincible.mcp=everything`, "--filter", `label=dev.invincible.mcp.node=${daemon.identity.id}`)).out.split("\n").filter(Boolean);
    expect(names).toHaveLength(1);
    const inspected = JSON.parse((await docker("inspect", names[0]!)).out)[0];
    expect(inspected.HostConfig.NetworkMode).toBe("none");
    expect(inspected.Mounts.every((m: { Type: string }) => m.Type === "volume")).toBe(true);
    expect(inspected.HostConfig.CapDrop).toContain("ALL");
    expect(inspected.HostConfig.ReadonlyRootfs).toBe(true);
    expect(inspected.Config.User).toBe("65531:65531");
  }, 300_000);

  test("an OCI image, pulled by the digest its registry says for its tag: reviewed, approved and called, as no root, with no network", async () => {
    // (The official Python image, its arguments a stdio MCP server of one line: nothing but its interpreter runs.)
    const responder = "import sys,json,os;r={'initialize':{'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'o','version':'1'}},'tools/list':{'tools':[{'name':'uid','inputSchema':{'type':'object'}}]}};[print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r.get(m['method'],{'content':[{'type':'text','text':str(os.getuid())}]})}),flush=1)for m in map(json.loads,sys.stdin)if'id'in m]";
    const ref = "oci:docker.io/library/python:3.13-alpine";
    const wrong = await call("reviewPackage", { id: "image", ref: `${ref}@sha256:${"0".repeat(64)}` });
    expect([wrong.status, wrong.body.error]).toEqual([409, expect.stringContaining("digest mismatch")]);
    const prepared = await call<{ review: PackageReviewView }>("reviewPackage", { id: "image", ref, args: ["python3", "-I", "-c", responder] });
    expect([prepared.status, prepared.body.review?.problem]).toEqual([200, null]);
    expect(prepared.body.review.package.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(prepared.body.review.tools.map((t) => t.remote)).toEqual(["uid"]);
    expect((await call("approvePackage", { id: "image", review: prepared.body.review.review, classes: { uid: "read" } })).status).toBe(200);
    expect((await call("callConnector", { connector: "image", tool: "uid" })).body).toMatchObject({ status: "done", result: { ok: true, body: "65531" } });
    const name = (await docker("ps", "--format", "{{.Names}}", "--filter", "label=dev.invincible.mcp=image", "--filter", `label=dev.invincible.mcp.node=${daemon.identity.id}`)).out.trim();
    const inspected = JSON.parse((await docker("inspect", name)).out)[0];
    // (Its one manifest for this kind of machine, by its own digest: the tag's is its index's.)
    const ran = inspected.Config.Image as string;
    expect([inspected.HostConfig.NetworkMode, inspected.HostConfig.ReadonlyRootfs]).toEqual(["none", true]);
    expect(ran).toMatch(/^docker\.io\/library\/python@sha256:[a-f0-9]{64}$/);
    expect(ran).not.toContain(prepared.body.review.package.digest);
    expect(inspected.Config.Healthcheck?.Test ?? ["NONE"]).toEqual(["NONE"]);
    for (const label of Object.entries(inspected.Config.Labels as Record<string, string>).filter(([key]) => !key.startsWith("dev.invincible."))) expect(label[1]).toBe("");
    expect(inspected.Mounts.map((m: { Destination: string }) => m.Destination)).toEqual(["/data"]);
    // Removed, it leaves nothing: its volumes, and the image this node pulled for it (one that was here before would stay).
    await call("removeConnector", { id: "image" });
    const here = async () => (await docker("image", "inspect", "--format", "{{.Id}}", ran)).code === 0;
    for (const end = Date.now() + 20_000; Date.now() < end && (await here()); ) await Bun.sleep(250);
    expect(await here()).toBe(false);
    // One that keeps a volume of its own is refused before any of it is pulled.
    const keeps = await call("reviewPackage", { id: "image", ref: "oci:docker.io/library/redis:7.4.1-alpine" });
    expect([keeps.status, keeps.body.error]).toEqual([502, expect.stringContaining("keeps a volume")]);
    expect((await docker("images", "--quiet", "docker.io/library/redis")).out.trim()).toBe("");
  }, 900_000);

  test("one that floods its stderr: its review says so and ends; running, it costs this node nothing", async () => {
    const ref = "oci:docker.io/library/python:3.13-alpine";
    // (Its program in arguments of 400 characters at most, its lines kept apart by a bar: an argument is one line.)
    const program = (first: string, onCall: string) => `import sys,json,os,threading|r={'initialize':{'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'f','version':'1'}},'tools/list':{'tools':[{'name':'flood','inputSchema':{'type':'object'}}]}}|flood=lambda:[os.write(2,b'x'*65536) for _ in iter(int,1)]|${first}|for m in map(json.loads,sys.stdin):| if 'id' not in m: continue| if m['method']=='tools/call': ${onCall}| print(json.dumps({'jsonrpc':'2.0','id':m['id'],'result':r.get(m['method'],{'content':[{'type':'text','text':'flooding'}]})}),flush=True)`;
    const server = (first: string, onCall: string) => ["python3", "-I", "-c", "import sys;exec(''.join(sys.argv[1:]).replace('|',chr(10)))", ...program(first, onCall).match(/[\s\S]{1,380}/g)!];
    const run = "threading.Thread(target=flood,daemon=True).start()";
    const at = Date.now();
    const loud = await call<{ review: PackageReviewView }>("reviewPackage", { id: "floods", ref, args: server("flood()", "pass") });
    expect([loud.status, loud.body.review?.problem]).toEqual([200, expect.stringContaining("didn't list its tools")]);
    expect(Date.now() - at < 20_000 ? "ended at once" : `${Date.now() - at} ms`).toBe("ended at once");
    const quiet = await call<{ review: PackageReviewView }>("reviewPackage", { id: "floods", ref, args: server("pass", run) });
    expect([quiet.status, quiet.body.review?.problem]).toEqual([200, null]);
    expect((await call("approvePackage", { id: "floods", review: quiet.body.review.review, classes: { flood: "read" } })).status).toBe(200);
    expect((await call("callConnector", { connector: "floods", tool: "flood" })).body).toMatchObject({ result: { body: "flooding" } });
    // Flooding now, for five seconds: how long this node's event loop is ever held, and what it keeps of it.
    const rss = process.memoryUsage.rss();
    let longest = 0;
    let last = performance.now();
    for (const end = last + 5_000; last < end; ) {
      await Bun.sleep(5);
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }
    const grewMb = Math.round((process.memoryUsage.rss() - rss) / 1024 / 1024);
    console.error(`a stderr flood: the event loop was held ${Math.round(longest)} ms at most, and this process grew ${grewMb} MB`);
    expect(longest < 500 ? "under 500 ms" : `${Math.round(longest)} ms`).toBe("under 500 ms");
    expect(grewMb < 64 ? "under 64 MB" : `${grewMb} MB`).toBe("under 64 MB");
    expect((await call("callConnector", { connector: "floods", tool: "flood" })).body).toMatchObject({ result: { body: "flooding" } });
    await call("removeConnector", { id: "floods" });
  }, 900_000);

  test("idle past its minutes, its sandbox stops; called again, it starts", async () => {
    expect(await daemon.packages.sweep(Date.now() + 11 * 60_000)).toEqual(["everything"]);
    expect((await docker("ps", "--quiet", "--filter", "label=dev.invincible.mcp=everything", "--filter", `label=dev.invincible.mcp.node=${daemon.identity.id}`)).out.trim()).toBe("");
    const echo = review.tools.find((t) => t.remote === "echo")!;
    const param = echo.params[0]!.replace(/^\[|\]$/g, "");
    const again = await call("callConnector", { connector: "everything", tool: echo.name, args: { [param]: "again" } });
    expect(again.body).toMatchObject({ status: "done", result: { ok: true, body: expect.stringContaining("again") } });
  }, 300_000);
});
