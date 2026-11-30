import { chownSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, connect as tcp, createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { canonical, type ConnectorPackage, PACKAGE_DEFAULTS, randomBytes, sha256Bytes, utf8 } from "@invincible/core";
import { FORWARD_PY } from "./install-cache.ts";
import { DEFAULT_IMAGE } from "./spec.ts";

/*
 * An MCP server shipped as a package (core's mcp-packages.ts), run in a sandbox of its own: a container of its own on a
 * node whose sandboxes are Docker's, never a process on the host. This module is the boundary, and all of it:
 *
 * - The server's container: no capability, nothing that gains one, a read-only root, a user that isn't root, its caps
 *   (CPU, memory, processes, open files), its own data volume at /data and its package's volume read-only at /pkg; no
 *   bind mount of anything of the host's, ever. Its stdio is the MCP channel, and its env holds its secrets, which the
 *   docker client is given in its own environment and passes by name (`--env NAME`): never on a command line.
 * - Its way out: none (`--network none`) unless it declares origins. Then it shares the network of a way-out container
 *   of its own (the same posture, `--network none` too) whose one process, the reviewed forwarder of the install cache
 *   (FORWARD_PY), passes each connection to 127.0.0.1:3128 to the node's egress proxy on a unix socket in a folder of
 *   that server's own. The proxy opens a tunnel only for `CONNECT host:port` to an origin it declared, and only to a
 *   public address: never this machine, your network, your tailnet or a metadata address (DNS answers checked, then the
 *   address connected to, so a name that resolves somewhere private is refused). Nothing else passes: no plain HTTP, no
 *   other host, no other port.
 * - Its install: a step of its own before it ever runs, with no secret and no way out but its registry (npm's, or PyPI's
 *   and its files'), through the same proxy. npm and pip run no package's scripts (--ignore-scripts; wheels alone), and a
 *   check of the node's (INSTALL_CHECK_PY) holds what they installed to the digest you reviewed, and records every
 *   dependency's digest as one (the lock). Its volume is then the server's, read-only. An image is pulled by its digest.
 */

/** Every container of a package's server carries it (never the agents' sandboxes' own label, which their host reaps by). */
export const MCP_LABEL = "dev.invincible.mcp";
/** Where the server's own forwarder listens, in the network it shares with its way-out container. */
export const MCP_FORWARD_PORT = 3128;
/** Its way-out container's user where the node runs as root (never root, a VM's 1000, nobody, the filler's or a gate's). */
export const MCP_WAY_UID = 65532;
/** The proxy's socket in its folder, mounted read-only at /proxy in the way-out container alone. */
export const MCP_PROXY_SOCKET = "egress.sock";
/**
 * The server's user, and its install's: each its own, from the few no system hands out (systemd's list: 65520 to 65533),
 * never root, the node's usual 1000, a VM's or a gate's. What Linux counts by user (its processes, its locked memory, its
 * message queues, its watches) is never counted with the node's, and a server never owns what it runs from.
 */
export const MCP_SERVER_USER = "65531:65531";
export const MCP_INSTALL_USER = "65530:65530";

/** The most an install may bring in from its registry. */
export const INSTALL_MAX_BYTES = 512 * 1024 * 1024;
/** The registries' own hosts: an install reaches these alone. */
export const INSTALL_HOSTS: Record<"npm" | "pypi", readonly { host: string; port: number }[]> = {
  npm: [{ host: "registry.npmjs.org", port: 443 }],
  pypi: [
    { host: "pypi.org", port: 443 },
    { host: "files.pythonhosted.org", port: 443 },
  ],
};

/** A package's pin (registry, name, version, digest, file) as a short tag: what an install is recorded under. */
export function pinTag(pkg: Pick<ConnectorPackage, "registry" | "name" | "version" | "digest" | "file">): string {
  const pin = { registry: pkg.registry, name: pkg.name, version: pkg.version, digest: pkg.digest, file: pkg.file ?? null };
  return hexOf(sha256Bytes(utf8(canonical(pin))).slice(0, 16));
}
const hexOf = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A node's own part of its volumes' names: two nodes on one Docker (a scratch one beside a live one) never share a connector's. */
const nodeTag = (node: string): string => hexOf(sha256Bytes(utf8(node)).slice(0, 6));
/**
 * A server's data, by its package's origin (core's packageOrigin: its connector's id and the package's name, whatever its
 * version) and which install of it this is: an update keeps it, another package under the same id has another, and so has
 * the same one removed and added again, whichever of those this node has heard of.
 */
export const mcpDataVolume = (node: string, origin: string, install: string): string => `invincible-mcp-${nodeTag(node)}-data-${hexOf(sha256Bytes(utf8(`${origin}\n${install}`)).slice(0, 16))}`;
/** Where one install of a package goes: a volume of its own each time, live once it is checked and recorded, never reused. */
export const mcpInstallVolume = (node: string, id: string, tag: string): string => `invincible-mcp-${nodeTag(node)}-${id}-pkg-${tag}`;
export const mcpContainer = (id: string, role: "server" | "way" | "install", tag: string): string => `invincible-mcp-${id}-${role}-${tag}`;
export const newTag = (): string => hexOf(randomBytes(5));

/** A package's image as it is named (its digest may be an index's: which manifest of it runs here is measured, PulledImage). */
export const imageName = (pkg: Pick<ConnectorPackage, "name" | "digest">): string => `${pkg.name}@${pkg.digest}`;
/** An image on this node as it was measured (models' measureImage): its one manifest, by its own digest, and its labels. */
export interface PulledImage {
  ref: string;
  labels: string[];
}

/** Where an npm package's or a PyPI package's command is, in its volume (as the install check found it). */
export const commandPath = (pkg: Pick<ConnectorPackage, "registry">, command: string): string => (pkg.registry === "npm" ? `/pkg/node_modules/.bin/${command}` : `/pkg/venv/bin/${command}`);

const labelArgs = (id: string, node: string, role: string): string[] => ["--label", `${MCP_LABEL}=${id}`, "--label", `${MCP_LABEL}.node=${node}`, "--label", `${MCP_LABEL}.role=${role}`];

/** Docker keeps nothing of what a container writes (M8): what is read of it is read as it comes, and bounded. */
const UNLOGGED = ["--log-driver", "none"] as const;
/** What every container of a package's server is held to. */
const hardening = (user: string, tmpMb: number): string[] => [
  ...UNLOGGED,
  // (Nothing an image says is run beside its command, again and again.)
  "--no-healthcheck",
  "--init",
  "--user",
  user,
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges:true",
  "--read-only",
  "--tmpfs",
  `/tmp:rw,nosuid,nodev,size=${tmpMb}m,mode=1777`,
];

/**
 * The way-out container: the forwarder alone (FORWARD_PY), with no network of its own, the folder of the node's proxy's
 * socket mounted read-only (`proxyDir`): the one thing of the host's any of a package's containers is given.
 */
export function wayArgs(o: { id: string; node: string; tag: string; image: string; user: string; proxyDir: string }): string[] {
  return [
    "run",
    "--detach",
    "--rm",
    "--name",
    mcpContainer(o.id, "way", o.tag),
    "--network",
    "none",
    ...hardening(o.user, 16),
    "--mount",
    `type=bind,src=${o.proxyDir},dst=/proxy,readonly`,
    "--cpus",
    "0.25",
    "--memory",
    "64m",
    "--memory-swap",
    "64m",
    "--pids-limit",
    "64",
    ...labelArgs(o.id, o.node, "way"),
    "--entrypoint",
    "/usr/bin/python3",
    o.image,
    "-I",
    "-c",
    FORWARD_PY,
    `/proxy/${MCP_PROXY_SOCKET}`,
    String(MCP_FORWARD_PORT),
    "/tmp/forwarding",
  ];
}

const proxyEnv = (): Record<string, string> => {
  const way = `http://127.0.0.1:${MCP_FORWARD_PORT}`;
  // Node.js's fetch takes the proxy from these only when told to (NODE_USE_ENV_PROXY); Python's clients take them as they are.
  return { HTTPS_PROXY: way, https_proxy: way, HTTP_PROXY: way, http_proxy: way, NODE_USE_ENV_PROXY: "1", NO_PROXY: "", no_proxy: "" };
};

/**
 * Its install, in the workshop image, before it ever runs: through its way-out container (`way`), whose proxy reaches its
 * registry alone; its package's volume its one writable mount, written only with what was checked; no secret. The script
 * and its check are in its env.
 */
export function installArgs(o: { id: string; node: string; tag: string; image: string; way: string; volume: string; pkg: ConnectorPackage | Omit<ConnectorPackage, "reviewed" | "lock">; command?: string; lock?: string }): string[] {
  const env: Record<string, string> = {
    HOME: "/tmp/home",
    LOCK: o.lock ?? "",
    ...proxyEnv(),
    REGISTRY: o.pkg.registry,
    NAME: o.pkg.name,
    VERSION: o.pkg.version,
    DIGEST: o.pkg.digest,
    FILE: o.pkg.file ?? "",
    COMMAND: o.command ?? "",
    CHECK: INSTALL_CHECK_PY,
  };
  return [
    "run",
    "--rm",
    "--name",
    mcpContainer(o.id, "install", o.tag),
    "--network",
    `container:${o.way}`,
    ...hardening(MCP_INSTALL_USER, 768),
    // What it unpacks goes into memory of a fixed size (its container's own, under its memory cap), and into its volume only
    // as it is once it has been checked: an archive that expands past it is refused there, never on the host's disk.
    "--tmpfs",
    `/pkg:rw,exec,nosuid,nodev,size=1024m,nr_inodes=300000,uid=${MCP_INSTALL_USER.split(":")[0]},gid=${MCP_INSTALL_USER.split(":")[1]},mode=0755`,
    "--mount",
    `type=volume,src=${o.volume},dst=/out,volume-nocopy`,
    "--workdir",
    "/pkg",
    "--cpus",
    "2",
    "--memory",
    "3g",
    "--memory-swap",
    "3g",
    "--pids-limit",
    "256",
    ...labelArgs(o.id, o.node, "install"),
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    "--entrypoint",
    "/bin/bash",
    o.image,
    "--noprofile",
    "--norc",
    "-c",
    INSTALL_SCRIPT,
  ];
}

/**
 * The server, its stdio the MCP channel: `env` are its variables' names alone, whose values the docker client is given in
 * its own environment (spawnServer). `way`: its way-out container, when it declares origins; else no network at all.
 * `volume`: where its package is installed, read-only (an image has none). `data`: its data's volume; null for a review's,
 * whose /data is memory of its own container's, so that code you haven't approved never reads what the approved server
 * kept, nor leaves anything for it. A review's stderr is read (bounded: its problem's words); a running server's goes nowhere.
 * `image`: an image's one manifest, by its digest, as it was measured, and the labels it would set on its container, which
 * are emptied: what reads Docker's labels on this host (a proxy, an updater) reads none of its.
 */
export function serverArgs(o: { id: string; node: string; tag: string; pkg: ConnectorPackage; workshop?: string; env: readonly string[]; way: string | null; volume: string | null; data: string | null; image?: PulledImage | null }): string[] {
  const limits = { ...PACKAGE_DEFAULTS, ...o.pkg.limits };
  const memory = `${limits.memoryMb}m`;
  if ((o.pkg.registry === "oci") !== Boolean(o.image)) throw new Error("an image runs as it was measured, and nothing else does");
  const image = o.image?.ref ?? o.workshop ?? DEFAULT_IMAGE;
  if (o.pkg.registry !== "oci" && (!o.pkg.command || !o.volume)) throw new Error("its review names its command, and its install its volume");
  const start = o.pkg.registry === "oci" ? [] : ["--entrypoint", commandPath(o.pkg, o.pkg.command!)];
  const [uid, gid] = MCP_SERVER_USER.split(":");
  return [
    "run",
    "--rm",
    "--interactive",
    "--attach",
    "stdin",
    "--attach",
    "stdout",
    ...(o.data === null ? ["--attach", "stderr"] : []),
    "--name",
    mcpContainer(o.id, "server", o.tag),
    "--network",
    o.way ? `container:${o.way}` : "none",
    ...hardening(MCP_SERVER_USER, 256),
    ...(o.pkg.registry === "oci" ? [] : ["--mount", `type=volume,src=${o.volume},dst=/pkg,readonly,volume-nocopy`]),
    ...(o.data === null ? ["--tmpfs", `/data:rw,nosuid,nodev,size=256m,uid=${uid},gid=${gid},mode=0700`] : ["--mount", `type=volume,src=${o.data},dst=/data,volume-nocopy`]),
    "--workdir",
    "/data",
    "--cpus",
    String(limits.cpus),
    "--memory",
    memory,
    "--memory-swap",
    memory,
    "--pids-limit",
    "128",
    "--ulimit",
    "nofile=1024:1024",
    "--ulimit",
    "core=0:0",
    ...(o.image?.labels ?? []).flatMap((label) => ["--label", `${label}=`]),
    ...labelArgs(o.id, o.node, "server"),
    // (Its user has no entry in its image's /etc/passwd: what asks its environment who it is, is told.)
    ...Object.entries({ HOME: "/data", TMPDIR: "/tmp", USER: "invincible-mcp", LOGNAME: "invincible-mcp", ...(o.way ? proxyEnv() : {}) }).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    // Each variable by its name alone: its value is in the docker client's environment, never in its arguments.
    ...o.env.flatMap((name) => ["--env", name]),
    ...start,
    image,
    ...o.pkg.args,
  ];
}

/**
 * A new volume given to its user (the install's for a package's, the server's for its data: a fresh Docker volume is
 * root's): `chown` alone, as root with the one capability it needs, no network and nothing of any package's, in the
 * workshop image. Every mount of a package's volume
 * is `volume-nocopy`: Docker would otherwise give an empty volume the owner of the folder it is mounted on (root's, where
 * a `--workdir` made it), whatever this gave it (seen on Ultra, 30 November 2026).
 */
export function ownArgs(o: { volume: string; image: string; user: string }): string[] {
  return [
    "run",
    "--rm",
    ...UNLOGGED,
    "--network",
    "none",
    "--user",
    "0:0",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "CHOWN",
    "--security-opt",
    "no-new-privileges:true",
    "--read-only",
    "--mount",
    `type=volume,src=${o.volume},dst=/v,volume-nocopy`,
    "--entrypoint",
    "/bin/chown",
    o.image,
    o.user,
    "/v",
  ];
}

/**
 * The install, in its container, running no package's scripts (npm's --ignore-scripts; for PyPI wheels alone, which install
 * by copying, never an sdist's build): its dependencies resolved to a lock and nothing installed; the lock held to its review
 * (INSTALL_CHECK_PY: its digest, its registry, a digest for every package); then exactly that lock installed (`npm ci`, pip's
 * --require-hashes), each package checked against its digest; then what is there checked, and its command. `LOCK`: the lock
 * it was reviewed with, as this node kept it, so that an install made again is of the same packages. Exit 3: not what was
 * reviewed.
 */
export const INSTALL_SCRIPT = `set -o pipefail
mkdir -p "$HOME" || exit 1
cd /pkg || exit 1
[ -z "$(ls -A /out)" ] || { echo "its package's volume wasn't empty" >&2; exit 1; }
NPM="--ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error --cache /tmp/npm-cache --registry https://registry.npmjs.org/"
PIP="--quiet --disable-pip-version-check --only-binary=:all: --no-cache-dir --index-url https://pypi.org/simple"
said() { tail -n 20 /tmp/out >&2; exit 1; }
case "$REGISTRY" in
npm)
  if [ -n "$LOCK" ]; then
    /usr/bin/python3 -I -c "$CHECK" npm-unpack /pkg "$NAME" "$VERSION" || exit $?
  else
    printf '{"name":"invincible-mcp-package","version":"0.0.0","private":true}\\n' > package.json || exit 1
    npm install --package-lock-only --save-exact $NPM -- "$NAME@$VERSION" > /tmp/out 2>&1 || said
  fi
  /usr/bin/python3 -I -c "$CHECK" npm-lock /pkg "$NAME" "$VERSION" "$DIGEST" || exit $?
  npm ci --omit=dev $NPM > /tmp/out 2>&1 || said
  found=$(/usr/bin/python3 -I -c "$CHECK" npm /pkg "$NAME" "$VERSION" "$DIGEST" "$COMMAND") || exit $?
  ;;
pypi)
  /usr/bin/python3 -m venv /pkg/venv > /tmp/out 2>&1 || said
  if [ -n "$LOCK" ]; then
    /usr/bin/python3 -I -c "$CHECK" pypi-unpack /tmp/requirements.txt "$NAME" "$VERSION" "$DIGEST" || exit $?
  else
    /pkg/venv/bin/pip download $PIP --no-deps --dest /tmp/dl -- "$NAME==$VERSION" > /tmp/out 2>&1 || said
    /usr/bin/python3 -I -c "$CHECK" wheel /tmp/dl "$NAME" "$VERSION" "$DIGEST" "$FILE" || exit $?
    /pkg/venv/bin/pip install $PIP --dry-run --ignore-installed --report /tmp/report.json "/tmp/dl/$FILE" > /tmp/out 2>&1 || said
    /usr/bin/python3 -I -c "$CHECK" pypi-lock /tmp/requirements.txt "$NAME" "$VERSION" "$DIGEST" "$FILE" /tmp/report.json || exit $?
  fi
  /pkg/venv/bin/pip install $PIP --no-deps --require-hashes -r /tmp/requirements.txt > /tmp/out 2>&1 || said
  found=$(/usr/bin/python3 -I -c "$CHECK" pypi /pkg "$NAME" "$VERSION" "$DIGEST" "$COMMAND" /tmp/requirements.txt) || exit $?
  ;;
*)
  echo "no install for $REGISTRY" >&2; exit 1
  ;;
esac
cp -a /pkg/. /out/ || { echo "its package's volume couldn't be written" >&2; exit 1; }
printf '%s\\n' "$found"`;

/**
 * The node's check of an install (Python 3.9's or later, standard library alone). Exit 3: what was resolved isn't what was
 * reviewed (another version, another digest); exit 1: it can't be held to anything (a package from anywhere but its
 * registry, one without a digest, no command to start).
 *
 * - `npm-lock <root> <name> <version> <digest>`: npm's lockfile names the package at that version with that integrity, and
 *   every other entry is the registry's, with a sha512 integrity: before anything is installed from it.
 * - `npm … <command>`: the same of the lock `npm ci` installed, and its command is one of its bins.
 * - `wheel <dir> <name> <version> <digest> <file>`: pip fetched exactly that wheel, and its sha256 is the digest.
 * - `pypi-lock <requirements> <name> <version> <digest> <file> <report>`: pip's report (a dry run's) resolved to that wheel
 *   and the rest to PyPI's wheels, each with its sha256: written as the requirements pip then installs, each by its hash.
 * - `pypi <root> <name> <version> <digest> <command> <requirements>`: its command is one of its console scripts.
 * - `npm-unpack` and `pypi-unpack`: the lock this node kept (LOCK), written where the install reads it, and checked as one
 *   resolved now.
 *
 * Its last line on stdout, at exit 0 of the last of them: the lock (every package it installed, by name, version and
 * digest, as one sha256, base64url), its command, and the lock itself (`pins`: gzip, base64; null past 96 KB).
 */
export const INSTALL_CHECK_PY = String.raw`import base64, configparser, glob, gzip, hashlib, io, json, os, re, sys
def fail(why, code=1):
    print(why, file=sys.stderr)
    sys.exit(code)
def lock_of(entries):
    blob = json.dumps(sorted(entries), separators=(",", ":"), sort_keys=True).encode()
    return base64.urlsafe_b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")
# What a package, or its install, wrote: read whole only up to 64 MB, and parsed only where it nests no deeper than 100
# (counted over the text, strings aside, as the node counts what it reads: core's json-bounded.ts).
def load(path):
    with open(path, encoding="utf-8") as f:
        text = f.read(64 * 1024 * 1024 + 1)
    if len(text) > 64 * 1024 * 1024:
        fail("what it installed holds JSON too long to read")
    depth = 0
    # (A string that never ends is one match to the end, never a start at each of its quotes.)
    for m in re.finditer(r'"(?:[^"\\]|\\.)*(?:"|\\?\Z)|[\[{]|[\]}]', text, re.S):
        c = m.group()[0]
        if c in "[{":
            depth += 1
            if depth > 100:
                fail("what it installed holds JSON nested too deep to read")
        elif c in "]}":
            depth -= 1
    return json.loads(text)
COMMAND = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
def choose(commands, wanted, name):
    if wanted:
        if wanted not in commands:
            fail(name + " has no command " + wanted + " (it has: " + ", ".join(sorted(commands)[:20]) + ")")
        return wanted
    if len(commands) != 1:
        fail(name + " has " + str(len(commands)) + " commands; name the one to start (" + ", ".join(sorted(commands)[:20]) + ")")
    return next(iter(commands))
KEPT = 96 * 1024
def pins(text):
    kept = base64.b64encode(gzip.compress(text.encode(), mtime=0)).decode()
    return kept if len(kept) <= KEPT else None
def unpack():
    try:
        data = gzip.GzipFile(fileobj=io.BytesIO(base64.b64decode(os.environ["LOCK"], validate=True))).read(16 * 1024 * 1024 + 1)
    except (OSError, ValueError, EOFError):
        fail("the lock this node kept can't be read")
    if len(data) > 16 * 1024 * 1024:
        fail("the lock this node kept is too long to read")
    return data.decode()
def npm_lock(root, name, version, digest):
    try:
        lock = load(os.path.join(root, "package-lock.json"))
    except (OSError, ValueError):
        fail("its install wrote no lockfile it can be held to")
    packages = lock.get("packages") if isinstance(lock, dict) else None
    if not isinstance(packages, dict):
        fail("its install wrote no lockfile it can be held to")
    top = packages.get("node_modules/" + name)
    if not isinstance(top, dict) or top.get("version") != version:
        fail("npm installed another version of " + name + " than " + version, 3)
    if top.get("integrity") != digest:
        fail("digest mismatch: npm gave " + name + "@" + version + " as " + str(top.get("integrity"))[:120] + ", not the " + digest + " reviewed", 3)
    entries = []
    for path, entry in packages.items():
        if path == "":
            continue
        if not isinstance(entry, dict) or not path.startswith("node_modules/") or ".." in path.split("/") or entry.get("link"):
            fail(path[:200] + " isn't a package of the registry's")
        resolved, integrity = entry.get("resolved"), entry.get("integrity")
        if not isinstance(resolved, str) or not resolved.startswith("https://registry.npmjs.org/"):
            fail(path[:200] + " came from somewhere other than the registry")
        if not isinstance(integrity, str) or re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", integrity) is None:
            fail(path[:200] + " has no sha512 digest")
        entries.append([path, str(entry.get("version")), integrity])
    return entries
norm = lambda n: re.sub(r"[-_.]+", "-", str(n)).lower()
LINE = re.compile(r"([a-z0-9][a-z0-9-]*)==([A-Za-z0-9.!+_-]+) --hash=sha256:([a-f0-9]{64})")
def requirements(text, name, version, digest):
    entries = []
    for line in text.splitlines():
        m = LINE.fullmatch(line)
        if m is None:
            fail("its lock holds something other than packages and their hashes")
        entries.append(list(m.groups()))
    if [norm(name), version, digest.split(":", 1)[1]] not in entries:
        fail("pip didn't resolve " + name + " " + version + " to the wheel reviewed", 3)
    if len(set(e[0] for e in entries)) != len(entries):
        fail("its lock names a package twice")
    return entries
kind = sys.argv[1]
if kind == "npm-unpack":
    root, name, version = sys.argv[2:5]
    with open(os.path.join(root, "package-lock.json"), "w") as f:
        f.write(unpack())
    with open(os.path.join(root, "package.json"), "w") as f:
        json.dump({"name": "invincible-mcp-package", "version": "0.0.0", "private": True, "dependencies": {name: version}}, f)
elif kind == "npm-lock":
    npm_lock(*sys.argv[2:6])
elif kind == "npm":
    root, name, version, digest, wanted = sys.argv[2:7]
    entries = npm_lock(root, name, version, digest)
    try:
        meta = load(os.path.join(root, "node_modules", name, "package.json"))
    except (OSError, ValueError):
        fail(name + " has no package.json")
    bins = meta.get("bin") if isinstance(meta, dict) else None
    if isinstance(bins, str):
        bins = {name.split("/")[-1]: bins}
    if not isinstance(bins, dict) or not bins:
        fail(name + " names no command to start (no bin)")
    command = choose([b for b in bins if isinstance(b, str) and COMMAND.fullmatch(b)], wanted, name)
    if not os.path.exists(os.path.join(root, "node_modules", ".bin", command)):
        fail(name + "'s command " + command + " wasn't installed")
    with open(os.path.join(root, "package-lock.json"), encoding="utf-8") as f:
        kept = pins(f.read())
    print(json.dumps({"lock": {"digest": lock_of(entries), "packages": len(entries)}, "command": command, "pins": kept}))
elif kind == "wheel":
    folder, name, version, digest, file = sys.argv[2:7]
    fetched = sorted(os.listdir(folder)) if os.path.isdir(folder) else []
    if fetched != [file]:
        fail("pip fetched " + (", ".join(fetched)[:300] or "nothing") + ", not the " + file + " reviewed", 3)
    with open(os.path.join(folder, file), "rb") as f:
        got = "sha256:" + hashlib.sha256(f.read()).hexdigest()
    if got != digest:
        fail("digest mismatch: " + file + " is " + got + ", not the " + digest + " reviewed", 3)
elif kind == "pypi-unpack":
    path, name, version, digest = sys.argv[2:6]
    text = unpack()
    requirements(text, name, version, digest)
    with open(path, "w") as f:
        f.write(text)
elif kind == "pypi-lock":
    path, name, version, digest, file, report_path = sys.argv[2:8]
    try:
        report = load(report_path)
    except (OSError, ValueError):
        fail("pip wrote no report it can be held to")
    items = report.get("install") if isinstance(report, dict) else None
    if not isinstance(items, list) or not items:
        fail("pip resolved nothing")
    lines = []
    for item in items:
        meta = item.get("metadata") or {}
        info = item.get("download_info") or {}
        url = str(info.get("url", ""))
        sha = ((info.get("archive_info") or {}).get("hashes") or {}).get("sha256")
        if norm(meta.get("name")) == norm(name):
            if str(meta.get("version")) != version or url != "file:///tmp/dl/" + file:
                fail("pip resolved another " + name + " than " + version, 3)
            sha = digest.split(":", 1)[1]
        elif not url.startswith("https://files.pythonhosted.org/") or not url.endswith(".whl"):
            fail(str(meta.get("name"))[:100] + " isn't a wheel of PyPI's")
        if not isinstance(sha, str) or re.fullmatch(r"[a-f0-9]{64}", sha) is None:
            fail(str(meta.get("name"))[:100] + " has no sha256 digest")
        lines.append(norm(meta.get("name")) + "==" + str(meta.get("version")) + " --hash=sha256:" + sha)
    text = "\n".join(sorted(lines)) + "\n"
    requirements(text, name, version, digest)
    with open(path, "w") as f:
        f.write(text)
elif kind == "pypi":
    root, name, version, digest, wanted, path = sys.argv[2:8]
    with open(path) as f:
        text = f.read()
    entries = requirements(text, name, version, digest)
    scripts = set()
    for info in glob.glob(os.path.join(root, "venv", "lib", "python3*", "site-packages", "*.dist-info")):
        if norm(os.path.basename(info)[: -len(".dist-info")].rsplit("-", 1)[0]) != norm(name):
            continue
        points = configparser.ConfigParser(interpolation=None)
        points.optionxform = str
        try:
            points.read(os.path.join(info, "entry_points.txt"))
        except configparser.Error:
            fail(name + "'s entry points can't be read")
        if points.has_section("console_scripts"):
            scripts.update(k for k in points["console_scripts"] if COMMAND.fullmatch(k))
    if not scripts:
        fail(name + " names no command to start (no console script)")
    command = choose(scripts, wanted, name)
    if not os.path.exists(os.path.join(root, "venv", "bin", command)):
        fail(name + "'s command " + command + " wasn't installed")
    print(json.dumps({"lock": {"digest": lock_of(entries), "packages": len(entries)}, "command": command, "pins": pins(text)}))
else:
    fail("no check for " + kind)
`;

// ---- the egress proxy ------------------------------------------------------------------------------------------------

/** How much of a request is read before it is refused, and how many tunnels one server may hold open at once. */
const MOST_HEAD = 8192;
const MOST_OPEN = 64;
const IDLE_MS = 120_000;
/** How long one refused has to be told so. */
const REFUSED_MS = 1_000;

/** An address's bytes (4 or 16), however it is written; null where it isn't one (a zone names an interface of this machine's). */
function ipBytes(ip: string): Uint8Array | null {
  if (isIP(ip) === 4) return Uint8Array.from(ip.split(".").map(Number));
  if (isIP(ip) !== 6 || ip.includes("%")) return null;
  // (The dotted end, where it has one, as its two groups.)
  const text = ip.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`);
  const [left, right] = text.split("::") as [string, string | undefined];
  const groups = (part: string | undefined) => (part ? part.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const [head, tail] = [groups(left), groups(right)];
  const all = right === undefined ? head : [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  return Uint8Array.from(all.flatMap((g) => [g >> 8, g & 255]));
}
/** Whether two addresses of one kind share their first `bits` bits. */
function shares(a: Uint8Array, b: Uint8Array, bits: number): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < bits; i++) if (((a[i >> 3]! ^ b[i >> 3]!) >> (7 - (i & 7))) & 1) return false;
  return true;
}
const within = (ip: Uint8Array, cidr: string): boolean => {
  const [base, bits] = cidr.split("/") as [string, string];
  const at = ipBytes(base);
  return at !== null && shares(ip, at, Number(bits));
};
/** IPv4 that is never the internet's: this machine's, private, shared (CGNAT, a tailnet's), link-local (the metadata
 * address), reserved, test and benchmark ranges, multicast. */
const NEVER_4 = ["0.0.0.0/8", "10.0.0.0/8", `100.${64}.0.0/10`, "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"];
/** IPv6 within 2000::/3 that is never the internet's either: what carries an IPv4 address (Teredo, 6to4), and documentation. */
const NEVER_6 = ["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"];

/** This node's own addresses, with the network each is on, as its interfaces say them. */
export type OwnAddresses = () => readonly { address: string; cidr: string | null }[];
export const ownAddresses: OwnAddresses = () => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map(({ address, cidr }) => ({ address, cidr })));

/**
 * Whether an address is one anyone may reach over the internet: never this machine, a private, shared, link-local, reserved
 * or documentation range, nor (`own`) this node's own addresses and the networks they are on: its interfaces' prefixes, and
 * for IPv6 the whole /48 a site is given, whose other networks are yours too and have global addresses.
 */
export function publicAddress(ip: string, own: readonly { address: string; cidr: string | null }[] = []): boolean {
  const at = ipBytes(ip);
  if (!at) return false;
  if (at.length === 16) {
    // An IPv4 address written as IPv6 (mapped, or through NAT64) is judged as what it is.
    if (within(at, "::ffff:0:0/96") || within(at, "64:ff9b::/96")) return publicAddress([...at.slice(12)].join("."), own);
    if (!within(at, "2000::/3") || NEVER_6.some((cidr) => within(at, cidr))) return false;
  } else if (NEVER_4.some((cidr) => within(at, cidr))) return false;
  return !own.some(({ address, cidr }) => {
    const mine = ipBytes(address.split("%")[0]!);
    if (!mine || mine.length !== at.length) return false;
    if (shares(at, mine, at.length * 8) || (cidr !== null && within(at, cidr.replace(/%[^/]*/, "")))) return true;
    return at.length === 16 && within(mine, "2000::/3") && shares(at, mine, 48);
  });
}

/**
 * A refused request, as it is kept: its method, its host and its port, and nothing a request could carry (its path, its
 * query, a header). A host's long labels are left out: a name is words, and anything longer could be what it was told to carry.
 */
function refusedAs(line: string): string {
  const asked = line.match(/^([A-Z]{1,10}) (\S{1,4096}) HTTP\/1\.[01]$/);
  if (!asked) return "(a request it can't read)";
  const [, method, target] = asked as unknown as [string, string, string];
  let host = "";
  let port = "";
  if (method === "CONNECT") [host, port] = [target.replace(/:\d*$/, ""), target.match(/:(\d{1,5})$/)?.[1] ?? ""];
  else {
    try {
      const url = new URL(target);
      [host, port] = [url.hostname, url.port || (url.protocol === "https:" ? "443" : "80")];
    } catch {
      return `${method} (no host)`;
    }
  }
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(host)) return `${method} (no host)`;
  return `${method} ${host.toLowerCase().split(".").map((label) => (label.length > 24 ? "…" : label)).join(".").slice(0, 100)}${port ? `:${port}` : ""}`;
}

export interface EgressCounts {
  /** The tunnels it opened, by origin (host:port). */
  tunnels: Record<string, number>;
  /** How many it refused, and the first of them: each one's method, host and port, and no more. */
  refused: number;
  first: string[];
  /** It fetched past what it may (an install's): cut off there, and nothing more. */
  past?: true;
}

export interface EgressProxy {
  /** Its socket closed and every tunnel ended: what it did. */
  close(): EgressCounts;
  counts(): EgressCounts;
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

/** Whether a name is the internet's: every address it has is a public one, and none this node's own. */
export async function publicName(host: string, o: { lookup?: Lookup; own?: OwnAddresses } = {}): Promise<boolean> {
  const addresses = await (o.lookup ?? ((name) => dnsLookup(name, { all: true, verbatim: true })))(host).catch(() => []);
  return addresses.length > 0 && addresses.every((a) => publicAddress(a.address, (o.own ?? ownAddresses)()));
}

/**
 * The node's proxy for one package's server (or its install), on the unix socket `path`: a tunnel for each `CONNECT
 * host:port` to one of `allowed`, to a public address that name resolves to; everything else refused. `connect` opens
 * the far end, `lookup` resolves a name, and `own` says this node's own addresses as they are then (tests: stand-ins).
 */
export async function egressProxy(
  path: string,
  allowed: readonly { host: string; port: number }[],
  opts: { connect?: (address: string, port: number) => Socket; lookup?: Lookup; own?: OwnAddresses; idleMs?: number; maxBytes?: number } = {},
): Promise<EgressProxy> {
  const may = new Set(allowed.map((a) => `${a.host.toLowerCase()}:${a.port}`));
  const lookup: Lookup = opts.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const counts: EgressCounts = { tunnels: {}, refused: 0, first: [] };
  const open = new Set<Socket>();
  /** What every tunnel has brought in, against the most this proxy's may (an install's). */
  let brought = 0;
  const kept = (socket: Socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    socket.setTimeout(opts.idleMs ?? IDLE_MS, () => socket.destroy());
    return socket;
  };
  const refused = (why: string) => {
    counts.refused++;
    if (counts.first.length < 5) counts.first.push(why);
  };
  const refuse = (client: Socket, why: string) => {
    refused(why);
    // (Let go of once it is told, whether or not it lets go: what it holds open past that is nothing here.)
    client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    setTimeout(() => client.destroy(), REFUSED_MS).unref?.();
  };
  const server = createServer((client) => {
    kept(client).on("error", () => client.destroy());
    // (Past the most, it isn't told: telling it takes holding it.)
    if (open.size > MOST_OPEN) {
      refused("(a tunnel past the most open at once)");
      return void client.destroy();
    }
    if (counts.past) return refuse(client, "(past the most it may fetch)");
    let head = Buffer.alloc(0);
    const read = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > MOST_HEAD) {
          client.off("data", read);
          refuse(client, "(a request too long to read)");
        }
        return;
      }
      client.pause();
      client.off("data", read);
      const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      const asked = line.match(/^CONNECT ([A-Za-z0-9.-]{1,253}):([0-9]{1,5}) HTTP\/1\.[01]$/);
      const origin = asked ? `${asked[1]!.toLowerCase()}:${Number(asked[2])}` : null;
      if (!asked || !origin || !may.has(origin)) return refuse(client, refusedAs(line));
      void lookup(asked[1]!.toLowerCase())
        .then((addresses) => {
          // (It went, or this ended and it with it, as its name was looked up: nothing is reached for it.)
          if (client.destroyed) return;
          // Every address the name has must be public: a name that answers with any private one is refused whole.
          if (!addresses.length || addresses.some((a) => !publicAddress(a.address, (opts.own ?? ownAddresses)()))) return refuse(client, `${refusedAs(line)} (not at a public address)`);
          const far = kept((opts.connect ?? ((address, port) => tcp({ host: address, port })))(addresses[0]!.address, Number(asked[2])));
          far.on("error", () => {
            far.destroy();
            client.destroy();
          });
          far.once("close", () => client.destroy());
          client.once("close", () => far.destroy());
          if (opts.maxBytes !== undefined) {
            far.on("data", (chunk: Buffer) => {
              if ((brought += chunk.length) <= opts.maxBytes!) return;
              counts.past = true;
              for (const socket of open) socket.destroy();
            });
          }
          far.once("connect", () => {
            counts.tunnels[origin] = (counts.tunnels[origin] ?? 0) + 1;
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            const rest = head.subarray(end + 4);
            if (rest.length) far.write(rest);
            client.pipe(far);
            far.pipe(client);
            client.resume();
          });
        })
        .catch(() => refuse(client, `${refusedAs(line)} (doesn't resolve)`));
    };
    client.on("data", read);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  const snapshot = (): EgressCounts => ({ tunnels: { ...counts.tunnels }, refused: counts.refused, first: [...counts.first], ...(counts.past ? { past: true as const } : {}) });
  return {
    counts: snapshot,
    close() {
      server.close();
      for (const socket of open) socket.destroy();
      return snapshot();
    },
  };
}

/**
 * A folder of a server's own for its proxy's socket (`<root>/<tag>`), the way-out container's user's alone, and the
 * socket's path in it; `remove` takes both away again. A path a unix socket can't have is refused.
 */
export function proxyFolder(root: string, tag: string): { dir: string; socket: string; remove(): void } {
  const dir = join(root, tag);
  const socket = join(dir, MCP_PROXY_SOCKET);
  if (Buffer.byteLength(socket) > 100) throw new Error(`its proxy's socket would be too long a path: ${socket}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  return {
    dir,
    socket,
    remove() {
      for (const remove of [() => unlinkSync(socket), () => rmdirSync(dir)]) {
        try {
          remove();
        } catch {
          // (Already gone, or never made.)
        }
      }
    },
  };
}

/** The proxy's folder and socket made the way-out container's user's where the node is root (that user can't be the node's). */
export function giveWay(folder: { dir: string; socket: string }, uid: number): void {
  for (const at of [folder.dir, folder.socket]) chownSync(at, uid, uid);
}
