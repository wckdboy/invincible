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
};
const before = process.memoryUsage.rss();
let peak = before;
const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 5);
const said = await ask[what]!().then(() => "it was read", (error: Error) => error.message);
clearInterval(watch);
peak = Math.max(peak, process.memoryUsage.rss(), process.resourceUsage().maxRSS * (process.platform === "darwin" ? 1 : 1024));
console.log(JSON.stringify({ said, grewMb: Math.round((peak - before) / 1024 / 1024) }));
