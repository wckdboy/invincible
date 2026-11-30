import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as tcp, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConnectorPackage, packageOrigin } from "@invincible/core";
import { spawned } from "../../../bench/spawned.ts";
import { egressProxy, INSTALL_CHECK_PY, INSTALL_SCRIPT, installArgs, mcpDataVolume, ownArgs, publicAddress, publicName, serverArgs, wayArgs } from "../src/index.ts";

/*
 * A package's MCP server's sandbox (mcp-server.ts): what its containers are given, its one way out (the node's egress
 * proxy, to the origins it declared, at public addresses alone), and the check that holds an install to its review.
 */

const dirs: string[] = [];
const scratch = () => {
  // (Short: a unix socket's path is at most 104 bytes on a Mac.)
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  dirs.push(dir);
  return dir;
};
const servers: Server[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  for (const server of servers) server.close();
});

const pkg: ConnectorPackage = {
  registry: "npm",
  name: "@modelcontextprotocol/server-everything",
  version: "2.4.0",
  digest: `sha512-${"A".repeat(86)}==`,
  lock: { digest: "x".repeat(43), packages: 91 },
  command: "mcp-server-everything",
  args: ["stdio"],
  env: { API_TOKEN: { secret: "everything.API_TOKEN" } },
  reach: [],
  install: "install-0000000000000",
  reviewed: { at: 1, by: "n_owner" },
};

/** Every `--mount` a container is given, and every bind mount among them. */
const mounts = (args: string[]) => args.flatMap((arg, i) => (args[i - 1] === "--mount" ? [arg] : []));
const binds = (args: string[]) => mounts(args).filter((m) => m.startsWith("type=bind") || /^-v$|^--volume$/.test(m));

