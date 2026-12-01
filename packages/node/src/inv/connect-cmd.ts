import { hostname } from "node:os";
import {
  b64u,
  B64u32,
  type ConnectMethodsResponse,
  DeviceName,
  nodeChallenge,
  parseCompletionCode,
  parseConnectLink,
  randomBytes,
  sameOrigin,
  sha256B64u,
  signInPageProblem,
  type SignInPageProblem,
  SSO_PROVIDERS,
  SSO_SIGN_IN_ORIGINS,
  type SsoFinishResponse,
  ssoFinishSigningInput,
  type SsoProvider,
  type SsoStartResponse,
  ssoStartSigningInput,
  verifyNodeProof,
} from "@invincible/core";
import { serveHttp } from "../http-listener.ts";
import { CALL_TIMEOUT_MS, type FetchLike, notTheNode, provenWhoami } from "./client.ts";
import { type CliEnv, CliHome, keystoreFor, type Pairing } from "./config.ts";
import { CliError, EXIT, usageError } from "./exit.ts";
import { pairCommand, type PairResult } from "./pair.ts";
import type { Whoami } from "./view.ts";

/*
 * `inv connect <origin-or-link> [--google | --cloudflare | --github] [--manual] [--name <name>]`
 *
 * - If given a `gi1.` invite or `#pair=` link, seamlessly delegates to `inv pair`.
 * - Otherwise discovers enabled SSO methods from `GET /connect/methods`, generates a fresh P-256
 *   device key, executes the 3-step PoP + strict Ed25519 NodeProof handshake over either an ephemeral
 *   `127.0.0.1:0` loopback listener or `--manual` SSH code flow, verifies `provenWhoami`, and saves
 *   the pairing.
 */

export interface ConnectCmdIo {
  say(line: string): void;
  readLine?: ((prompt: string) => Promise<string | null>) | undefined;
  isTty: boolean;
  signal?: AbortSignal | undefined;
}

export interface ConnectCmdOptions {
  env: CliEnv;
  target?: string | undefined;
  provider?: SsoProvider | undefined;
  manual?: boolean;
  name?: string | undefined;
  fetch?: FetchLike | undefined;
  openBrowser?: ((url: string) => void | Promise<void>) | undefined;
  /** Where Google's and GitHub's sign-in pages are (tests: the node's stand-ins); else their own hosts. */
  signInAt?: Readonly<Record<"google" | "github", string>> | undefined;
  /** Override wait timeout for loopback callback (default: 5 minutes). */
  callbackTimeoutMs?: number | undefined;
  pairTimeoutMs?: number | undefined;
  pairIntervalMs?: number | undefined;
}

const PROVIDER_NAMES: Record<SsoProvider, string> = {
  google: "Google",
  cloudflare: "Cloudflare Access",
  github: "GitHub",
};

const LOOPBACK_OK_HTML =
  '<!doctype html><meta charset="utf-8"><title>Connected — Invincible</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;margin:0;padding:48px 20px;color:#0a0a0b;background:#fafafa}@media(prefers-color-scheme:dark){body{color:#ededef;background:#09090b}}main{max-width:420px;margin:0 auto}h1{font-size:20px;margin:0 0 8px}p{color:#52525b}@media(prefers-color-scheme:dark){p{color:#a1a1aa}}</style><main><h1>Signed in</h1><p>You can close this tab and return to your terminal.</p></main>';

const LOOPBACK_ERR_HTML =
  '<!doctype html><meta charset="utf-8"><title>Sign-in failed — Invincible</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;margin:0;padding:48px 20px;color:#0a0a0b;background:#fafafa}@media(prefers-color-scheme:dark){body{color:#ededef;background:#09090b}}main{max-width:420px;margin:0 auto}h1{font-size:20px;margin:0 0 8px}p{color:#52525b}@media(prefers-color-scheme:dark){p{color:#a1a1aa}}</style><main><h1>Could not sign in</h1><p>Return to your terminal for details.</p></main>';

const LOOPBACK_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

function defaultOpenBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  } catch {
    /* user can still open the printed URL manually */
  }
}

