import { type AccountFacts, type AccountSignInView, randomId } from "@invincible/core";
import { plainly } from "@invincible/models";
import { bytesWithin } from "./bounded.ts";
import { ForgeError, GITHUB_WEB } from "./forge-accounts.ts";

/*
 * GitHub's own sign-in for an account of yours (the projects page of 28 November 2026, approved): the device flow on
 * the GitHub App you registered, by its client id alone. You enter a code on GitHub's page while the node waits for it,
 * then the node keeps what GitHub gives: a token for eight hours, and its renewal for six months, which turns over with
 * each use (a device flow's tokens are renewed without the App's secret). What a sign-in holds while it waits (its
 * device code) is in this process only, for its minutes, and is never said to anyone.
 */

/** What GitHub gives at a sign-in, or a renewal: times in ms, null where it said none (a token that doesn't run out). */
export interface GitHubTokens {
  access: string;
  refresh: string | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
}

const DEVICE = `${GITHUB_WEB}/login/device/code`;
const TOKEN = `${GITHUB_WEB}/login/oauth/access_token`;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** How long a sign-in that ended is kept to be asked about. */
const KEPT_MS = 10 * 60_000;
const TOKEN_SHAPE = /^[\x21-\x7e]{8,1000}$/;

/** A form posted to GitHub's sign-in, its JSON answer read within a bound (an empty object when it isn't JSON). */
async function posted(fetchFn: typeof fetch, url: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await plainly(fetchFn, (why) => new ForgeError(502, `GitHub's sign-in: ${why}`))(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "Invincible" },
      body: new URLSearchParams(fields).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    if (error instanceof ForgeError) throw error;
    throw new ForgeError(502, "GitHub's sign-in couldn't be reached");
  }
  // (Read as it comes, cut the byte it passes 64 KiB: never read whole first. Its timeout holds over the read too.)
  let bytes: Uint8Array | null;
  try {
    bytes = await bytesWithin(response.body, response.headers.get("content-length"), 64 * 1024);
  } catch (error) {
    throw new ForgeError(502, `GitHub's sign-in ${(error as Error)?.name === "TimeoutError" ? "didn't finish its answer in time" : "broke off its answer"}`);
  }
  if (!bytes) throw new ForgeError(502, "GitHub's sign-in answered more than this node reads");
  const text = new TextDecoder().decode(bytes);
  try {
    const body = JSON.parse(text) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const seconds = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);

/** The tokens in an answer, held to their shape, or null when it gave none. */
function tokensOf(body: Record<string, unknown>, now: number): GitHubTokens | null {
  const access = typeof body.access_token === "string" && TOKEN_SHAPE.test(body.access_token) ? body.access_token : null;
  if (!access) return null;
  const refresh = typeof body.refresh_token === "string" && TOKEN_SHAPE.test(body.refresh_token) ? body.refresh_token : null;
  const expires = seconds(body.expires_in);
  const refreshExpires = seconds(body.refresh_token_expires_in);
  return { access, refresh, expiresAt: expires ? now + expires * 1000 : null, refreshExpiresAt: refreshExpires ? now + refreshExpires * 1000 : null };
}

/** A token renewed with GitHub: its renewal spent, a new pair given; null when GitHub won't (sign in again). */
export async function renewGitHub(fetchFn: typeof fetch, clientId: string, refresh: string, now: number): Promise<GitHubTokens | null> {
  return tokensOf(await posted(fetchFn, TOKEN, { client_id: clientId, grant_type: "refresh_token", refresh_token: refresh }), now);
}

interface Pending {
  id: string;
  clientId: string;
  deviceCode: string;
  code: string;
  page: string;
  expiresAt: number;
  interval: number;
  state: AccountSignInView["state"];
  account?: AccountFacts;
  why?: string;
  /** Your word, as the account it adds is recorded: from the device the sign-in began on. */
  by: { trust: "owner"; via?: string };
}

export interface GitHubSignInDeps {
  fetch: typeof fetch;
  /** Keep what a sign-in gave: the account it is (whose the token is, asked of GitHub), in the vault and the mind. */
  keep(tokens: GitHubTokens, by: Pending["by"]): Promise<AccountFacts>;
  log(line: string): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const sleeping = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

export class GitHubSignIns {
  private readonly pending = new Map<string, Pending>();
  private stopped = false;