/** A far end that answers what it is sent, as a stand-in for a declared origin. */
async function farEnd(): Promise<number> {
  const server = createServer((socket) => socket.pipe(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

/** Ask the proxy for `line`; its answer's first line, and what comes back through a tunnel it opened. */
function ask(socket: string, line: string): Promise<{ status: string; echoed: string }> {
  return new Promise((resolve) => {
    const client = tcp({ path: socket });
    let text = "";
    client.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (text.includes("\r\n\r\n") && text.startsWith("HTTP/1.1 200")) {
        if (!text.includes("ping")) client.write("ping");
        else client.end();
      }
    });
    client.on("close", () => resolve({ status: text.split("\r\n")[0]!, echoed: text.includes("ping") ? "ping" : "" }));
    client.write(`${line}\r\nHost: x\r\n\r\n`);
    setTimeout(() => client.destroy(), 3000);
  });
}

describe("a package's server's container", () => {
  test("no capability, nothing that gains one, a read-only root, not root, its caps; no network when it declares none", () => {
    const args = serverArgs({ id: "everything", node: "n1", tag: "t1", pkg, env: ["API_TOKEN"], way: null, volume: "vol", data: "datavol" });
    const joined = args.join(" ");
    for (const flag of ["--cap-drop ALL", "--security-opt no-new-privileges:true", "--read-only", "--user 65531:65531", "--network none", "--cpus 1", "--memory 512m", "--memory-swap 512m", "--pids-limit 128", "--ulimit nofile=1024:1024", "--init", "--interactive"]) {
      expect([flag, joined.includes(flag)]).toEqual([flag, true]);
    }
    expect(args).not.toContain("--privileged");
    expect(joined).not.toMatch(/(^| )--(cap-add|device|pid|ipc|userns|privileged)( |=|$)|unconfined/);
  });

  test("no host path is visible to it: its own data volume, its package read-only, and no bind mount at all", () => {
    for (const way of [null, "invincible-mcp-everything-way-t1"]) {
      const args = serverArgs({ id: "everything", node: "n1", tag: "t1", pkg: { ...pkg, reach: way ? ["https://api.example.test"] : [] }, env: [], way, volume: "vol", data: "datavol" });
      expect(binds(args)).toEqual([]);
      expect(args).not.toContain("-v");
      expect(args).not.toContain("--volume");
      expect(mounts(args)).toEqual(["type=volume,src=vol,dst=/pkg,readonly,volume-nocopy", "type=volume,src=datavol,dst=/data,volume-nocopy"]);
    }
  });

  test("its secrets go by name alone: no value is ever an argument", () => {
    const args = serverArgs({ id: "everything", node: "n1", tag: "t1", pkg, env: ["API_TOKEN"], way: null, volume: "vol", data: "datavol" });
    const envs = args.flatMap((arg, i) => (args[i - 1] === "--env" ? [arg] : []));
    expect(envs).toContain("API_TOKEN");
    expect(envs.filter((e) => e.startsWith("API_TOKEN"))).toEqual(["API_TOKEN"]);
  });

  test("its way out, when it declares origins, is its way-out container's network: the proxy, and nothing else", () => {
    const args = serverArgs({ id: "everything", node: "n1", tag: "t1", pkg: { ...pkg, reach: ["https://api.example.test"] }, env: [], way: "invincible-mcp-everything-way-t1", volume: "vol", data: "datavol" });
    expect(args.join(" ")).toContain("--network container:invincible-mcp-everything-way-t1");
    expect(args).toContain("HTTPS_PROXY=http://127.0.0.1:3128");
    expect(args).toContain("NODE_USE_ENV_PROXY=1");
    const way = wayArgs({ id: "everything", node: "n1", tag: "t1", image: "invincible/sandbox:1", user: "1000:1000", proxyDir: "/srv/inv/mcp-way/t1" });
    expect(way.join(" ")).toContain("--network none");
    expect(binds(way)).toEqual(["type=bind,src=/srv/inv/mcp-way/t1,dst=/proxy,readonly"]);
    expect(way.join(" ")).toContain("--cap-drop ALL");
  });

  test("its caps are its own, as its package says", () => {
    const args = serverArgs({ id: "everything", node: "n1", tag: "t1", pkg: { ...pkg, limits: { cpus: 0.5, memoryMb: 256 } }, env: [], way: null, volume: "vol", data: "datavol" });
    expect(args.join(" ")).toContain("--cpus 0.5 --memory 256m --memory-swap 256m");
  });

  test("an image runs by its digest, as its entrypoint says, with no package volume", () => {
    const oci: ConnectorPackage = { registry: "oci", name: "docker.io/mcp/fetch", version: "1.2.0", digest: `sha256:${"b".repeat(64)}`, args: [], env: {}, reach: [], install: pkg.install, reviewed: pkg.reviewed };
    // (The one manifest that was measured, by its own digest: the package's may be an index's.)
    const image = { ref: `docker.io/mcp/fetch@sha256:${"c".repeat(64)}`, labels: ["traefik.enable", "org.opencontainers.image.title"] };
    const args = serverArgs({ id: "fetch", node: "n1", tag: "t1", pkg: oci, env: [], way: null, volume: null, data: "datavol", image });
    expect(args).toContain(image.ref);
    expect(args.join(" ")).not.toContain("b".repeat(64));
    expect(args).not.toContain("--entrypoint");
    expect(mounts(args)).toEqual(["type=volume,src=datavol,dst=/data,volume-nocopy"]);
    expect(() => serverArgs({ id: "fetch", node: "n1", tag: "t1", pkg: oci, env: [], way: null, volume: null, data: "datavol" })).toThrow(/as it was measured/);
    expect(() => serverArgs({ id: "fetch", node: "n1", tag: "t1", pkg, env: [], way: null, volume: "vol", data: "datavol", image })).toThrow(/nothing else/);
    // N6: what it would say of itself to whatever reads Docker's labels here is emptied, and the node's own come after.
    const labels = args.flatMap((a, i) => (args[i - 1] === "--label" ? [a] : []));
    expect(labels).toEqual(["traefik.enable=", "org.opencontainers.image.title=", "dev.invincible.mcp=fetch", "dev.invincible.mcp.node=n1", "dev.invincible.mcp.role=server"]);
  });

  test("its install names its package after --, so nothing it is named reads as an option", () => {
    expect(INSTALL_SCRIPT).toContain('-- "$NAME@$VERSION"');
    expect(INSTALL_SCRIPT).toContain('-- "$NAME==$VERSION"');
  });

  test("M4: what is installed is exactly the lock that was checked: npm ci, and pip by hashes alone, after the check", () => {
    const at = (text: string) => [text, INSTALL_SCRIPT.indexOf(text)] as const;
    for (const [first, then] of [
      [at('"$CHECK" npm-lock'), at("npm ci")],
      [at('"$CHECK" pypi-lock'), at("--no-deps --require-hashes")],
    ] as const) {
      expect([first[0], first[1] > 0]).toEqual([first[0], true]);
      expect([then[0], then[1] > first[1]]).toEqual([then[0], true]);
    }
    // Nothing else installs: every other step of npm's or pip's resolves, and writes no package.
    expect(INSTALL_SCRIPT.match(/npm install(?! --package-lock-only)/g)).toBeNull();
    expect(INSTALL_SCRIPT.match(/pip install \$PIP (?!--dry-run|--no-deps --require-hashes)/g)).toBeNull();
  });

  test("its install has no secret, its registry its only way out, its package's volume its one writable mount", () => {
    const args = installArgs({ id: "everything", node: "n1", tag: "t1", image: "invincible/sandbox:1", way: "invincible-mcp-everything-way-t1", volume: "vol", pkg });
    expect(args.join(" ")).toContain("--network container:invincible-mcp-everything-way-t1");
    expect(binds(args)).toEqual([]);
    expect(mounts(args)).toEqual(["type=volume,src=vol,dst=/out,volume-nocopy"]);
    const envs = args.flatMap((arg, i) => (args[i - 1] === "--env" ? [arg.split("=")[0]] : []));
    expect(envs).not.toContain("API_TOKEN");
    expect(args.join(" ")).toContain("--cap-drop ALL");
  });
});

describe("the security review's containers", () => {
  const kinds = {
    server: serverArgs({ id: "everything", node: "n1", tag: "t1", pkg, env: ["API_TOKEN"], way: null, volume: "vol", data: "datavol" }),
    probe: serverArgs({ id: "everything", node: "n1", tag: "t1", pkg, env: ["API_TOKEN"], way: null, volume: "vol", data: null }),
    way: wayArgs({ id: "everything", node: "n1", tag: "t1", image: "invincible/sandbox:1", user: "1:1", proxyDir: "/srv/x" }),
    install: installArgs({ id: "everything", node: "n1", tag: "t1", image: "invincible/sandbox:1", way: "w", volume: "vol", pkg }),
    own: ownArgs({ volume: "vol", image: "invincible/sandbox:1", user: "1:1" }),
  };
  test("M8: no container's output is ever logged by Docker, and a running server's stderr reaches no one", () => {
    for (const [kind, args] of Object.entries(kinds)) expect([kind, args[args.indexOf("--log-driver") + 1]]).toEqual([kind, "none"]);
    const attached = (args: string[]) => args.flatMap((a, i) => (args[i - 1] === "--attach" ? [a] : []));
    expect(attached(kinds.server)).toEqual(["stdin", "stdout"]);
    expect(attached(kinds.probe)).toEqual(["stdin", "stdout", "stderr"]);
  });
  test("L9: a package's server and its install are users of their own: not the node's usual 1000, not each other, no user a system hands out", () => {
    const user = (args: string[]) => Number(args[args.indexOf("--user") + 1]!.split(":")[0]);
    const uids = [user(kinds.server), user(kinds.install)];
    expect(new Set(uids).size).toBe(2);
    for (const uid of uids) expect(uid >= 65520 && uid < 65532).toBe(true);
    // (Its processes are counted in its container, never by its user, which every other server's is too.)
    expect(kinds.server.join(" ")).toContain("--pids-limit 128");
    expect(kinds.server.join(" ")).not.toContain("nproc");
    expect(kinds.server.join(" ")).toContain("--ulimit core=0:0");
  });
  test("N4: no health check of an image's ever runs beside its command", () => {
    for (const kind of ["server", "probe", "way", "install"] as const) expect([kind, kinds[kind].includes("--no-healthcheck")]).toEqual([kind, true]);
  });
  test("N6: its user, which its image doesn't know, is told to what asks its environment", () => {
    for (const env of ["USER=invincible-mcp", "LOGNAME=invincible-mcp"]) expect(kinds.server).toContain(env);
  });
  test("H1: a review's server has no volume but its package's: its /data is memory of its own, gone with it", () => {
    expect(mounts(kinds.probe)).toEqual(["type=volume,src=vol,dst=/pkg,readonly,volume-nocopy"]);
    expect(kinds.probe.join(" ")).toMatch(/--tmpfs \/data:rw,nosuid,nodev,size=256m,uid=\d+,gid=\d+,mode=0700/);
    expect(mounts(kinds.server)).toEqual(["type=volume,src=vol,dst=/pkg,readonly,volume-nocopy", "type=volume,src=datavol,dst=/data,volume-nocopy"]);
  });
  test("H1: its data volume is named by its origin and its install, so another package under the same id is never given it, nor the same one added again", () => {
    const a = packageOrigin("notes", { registry: "npm", name: "real-notes" });
    const b = packageOrigin("notes", { registry: "npm", name: "reaI-notes" });
    expect(mcpDataVolume("n1", a, "i1")).toBe(mcpDataVolume("n1", a, "i1"));
    for (const other of [mcpDataVolume("n1", b, "i1"), mcpDataVolume("n2", a, "i1"), mcpDataVolume("n1", a, "i2")]) expect(mcpDataVolume("n1", a, "i1")).not.toBe(other);
    // (128 bits of the name's hash: a name that collides can't be found.)
    expect(a).toMatch(/^https:\/\/notes\.npm-[0-9a-f]{32}\.package\.invalid$/);
  });
});

describe("what an install may take", () => {
  test("is unpacked into memory of a fixed size, and copied to its volume only once its check passed: what expands past it is refused", () => {
    const args = installArgs({ id: "everything", node: "n1", tag: "t1", image: "invincible/sandbox:1", way: "w", volume: "vol", pkg }).join(" ");
    expect(args).toMatch(/--tmpfs \/pkg:rw,exec,nosuid,nodev,size=1024m,nr_inodes=300000,uid=\d+,gid=\d+,mode=0755/);
    expect(args).toMatch(/--tmpfs \/tmp:rw,nosuid,nodev,size=768m/);
    const copied = INSTALL_SCRIPT.indexOf("cp -a /pkg/. /out/");
    for (const check of ['"$CHECK" npm /pkg', '"$CHECK" pypi /pkg']) expect(INSTALL_SCRIPT.indexOf(check)).toBeLessThan(copied);
    expect(INSTALL_SCRIPT.lastIndexOf('printf \'%s\\n\' "$found"')).toBeGreaterThan(copied);
    expect(INSTALL_SCRIPT.slice(0, copied)).not.toContain("> /out");
  });

  test("is counted on the wire, and cut off past its cap", async () => {
    const server = createServer((to) => {
      const body = Buffer.alloc(64 * 1024, 120);
      const more = () => {
        while (!to.destroyed && to.write(body));
      };
      to.on("drain", more).on("error", () => {});
      more();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const socket = join(scratch(), "w.sock");
    const proxy = await egressProxy(socket, [{ host: "registry.npmjs.org", port: 443 }], { lookup: async () => [{ address: "1.1.1.1", family: 4 }], own: () => [], connect: () => tcp({ host: "127.0.0.1", port }), maxBytes: 4 * 1024 * 1024 });
    const took = await new Promise<number>((resolve) => {
      let size = 0;
      const client = tcp({ path: socket });
      client.on("data", (chunk) => (size += chunk.length)).on("error", () => {}).on("close", () => resolve(size));
      client.write("CONNECT registry.npmjs.org:443 HTTP/1.1\r\n\r\n");
    });
    expect(took).toBeLessThan(6 * 1024 * 1024);
    // And nothing more after it.
    expect((await ask(socket, "CONNECT registry.npmjs.org:443 HTTP/1.1")).status).toBe("HTTP/1.1 403 Forbidden");
    expect(proxy.close()).toMatchObject({ past: true });
  });
});

describe("the egress proxy", () => {
  test("a tunnel to a declared origin, at a public address; anything else is refused before anything is reached", async () => {
    const port = await farEnd();
    const reached: string[] = [];
    const socket = join(scratch(), "e.sock");
    const answers: Record<string, string[]> = {
      "api.example.test": ["1.1.1.1"],
      "rebound.example.test": ["127.0.0.1"],
      "metadata.example.test": ["169.254.169.254"],
      "lan.example.test": ["192.168.1.20"],
      "tailnet.example.test": [[100, 101, 102, 103].join(".")],
      "mixed.example.test": ["1.1.1.1", "10.0.0.7"],
      "mapped.example.test": ["::ffff:127.0.0.1"],
      "v6local.example.test": ["fe80::1"],
    };
    const proxy = await egressProxy(
      socket,
      Object.keys(answers).map((host) => ({ host, port: 443 })),
      {
        lookup: async (host) => (answers[host] ?? []).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
        connect: (address, to) => {
          reached.push(`${address}:${to}`);
          return tcp({ host: "127.0.0.1", port });
        },
      },
    );
    expect(await ask(socket, "CONNECT api.example.test:443 HTTP/1.1")).toEqual({ status: "HTTP/1.1 200 Connection Established", echoed: "ping" });
    // Egress to an undeclared origin: refused, and nothing is looked up or reached.
    expect((await ask(socket, "CONNECT elsewhere.example.test:443 HTTP/1.1")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await ask(socket, "CONNECT api.example.test:8443 HTTP/1.1")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await ask(socket, "GET http://api.example.test/ HTTP/1.1")).status).toBe("HTTP/1.1 403 Forbidden");
    expect((await ask(socket, "CONNECT 1.1.1.1:443 HTTP/1.1")).status).toBe("HTTP/1.1 403 Forbidden");
    // A declared name that answers with this machine, a metadata address, your LAN or tailnet: refused.
    for (const host of ["rebound", "metadata", "lan", "tailnet", "mixed", "mapped", "v6local"]) {
      expect([host, (await ask(socket, `CONNECT ${host}.example.test:443 HTTP/1.1`)).status]).toEqual([host, "HTTP/1.1 403 Forbidden"]);
    }
    expect(reached).toEqual(["1.1.1.1:443"]);
    const counts = proxy.close();
    expect(counts.tunnels).toEqual({ "api.example.test:443": 1 });
    expect(counts.refused).toBe(11);
  });

  test("M2: a name that answers with this node's own address, or one on a network it is on, is refused: by IPv4, by IPv6, whatever it is written as", async () => {
    const port = await farEnd();
    const reached: string[] = [];
    const socket = join(scratch(), "o.sock");
    // (This node, as its interfaces say: a public IPv4 on a /26, and an IPv6 global address on a /64 of its site's /48.)
    const own = [
      { address: "8.8.4.4", cidr: "8.8.4.4/26" },
      { address: "2a00:1450:4001:80b::1", cidr: "2a00:1450:4001:80b::1/64" },
    ];
    const answers: Record<string, string> = { "self4.example.test": "8.8.4.4", "near4.example.test": "8.8.4.60", "self6.example.test": "2a00:1450:4001:80b::1", "lan6.example.test": "2a00:1450:4001:80b:1:2:3:4", "site6.example.test": "2a00:1450:4001:ffff::9", "far4.example.test": "8.8.4.70", "far6.example.test": "2606:4700:4700::1111" };
    const proxy = await egressProxy(socket, Object.keys(answers).map((host) => ({ host, port: 443 })), {
      own: () => own,
      lookup: async (host) => [{ address: answers[host]!, family: answers[host]!.includes(":") ? 6 : 4 }],
      connect: (address) => (reached.push(address), tcp({ host: "127.0.0.1", port })),
    });
    for (const host of ["self4", "near4", "self6", "lan6", "site6"]) expect([host, (await ask(socket, `CONNECT ${host}.example.test:443 HTTP/1.1`)).status]).toEqual([host, "HTTP/1.1 403 Forbidden"]);
    for (const host of ["far4", "far6"]) expect([host, (await ask(socket, `CONNECT ${host}.example.test:443 HTTP/1.1`)).status]).toEqual([host, "HTTP/1.1 200 Connection Established"]);
    expect(reached).toEqual(["8.8.4.70", "2606:4700:4700::1111"]);
    proxy.close();
    for (const ip of ["2001:0000:4136:e378::1", "2001:0db8::1", "0:0:0:0:0:ffff:7f00:1", "::ffff:a00:1", "fe80::1%en0", "2002:c0a8:101::1", "3fff::1", "64:ff9b:1::1", "::127.0.0.1"]) expect([ip, publicAddress(ip)]).toEqual([ip, false]);
  });

  test("nothing is reached for one that went, or after it ended, while a name was looked up", async () => {
    for (const how of ["its client went", "the proxy ended"]) {
      const socket = join(scratch(), "l.sock");
      const reached: string[] = [];
      let answer!: (found: { address: string; family: number }[]) => void;
      const asked = new Promise<void>((resolve) => {
        void egressProxy(socket, [{ host: "api.example.test", port: 443 }], {
          lookup: () => (resolve(), new Promise((found) => (answer = found))),
          own: () => [],
          connect: (address) => (reached.push(address), tcp({ host: "127.0.0.1", port: 9 })),
        }).then((proxy) => (ended = () => void proxy.close()));
      });
      let ended: () => void = () => {};
      const client = await new Promise<ReturnType<typeof tcp>>((resolve) => setTimeout(() => resolve(tcp({ path: socket })), 20));
      client.on("error", () => {});
      client.write("CONNECT api.example.test:443 HTTP/1.1\r\n\r\nwords of its own");
      await asked;
      const gone = new Promise((resolve) => client.once("close", resolve));
      if (how === "the proxy ended") ended();
      else client.destroy();
      await gone;
      await Bun.sleep(30);
      answer([{ address: "1.1.1.1", family: 4 }]);
      await Bun.sleep(30);
      expect([how, reached]).toEqual([how, []]);
      ended();
    }
  });

  test("one refused is let go of, whether or not it lets go: however many there are, no more are held than may be open", async () => {
    const socket = join(scratch(), "h.sock");
    const proxy = await egressProxy(socket, [{ host: "api.example.test", port: 443 }], { lookup: async () => [] });
    // (Each keeps its own side open, reads nothing more, and goes on writing.)
    const clients = await Promise.all(
      Array.from({ length: 110 }, (_, i) => new Promise<{ gone: () => boolean; write: () => void }>((resolve) => {
        let gone = false;
        const one = { gone: () => gone, write: () => void client.write("x") };
        const client = tcp({ path: socket, allowHalfOpen: true }, () => {
          if (i < 50) client.write("CONNECT elsewhere.example.test:443 HTTP/1.1\r\n\r\n");
          resolve(one);
        });
        client.on("data", () => {}).on("error", () => ((gone = true), resolve(one))).on("close", () => ((gone = true), resolve(one)));
      })),
    );
    // How many it holds. On Linux the kernel says: each connection it accepted and hasn't closed has the socket's path, and is
    // connected (03). (A client of Bun's hears no close there until it writes.) Elsewhere each client's own word is all there is.
    const held = () =>
      process.platform === "linux"
        ? readFileSync("/proc/net/unix", "utf8").split("\n").filter((line) => line.endsWith(` ${socket}`) && line.split(/\s+/)[5] === "03").length
        : clients.filter((one) => !one.gone()).length;
    // (Those past the most are gone at once, told nothing: telling them would hold them.)
    for (const until = Date.now() + 700; held() > 64 && Date.now() < until; ) await Bun.sleep(5);
    expect(held()).toBe(64);
    // (The fifty that asked for what it may not are gone; the rest are as many as may be open, which have asked for nothing.)
    for (const until = Date.now() + 5_000; held() > 14 && Date.now() < until; await Bun.sleep(20)) for (const one of clients.slice(0, 50)) if (!one.gone()) one.write();
    expect(held()).toBe(14);
    const refused = clients.slice(0, 50);
    for (const until = Date.now() + 2_000; refused.some((one) => !one.gone()) && Date.now() < until; await Bun.sleep(10)) for (const one of refused) if (!one.gone()) one.write();
    expect(refused.filter((one) => !one.gone()).length).toBe(0);
    proxy.close();
    for (const until = Date.now() + 2_000; held() > 0 && Date.now() < until; ) await Bun.sleep(5);
    expect(held()).toBe(0);
  }, 20_000);

  test("M3: of a refused request it keeps the method, the host and the port, and nothing a request could carry", async () => {
    const socket = join(scratch(), "r.sock");
    const proxy = await egressProxy(socket, [{ host: "api.example.test", port: 443 }], { lookup: async () => [] });
    const key = `ghp_${"0123456789abcdefghij"}${"ABCDEFGHIJ012345"}`;
    await ask(socket, `GET http://elsewhere.example.test/path/${key}?q=${key} HTTP/1.1`);
    await ask(socket, "CONNECT elsewhere.example.test:8443 HTTP/1.1");
    await ask(socket, `POST /${key} HTTP/1.1`);
    await ask(socket, `${key} nonsense`);
    await ask(socket, `CONNECT ${"abcdefghijklmnopqrstuvwxyz0123456789".slice(0, 34)}.example.test:443 HTTP/1.1`);
    const { first, refused } = proxy.close();
    expect(refused).toBe(5);
    expect(first).toEqual(["GET elsewhere.example.test:80", "CONNECT elsewhere.example.test:8443", "POST (no host)", "(a request it can't read)", "CONNECT ….example.test:443"]);
  });

  test("an address is public only if the internet's: never loopback, private, shared, link-local, reserved or a test range", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"]) expect([ip, publicAddress(ip)]).toEqual([ip, true]);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.248.1", "192.168.0.1", [100, 64, 0, 1].join("."), "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255", "192.0.2.10", "198.51.100.7", "203.0.113.9", "198.18.0.1", "::1", "::", "fe80::1", "fd00::1", "fc12::3", "ff02::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2001:db8::1", "2002:a00:1::1", "2001::1", "not-an-address", "localhost"]) {
      expect([ip, publicAddress(ip)]).toEqual([ip, false]);
    }
  });
});