async function fetchJson<T>(
  doFetch: FetchLike,
  url: string,
  init: RequestInit,
  originLabel: string,
): Promise<T> {
  let response: Response;
  try {
    response = await doFetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new CliError(`the node isn't answering at ${originLabel} (${(error as Error).message})`, EXIT.unreachable);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    const parsed = contentType.includes("application/json")
      ? ((await response.json().catch(() => ({}))) as { error?: string })
      : {};
    const msg = parsed.error ?? `status ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      throw new CliError(`the node refused sign-in: ${msg}`, EXIT.refused);
    }
    throw new CliError(`the node answered ${response.status}: ${msg}`, response.status >= 500 ? EXIT.unreachable : EXIT.error);
  }
  if (!contentType.includes("application/json")) {
    throw new CliError(
      `${originLabel} returned a non-JSON response (if behind Cloudflare Access strict edge, configure Topology 1 bypass rules or set INVINCIBLE_CF_ACCESS_CLIENT_ID / INVINCIBLE_CF_ACCESS_CLIENT_SECRET with INVINCIBLE_CF_ACCESS_ORIGIN=${originLabel})`,
      EXIT.unreachable,
    );
  }
  return (await response.json()) as T;
}

/**
 * The sign-in's page the start named, checked before you sign in anywhere (core's signInPageProblem): a relay passing a
 * node's answers on, or another name for the node, is caught here and never picks the page you sign in on. It adds to the
 * check of the return's own address, never replaces it. The words name the address asked, never one the page named.
 */
function checkSignInPage(provider: SsoProvider, authorizeUrl: string, origin: string, at: Readonly<Record<"google" | "github", string>>): void {
  const problem = signInPageProblem(provider, authorizeUrl, origin, at);
  if (!problem) return;
  const asked = new URL(origin).host;
  const passing = "something there may be passing a node's answers on. Nothing was connected: connect to the address you know is your node's own";
  const words: Record<SignInPageProblem, string> = {
    "not-the-providers": `the sign-in page the node at ${asked} named isn't ${PROVIDER_NAMES[provider]}'s own: ${passing}`,
    "returns-elsewhere": `the sign-in would come back to another address than the one inv asked, ${asked}: ${passing}`,
    "page-elsewhere": `the sign-in's page is at another address than the one inv asked, ${asked}: ${passing}`,
  };
  throw new CliError(words[problem], EXIT.refused);
}

