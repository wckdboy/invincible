import {
  CLOUDFLARE_ACCESS_PATH,
  CLOUDFLARE_BYPASS_PATHS,
  type ConnectInfoResponse,
  encodeQr,
  plainLine,
  PublicOrigin,
  qrToTerminal,
  type RouteName,
  type SsoConfigResponse,
  SsoProvider,
  SsoScopes,
} from "@invincible/core";

/*
 * Node admin CLI for Easy Connect (`invincible connect origin|sso|qr`).
 *
 * Security invariant: client secrets are NEVER accepted via CLI argv flags (they would leak to `ps`
 * and shell history). Secrets are read ONLY from a hidden TTY prompt or `--secret-stdin`.
 */

export interface ConnectAdminClient {
  call<T = unknown>(name: RouteName, input?: unknown): Promise<T>;
}

export interface ConnectCliIo {
  log: (line: string) => void;
  dim: (text: string) => string;
  bold: (text: string) => string;
  isTty: boolean;
  readSecret: (promptText: string) => Promise<string>;
  readSecretStdin: () => Promise<string>;
  confirm: (question: string) => boolean;
}

export type ConnectCliFlags = Record<string, string | boolean | string[] | undefined>;

const PROVIDER_LABELS: Record<SsoProvider, string> = {
  google: "Google",
  cloudflare: "Cloudflare Access",
  github: "GitHub",
};