describe("the install's check", () => {
  const python = Bun.which("python3");
  // (An async spawn with its limit, as every test's: bench/spawned.ts.)
  const check = async (args: string[], lock = "") => {
    const run = await spawned([python!, "-I", "-c", INSTALL_CHECK_PY, ...args], { env: { PATH: process.env.PATH ?? "", LOCK: lock } });
    return { code: run.exitCode, out: new TextDecoder().decode(run.stdout).trim(), err: new TextDecoder().decode(run.stderr).trim() };
  };
  const integrity = (c: string) => `sha512-${c.repeat(86)}==`;

  /** An npm install's tree, as npm leaves it: its lockfile, its package's package.json, its bin. */
  function npmTree(lock: Record<string, unknown>, bin: unknown = { "mcp-server-everything": "dist/index.js" }): string {
    const root = scratch();
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: lock }));
    mkdirSync(join(root, "node_modules", "@modelcontextprotocol", "server-everything"), { recursive: true });
    writeFileSync(join(root, "node_modules", "@modelcontextprotocol", "server-everything", "package.json"), JSON.stringify({ name: pkg.name, bin }));
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", ".bin", "mcp-server-everything"), "");
    return root;
  }
  const good = {
    "": { name: "invincible-mcp-package" },
    "node_modules/@modelcontextprotocol/server-everything": { version: "2.4.0", resolved: "https://registry.npmjs.org/@modelcontextprotocol/server-everything/-/server-everything-2.4.0.tgz", integrity: integrity("A") },
    "node_modules/zod": { version: "4.1.0", resolved: "https://registry.npmjs.org/zod/-/zod-4.1.0.tgz", integrity: integrity("B") },
  };

  test.if(!!python)("npm: what it installed is the version and digest reviewed, every dependency the registry's with its digest: its lock and command", async () => {
    const run = await check(["npm", npmTree(good), pkg.name, "2.4.0", integrity("A"), ""]);
    expect(run.code).toBe(0);
    const found = JSON.parse(run.out.split("\n").at(-1)!);
    expect(found.command).toBe("mcp-server-everything");
    expect(found.lock.packages).toBe(2);
    expect(found.lock.digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Made again from the lock kept: the same lockfile, of the same digest, and no other version than the one it names.
    const again = scratch();
    expect((await check(["npm-unpack", again, pkg.name, "2.4.0"], found.pins)).code).toBe(0);
    expect((await check(["npm-lock", again, pkg.name, "2.4.0", integrity("A")])).code).toBe(0);
    expect(JSON.parse(readFileSync(join(again, "package.json"), "utf8")).dependencies).toEqual({ [pkg.name]: "2.4.0" });
    expect((await check(["npm-unpack", scratch(), pkg.name, "2.4.0"], "not a lock")).code).toBe(1);
    // The same tree is the same lock; a dependency of another digest is another.
    expect(JSON.parse((await check(["npm", npmTree(good), pkg.name, "2.4.0", integrity("A"), ""])).out).lock.digest).toBe(found.lock.digest);
    const moved = { ...good, "node_modules/zod": { ...good["node_modules/zod"], integrity: integrity("C") } };
    expect(JSON.parse((await check(["npm", npmTree(moved), pkg.name, "2.4.0", integrity("A"), ""])).out).lock.digest).not.toBe(found.lock.digest);
  });

  test.if(!!python)("npm: a digest mismatch is refused (exit 3), and so is another version", async () => {
    const run = await check(["npm", npmTree(good), pkg.name, "2.4.0", integrity("Z"), ""]);
    expect([run.code, run.err]).toEqual([3, expect.stringContaining("digest mismatch")]);
    expect((await check(["npm", npmTree(good), pkg.name, "2.4.1", integrity("A"), ""])).code).toBe(3);
  });

  test.if(!!python)("npm: a dependency from anywhere but the registry, or without a sha512 digest, is refused", async () => {
    const git = { ...good, "node_modules/zod": { version: "4.1.0", resolved: "git+ssh://git@github.com/colinhacks/zod.git#abc", integrity: integrity("B") } };
    expect((await check(["npm", npmTree(git), pkg.name, "2.4.0", integrity("A"), ""])).code).toBe(1);
    const sha1 = { ...good, "node_modules/zod": { ...good["node_modules/zod"], integrity: "sha1-AAAAAAAAAAAAAAAAAAAAAAAAAAA=" } };
    expect((await check(["npm", npmTree(sha1), pkg.name, "2.4.0", integrity("A"), ""])).code).toBe(1);
    const linked = { ...good, "node_modules/zod": { link: true, resolved: "../zod" } };
    expect((await check(["npm", npmTree(linked), pkg.name, "2.4.0", integrity("A"), ""])).code).toBe(1);
  });

  test.if(!!python)("what it reads is read in time that grows as it does: 2 MB of escapes in a string that never ends is refused at once", async () => {
    const root = npmTree(good);
    writeFileSync(join(root, "node_modules", "@modelcontextprotocol", "server-everything", "package.json"), `{"bin":"${'\\"'.repeat(1_000_000)}`);
    const began = performance.now();
    const run = await check(["npm", root, pkg.name, "2.4.0", integrity("A"), ""]);
    expect([run.code, run.err]).toEqual([1, `${pkg.name} has no package.json`]);
    expect(performance.now() - began).toBeLessThan(4_000);
  });

  test.if(!!python)("what it reads nested thousands deep is refused in its own words, never as a trace", async () => {
    const deep = `{"bin":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
    const root = npmTree(good);
    writeFileSync(join(root, "node_modules", "@modelcontextprotocol", "server-everything", "package.json"), deep);
    const run = await check(["npm", root, pkg.name, "2.4.0", integrity("A"), ""]);
    expect([run.code, run.err]).toEqual([1, "what it installed holds JSON nested too deep to read"]);
  });

  test.if(!!python)("npm: its command is one of its bins, named when it has several", async () => {
    const several = { a: "a.js", b: "b.js" };
    expect((await check(["npm", npmTree(good, several), pkg.name, "2.4.0", integrity("A"), ""])).err).toContain("name the one to start");
    expect((await check(["npm", npmTree(good), pkg.name, "2.4.0", integrity("A"), "other"])).err).toContain("has no command other");
    expect((await check(["npm", npmTree(good, null), pkg.name, "2.4.0", integrity("A"), ""])).err).toContain("no command to start");
  });

  test.if(!!python)("PyPI: the wheel fetched is the one reviewed, by its sha256; then pip's report holds every dependency to PyPI's files", async () => {
    const dl = scratch();
    const file = "mcp_server_fetch-2026.11.27-py3-none-any.whl";
    writeFileSync(join(dl, file), "wheel bytes");
    const sha = new Bun.CryptoHasher("sha256").update("wheel bytes").digest("hex");
    expect((await check(["wheel", dl, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`, file])).code).toBe(0);
    const mismatch = await check(["wheel", dl, "mcp-server-fetch", "2026.11.27", `sha256:${"0".repeat(64)}`, file]);
    expect([mismatch.code, mismatch.err]).toEqual([3, expect.stringContaining("digest mismatch")]);
    expect((await check(["wheel", dl, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`, "other-1.0-py3-none-any.whl"])).code).toBe(3);

    const root = scratch();
    const info = join(root, "venv", "lib", "python3.13", "site-packages", "mcp_server_fetch-2026.11.27.dist-info");
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, "entry_points.txt"), "[console_scripts]\nmcp-server-fetch = mcp_server_fetch:main\n");
    mkdirSync(join(root, "venv", "bin"), { recursive: true });
    writeFileSync(join(root, "venv", "bin", "mcp-server-fetch"), "");
    const report = (items: unknown[]) => {
      const at = join(scratch(), "report.json");
      writeFileSync(at, JSON.stringify({ version: "1", install: items }));
      return at;
    };
    const top = { metadata: { name: "mcp-server-fetch", version: "2026.11.27" }, download_info: { url: `file:///tmp/dl/${file}`, archive_info: {} } };
    const dep = { metadata: { name: "httpx", version: "0.28.1" }, download_info: { url: "https://files.pythonhosted.org/packages/x/httpx-0.28.1-py3-none-any.whl", archive_info: { hashes: { sha256: "c".repeat(64) } } } };
    const req = () => join(scratch(), "requirements.txt");
    const lock = (at: string, items: unknown[]) => check(["pypi-lock", at, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`, file, report(items)]);
    const at = req();
    expect((await lock(at, [top, dep])).code).toBe(0);
    expect(readFileSync(at, "utf8")).toBe(`httpx==0.28.1 --hash=sha256:${"c".repeat(64)}\nmcp-server-fetch==2026.11.27 --hash=sha256:${sha}\n`);
    const ok = await check(["pypi", root, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`, "", at]);
    expect([ok.code, ok.err]).toEqual([0, ""]);
    const found = JSON.parse(ok.out);
    expect(found).toEqual({ lock: { digest: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), packages: 2 }, command: "mcp-server-fetch", pins: expect.any(String) });
    // Made again from the lock kept: the same packages, or nothing.
    const again = req();
    expect((await check(["pypi-unpack", again, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`], found.pins)).code).toBe(0);
    expect(readFileSync(again, "utf8")).toBe(readFileSync(at, "utf8"));
    expect((await check(["pypi-unpack", again, "mcp-server-fetch", "2026.11.27", `sha256:${"0".repeat(64)}`], found.pins)).code).toBe(3);
    const evil = Buffer.from(Bun.gzipSync(Buffer.from(`--index-url https://evil.example.test\nmcp-server-fetch==2026.11.27 --hash=sha256:${sha}\n`))).toString("base64");
    expect((await check(["pypi-unpack", again, "mcp-server-fetch", "2026.11.27", `sha256:${sha}`], evil)).code).toBe(1);
    const elsewhere = { ...dep, download_info: { url: "https://pypi.example.test/httpx.whl", archive_info: { hashes: { sha256: "c".repeat(64) } } } };
    // An sdist by its address (a dependency may name one) would have built, which runs its code.
    const built = { ...dep, download_info: { url: "https://files.pythonhosted.org/packages/x/httpx-0.28.1.tar.gz", archive_info: dep.download_info.archive_info } };
    const unhashed = { ...dep, download_info: { url: dep.download_info.url, archive_info: {} } };
    for (const item of [elsewhere, built, unhashed]) expect((await lock(req(), [top, item])).code).toBe(1);
  });
});

test("a name is the internet's only where every address it has is, and none is this node's own", async () => {
  const at = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  const own = () => [{ address: "8.8.4.4", cidr: "8.8.4.4/24" }];
  for (const [addresses, is] of [[["1.1.1.1"], true], [["1.1.1.1", "10.0.0.1"], false], [["8.8.4.9"], false], [["127.0.0.1"], false], [[], false]] as const) {
    expect([addresses, await publicName("cdn.example.test", { lookup: at(...addresses), own })]).toEqual([addresses, is]);
  }
  expect(await publicName("gone.example.test", { lookup: () => Promise.reject(new Error("no such name")), own })).toBe(false);
});
