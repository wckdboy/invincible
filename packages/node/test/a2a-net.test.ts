import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawned } from "../../../bench/spawned.ts";
import { atAddress, connects, events, open, ownLinks } from "../src/a2a/net.ts";

/** A response whose body comes in these pieces, and how many were asked for. */
function pieces(next: (i: number) => string | null) {
  let asked = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const piece = next(asked++);
      if (piece === null) return controller.close();
      controller.enqueue(new TextEncoder().encode(piece));
    },
  });
  return { response: new Response(body), asked: () => asked };
}
const OPTS = { eventCap: 1024 * 1024, totalCap: 16 * 1024 * 1024, idleMs: 10_000 };
const all = async (response: Response) => {
  const out: string[] = [];
  for await (const event of events(response, OPTS)) out.push(event);
  return out;
};

describe("a stream of server-sent events", () => {
  test("is read as they come, however its lines are cut and ended, comments passed over", async () => {
    const said = ": beat\n\ndata: one\r\n\r\nevent: x\ndata: two\ndata: lines\n\ndata:three\n";
    for (const at of [1, 2, 3, 7, 1000]) {
      expect([at, await all(pieces((i) => said.slice(i * at, (i + 1) * at) || null).response)]).toEqual([at, ["one", "two\nlines", "three"]]);
    }
  });

  test("an event's lines are bounded together, not one by one: past its cap it is refused, the rest unread", async () => {
    const line = `data: ${"x".repeat(1018)}\n`;
    const p = pieces((i) => (i < 8 * 1024 ? line : null));
    await expect(all(p.response)).rejects.toThrow("larger than one may be");
    expect(p.asked()).toBeLessThan(1100);
  });

  test("a line that never ends is refused at the same cap", async () => {
    const p = pieces((i) => (i < 8 * 1024 ? "x".repeat(1024) : null));
    await expect(all(p.response)).rejects.toThrow("larger than one may be");
    expect(p.asked()).toBeLessThan(1100);
  });
});

