import type { PackageConnectorView, PackageReviewView, PackageSandboxView, PackageToolClass, RegistryServerView } from "@invincible/core";
import type { IconName } from "../ui/icons.ts";

/*
 * MCP servers shipped as packages, in words (pure: no DOM): what views/packages.ts says of a registry's server, a
 * package's review and its sandbox.
 */

type Tone = "ok" | "warn" | "danger" | "info" | "neutral";

/** A package as you'd name it: npm:@x/y@1.0.0, pypi:x==1.0, oci:ghcr.io/x/y:1.0. */
export function packageRef(p: { registry: string; name: string; version: string }): string {
  return `${p.registry}:${p.name}${p.registry === "pypi" ? "==" : p.registry === "oci" ? ":" : "@"}${p.version}`;
}

export const REGISTRY_NAMES: Record<string, string> = { npm: "npm", pypi: "PyPI", oci: "OCI image" };

/** Who publishes it, as the registry checked: a GitHub account's sign-in, or a domain's. */
export function publisherWords(publisher: RegistryServerView["publisher"]): { label: string; title: string } {
  return publisher.verified === "github"
    ? { label: `GitHub · ${publisher.who}`, title: `The registry took ${publisher.namespace} only from the GitHub account ${publisher.who}, signed in.` }
    : { label: publisher.who, title: `The registry took ${publisher.namespace} only from whoever controls ${publisher.who} (its DNS, or a file it serves).` };
}

/** How it runs: hosted (reached where it is) and the packages it ships (each in a sandbox of its own here). */
export function waysOf(server: RegistryServerView): { label: string; icon: IconName; tone: Tone }[] {
  return [
    ...(server.remotes.length ? [{ label: "Hosted", icon: "globe" as IconName, tone: "info" as Tone }] : []),
    ...[...new Set(server.packages.filter((p) => p.pinned).map((p) => p.registry))].map((r) => ({ label: `${REGISTRY_NAMES[r] ?? r} · sandboxed`, icon: "sandbox" as IconName, tone: "ok" as Tone })),
  ];
}

/** A connector id from a registry server's name: its last part, without the usual server-/-mcp. */
export function idFor(name: string): string {
  const last = (name.split("/")[1] ?? name).toLowerCase();
  const trimmed = last.replace(/^(mcp-server-|server-|mcp-)/, "").replace(/(-mcp-server|-mcp|-server)$/, "");
  const id = trimmed.replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40);
  // (Its end's hyphens, counted from the end: a regex that looks for them at every one before is quadratic.)
  let end = id.length;
  while (end > 0 && id[end - 1] === "-") end--;
  return id.slice(0, end) || "server";
}