function strFlag(flags: ConnectCliFlags, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function listFlag(flags: ConnectCliFlags, key: string): string[] {
  const v = flags[key];
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

function assertNoArgvSecret(flags: ConnectCliFlags, rawArgs: readonly string[]): void {
  if (
    flags.secret !== undefined ||
    flags["client-secret"] !== undefined ||
    rawArgs.some((a) => a === "--secret" || a === "--client-secret" || a.startsWith("--secret=") || a.startsWith("--client-secret="))
  ) {
    throw new Error(
      "client secret is never accepted as a command-line argument (it leaks to ps/shell history); omit it for a hidden prompt or pipe it with --secret-stdin",
    );
  }
}

function parseScopesFlag(flags: ConnectCliFlags) {
  const raw = strFlag(flags, "scopes");
  if (!raw) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return SsoScopes.parse(list);
}

export async function connectCliCommand(
  admin: ConnectAdminClient,
  args: readonly string[],
  flags: ConnectCliFlags,
  io: ConnectCliIo,
  rawArgs: readonly string[] = [],
): Promise<void> {
  const [sub, ...rest] = args;

  if (!sub || sub === "help") {
    io.log(`invincible connect: Easy Connect SSO & Quick Connect QR

  invincible connect origin [https://node.example.test | --clear]
                                    show, set, or clear this node's canonical HTTPS origin (node-local)
  invincible connect sso            show configured SSO providers, callback URLs, and observed Google account IDs
  invincible connect sso set google --client-id <id> --allow <email>... [--pin-sub <sub>] [--scopes s1,s2] [--disabled] [--secret-stdin]
  invincible connect sso set cloudflare --team <slug> --aud <tag>... --allow <email>... [--this-node <tag> | --not-this-node] [--scopes s1,s2] [--disabled]
                                    --this-node: this node's own Access application (default: the one --aud given)
  invincible connect sso set github --client-id <id> --allow-user <login>... | --allow-id <num>... [--scopes s1,s2] [--disabled] [--secret-stdin]
  invincible connect sso rm <google|cloudflare|github>
  invincible connect qr [--no-qr]   print a Quick Connect QR code (invincible://connect?origin=…)

Secrets are read via hidden prompt or --secret-stdin — never as a CLI argument.`);
    return;
  }

  if (sub === "origin") {
    if (flags.clear === true) {
      const updated = await admin.call<{ publicOrigin: string | null; originSource: string | null }>("setPublicOrigin", { origin: null });
      if (flags.json) io.log(JSON.stringify(updated));
      else if (updated.publicOrigin) io.log(`Cleared config origin (still using ${updated.publicOrigin} from ${updated.originSource}).`);
      else io.log("Cleared node public origin.");
      return;
    }
    if (rest.length === 0) {
      const info = await admin.call<ConnectInfoResponse>("connectInfo");
      if (flags.json) io.log(JSON.stringify({ publicOrigin: info.publicOrigin, originSource: info.originSource }));
      else if (info.publicOrigin) io.log(`${info.publicOrigin} ${io.dim(`(${info.originSource ?? "configured"})`)}`);
      else io.log("Not set. Run: invincible connect origin https://node.example.test");
      return;
    }
    const read = PublicOrigin.safeParse(rest[0]);
    if (!read.success) throw new Error(`${plainLine(rest[0]!)} can't be this node's public origin: it ${read.error.issues[0]!.message}`);
    const origin = read.data;
    const updated = await admin.call<{ publicOrigin: string | null; originSource: string | null }>("setPublicOrigin", { origin });
    if (flags.json) io.log(JSON.stringify(updated));
    else io.log(`Public origin: ${io.bold(updated.publicOrigin ?? origin)} ${io.dim(`(${updated.originSource ?? "config"})`)}`);
    return;
  }

  if (sub === "qr") {
    const info = await admin.call<ConnectInfoResponse>("connectInfo");
    if (flags.json) {
      io.log(JSON.stringify(info));
      return;
    }
    if (!info.connectUrl || !info.publicOrigin) {
      throw new Error("this node has no public origin yet — run `invincible connect origin https://<your-node>` or `invincible expose` first");
    }
    const enabled = (["google", "cloudflare", "github"] as const).filter((p) => info.sso[p]).map((p) => PROVIDER_LABELS[p]);
    io.log("Scan this QR code in Invincible to connect to this node (contains only the node address, no secret):\n");
    if (io.isTty && !flags["no-qr"]) io.log(`${qrToTerminal(encodeQr(info.connectUrl, "M"))}\n`);
    io.log(`  ${info.connectUrl}\n`);
    if (enabled.length) io.log(`  SSO enabled: ${enabled.join(", ")}`);
    else io.log(io.dim("  No SSO provider is enabled yet (devices can still paste a one-time invite link)."));
    return;
  }

  if (sub === "sso") {
    const [action, ...actionArgs] = rest;

    if (!action || action === "ls" || action === "list" || action === "status") {
      const cfg = await admin.call<SsoConfigResponse>("ssoConfig");
      if (flags.json) {
        io.log(JSON.stringify(cfg));
        return;
      }
      io.log(`Public origin: ${cfg.publicOrigin ? `${io.bold(cfg.publicOrigin)} ${io.dim(`(${cfg.originSource})`)}` : io.dim("not set (run `invincible connect origin https://…`)")}\n`);

      const g = cfg.providers.google;
      io.log(`${io.bold("Google")}  ${providerStatus(g.configured, g.enabled, g.issue, io.dim, g.refusals)}`);
      if (g.callbackUrl) io.log(`  Callback URL: ${g.callbackUrl}`);
      if (g.configured) {
        const pinnedCount = g.allowed.filter((a) => a.sub !== null).length;
        io.log(`  Client ID: ${g.clientId ?? "—"} · Secret: ${g.hasSecret ? "sealed in vault" : "missing"} · Allowlist: ${g.allowed.length} email(s) (${pinnedCount} pinned)`);
        for (const entry of g.allowed) {
          if (entry.observedSub && !entry.sub) {
            io.log(`  Account ID for ${entry.email}: ${entry.observedSub} ${io.dim("(first seen here, pinned on this node only: another account with that email is refused)")}`);
            io.log(io.dim(`    Pin it for the whole fleet: invincible connect sso set google --client-id ${g.clientId} --allow ${entry.email} --pin-sub ${entry.observedSub}`));
          }
        }
      }
      io.log("");

      const cf = cfg.providers.cloudflare;
      io.log(`${io.bold("Cloudflare Access")}  ${providerStatus(cf.configured, cf.enabled, cf.issue, io.dim, cf.refusals)}`);
      io.log(`  Access Allow path: ${cf.accessPath}`);
      io.log(`  Bypass paths: ${cf.bypassPaths.join(", ")}`);
      if (cf.configured) {
        io.log(`  Team: ${cf.teamDomain ?? "—"} · AUD tags: ${cf.aud.length} · Allowlist: ${cf.allowedEmails.length} email(s)`);
        io.log(`  This node: ${cf.thisNode ? `takes sign-in for its own application (AUD …${cf.thisNode.slice(-6)})` : io.dim("off (invincible connect sso set cloudflare … --this-node <its AUD>)")}`);
      }
      io.log("");

      const gh = cfg.providers.github;
      io.log(`${io.bold("GitHub")}  ${providerStatus(gh.configured, gh.enabled, gh.issue, io.dim, gh.refusals)}`);
      if (gh.callbackUrl) io.log(`  Callback URL: ${gh.callbackUrl}`);
      if (gh.configured) {
        io.log(`  Client ID: ${gh.clientId ?? "—"} · Secret: ${gh.hasSecret ? "sealed in vault" : "missing"} · Allowlist: ${gh.allowed.length} GitHub user ID(s)`);
      }
      return;
    }

    if (action === "rm" || action === "remove") {
      const provider = SsoProvider.parse(actionArgs[0]);
      await admin.call("removeSsoProvider", { provider });
      if (flags.json) io.log(JSON.stringify({ provider, removed: true }));
      else io.log(`Removed ${PROVIDER_LABELS[provider]} SSO.`);
      return;
    }

    if (action === "set") {
      assertNoArgvSecret(flags, rawArgs);
      const provider = SsoProvider.parse(actionArgs[0]);
      const enabled = flags.disabled !== true;
      const scopes = parseScopesFlag(flags);

      if (provider === "google") {
        const clientId = strFlag(flags, "client-id");
        if (!clientId) throw new Error("usage: invincible connect sso set google --client-id <id> --allow <email>... [--pin-sub <sub>] [--secret-stdin]");
        const allowRaw = listFlag(flags, "allow");
        if (allowRaw.length === 0) throw new Error("pass at least one --allow <email>");
        const pinSub = strFlag(flags, "pin-sub");
        if (pinSub && allowRaw.length > 1) throw new Error("--pin-sub applies to a single --allow <email> (or use --allow email=sub)");
        const allowed = allowRaw.map((raw) => {
          const eq = raw.indexOf("=");
          if (eq > 0) return { email: raw.slice(0, eq), sub: raw.slice(eq + 1) };
          return pinSub ? { email: raw, sub: pinSub } : { email: raw };
        });

        const existing = await admin.call<SsoConfigResponse>("ssoConfig");
        const clientSecret = await readOptionalClientSecret(
          "Google OAuth client secret (hidden): ",
          existing.providers.google.hasSecret,
          flags,
          io,
        );
        const result = await admin.call<{ provider: SsoProvider; enabled: boolean; callbackUrl: string | null }>("setSsoProvider", {
          provider: "google",
          enabled,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          allowed,
          ...(scopes ? { scopes } : {}),
        });
        if (flags.json) io.log(JSON.stringify(result));
        else {
          io.log(`Configured ${io.bold("Google")} SSO (${result.enabled ? "enabled" : "disabled"}).`);
          if (result.callbackUrl) io.log(`  Authorized redirect URI: ${result.callbackUrl}`);
        }
        return;
      }

      if (provider === "cloudflare") {
        const teamDomain = strFlag(flags, "team");
        const aud = listFlag(flags, "aud");
        const allowedEmails = listFlag(flags, "allow");
        if (!teamDomain || aud.length === 0 || allowedEmails.length === 0) {
          throw new Error("usage: invincible connect sso set cloudflare --team <slug> --aud <tag>... --allow <email>... [--this-node <tag> | --not-this-node]");
        }
        // Cloudflare sign-in on this node is yours to turn on, for this node's own Access application.
        const named = strFlag(flags, "this-node");
        let thisNode: string | null;
        if (flags["not-this-node"] === true) thisNode = null;
        else if (named) thisNode = named;
        else if (aud.length === 1) thisNode = aud[0]!;
        else throw new Error("several --aud given: name this node's own Access application with --this-node <tag> (or --not-this-node)");
        if (thisNode !== null && !aud.includes(thisNode)) throw new Error("--this-node must be one of the --aud tags");
        const result = await admin.call<{ provider: SsoProvider; enabled: boolean; callbackUrl: string | null }>("setSsoProvider", {
          provider: "cloudflare",
          enabled,
          teamDomain,
          aud,
          allowedEmails,
          thisNode,
          ...(scopes ? { scopes } : {}),
        });
        if (flags.json) io.log(JSON.stringify(result));
        else {
          io.log(`Configured ${io.bold("Cloudflare Access")} SSO (${result.enabled ? "enabled" : "disabled"}); ${thisNode ? "this node takes it, for its own application" : "this node doesn't take it"}.`);
          io.log(`  Protect ${CLOUDFLARE_ACCESS_PATH} with Cloudflare Access (Human Allow), and Bypass ${CLOUDFLARE_BYPASS_PATHS.join(", ")}.`);
          io.log(`  ${io.bold("One Access application per node")}, never a wildcard one (its token is good on every host it covers), for`);
          io.log(`  ${CLOUDFLARE_ACCESS_PATH} on this node's hostname, with Session Duration "No duration, expires immediately": a token is`);
          io.log("  taken only within five minutes of being issued, and once, and Access otherwise keeps one for its whole session.");
        }
        return;
      }

      if (provider === "github") {
        const clientId = strFlag(flags, "client-id");
        if (!clientId) throw new Error("usage: invincible connect sso set github --client-id <id> --allow-user <login>... | --allow-id <num>... [--secret-stdin]");
        const allowUsers = listFlag(flags, "allow-user");
        const allowIds = listFlag(flags, "allow-id");
        if (allowUsers.length === 0 && allowIds.length === 0) {
          throw new Error("pass at least one --allow-user <login> or --allow-id <numeric-id>");
        }
        const allowed: { id: number; label?: string }[] = [];
        const seenIds = new Set<number>();
        for (const username of allowUsers) {
          const resolved = await admin.call<{ id: number; login: string; name: string | null; createdAt: string | null }>("resolveGithubUser", { username });
          if (!flags.yes && io.isTty) {
            const detail = resolved.name ? `${resolved.login} (${resolved.name})` : resolved.login;
            if (!io.confirm(`Pin GitHub user ${detail} with immutable ID ${resolved.id}?`)) {
              throw new Error("cancelled");
            }
          }
          if (!seenIds.has(resolved.id)) {
            seenIds.add(resolved.id);
            allowed.push({ id: resolved.id, label: resolved.login });
          }
        }
        for (const rawId of allowIds) {
          if (!/^\d+$/.test(rawId)) throw new Error(`invalid GitHub user ID "${rawId}" (must be a positive integer)`);
          const id = Number(rawId);
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`invalid GitHub user ID "${rawId}"`);
          if (!seenIds.has(id)) {
            seenIds.add(id);
            allowed.push({ id });
          }
        }

        const existing = await admin.call<SsoConfigResponse>("ssoConfig");
        const clientSecret = await readOptionalClientSecret(
          "GitHub App / OAuth client secret (hidden): ",
          existing.providers.github.hasSecret,
          flags,
          io,
        );
        const result = await admin.call<{ provider: SsoProvider; enabled: boolean; callbackUrl: string | null }>("setSsoProvider", {
          provider: "github",
          enabled,
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          allowed,
          ...(scopes ? { scopes } : {}),
        });
        if (flags.json) io.log(JSON.stringify(result));
        else {
          io.log(`Configured ${io.bold("GitHub")} SSO (${result.enabled ? "enabled" : "disabled"}).`);
          if (result.callbackUrl) io.log(`  Authorization callback URL: ${result.callbackUrl}`);
        }
        return;
      }
    }

    throw new Error(`unknown connect sso subcommand "${action}" (expected ls, set, or rm)`);
  }

  throw new Error(`unknown connect subcommand "${sub}" (expected origin, sso, or qr)`);
}

function providerStatus(configured: boolean, enabled: boolean, issue: string | null, dim: (s: string) => string, refusals?: { lastDay: number } | undefined): string {
  if (!configured) return dim("Off");
  if (issue) return `Issue: ${issue}`;
  // Sign-ins this node refused in the last day: counted here alone, never in the fleet's log.
  const refused = refusals?.lastDay ? dim(` · ${refusals.lastDay} refused on this node today`) : "";
  return `${enabled ? "Enabled" : dim("Disabled")}${refused}`;
}

async function readOptionalClientSecret(
  promptText: string,
  hasExistingSecret: boolean,
  flags: ConnectCliFlags,
  io: ConnectCliIo,
): Promise<string | undefined> {
  if (flags["secret-stdin"] === true) {
    const val = (await io.readSecretStdin()).trim();
    if (!val) throw new Error("--secret-stdin received empty input");
    return val;
  }
  if (flags["rotate-secret"] === true || !hasExistingSecret) {
    const val = (await io.readSecret(promptText)).trim();
    if (!val) throw new Error("client secret is required");
    return val;
  }
  return undefined;
}