describe("a call", () => {
  test("goes to the address that was checked, whatever its host would resolve to by then", async () => {
    const went: { url: string; host: string | null; name: string | undefined }[] = [];
    const fetched = (async (input: string | URL | Request, init?: RequestInit & { tls?: { serverName?: string } }) => {
      went.push({ url: String(input), host: new Headers(init?.headers).get("host"), name: init?.tls?.serverName });
      return new Response("ok");
    }) as unknown as typeof fetch;
    let asked = 0;
    // (Resolved once, as it is judged: a second answer, inside, would never be asked for.)
    const resolve = async () => (asked++ === 0 ? ["203.0.113.9"] : ["10.0.0.5"]);
    await open("https://agent.example.test:8443/rpc?x=1", { method: "POST" }, { fetch: fetched, resolve, yours: false, timeoutMs: 1000 });
    expect(went).toEqual([{ url: "https://203.0.113.9:8443/rpc?x=1", host: "agent.example.test:8443", name: "agent.example.test" }]);
    expect(asked).toBe(1);
    await open("https://v6.example.test/", {}, { fetch: fetched, resolve: async () => ["2000::7"], yours: false, timeoutMs: 1000 });
    expect(went[1]).toEqual({ url: "https://[2000::7]/", host: "v6.example.test", name: "v6.example.test" });
    expect(atAddress(new URL("http://127.0.0.1:80/x"), "127.0.0.1", {}).init).not.toHaveProperty("tls");
  });

  test("to a host one of whose addresses may not be called is refused, whatever the others are and in whatever order: nothing goes", async () => {
    let went = 0;
    const fetched = (async () => (went++, new Response("ok"))) as unknown as typeof fetch;
    const call = (addresses: string[], yours = false) => open("https://agent.example.test/", {}, { fetch: fetched, resolve: async () => addresses, yours, connects: async () => true, timeoutMs: 1000 }).then(() => "went", (e: Error) => e.message);
    const cases: [string[], boolean][] = [[["203.0.113.9", "10.0.0.5"], false], [["10.0.0.5", "203.0.113.9"], false], [["203.0.113.9", "fd00::1"], false], [["203.0.113.9", "127.0.0.1"], false], [["203.0.113.9", "169.254.169.254"], true], [["10.0.0.5", "fe80::1"], true]];
    for (const [addresses, yours] of cases) expect([addresses, await call(addresses, yours)]).toEqual([addresses, expect.stringContaining("resolves to")]);
    expect(went).toBe(0);
    expect([await call(["203.0.113.9", "10.0.0.5"], true), went]).toEqual(["went", 1]);
  });

  test("to a host on a network this computer is on is refused, its own address too, whatever kind of address it has, unless you said it is on your network (S10)", async () => {
    let went = 0;
    const fetched = (async () => (went++, new Response("ok"))) as unknown as typeof fetch;
    // (A LAN's hosts have global addresses in IPv6; a server's neighbours, in IPv4.)
    const links = () => ["2000:0:1:2:aaaa::1/64", "203.0.113.5/29", "127.0.0.1/8"];
    const call = (addresses: string[], yours = false) => open("https://agent.example.test/", {}, { fetch: fetched, resolve: async () => addresses, yours, links, connects: async () => true, timeoutMs: 1000 }).then(() => "went", (e: Error) => e.message);
    for (const address of ["2000:0:1:2::99", "2000:0:1:2:aaaa::1", "203.0.113.5", "203.0.113.6", "64:ff9b::203.0.113.6"]) expect([address, await call([address])]).toEqual([address, expect.stringContaining("a network this computer is on")]);
    // (Carried in an IPv6 one but by NAT64's own prefix, it is never called, on a network of yours or not, whatever you said: L4.)
    for (const address of ["::ffff:203.0.113.6", "::203.0.113.6", "::ffff:0:203.0.113.6", "2002:cb00:7106::1", "64:ff9b:1::203.0.113.9", "2001:db8::1", "3fff::1", "192.88.99.1", "100::1"]) {
      for (const yours of [false, true]) expect([address, yours, await call([address], yours)]).toEqual([address, yours, expect.stringContaining("a reserved address")]);
    }
    expect(await call(["198.51.100.7", "203.0.113.6"])).toContain("a network this computer is on");
    expect(went).toBe(0);
    expect([await call(["2000:0:1:2::99"], true), await call(["203.0.113.6"], true), await call(["203.0.113.9"]), await call(["2000:0:1:3::99"]), await call(["64:ff9b::203.0.113.9"]), await call(["64:ff9b::203.0.113.6"], true), await call(["64:ff9b::203.0.113.9", "203.0.113.9"])]).toEqual(Array(7).fill("went"));
    // (One address that may not be called refuses them all, the one NAT64 carries among them.)
    expect(await call(["203.0.113.9", "64:ff9b::10.0.0.5"])).toContain("a private address");
    // (And what this computer's own interfaces say is read, where a test says nothing.)
    const own = ownLinks();
    expect(own.length).toBeGreaterThan(0);
    for (const cidr of own) expect(cidr).toMatch(/^[0-9a-f.:]+\/\d{1,3}$/);
    expect(own.some((cidr) => cidr.startsWith("127."))).toBe(true);
  });

  test("a prefix that is everything is no network of this computer's", async () => {
    const fetched = (async () => new Response("ok")) as unknown as typeof fetch;
    const call = (links: string[]) => open("https://agent.example.test/", {}, { fetch: fetched, resolve: async () => ["203.0.113.9"], yours: false, links: () => links, timeoutMs: 1000 }).then(() => "went", (e: Error) => e.message);
    expect(await call(["10.8.0.1/0", "fd00::1/0", "10.8.0.1/4"])).toBe("went");
  });

  test("that asks or changes something is made on a connection of its own, as every such send is; one that reads may use one kept", async () => {
    let sockets = 0;
    const server = createServer((socket) => {
      sockets++;
      socket.on("error", () => {});
      socket.on("data", (d) => {
        if (!/^(GET|POST) /.test(d.toString())) return;
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const go = async (init: RequestInit) => (await (await open(url, init, { fetch, resolve: async () => ["127.0.0.1"], yours: true, timeoutMs: 3000 })).text());
    try {
      for (const init of [{ method: "POST", body: "{}" }, { method: "POST", body: "{}" }]) expect(await go(init)).toBe("ok");
      expect(sockets).toBe(2);
      for (let i = 0; i < 3; i++) expect(await go({ method: "GET" })).toBe("ok");
      expect(sockets).toBe(3);
    } finally {
      server.close();
    }
  });

  test("is made once, to the first of its addresses that takes a connection, IPv4 first and four at most: a failure is never tried again, whatever it is called", async () => {
    const went: string[] = [];
    const asked: string[] = [];
    const failing = (code: string | null) =>
      (async (input: string) => {
        went.push(new URL(input).hostname);
        if (code) throw Object.assign(new TypeError("no"), { code });
        return new Response("ok");
      }) as unknown as typeof fetch;
    const call = (code: string | null, addresses: string[], takes: string[] | "all" = "all") => {
      went.length = asked.length = 0;
      const connects = async (address: string, port: number) => (asked.push(`${address} ${port}`), takes === "all" || takes.includes(address));
      return open("https://agent.example.test:8443/", { method: "POST", body: "once" }, { fetch: failing(code), connects, resolve: async () => addresses, yours: false, links: () => [], timeoutMs: 1000 }).then((r) => r.text(), (e: Error) => e.message);
    };
    const many = ["2000::1", "203.0.113.1", "203.0.113.2", "2000::2"];
    expect([await call(null, many), [...went], [...asked]]).toEqual(["ok", ["203.0.113.1"], ["203.0.113.1 8443"]]);
    expect([await call(null, many, ["2000::2", "2000::1"]), [...went], asked.length]).toEqual(["ok", ["[2000::1]"], 3]);
    expect([await call(null, many, ["203.0.113.2"]), [...went]]).toEqual(["ok", ["203.0.113.2"]]);
    // (None takes one: it is made to the first all the same, as where a proxy is the only way out.)
    expect([await call(null, many, []), [...went], asked.length]).toEqual(["ok", ["203.0.113.1"], 4]);
    // (Whatever a failure is called, by whichever version: it may have come after the words went.)
    for (const code of ["ConnectionRefused", "ECONNREFUSED", "FailedToOpenSocket", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "ConnectionClosed", "ERR_TLS_CERT_ALTNAME_INVALID"]) expect([code, await call(code, many), [...went]]).toEqual([code, `agent.example.test:8443 couldn't be reached (${code})`, ["203.0.113.1"]]);
    // (One address: nothing is asked of it first.)
    expect([await call(null, ["203.0.113.1"]), [...went], [...asked]]).toEqual(["ok", ["203.0.113.1"], []]);
    await call(null, Array.from({ length: 50 }, (_, i) => `203.0.113.${i + 1}`), []);
    expect(asked).toHaveLength(4);
  });

  test("whether an address takes a connection is found by making one and letting it go, with nothing sent on it, in its time", async () => {
    let heard = 0;
    let bytes = 0;
    const server = createServer((socket) => {
      heard++;
      socket.on("error", () => {});
      socket.on("data", (d) => (bytes += d.length));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const never = new AbortController().signal;
    expect(await connects("127.0.0.1", port, never)).toBe(true);
    // (Told to end before it began, it asks nothing; and where it goes is an address, never a name.)
    const stopped = new AbortController();
    stopped.abort();
    expect([await connects("127.0.0.1", port, stopped.signal), await connects("localhost", port, never)]).toEqual([false, false]);
    for (const end = Date.now() + 10_000; !heard && Date.now() < end; ) await Bun.sleep(5);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect([heard, bytes]).toEqual([1, 0]);
    expect(await connects("127.0.0.1", port, never)).toBe(false);
  });

  test("never goes to the name: an address the call can't be made to as it is written refuses it (F2)", async () => {
    const went: string[] = [];
    const fetched = (async (input: string) => (went.push(new URL(input).hostname), new Response("ok"))) as unknown as typeof fetch;
    const call = (address: string) => open("https://agent.example.test/", {}, { fetch: fetched, resolve: async () => [address], yours: true, links: () => [], connects: async () => true, timeoutMs: 1000 }).then(() => "went", (e: Error) => e.message);
    for (const address of ["fd00::1%en0", "fd00::1%25en0"]) expect([address, await call(address)]).toEqual([address, expect.stringContaining("can't be called")]);
    for (const address of ["2000::1%en0", "2000::1%25en0"]) expect([address, await call(address)]).toEqual([address, expect.stringContaining("a reserved address")]);
    expect(went).toEqual([]);
    expect([await call("fd00::1"), await call("2000::1"), await call("203.0.113.9"), went]).toEqual(["went", "went", "went", ["[fd00::1]", "[2000::1]", "203.0.113.9"]]);
  });

  test("over plain http is refused while a proxy would take it, with whatever it carries; over https a proxy is asked for the address that was checked (F6)", async () => {
    const lines: string[] = [];
    const proxy = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (d) => (lines.push(d.toString()), socket.end("HTTP/1.1 502 no\r\n\r\n")));
    });
    const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("direct") });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const at = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const script = `import { open } from ${JSON.stringify(join(import.meta.dir, "../src/a2a/net.ts"))};
      const go = (url, resolve) => open(url, { headers: { authorization: "Bearer fake-proxied-key" } }, { fetch, resolve: async () => resolve, yours: true, timeoutMs: 3000 }).then((r) => r.text(), (e) => e.message);
      // (Nothing here is called but this machine: the https one's address is a port of it nothing listens on.)
      console.log(JSON.stringify([await go("http://localhost:${target.port}/", ["127.0.0.1"]), process.env.HTTPS ? await go("https://agent.example.test:9/", ["127.0.0.1"]) : null]));
      process.exit(0);`;
    // (Many lists in one child, each set as it is asked: the rule reads the environment as it is.)
    const lists = `import { atAddress } from ${JSON.stringify(join(import.meta.dir, "../src/a2a/net.ts"))};
      const said = JSON.parse(process.env.LISTS).map((list) => ["NO_PROXY", "no_proxy"].map((name) => {
        delete process.env.NO_PROXY;
        delete process.env.no_proxy;
        process.env[name] = list;
        try { return atAddress(new URL("http://127.0.0.1:${target.port}/"), "127.0.0.1", {}).url && "straight"; } catch { return "refused"; }
      }).join(" "));
      console.log(JSON.stringify(said));`;
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)));
    const run = async (env: Record<string, string>): Promise<string[]> => {
      const child = await spawned([process.execPath, "-e", script], { env: { ...clean, ...env }, timeout: 20_000 });
      return JSON.parse(child.stdout.toString()) as string[];
    };
    try {
      // (By the environment alone, whatever this Bun does with each: 1.4.2 reads no ALL_PROXY and takes no range in
      // NO_PROXY, 1.4.4 reads both, and either goes by `no_proxy` where the two lists differ.)
      const port = `127.0.0.1:${target.port}`;
      const refused: Record<string, string>[] = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].flatMap((name) => [
        { [name]: at },
        { [name]: at, NO_PROXY: "localhost" },
        { [name]: at, no_proxy: "localhost,example.test" },
        { [name]: at, NO_PROXY: "127.0.0.0/8" },
        { [name]: at, NO_PROXY: "127.0.0.2,127.0.0.1:1" },
        { [name]: at, NO_PROXY: "127.0.0.1", no_proxy: "localhost" },
        { [name]: at, NO_PROXY: "localhost", no_proxy: "127.0.0.1" },
      ]);
      // (A NO_PROXY with anything but hosts, ports, commas and blanks in it names nothing: a space of another kind isn't one
      // that is trimmed, and what one reader takes off another doesn't; L1.)
      const odd = ["\u00a0", "\ufeff", "\u2003", "\u3000", "\u0085", "\u2028", "\v", "\f", "\r", "\n", "\u200b", "\u007f"].flatMap((char) => [`${char}127.0.0.1`, `127.0.0.1${char}`, `x,127.0.0.1${char}`, `${char}*`, `x${char},127.0.0.1`]);
      odd.push("127.0.0.1,\u00e9", "127.0.0.1;x", "127.0.0.1 x", "127.0 .0.1", "127.0.0.\t1", '*"', "\uff11\uff12\uff17.0.0.1");
      for (const list of ["127.0.0.1\u00a0", "\ufeff*", "127.0.0.1,\u00e9"]) refused.push({ HTTP_PROXY: at, NO_PROXY: list }, { ALL_PROXY: at, no_proxy: list });
      refused.push({ HTTP_PROXY: at, NO_PROXY: "127.0.0.1\u00a0", no_proxy: "127.0.0.1" });
      refused.push({ ALL_PROXY: at, HTTP_PROXY: "" }, { HTTP_PROXY: at, ALL_PROXY: "" }, { ALL_PROXY: "socks5://127.0.0.1:1" });
      const each = async (envs: Record<string, string>[]) => {
        const said: [Record<string, string>, string | null][] = [];
        for (let i = 0; i < envs.length; i += 6) said.push(...(await Promise.all(envs.slice(i, i + 6).map(async (env): Promise<[Record<string, string>, string | null]> => [env, (await run(env))[0]!]))));
        return said;
      };
      const asked = await spawned([process.execPath, "-e", lists], { env: { ...clean, HTTP_PROXY: at, LISTS: JSON.stringify(["127.0.0.1", "*", ...odd]) }, timeout: 20_000 });
      expect(JSON.parse(asked.stdout.toString())).toEqual(["straight straight", "straight straight", ...odd.map(() => "refused refused")]);
      expect(await each(refused)).toEqual(refused.map((env) => [env, expect.stringContaining("through a proxy")]));
      expect(lines.join("")).not.toContain("fake-proxied-key");
      expect(lines).toEqual([]);
      // (Named in NO_PROXY as it is called, it goes straight there; so it does with none set.)
      const straight: Record<string, string>[] = [{}, { HTTP_PROXY: "", ALL_PROXY: "" }, { HTTPS_PROXY: "", https_proxy: "" }, ...["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].flatMap((name) => [{ [name]: at, NO_PROXY: "127.0.0.1" }, { [name]: at, no_proxy: `x, ${port}` }, { [name]: at, NO_PROXY: "*" }, { [name]: at, NO_PROXY: "127.0.0.1", no_proxy: "*" }, { [name]: at, NO_PROXY: "  127.0.0.1 ,\tx\t,,[::1]:80,10.0.0.0/8,.example.test,_x-y.example.test:*" }])];
      expect(await each(straight)).toEqual(straight.map((env) => [env, "direct"]));
      expect(lines).toEqual([]);
      await run({ HTTPS: "1", HTTPS_PROXY: at });
      // (What the proxy sees of an https call: the address, and nothing it carries.)
      expect(lines.map((l) => l.split("\r\n")[0])).toEqual(["CONNECT 127.0.0.1:9 HTTP/1.1"]);
      // (By ALL_PROXY too, where this Bun reads it: the address or nothing, never the name.)
      await run({ HTTPS: "1", ALL_PROXY: at });
      expect(new Set(lines.map((l) => l.split("\r\n")[0]))).toEqual(new Set(["CONNECT 127.0.0.1:9 HTTP/1.1"]));
      expect(lines.join("")).not.toContain("fake-proxied-key");
    } finally {
      proxy.close();
      target.stop(true);
    }
  }, 60_000);

  // (Certificates made as the test runs, by a fake authority the child trusts as it would the system's; where this machine
  // has no openssl, said as skipped.)
  test.skipIf(!Bun.which("openssl"))("made to an address still says and proves the host's own name in TLS, on a connection of that name's alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-tls-"));
    const ssl = async (...args: string[]) => expect([args[0], (await spawned(["openssl", ...args], { cwd: dir })).exitCode]).toEqual([args[0], 0]);
    try {
      await ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=Fake authority");
      for (const name of ["agent", "bank"]) {
        await ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}.example.test`);
        writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${name}.example.test\n`);
        await ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", `${name}.ext`, "-out", `${name}.pem`);
      }
      writeFileSync(
        join(dir, "child.ts"),
        `import { open } from ${JSON.stringify(join(import.meta.dir, "../src/a2a/net.ts"))};
        const of = (n: string) => ({ key: Bun.file(n + ".key"), cert: Bun.file(n + ".pem") });
        const reached: string[] = [];
        const start = (tls: unknown) => Bun.serve({ hostname: "127.0.0.1", port: 0, tls: tls as never, fetch: (req) => (reached.push(req.headers.get("host")!.split(":")[0]!), new Response("ok")) });
        const call = (server: { port: number }, host: string) => open("https://" + host + ":" + server.port + "/", {}, { fetch, resolve: async () => ["127.0.0.1"], yours: true, timeoutMs: 5000 }).then((r) => r.text(), (e: Error) => e.message.replace(/^.*\\(/, "("));
        const alone = start(of("agent")), both = start([{ serverName: "agent.example.test", ...of("agent") }, { serverName: "bank.example.test", ...of("bank") }]);
        const said = { alone: [] as string[], both: [] as string[], reached };
        for (const host of ["agent", "agent", "bank", "agent"]) said.alone.push(host + " " + (await call(alone, host + ".example.test")));
        for (const host of ["agent", "bank", "agent"]) said.both.push(host + " " + (await call(both, host + ".example.test")));
        console.log(JSON.stringify(said));
        process.exit(0);`,
      );
      const run = async (env: Record<string, string>) => JSON.parse((await spawned([process.execPath, "run", "child.ts"], { cwd: dir, env: { ...process.env, ...env } })).stdout.toString()) as { alone: string[]; both: string[]; reached: string[] };
      const trusted = await run({ NODE_EXTRA_CA_CERTS: join(dir, "ca.pem") });
      // (One certificate: the other name is refused, and nothing of it goes on the connection the first left open.)
      expect(trusted.alone).toEqual(["agent ok", "agent ok", "bank (ERR_TLS_CERT_ALTNAME_INVALID)", "agent ok"]);
      // (Two, chosen by the name said: each proves its own.)
      expect(trusted.both).toEqual(["agent ok", "bank ok", "agent ok"]);
      expect(trusted.reached).toEqual(["agent", "agent", "agent", "agent", "bank", "agent"].map((n) => `${n}.example.test`));
      // (And by an authority that isn't trusted, neither.)
      const untrusted = await run({ NODE_EXTRA_CA_CERTS: "" });
      expect([...untrusted.alone, ...untrusted.both].filter((line) => line.endsWith(" ok"))).toEqual([]);
      expect(untrusted.reached).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