/** What it may reach, in words: nothing at all, or these origins through the node's proxy. */
export function reachWords(reach: readonly string[]): { label: string; tone: Tone; icon: IconName; explain: string } {
  if (!reach.length) return { label: "No network", tone: "ok", icon: "isolated", explain: "It has no network at all: no internet, not this machine, not your network." };
  const hosts = reach.map((o) => o.replace(/^https:\/\//, ""));
  return { label: hosts.length === 1 ? `Only ${hosts[0]}` : `${hosts.length} origins`, tone: "warn", icon: "globe", explain: `It reaches ${hosts.join(", ")} through the node's proxy, at public addresses alone, and nothing else.` };
}

export const SANDBOX_STATE: Record<PackageSandboxView["state"], { label: string; tone: Tone; live?: boolean }> = {
  running: { label: "Running", tone: "ok", live: true },
  starting: { label: "Starting", tone: "info", live: true },
  stopped: { label: "Stopped", tone: "neutral" },
  failed: { label: "Didn't start", tone: "danger" },
};

/** Its caps, in a line. */
export const capsWords = (limits: PackageConnectorView["limits"]): string => `${limits.cpus} CPU · ${limits.memoryMb} MB · stops after ${limits.idleMinutes} idle min`;

/** A digest shortened for a glance (the whole one stays a tooltip away). */
export const shortDigest = (digest: string): string => (digest.length > 28 ? `${digest.slice(0, 20)}…${digest.slice(-6)}` : digest);

/** What an image runs: its Entrypoint, then your arguments, or its Cmd where you give none. Each part as it is shown. */
export function runsParts(runs: NonNullable<PackageReviewView["runs"]>, args: readonly string[]): { parts: string[]; note: string } {
  const own = args.length ? [] : runs.cmd;
  const parts = [...runs.entrypoint, ...own].map(argText);
  const yours = runs.cmd.length ? " (its Cmd isn't run)" : "";
  const note = args.length
    ? runs.entrypoint.length
      ? `Its image's Entrypoint, then your arguments${yours}.`
      : `Your arguments${yours}.`
    : !parts.length
      ? "Nothing its image says."
      : `Its image's ${[runs.entrypoint.length ? "Entrypoint" : null, own.length ? "Cmd" : null].filter(Boolean).join(" and ")}.`;
  return { parts, note };
}

/** An argument as it is shown: in quotes, with its spaces as many as they are (a page shows a run of them as one). */
export const argText = (arg: string): string => JSON.stringify(arg).replace(/ (?= )|^" | "$/g, (run) => run.replace(" ", "\u00a0"));

/** What an update changes, each in a few words. */
export function changeWords(changes: NonNullable<PackageReviewView["changes"]>): string[] {
  return [
    changes.version ? `Version ${changes.version[0]} → ${changes.version[1]}` : null,
    changes.digest ? "A new digest: other code" : null,
    changes.lock ? "Other dependencies" : null,
    changes.command ? `Started by ${changes.command[1] ?? "its own command"}, not ${changes.command[0] ?? "its own command"}` : null,
    // (Each in quotes, whole: one with a space in it isn't two.)
    changes.args ? `Its arguments: ${changes.args[1].map(argText).join(" ") || "none"} (were ${changes.args[0].map(argText).join(" ") || "none"})` : null,
    changes.limits ? "Other caps" : null,
    ...changes.reach.added.map((o) => `Reaches ${o.replace(/^https:\/\//, "")} too`),
    ...changes.reach.removed.map((o) => `No longer reaches ${o.replace(/^https:\/\//, "")}`),
    ...changes.env.added.map((e) => `Takes ${e} too`),
    ...changes.env.removed.map((e) => `No longer takes ${e}`),
    ...changes.env.changed.map((e) => `${e} is another secret, or optional where it wasn't`),
    ...changes.added.map((t) => `${t} is new`),
    ...changes.changed.map((t) => `${t} isn't what you reviewed`),
    ...changes.removed.map((t) => `${t} is gone`),
  ].filter((w): w is string => w !== null);
}

/**
 * The classes a yes to a review sends: `from`, what the chooser began from (the classes shown, or the claims taken), with
 * what you picked there since over it; each only where it isn't the class the review shows.
 */
export function chosenClasses(tools: Pick<PackageReviewView["tools"][number], "name" | "class" | "claims">[], from: Record<string, PackageToolClass>, picked: Record<string, PackageToolClass>): Record<string, PackageToolClass> {
  return Object.fromEntries(
    tools.flatMap((t) => {
      const chosen = picked[t.name] ?? from[t.name] ?? t.class;
      return chosen === t.class ? [] : [[t.name, chosen]];
    }),
  );
}

/**
 * How a hosted server found in the registry takes its key, as the registry says of its headers: a secret Authorization
 * header is a bearer key, another secret header a key in it; none said, none asked (its address answering 401 says
 * otherwise, and Add an MCP server says what to choose then).
 */
export function remoteAuth(remote: RegistryServerView["remotes"][number]): { auth: "none" | "bearer" | "header"; header?: string } {
  const secret = remote.headers.find((h) => h.secret);
  if (!secret) return { auth: "none" };
  return /^authorization$/i.test(secret.name) ? { auth: "bearer" } : { auth: "header", header: secret.name };
}