export async function connectCommand(opts: ConnectCmdOptions, io: ConnectCmdIo): Promise<PairResult> {
  if (!opts.target) {
    throw usageError("usage: inv connect <origin-or-link> [--google | --cloudflare | --github] [--manual] [--name <name>]");
  }

  const parsed = parseConnectLink(opts.target);
  if (!parsed) {
    throw usageError("that isn't a valid node origin, Quick Connect link, or invite (expected https://<node>, invincible://connect?origin=…, or gi1.…)");
  }

  // Seamless passthrough for one-time `gi1.` invites and `#pair=` URLs.
  if (parsed.kind === "invite") {
    return pairCommand(
      {
        env: opts.env,
        invite: opts.target,
        name: opts.name,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.pairTimeoutMs ? { timeoutMs: opts.pairTimeoutMs } : {}),
        ...(opts.pairIntervalMs ? { intervalMs: opts.pairIntervalMs } : {}),
      },
      { say: io.say },
    );
  }

  if (parsed.kind !== "connect") {
    throw usageError("expected a node origin (https://<node>), Quick Connect link, or invite link");
  }

  const cli = CliHome.resolve(opts.env);
  const kept = cli.pairing();
  if (kept) {
    throw new CliError(`already paired with ${kept.nodeName ?? kept.node}: inv pair --forget first`);
  }

  const origin = parsed.origin;
  const doFetch: FetchLike = opts.fetch ?? fetch;
  // Cloudflare Access service token: sent to this origin only where it was given for exactly this origin.
  const edgeHeaders = cli.cfEdgeHeaders(opts.env, origin);

  // 1. Discover enabled SSO methods
  const methods = await fetchJson<ConnectMethodsResponse>(
    doFetch,
    `${origin}/connect/methods`,
    { method: "GET", headers: { accept: "application/json", ...edgeHeaders } },
    origin,
  );
  const enabled = SSO_PROVIDERS.filter((p) => methods[p]);

  let provider: SsoProvider;
  const requested = opts.provider ?? parsed.provider;
  if (requested) {
    if (!methods[requested]) {
      throw new CliError(`${PROVIDER_NAMES[requested]} SSO is not enabled on ${origin}`, EXIT.refused);
    }
    provider = requested;
  } else if (enabled.length === 0) {
    throw new CliError(`no SSO provider is enabled on ${origin}; create a one-time invite on the node (\`invincible invite --client\`) and run \`inv pair <invite>\``, EXIT.refused);
  } else if (enabled.length === 1) {
    provider = enabled[0]!;
  } else if (io.readLine) {
    io.say(`Enabled sign-in methods on ${new URL(origin).host}:`);
    enabled.forEach((p, i) => io.say(`  ${i + 1}. ${PROVIDER_NAMES[p]} (${p})`));
    const answer = (await io.readLine("Choose a provider (number or name): "))?.trim().toLowerCase() ?? "";
    const byIndex = /^\d+$/.test(answer) ? enabled[Number(answer) - 1] : undefined;
    const byName = enabled.find((p) => p === answer);
    const chosen = byIndex ?? byName;
    if (!chosen) throw usageError(`expected one of: ${enabled.join(", ")}`);
    provider = chosen;
  } else {
    throw usageError(`multiple SSO providers are enabled (${enabled.join(", ")}): pass --google, --cloudflare, or --github`);
  }

  const name = (opts.name ?? `${hostname().split(".")[0] || "this machine"} (inv)`).slice(0, 64);
  if (!DeviceName.safeParse(name).success) {
    throw usageError("a device's name is plain words: no control characters");
  }

  const manual = opts.manual === true || Boolean(opts.env.SSH_CONNECTION) || (!io.isTty && !opts.openBrowser);
  const keystore = keystoreFor(opts.env);
  const key = await cli.newKey(keystore);

  try {
    const clientVerifier = b64u(randomBytes(32));
    const clientCommitment = sha256B64u(clientVerifier);
    const challenge1 = nodeChallenge();
    const startTs = Date.now();

    let ticket: string;
    let start: SsoStartResponse;

    if (manual) {
      // Manual / SSH code flow (`returnTo: "code"`)
      const startFields = {
        provider,
        device: key.id,
        name,
        returnTo: "code" as const,
        clientCommitment,
        challenge: challenge1,
        ts: startTs,
      };
      const startSig = b64u(key.sign(ssoStartSigningInput(startFields)));
      start = await fetchJson<SsoStartResponse>(
        doFetch,
        `${origin}/connect/sso/start`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", ...edgeHeaders },
          body: JSON.stringify({ ...startFields, sig: startSig }),
        },
        origin,
      );
      if (!verifyNodeProof(start.node, challenge1, start.proof)) {
        throw new CliError(`${origin}'s node identity proof failed on start; aborting`, EXIT.refused);
      }
      checkSignInPage(provider, start.authorizeUrl, origin, opts.signInAt ?? SSO_SIGN_IN_ORIGINS);

      io.say(`Open this URL in a browser to sign in with ${PROVIDER_NAMES[provider]}:`);
      io.say(`  ${start.authorizeUrl}`);
      if (!io.readLine) {
        throw new CliError("manual sign-in requires an interactive terminal to paste the completion code", EXIT.error);
      }
      const pasted = parseCompletionCode((await io.readLine("Paste the completion code from your browser: ")) ?? "");
      // The code names the address its page was at, which the node's own page writes: it is taken only where that is the
      // address inv asked, so a relay inv was given can't finish a sign-in through itself (docs/SECURITY.md, "a relay").
      // (Never the address the code named, in the words: whoever answers at the address asked could name a lookalike.)
      const asked = new URL(origin).host;
      if (pasted?.v === 1) {
        throw new CliError(`that completion code doesn't say which address showed it, so inv can't tell it came from ${asked}: the node is older than this inv. Nothing was connected: update the node, or pair with an invite`, EXIT.refused);
      }
      if (pasted && !sameOrigin(pasted.origin, origin)) {
        throw new CliError(`that completion code was shown at another address than the one inv asked, ${asked}: something there may be passing a node's answers on. Nothing was connected: connect to the address you know is your node's own`, EXIT.refused);
      }
      if (!pasted || pasted.tx !== start.tx) {
        throw new CliError("invalid completion code (expected the exact code shown after signing in)", EXIT.refused);
      }
      ticket = pasted.ticket;
    } else {
      // Ephemeral loopback listener (`127.0.0.1:0`, `returnTo: "cli-loopback"`)
      type Outcome = { ok: true; ticket: string } | { ok: false; error: string; words?: string };
      let expectedTx: string | null = null;
      let resolveCb!: (outcome: Outcome) => void;
      const callbackPromise = new Promise<Outcome>((res) => {
        resolveCb = res;
      });
      let settled = false;
      const finishCb = (outcome: Outcome) => {
        if (settled) return;
        settled = true;
        resolveCb(outcome);
      };

      const server = serveHttp({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (req.method !== "GET" || url.pathname !== "/sso-callback") {
            return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
          }
          const tx = url.searchParams.get("tx");
          const tk = url.searchParams.get("ticket");
          const err = url.searchParams.get("error");
          if (!expectedTx || tx !== expectedTx) {
            return new Response(LOOPBACK_ERR_HTML, { status: 400, headers: LOOPBACK_HEADERS });
          }
          // The node's own address, which its page wrote and a relay at the address inv asked can't rewrite: the answer
          // is taken only where it is that address, and never where it names none (docs/SECURITY.md, "a relay").
          const named = url.searchParams.getAll("origin");
          const asked = new URL(origin).host;
          if (named.length === 0) {
            finishCb({ ok: false, error: "no_origin", words: `the sign-in's answer didn't say which address it came from, so inv can't tell it came from ${asked}. Nothing was connected: update the node, or pair with an invite` });
            return new Response(LOOPBACK_ERR_HTML, { status: 403, headers: LOOPBACK_HEADERS });
          }
          if (named.length > 1 || !sameOrigin(named[0]!, origin)) {
            // (Never the address the answer named: whoever answers at the address asked picks that one, and could name a
            // lookalike to send you to.)
            finishCb({ ok: false, error: "other_origin", words: `the sign-in's answer named another address than the one inv asked, ${asked}: something there may be passing a node's answers on. Nothing was connected: connect to the address you know is your node's own` });
            return new Response(LOOPBACK_ERR_HTML, { status: 403, headers: LOOPBACK_HEADERS });
          }
          if (err) {
            finishCb({ ok: false, error: err });
            return new Response(LOOPBACK_ERR_HTML, { status: 403, headers: LOOPBACK_HEADERS });
          }
          if (!tk || !B64u32.safeParse(tk).success) {
            finishCb({ ok: false, error: "invalid_ticket" });
            return new Response(LOOPBACK_ERR_HTML, { status: 400, headers: LOOPBACK_HEADERS });
          }
          finishCb({ ok: true, ticket: tk });
          return new Response(LOOPBACK_OK_HTML, { status: 200, headers: LOOPBACK_HEADERS });
        },
      }, io.say);

      const timer = setTimeout(() => finishCb({ ok: false, error: "timed_out" }), opts.callbackTimeoutMs ?? 5 * 60_000);
      const onAbort = () => finishCb({ ok: false, error: "cancelled" });
      io.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const loopbackPort = server.port!;
        const startFields = {
          provider,
          device: key.id,
          name,
          returnTo: "cli-loopback" as const,
          loopbackPort,
          clientCommitment,
          challenge: challenge1,
          ts: startTs,
        };
        const startSig = b64u(key.sign(ssoStartSigningInput(startFields)));
        start = await fetchJson<SsoStartResponse>(
          doFetch,
          `${origin}/connect/sso/start`,
          {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json", ...edgeHeaders },
            body: JSON.stringify({ ...startFields, sig: startSig }),
          },
          origin,
        );
        if (!verifyNodeProof(start.node, challenge1, start.proof)) {
          throw new CliError(`${origin}'s node identity proof failed on start; aborting`, EXIT.refused);
        }
        checkSignInPage(provider, start.authorizeUrl, origin, opts.signInAt ?? SSO_SIGN_IN_ORIGINS);
        expectedTx = start.tx;

        io.say(`Opening ${PROVIDER_NAMES[provider]} sign-in in your browser…`);
        io.say(`If your browser didn't open, visit:\n  ${start.authorizeUrl}`);
        await (opts.openBrowser ?? defaultOpenBrowser)(start.authorizeUrl);

        const outcome = await callbackPromise;
        if (!outcome.ok) {
          throw new CliError(outcome.words ?? `sign-in did not complete (${outcome.error})`, EXIT.refused);
        }
        ticket = outcome.ticket;
      } finally {
        clearTimeout(timer);
        io.signal?.removeEventListener("abort", onAbort);
        server.stop(true);
      }
    }

    // 3. Finish handshake (`POST /connect/sso/finish`) with clientVerifier + P-256 PoP
    const challenge2 = nodeChallenge();
    const finishTs = Date.now();
    const finishSig = b64u(
      key.sign(
        ssoFinishSigningInput({
          tx: start.tx,
          ticketHash: sha256B64u(ticket),
          device: key.id,
          node: start.node,
          challenge: challenge2,
          ts: finishTs,
        }),
      ),
    );
    const finish = await fetchJson<SsoFinishResponse>(
      doFetch,
      `${origin}/connect/sso/finish`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...edgeHeaders },
        body: JSON.stringify({
          tx: start.tx,
          ticket,
          device: key.id,
          clientVerifier,
          challenge: challenge2,
          ts: finishTs,
          sig: finishSig,
        }),
      },
      origin,
    );

    if (!finish.enrolled || finish.node !== start.node || !verifyNodeProof(finish.node, challenge2, finish.proof)) {
      throw new CliError(`${origin}'s node identity proof failed on finish; aborting`, EXIT.refused);
    }

    // 4. Verify live signed invincible-req/v2 access with strict NodeProof pinning
    const { whoami: me, proven } = await provenWhoami<Whoami>(origin, key.id, key.sign, start.node, {
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(Object.keys(edgeHeaders).length ? { extraHeaders: edgeHeaders } : {}),
    });
    const not = notTheNode(origin, proven);
    if (not) throw not;
    if (proven.kind !== "same" || me.device !== key.id || me.kind !== "client") {
      throw new CliError("the node answered as if this device were another: not connected", EXIT.refused);
    }

    const pairing: Pairing = {
      v: 1,
      node: origin,
      nodeName: me.nodeName ?? finish.nodeName ?? null,
      fleet: finish.fleet,
      device: key.id,
      name,
      keystore,
      pairedAt: Date.now(),
      nodeId: start.node,
    };
    cli.savePairing(pairing);
    // A service token given in the environment for this origin is kept for it (cf-edge.json, 0600): inv's later calls
    // reach the node through the edge without the environment.
    const envToken = cli.envCfEdgeToken(opts.env);
    if (envToken && envToken.origin === origin) cli.saveCfEdgeToken(envToken.origin, envToken.clientId, envToken.clientSecret);
    io.say(`Connected to ${pairing.nodeName ?? origin}${finish.fleetName ? ` in ${finish.fleetName}` : ""} via ${PROVIDER_NAMES[provider]}. It may: ${me.scopes.join(", ")}. inv shows the board.`);
    if (finish.awaiting) {
      io.say(`It asks for ${finish.awaiting.scopes.join(", ")} too: approve that on a device of yours that already may (Needs you in an app, or \`invincible pairings\` on a node), only where it shows ${finish.awaiting.code}.`);
    }
    return {
      node: pairing.node,
      nodeName: pairing.nodeName,
      fleet: pairing.fleet,
      device: pairing.device,
      name: pairing.name,
      paired: true,
    };
  } catch (error) {
    await cli.forget(keystore);
    throw error;
  }
}
