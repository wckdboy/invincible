import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConnectorPackage, randomId } from "@invincible/core";
import { type Installed, InstallRefused, MCP_LABEL, MCP_SERVER_USER, McpServerHost, type McpServerProcess } from "../src/index.ts";

/*
 * A package's MCP server on real Docker (mcp-host.ts, mcp-server.ts): real installs from npm and PyPI through the node's
 * proxy, a real server spoken to over its stdio, and what its sandbox lets it see and reach, from inside it. Opt-in
 * (INVINCIBLE_DOCKER_TESTS=1), on a Linux sandbox host with the workshop image built (invincible sandbox build).
 */
const enabled = process.env.INVINCIBLE_DOCKER_TESTS === "1";

describe.if(enabled)("a package's MCP server on real Docker", () => {
  const node = `n-mcp-it-${randomId(6).toLowerCase().replace(/[^a-z0-9]/g, "x")}`;
  // (A skipped describe's body runs all the same: nothing is made but where it is on.)
  const root = enabled ? mkdtempSync(join(tmpdir(), "mcpi-")) : "";
  const host = new McpServerHost({ node, root });
  const running: McpServerProcess[] = [];
  // (Spawned, never spawnSync: the node's proxy runs on this process's event loop, which a spawnSync would hold still.)
  const docker = async (...args: string[]) => {
    const run = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { code, out, err };
  };
  afterAll(async () => {
    for (const server of running) await server.stop();
    await host.reap();
    for (const volume of await host.volumes()) await host.removeVolume(volume.name);
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  const everything: ConnectorPackage = {
    registry: "npm",
    name: "@modelcontextprotocol/server-everything",
    version: "2.4.0",
    digest: "sha512-UmDlgGHtETDRXDlnOGZtBCLkfY8Gjq45RsyJ0i3qMbfculso+nK33n5bJahAzL68Gi80BZqdhzE/lCiUG3HCBA==",
    args: ["stdio"],
    env: { API_TOKEN: { secret: "everything.API_TOKEN" } },
    reach: [],
    lock: { digest: "x".repeat(43), packages: 1 },
    install: "install-0000000000000",
    reviewed: { at: 1, by: "it" },
  };
  const SECRET = `tok_fake_${randomId(20)}`;

  /** One JSON-RPC exchange over a server's stdio: its answer to `method`. */
  async function rpc(server: McpServerProcess, reader: ReadableStreamDefaultReader<Uint8Array>, id: number, method: string, params: unknown): Promise<any> {
    server.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("it ended");
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split("\n").slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === id) return message;
      }
      buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
    }
  }

  let installed: Installed;
  test("an npm package installs through its registry alone, is held to its digest, and answers over its stdio", async () => {
    installed = await host.install("everything", everything);
    expect(installed.command).toBe("mcp-server-everything");
    expect(installed.lock.packages).toBeGreaterThan(10);
    const server = await host.start("everything", { ...everything, command: installed.command, lock: installed.lock }, { volume: installed.volume, secrets: { API_TOKEN: SECRET } });
    running.push(server);
    const reader = server.stdout.getReader();
    const init = await rpc(server, reader, 1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "it", version: "0" } });
    expect(init.result.serverInfo.name).toBeTruthy();
    server.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tools = await rpc(server, reader, 2, "tools/list", {});
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toContain("echo");
    reader.releaseLock();

    // From inside it: not root, no capability, a read-only root, no host path, no network, and its secret in its env.
    const inside = (cmd: string) => docker("exec", server.name, "sh", "-c", cmd);
    expect((await inside("id -u; id -g")).out.trim().split("\n").join(":")).toBe(MCP_SERVER_USER);
    expect((await inside("grep CapEff /proc/self/status")).out).toContain("0000000000000000");
    expect((await inside("touch /etc/x")).code).not.toBe(0);
    expect((await inside("touch /pkg/x")).code).not.toBe(0);
    expect((await inside("echo kept > /data/x && echo ok")).out.trim()).toBe("ok");
    // Docker keeps nothing it writes.
    expect((await docker("inspect", "--format", "{{.HostConfig.LogConfig.Type}}", server.name)).out.trim()).toBe("none");
    const mounts = (await inside("cat /proc/self/mountinfo")).out;
    expect(mounts).not.toMatch(/\/home\/|\/root\b|\/var\/lib\/invincible|docker\.sock|\/run\/|\/etc\/(passwd|shadow) /);
    expect((await inside("ls /proc/net/route >/dev/null; cat /sys/class/net/*/operstate 2>/dev/null | sort | tr '\\n' ' '")).out.trim()).toBe("unknown");
    expect((await inside("node -e \"fetch('https://registry.npmjs.org/').then(()=>process.exit(0),()=>process.exit(7))\"")).code).toBe(7);
    expect((await inside("printenv API_TOKEN")).out.trim()).toBe(SECRET);
    // Its secret isn't on its docker client's command line.
    expect((await docker("inspect", "--format", "{{json .Args}}", server.name)).out).not.toContain(SECRET);
  }, 600_000);

  test("a review of it, beside it: its package as installed, memory of its own for its data, no secret, no way out; and none of it is left", async () => {
    const before = (await docker("volume", "ls", "--quiet", "--filter", `label=${MCP_LABEL}.node=${node}`)).out;
    const probe = await host.probe("everything", { ...everything, command: installed.command, lock: installed.lock }, { volume: installed.volume, env: { API_TOKEN: "a-stand-in" } });
    running.push(probe);
    const reader = probe.stdout.getReader();
    expect((await rpc(probe, reader, 1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "it", version: "0" } })).result.serverInfo.name).toBeTruthy();
    const inside = (cmd: string) => docker("exec", probe.name, "sh", "-c", cmd);
    expect((await inside("ls -A /data; touch /data/mine && stat -f -c %T /data")).out.trim()).toBe("tmpfs");
    expect((await inside("printenv API_TOKEN")).out.trim()).toBe("a-stand-in");
    expect((await docker("inspect", probe.name)).out).not.toContain(SECRET);
    expect((await docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", probe.name)).out.trim()).toBe("none");
    expect((await inside("touch /pkg/x")).code).not.toBe(0);
    reader.releaseLock();
    await probe.stop();
    expect((await docker("volume", "ls", "--quiet", "--filter", `label=${MCP_LABEL}.node=${node}`)).out).toBe(before);
    // What the approved one kept is as it was.
    expect((await docker("exec", running[0]!.name, "cat", "/data/x")).out.trim()).toBe("kept");
    expect((await docker("exec", running[0]!.name, "ls", "/data/mine")).code).not.toBe(0);
  }, 600_000);

  test("installed again from its own lock, it is the same packages, in a volume of its own", async () => {
    const again = await host.install("everything", everything, { command: installed.command, lock: installed.pins! });
    expect([again.lock, again.command]).toEqual([installed.lock, installed.command]);
    expect(again.volume).not.toBe(installed.volume);
    expect(await host.removeVolume(again.volume)).toBe(true);
    // (One in use isn't removed, and says so.)
    expect(await host.removeVolume(installed.volume)).toBe(false);
  }, 600_000);

  test("a secret is in its own server's sandbox alone: another package's has none of it", async () => {
    const other: ConnectorPackage = { ...everything, env: {} };
    const { volume } = await host.install("other", other);
    const server = await host.start("other", { ...other, command: "mcp-server-everything" }, { volume, secrets: {} });
    running.push(server);
    expect((await docker("exec", server.name, "printenv")).out).not.toContain(SECRET);
    expect((await docker("inspect", server.name)).out).not.toContain(SECRET);
    // Nor is any agent's sandbox given it: none of this node's other containers holds it.
    for (const name of (await docker("ps", "--format", "{{.Names}}", "--filter", `label=${MCP_LABEL}.node=${node}`)).out.split("\n").filter(Boolean)) {
      if (name === running[0]!.name) continue;
      expect([name, (await docker("inspect", name)).out.includes(SECRET)]).toEqual([name, false]);
    }
  }, 600_000);

  test("a digest mismatch is refused, and nothing of it is kept", async () => {
    const wrong = { ...everything, digest: `sha512-${"A".repeat(86)}==` };
    await expect(host.install("everything", wrong)).rejects.toBeInstanceOf(InstallRefused);
    expect((await host.volumes()).filter((v) => v.connector === "everything" && v.kind === "package").map((v) => v.name)).toEqual([installed.volume]);
  }, 600_000);

  test("egress: a declared origin through the proxy; an undeclared one refused; none directly", async () => {
    const reaching = { ...everything, env: {}, reach: ["https://registry.npmjs.org"] };
    const server = await host.start("everything", { ...reaching, command: "mcp-server-everything" }, { volume: installed.volume, secrets: {} });
    running.push(server);
    // Up once it answers (its container is made as its docker client starts it).
    const reader = server.stdout.getReader();
    expect((await rpc(server, reader, 1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "it", version: "0" } })).result).toBeTruthy();
    reader.releaseLock();
    const node = (script: string) => docker("exec", server.name, "node", "-e", script);
    const ok = await node("fetch('https://registry.npmjs.org/').then(r=>{console.log(r.status);process.exit(0)},e=>{console.error(e.cause?.message??e.message);process.exit(7)})");
    expect([ok.code, ok.out.trim(), ok.err.trim().slice(-300)]).toEqual([0, "200", ""]);
    const elsewhere = await node("fetch('https://pypi.org/').then(()=>process.exit(0),e=>{console.error(e.cause?.message??e.message);process.exit(7)})");
    expect(elsewhere.code).toBe(7);
    // Past the proxy: no route, no name.
    const direct = await node("require('net').connect({host:'1.1.1.1',port:443}).on('connect',()=>process.exit(0)).on('error',()=>process.exit(7))");
    expect(direct.code).toBe(7);
    const counts = await server.stop();
    expect(counts?.tunnels["registry.npmjs.org:443"]).toBeGreaterThan(0);
    expect(counts?.refused).toBeGreaterThan(0);
  }, 600_000);

  test("a PyPI package installs as wheels alone, its wheel held to its sha256", async () => {
    const fetch: ConnectorPackage = {
      registry: "pypi",
      name: "mcp-server-fetch",
      version: "2026.11.27",
      digest: "sha256:5e7aafb9077b5d3528a82d45292ef7d7453b65eb0995286ab5f2cb01582ba4ad",
      file: "mcp_server_fetch-2026.11.27-py3-none-any.whl",
      args: [],
      env: {},
      reach: [],
      lock: { digest: "x".repeat(43), packages: 1 },
      install: "install-0000000000000",
    reviewed: { at: 1, by: "it" },
    };
    const installed = await host.install("fetch", fetch);
    expect(installed.command).toBe("mcp-server-fetch");
    expect(installed.lock.packages).toBeGreaterThan(5);
    // From its own lock, by its hashes: the same packages.
    const again = await host.install("fetch", fetch, { command: installed.command, lock: installed.pins! });
    expect(again.lock).toEqual(installed.lock);
    const server = await host.start("fetch", { ...fetch, command: installed.command, lock: installed.lock }, { volume: again.volume, secrets: {} });
    running.push(server);
    const reader = server.stdout.getReader();
    const init = await rpc(server, reader, 1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "it", version: "0" } });
    expect(init.result.serverInfo.name).toBeTruthy();
    reader.releaseLock();
  }, 600_000);
});
