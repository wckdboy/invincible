import { readFileSync } from "node:fs";
import { latestVersion, measureImage, ociDigest, pinPackage, registryServer, searchRegistry } from "../../src/index.ts";

/*
 * One ask of a registry that answers with a body that expands 400 MB (mcp-registry-encoding.test.ts), in a process of its
 * own, so that its memory is only this: prints how it was answered, and the most memory it held past where it began.
 */
const [what, base] = process.argv.slice(2) as [string, string];
const local = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  return fetch(`${base}/${url.host}${url.pathname}${url.search}`, init);
}) as typeof fetch;
const ask: Record<string, () => Promise<unknown>> = {
  search: () => searchRegistry(local, "notes"),
  server: () => registryServer(local, "io.github.example-org/notes"),
  npm: () => pinPackage(local, "npm", "@example/notes-mcp", "1.2.0"),
  "npm-latest": () => latestVersion(local, "npm", "@example/notes-mcp"),
  pypi: () => pinPackage(local, "pypi", "notes-mcp", "1.2.0"),
  image: () => measureImage(local, "ghcr.io/example/notes", process.argv[4]!, { arch: "amd64", allow: async () => true, max: { wire: 64 * 1024 * 1024, unpacked: 100 * 1024 * 1024 } }),
  "oci-token": () => ociDigest(local, "docker.io/example/notes", "1.2.0"),
  // (What the measure is held to: the body as fetch decodes it, all of it.)
  decoded: async () => await (await fetch(base, { headers: { "accept-encoding": "identity" } })).arrayBuffer(),
};
/**
 * The most this process has held, in bytes. On Linux its own high-water mark (VmHWM, which begins anew as a program does): what
 * getrusage says there begins at what the process that spawned it had held, a run of every test among them.
 */
const most = (): number => (process.platform === "linux" ? Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"))![1]) * 1024 : process.resourceUsage().maxRSS * (process.platform === "darwin" ? 1 : 1024));
const before = process.memoryUsage.rss();
let peak = before;
const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);
const said = await ask[what]!().then(() => "it was read", (error: Error) => error.message);
clearInterval(watch);
peak = Math.max(peak, process.memoryUsage.rss(), most());
console.log(JSON.stringify({ said, grewMb: Math.round((peak - before) / 1024 / 1024) }));
