import type { Capabilities } from "../src/capabilities.ts";
import { startDaemon } from "../src/daemon.ts";
import { Home } from "../src/home.ts";

/*
 * A node in a process of its own, for held-port.e2e.test.ts: `<home> <proxied port>`. It says "up", and ends as its input
 * does; one that doesn't start says why as the CLI does (cli.ts), and ends with 1.
 */

const [dir, proxyPort] = process.argv.slice(2);
const capabilities: Capabilities = { os: "linux", arch: "x64", hostname: "held", cores: 4, cpu: "test", memoryGb: 8, hasBattery: false, gpu: [], docker: false, vm: { kvm: false, tools: [] }, tools: [], localModels: [], tailscale: null };
try {
  const daemon = await startDaemon(new Home(dir!), { capabilities, proxyPort: Number(proxyPort), log: () => {}, loopIntervalMs: 60_000, archiveIntervalMs: false, backups: false });
  console.log("up");
  await new Response(Bun.stdin.stream()).text();
  await daemon.stop();
  process.exit(0);
} catch (error) {
  console.error(`invincible: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