  constructor(private readonly deps: GitHubSignInDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Begin one on the App with this client id: a code to enter on GitHub's page, waited for here. */
  async start(clientId: string, by: Pending["by"]): Promise<AccountSignInView> {
    this.sweep();
    const body = await posted(this.deps.fetch, DEVICE, { client_id: clientId });
    const deviceCode = typeof body.device_code === "string" && TOKEN_SHAPE.test(body.device_code) ? body.device_code : null;
    const code = typeof body.user_code === "string" && /^[A-Z0-9-]{4,20}$/.test(body.user_code) ? body.user_code : null;
    // (Its page is GitHub's own, or it isn't shown: never an address an answer could point you elsewhere with.)
    const page = typeof body.verification_uri === "string" && body.verification_uri.startsWith(`${GITHUB_WEB}/`) && body.verification_uri.length <= 200 ? body.verification_uri : null;
    if (!deviceCode || !code || !page) {
      const why =
        body.error === "incorrect_client_credentials" ? "GitHub doesn't know that App's client id: check it on the App's page (invincible account app github <client-id>)"
        : body.error === "device_flow_disabled" ? "your GitHub App's device flow is off: turn on Enable Device Flow on its page"
        : "GitHub's sign-in gave no code";
      throw new ForgeError(502, why);
    }
    const pending: Pending = { id: `si_${randomId()}`, clientId, deviceCode, code, page, expiresAt: this.now() + (seconds(body.expires_in) ?? 900) * 1000, interval: Math.max(1, seconds(body.interval) ?? 5), state: "waiting", by };
    this.pending.set(pending.id, pending);
    void this.wait(pending);
    return this.view(pending);
  }

  /** Where a sign-in stands, or null for one this process never began (or forgot). */
  state(id: string): AccountSignInView | null {
    const pending = this.pending.get(id);
    return pending ? this.view(pending) : null;
  }

  /** Waiting ends: the node is stopping. */
  stop(): void {
    this.stopped = true;
  }

  private view(p: Pending): AccountSignInView {
    if (p.state === "waiting") return { id: p.id, state: p.state, code: p.code, page: p.page, expiresAt: p.expiresAt };
    return { id: p.id, state: p.state, ...(p.account ? { account: p.account } : {}), ...(p.why ? { why: p.why } : {}) };
  }

  private async wait(p: Pending): Promise<void> {
    while (p.state === "waiting" && !this.stopped) {
      await (this.deps.sleep ?? sleeping)(p.interval * 1000);
      if (this.stopped) return;
      if (this.now() >= p.expiresAt) {
        p.state = "expired";
        p.why = "its code ran out before it was entered: sign in again";
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await posted(this.deps.fetch, TOKEN, { client_id: p.clientId, device_code: p.deviceCode, grant_type: DEVICE_GRANT });
      } catch {
        // (An answer missed: asked again at its next turn, until its code runs out.)
        continue;
      }
      const tokens = tokensOf(body, this.now());
      if (tokens) {
        try {
          p.account = await this.deps.keep(tokens, p.by);
          p.state = "added";
        } catch (error) {
          p.state = "failed";
          p.why = error instanceof ForgeError ? error.message : "its account couldn't be kept";
          this.deps.log(`accounts: GitHub's sign-in wasn't kept: ${p.why}`);
        }
        return;
      }
      if (body.error === "authorization_pending") continue;
      if (body.error === "slow_down") {
        p.interval += 5;
        continue;
      }
      if (body.error === "expired_token") {
        p.state = "expired";
        p.why = "its code ran out before it was entered: sign in again";
      } else if (body.error === "access_denied") {
        p.state = "denied";
        p.why = "you declined it on GitHub's page";
      } else {
        p.state = "failed";
        p.why = `GitHub said ${typeof body.error === "string" ? body.error.slice(0, 60) : "nothing this node could read"}`;
      }
      return;
    }
  }

  /** Sign-ins that ended long enough ago are forgotten, and ones whose codes ran out. */
  private sweep(): void {
    const now = this.now();
    for (const [id, p] of this.pending) if (now > p.expiresAt + KEPT_MS) this.pending.delete(id);
  }
}
