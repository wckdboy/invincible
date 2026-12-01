import { b64u, utf8 } from "@invincible/core/bytes";
import {
  CLOUDFLARE_REUSED_TOKEN,
  type ConnectMethodsResponse,
  formatCompletionCode,
  parseCompletionCode,
  parseConnectLink,
  sameOrigin,
  SSO_WEB_ELSEWHERE,
  type SsoAwaitingApproval,
  type SsoCallbackErrorCode,
  type SsoFinishResponse,
  ssoFinishSigningInput,
  type SsoProvider,
  type SsoStartFields,
  type SsoStartResponse,
  ssoStartSigningInput,
} from "@invincible/core/connect";
import { nodeChallenge, verifyNodeProof } from "@invincible/core/request-auth";
import { ApiError, connectGet, connectPost } from "./api.ts";
import { errorMessage } from "./context.ts";
import {
  type BrowserIdentity,
  clearSsoPending,
  createIdentity,
  defaultDeviceName,
  forgetIdentity,
  loadSsoPending,
  runningAsApp,
  saveIdentity,
  saveSsoPending,
  signerFor,
} from "./identity.ts";
import { isIos, pairingNote } from "./lib/push.ts";
import { greeting } from "./lib/time.ts";
import { shortId } from "./lib/text.ts";
import { hero, inviteFrom, renderClockSkew, solo, trustStrip } from "./screens.ts";
import { busy, button, callout, copyField, copyText, onePrimary, sasCode as sasDigits } from "./ui/controls.ts";
import { h, replace, svg } from "./ui/dom.ts";
import { icon } from "./ui/icons.ts";

/*
 * Easy Connect (lazy-loaded inside /pair.js; daily paired use never loads this):
 *   1. Discovery (`GET /connect/methods`) renders only enabled SSO providers dynamically.
 *   2. Proof-of-possession handshake (`POST /connect/sso/start` → IdP / Cloudflare Access
 *      → `POST /connect/sso/finish`) signs with this browser's non-extractable WebCrypto
 *      P-256 key and verifies strict Ed25519 NodeProof on both start and finish.
 *   3. Cloudflare Access zero-reload fast path (`POST /connect/sso/cloudflare/verify`) when
 *      an active Access session is already present (`cloudflareHint: true`), falling back
 *      cleanly to top-level navigation (`location.assign`) with zero CSP relaxation.
 *   4. iOS standalone PWA partition fallback: when `#sso=<tx>.<ticket>` returns in a Safari
 *      window without the Home Screen app's storage (its pending sign-in is kept beside its key,
 *      identity.ts), shows a 1-tap completion code the owner pastes back into the Home Screen app.
 */

const SKEW_MS = 50_000;
const METHODS_TIMEOUT_MS = 3500;
const PROVIDER_ORDER: readonly SsoProvider[] = ["google", "cloudflare", "github"];

export interface PendingSso {
  tx: string;
  clientVerifier: string;
  node: string;
  provider: SsoProvider;
  expiresAt: number;
}

export interface ConnectCallbacks {
  onInvite: (invite: string) => void;
  onConnected: () => void;
}

export interface ConnectScreenOptions {
  error?: string;
  /** The sign-in under way in this browser, if any (renderConnect reads it). */
  pending?: PendingSso | null;
  /** An app sent you here to be allowed, which waits until this browser is in. */
  app?: boolean;
  /** Override top-level redirect in tests. */
  navigate?: (url: string) => void;
}

const PROVIDER_LABELS: Record<SsoProvider, string> = {
  google: "Google",
  cloudflare: "Cloudflare",
  github: "GitHub",
};

/** Monochrome provider marks on a 24px grid using currentColor (zero colour chrome). */
function providerMark(provider: SsoProvider): SVGSVGElement {
  const el = svg("svg", {
    viewBox: "0 0 24 24",
    width: 18,
    height: 18,
    fill: "currentColor",
    class: "icon sso-mark",
    focusable: "false",
    "aria-hidden": "true",
  });
  if (provider === "google") {
    el.appendChild(
      svg("path", {
        d: "M12 10.2v3.9h5.45c-.24 1.25-.96 2.3-2.04 3.01v2.5h3.3c1.93-1.78 3.04-4.4 3.04-7.51 0-.72-.06-1.42-.19-2.1H12zM12 22c2.75 0 5.06-.91 6.75-2.46l-3.3-2.5c-.91.61-2.08.97-3.45.97-2.65 0-4.9-1.79-5.7-4.2H2.89v2.58A10 10 0 0 0 12 22zM6.3 13.81A6 6 0 0 1 5.99 12c0-.63.11-1.24.31-1.81V7.61H2.89A10 10 0 0 0 2 12c0 1.61.39 3.14 1.08 4.49l3.22-2.68zM12 5.98c1.5 0 2.84.51 3.9 1.52l2.92-2.92C17.05 2.94 14.75 2 12 2A10 10 0 0 0 2.89 7.61l3.41 2.58C7.1 7.77 9.35 5.98 12 5.98z",
      }),
    );
  } else if (provider === "cloudflare") {
    el.appendChild(
      svg("path", {
        d: "M16.6 17.5H6.4a3.9 3.9 0 0 1-.52-7.77A5.4 5.4 0 0 1 16.3 8.9a3.6 3.6 0 0 1 4.2 3.55A3.55 3.55 0 0 1 16.6 17.5zm-10.2-6a2.1 2.1 0 0 0 0 4.2h10.2a1.75 1.75 0 0 0 0-3.5h-.95l-.22-.92a3.6 3.6 0 0 0-6.98-.18l-.25.85-.88-.2a2.1 2.1 0 0 0-.92-.25z",
      }),
    );
  } else {
    el.appendChild(
      svg("path", {
        d: "M12 2.25a9.75 9.75 0 0 0-3.08 19c.49.09.67-.21.67-.47v-1.66c-2.72.59-3.29-1.31-3.29-1.31-.45-1.13-1.09-1.43-1.09-1.43-.89-.61.07-.6.07-.6.98.07 1.5 1.01 1.5 1.01.87 1.5 2.29 1.06 2.85.81.09-.63.34-1.06.62-1.31-2.17-.25-4.46-1.09-4.46-4.84 0-1.07.38-1.94 1.01-2.63-.1-.25-.44-1.24.1-2.59 0 0 .82-.26 2.69 1a9.4 9.4 0 0 1 4.9 0c1.87-1.26 2.69-1 2.69-1 .54 1.35.2 2.34.1 2.59.63.69 1.01 1.56 1.01 2.63 0 3.76-2.29 4.59-4.47 4.83.35.3.66.9.66 1.82v2.7c0 .26.18.57.68.47A9.75 9.75 0 0 0 12 2.25z",
      }),
    );
  }
  return el;
}

export function enabledSsoProviders(methods: ConnectMethodsResponse): SsoProvider[] {
  return PROVIDER_ORDER.filter((p) => methods[p]);
}

export function ssoErrorMessage(code: string): string {
  switch (code as SsoCallbackErrorCode) {
    case "access_denied":
      return "That account isn't on this node's Easy Connect allowlist, or sign-in was declined.";
    case "expired":
      return `That sign-in expired before it finished, or ${CLOUDFLARE_REUSED_TOKEN}. Try again.`;
    case "not_configured":
      return "That sign-in method isn't enabled on this node.";
    case "invalid_state":
      return "That sign-in link was already used or didn't match this browser. Start again below.";
    case "provider_error":
    default:
      return "The identity provider returned an error. Try again, or use a one-time invite link.";
  }
}

/** The sign-in under way in this browser (beside its key, identity.ts), or null: one malformed or expired is removed. */
export async function loadPendingSso(now = Date.now()): Promise<PendingSso | null> {
  try {
    const parsed = (await loadSsoPending()) as Partial<PendingSso> | null;
    if (parsed === null) return null;
    if (
      typeof parsed !== "object" ||
      typeof parsed.tx !== "string" ||
      typeof parsed.clientVerifier !== "string" ||
      typeof parsed.node !== "string" ||
      (parsed.provider !== "google" && parsed.provider !== "cloudflare" && parsed.provider !== "github") ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt <= now
    ) {
      await clearPendingSso();
      return null;
    }
    return { tx: parsed.tx, clientVerifier: parsed.clientVerifier, node: parsed.node, provider: parsed.provider, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

export async function savePendingSso(pending: PendingSso): Promise<void> {
  try {
    await saveSsoPending({ ...pending });
  } catch {
    /* storage unavailable: the completion code is the way back */
  }
}

export async function clearPendingSso(): Promise<void> {
  try {
    await clearSsoPending();
  } catch {
    /* ignore */
  }
}

function randomVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64u(bytes);
}

async function sha256B64uWeb(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(text));
  return b64u(new Uint8Array(digest));
}

/**
 * The completion code this page shows for a sign-in's ticket when it holds no sign-in of its own (iOS: the Home Screen
 * app's storage is apart from Safari's). It names this page's address, `here` (core's completion code), so it is taken
 * only by a page at the same address (takeCompletionCode).
 */
export function shownCompletionCode(sso: { tx: string; ticket: string }, here: string): string {
  return formatCompletionCode({ tx: sso.tx, ticket: sso.ticket, origin: here });
}

/**
 * A pasted completion code, taken only where the address it names is this page's (`here`, its location.origin). A page
 * at another address passing your node's own web app on (a relay) can't finish a sign-in whose code your node's address
 * showed, which would enrol this browser through it (docs/SECURITY.md, "a relay"). Its words name this page's address,
 * never the code's: whoever made a page could name a lookalike.
 */
export function takeCompletionCode(text: string, here: string): { tx: string; ticket: string } | { problem: string } {
  const code = parseCompletionCode(text);
  if (code?.v === 1) return { problem: "That code is from an older version of Invincible and doesn't say which address showed it. Reload this page and sign in again." };
  if (!code) return { problem: "Paste the full completion code shown after signing in." };
  if (!sameOrigin(code.origin, here)) {
    return { problem: `That code was shown at another address than this page's, ${new URL(here).host}. Nothing was sent: paste a code only into Invincible at the address that showed it, your node's own.` };
  }
  return { tx: code.tx, ticket: code.ticket };
}

/** What the node's refusal of a sign-in from a page at another address than its own means, naming this page's. */
export function webSignInElsewhere(here: string): string {
  return `This page is at ${new URL(here).host}, which isn't your node's own address, so it can't sign in here. Open Invincible at your node's own address and sign in there.`;
}

/** Sign and send `POST /connect/sso/start`, verifying strict Ed25519 NodeProof before trusting the node. */
async function startSsoTransaction(
  identity: BrowserIdentity,
  provider: SsoProvider,
  name: string,
): Promise<{ start: SsoStartResponse; clientVerifier: string }> {
  const clientVerifier = randomVerifier();
  const clientCommitment = await sha256B64uWeb(clientVerifier);
  const challenge = nodeChallenge();
  const ts = Date.now();
  const fields: SsoStartFields = {
    provider,
    device: identity.device,
    name,
    returnTo: "web",
    clientCommitment,
    challenge,
    ts,
  };
  const sig = b64u(await signerFor(identity)(ssoStartSigningInput(fields)));
  const start = await connectPost<SsoStartResponse>("/connect/sso/start", { ...fields, sig });
  if (!verifyNodeProof(start.node, challenge, start.proof)) {
    throw new Error("This node's identity proof did not verify. Stopping here to be safe.");
  }
  return { start, clientVerifier };
}

/** Sign and send `POST /connect/sso/finish`, verifying strict Ed25519 NodeProof and matching pinned node. */
export async function finishSsoTransaction(
  identity: BrowserIdentity,
  pending: PendingSso,
  ticket: string,
): Promise<SsoFinishResponse> {
  const challenge = nodeChallenge();
  const ts = Date.now();
  const ticketHash = await sha256B64uWeb(ticket);
  const sig = b64u(
    await signerFor(identity)(
      ssoFinishSigningInput({
        tx: pending.tx,
        ticketHash,
        device: identity.device,
        node: pending.node,
        challenge,
        ts,
      }),
    ),
  );
  const finished = await connectPost<SsoFinishResponse>("/connect/sso/finish", {
    tx: pending.tx,
    ticket,
    device: identity.device,
    clientVerifier: pending.clientVerifier,
    challenge,
    ts,
    sig,
  });
  if (finished.node !== pending.node || !verifyNodeProof(finished.node, challenge, finished.proof)) {
    throw new Error("This node's identity proof did not match the node that started sign-in. Stopping here.");
  }
  identity.enrolled = true;
  identity.node = finished.node;
  identity.name = finished.name;
  await saveIdentity(identity);
  await clearPendingSso();
  return finished;
}

/**
 * Signed in, with some of its permissions waiting for your approval (fleet:admin, vault:write, brain:write: core's
 * SSO_APPROVAL_SCOPES): the code to approve it by, on a device that already may, before going on into the app.
 */
function renderAwaitingApproval(root: HTMLElement, awaiting: SsoAwaitingApproval, onContinue: () => void): void {
  document.title = "Approve full access · Invincible";
  const screen = solo(
    hero("Connected. One more step for full access.", "This device can talk to your agent and read now. To manage your fleet, its keys and how your agent works too, approve it on a device you already have."),
    h(
      "section",
      { class: "card stack" },
      h("div", { class: "label" }, "Approve it only where it shows this code"),
      sasDigits(awaiting.code),
      h("p", { class: "small muted" }, "In Needs you on that device, or with invincible pairings on a node. Everything else here works meanwhile."),
      button("Continue", { variant: "primary", block: true, onClick: onContinue }),
    ),
  );
  screen.querySelector(".solo-card")?.classList.add("connect-card");
  replace(root, screen);
  onePrimary(root);
}

/** On into the app once signed in; first the code to approve the rest by, where some of its permissions wait. */
function connected(root: HTMLElement, finished: SsoFinishResponse, onConnected: () => void, afterMs = 0): void {
  if (finished.awaiting) renderAwaitingApproval(root, finished.awaiting, onConnected);
  else if (afterMs > 0) setTimeout(onConnected, afterMs);
  else onConnected();
}

const DEFAULT_METHODS: ConnectMethodsResponse = {
  v: 1,
  pair: true,
  google: false,
  cloudflare: false,
  github: false,
  cloudflareHint: false,
};

/** Fetch discovery methods without failing the screen if the node is older or offline. */
export async function discoverMethods(timeoutMs = METHODS_TIMEOUT_MS): Promise<ConnectMethodsResponse> {
  try {
    const res = await connectGet<Partial<ConnectMethodsResponse>>("/connect/methods", timeoutMs);
    return {
      v: 1,
      pair: true,
      google: Boolean(res.google),
      cloudflare: Boolean(res.cloudflare),
      github: Boolean(res.github),
      cloudflareHint: Boolean(res.cloudflareHint),
    };
  } catch {
    return { ...DEFAULT_METHODS };
  }
}

/**
 * Render the discovery-driven Connect screen (0, 1, 2, or 3 enabled SSO providers).
 * Exported directly so tests and screenshot checks can verify `onePrimary` across all 4 states.
 */
export function renderConnectScreen(
  root: HTMLElement,
  initialIdentity: BrowserIdentity | null,
  methods: ConnectMethodsResponse,
  callbacks: ConnectCallbacks,
  options: ConnectScreenOptions = {},
): void {
  document.title = "Connect · Invincible";
  let identity = initialIdentity;
  const enabled = enabledSsoProviders(methods);
  const hasSso = enabled.length > 0;
  const standalone = runningAsApp();
  const redirect = options.navigate ?? ((url: string) => location.assign(url));

  let deviceName = identity?.name || defaultDeviceName();
  const statusBox = h("div", { class: "stack tight", "aria-live": "polite" });
  if (options.error) {
    replace(statusBox, callout("danger", options.error, { title: "Sign-in didn't finish" }));
  }

  const handleClockOrError = (error: unknown, retry: () => void): void => {
    if (error instanceof ApiError && error.status === 401 && error.serverTime !== null) {
      const skew = Date.now() - error.serverTime;
      if (Math.abs(skew) > SKEW_MS) {
        renderClockSkew(root, skew, retry);
        return;
      }
    }
    if (error instanceof ApiError && error.status === 403 && error.message === SSO_WEB_ELSEWHERE) {
      replace(statusBox, callout("danger", webSignInElsewhere(location.origin)));
      return;
    }
    if (error instanceof ApiError && error.status === 409 && /already enrolled/i.test(error.message)) {
      replace(
        statusBox,
        callout(
          "danger",
          "This browser's device key is already known to the fleet. If it was revoked, forget the key and sign in again.",
          {
            actions: button("Forget this browser's key", {
              size: "sm",
              onClick: async () => {
                await forgetIdentity();
                location.reload();
              },
            }),
          },
        ),
      );
      return;
    }
    replace(statusBox, callout("danger", errorMessage(error)));
  };

  async function ensureIdentity(): Promise<BrowserIdentity> {
    const cleanName = deviceName.trim().slice(0, 64) || defaultDeviceName();
    if (!identity) {
      identity = await createIdentity(cleanName);
    } else if (identity.name !== cleanName) {
      identity.name = cleanName;
      await saveIdentity(identity);
    }
    return identity;
  }

  async function beginSso(provider: SsoProvider, btn: HTMLButtonElement): Promise<void> {
    replace(statusBox);
    await busy(btn, async () => {
      try {
        const id = await ensureIdentity();
        const { start, clientVerifier } = await startSsoTransaction(id, provider, id.name);
        const pending: PendingSso = {
          tx: start.tx,
          clientVerifier,
          node: start.node,
          provider,
          expiresAt: start.expiresAt,
        };
        await savePendingSso(pending);

        if (provider === "cloudflare" && methods.cloudflareHint) {
          // Zero-reload fast path when an Access session is already present on this origin.
          try {
            const verified = await connectPost<{ tx: string; ticket: string }>("/connect/sso/cloudflare/verify", {
              tx: start.tx,
            });
            const finished = await finishSsoTransaction(id, pending, verified.ticket);
            replace(statusBox, callout("ok", "Signed in and verified. Welcome to the fleet.", { icon: "shield-check" }));
            connected(root, finished, callbacks.onConnected, 450);
            return;
          } catch (verifyErr) {
            if (verifyErr instanceof ApiError && verifyErr.accessExpired) {
              // Edge intercepted verify before reaching the node: start.tx is still pending.
              redirect(start.authorizeUrl);
              return;
            }
            if (verifyErr instanceof ApiError && verifyErr.status === 401) {
              // Node saw no Access session and consumed start.tx: start a fresh tx and navigate top-level.
              const retryStart = await startSsoTransaction(id, provider, id.name);
              await savePendingSso({
                tx: retryStart.start.tx,
                clientVerifier: retryStart.clientVerifier,
                node: retryStart.start.node,
                provider,
                expiresAt: retryStart.start.expiresAt,
              });
              redirect(retryStart.start.authorizeUrl);
              return;
            }
            // Genuine 403 allowlist refusal or service_token rejection: show inline, never loop.
            await clearPendingSso();
            throw verifyErr;
          }
        }

        redirect(start.authorizeUrl);
      } catch (error) {
        handleClockOrError(error, () => void beginSso(provider, btn));
      }
    });
  }

  // ---- Enabled SSO buttons (at most the first carries primary ink) ----------
  const ssoStack = hasSso
    ? h(
        "div",
        { class: "connect-sso-list" },
        ...enabled.map((provider, index) => {
          const isPrimary = index === 0;
          const label = `Continue with ${PROVIDER_LABELS[provider]}`;
          const hint = provider === "cloudflare" && methods.cloudflareHint ? "Already signed in — 1 tap" : null;
          const btn = h(
            "button",
            {
              class: `btn lg block connect-sso-btn${isPrimary ? " primary" : ""}`,
              type: "button",
              "data-provider": provider,
            },
            providerMark(provider),
            h(
              "span",
              { class: "connect-sso-text" },
              h("span", { class: "connect-sso-label" }, label),
              hint ? h("span", { class: "connect-sso-sub" }, hint) : null,
            ),
          );
          btn.addEventListener("click", () => void beginSso(provider, btn));
          return btn;
        }),
      )
    : null;

  const divider = hasSso ? h("div", { class: "connect-or", role: "separator" }, h("span", {}, "or")) : null;

  // ---- Invite link form -----------------------------------------------------
  const field = h("input", {
    class: "input",
    type: "url",
    id: "invite-link",
    placeholder: "https://…#pair=gi1.… or gi1.…",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
  });
  const problem = h("div", { class: "hint", "aria-live": "polite" });
  const submitInvite = button(hasSso ? "Use invite link" : "Continue", {
    variant: hasSso ? "default" : "primary",
    type: "submit",
    block: true,
  });
  const inviteForm = h(
    "form",
    {
      class: "stack tight",
      onsubmit: (event: Event) => {
        event.preventDefault();
        problem.textContent = "";
        const raw = field.value.trim();
        const parsed = parseConnectLink(raw);
        if (parsed?.kind === "invite") {
          callbacks.onInvite(parsed.invite);
          return;
        }
        const fallback = inviteFrom(raw);
        if (fallback) {
          callbacks.onInvite(fallback);
          return;
        }
        if (parsed?.kind === "connect") {
          if (parsed.origin === location.origin) {
            problem.textContent = hasSso
              ? "You're already on this node — choose a sign-in button above."
              : "You're already on this node. Paste a one-time invite link to pair.";
          } else {
            problem.textContent = `That Quick Connect link is for ${new URL(parsed.origin).host}. Open it there to connect.`;
          }
          return;
        }
        problem.textContent = "That isn't an invite link. Copy the link from `invincible invite --client` or Pair a device.";
      },
    },
    h("label", { for: "invite-link", class: hasSso ? "small strong" : "strong" }, hasSso ? "Paste an invite link" : "Have an invite? Paste the link"),
    field,
    problem,
    submitInvite,
  );

  // ---- iOS Home Screen PWA completion code fallback -------------------------
  const pendingNow = options.pending ?? null;
  let completionBlock: HTMLElement | null = null;
  if (hasSso || pendingNow) {
    const codeInput = h("input", {
      class: "input mono",
      type: "text",
      id: "sso-completion-code",
      placeholder: "Paste completion code…",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
    });
    const codeProblem = h("div", { class: "hint", "aria-live": "polite" });
    const codeSubmit = button("Complete sign-in", { variant: "default", type: "submit", block: true });
    const codeForm = h(
      "form",
      {
        class: "stack tight",
        onsubmit: (event: Event) => {
          event.preventDefault();
          codeProblem.textContent = "";
          const parsedCode = takeCompletionCode(codeInput.value, location.origin);
          if ("problem" in parsedCode) {
            codeProblem.textContent = parsedCode.problem;
            return;
          }
          void busy(codeSubmit, async () => {
            const active = await loadPendingSso();
            if (!active || active.tx !== parsedCode.tx) {
              codeProblem.textContent = "That code doesn't match an active sign-in started from this app, or it expired. Start sign-in again above.";
              return;
            }
            try {
              const id = await ensureIdentity();
              const finished = await finishSsoTransaction(id, active, parsedCode.ticket);
              replace(statusBox, callout("ok", "Signed in and verified. Welcome to the fleet.", { icon: "shield-check" }));
              connected(root, finished, callbacks.onConnected, 450);
            } catch (error) {
              handleClockOrError(error, () => location.reload());
            }
          });
        },
      },
      h("p", { class: "tiny subtle" }, "If sign-in opened in Safari outside this Home Screen app, paste the one-time completion code here."),
      codeInput,
      codeProblem,
      codeSubmit,
    );
    completionBlock = h(
      "details",
      { class: "connect-disclosure", open: Boolean(pendingNow && standalone) },
      h("summary", {}, icon("chevron-right", { size: 14, class: "chev" }), "Have a completion code?"),
      h("div", { class: "connect-disclosure-body" }, codeForm),
    );
  }

  // ---- Collapsible single-line device name disclosure -----------------------
  const nameLabel = h("span", { class: "connect-device-val" }, deviceName);
  const nameInput = h("input", {
    class: "input",
    type: "text",
    id: "connect-device-name",
    value: deviceName,
    maxlength: 64,
    autocomplete: "off",
    autocorrect: "off",
    spellcheck: "false",
  });
  nameInput.addEventListener("input", () => {
    const clean = nameInput.value.trim().slice(0, 64) || defaultDeviceName();
    deviceName = clean;
    nameLabel.textContent = clean;
  });
  const deviceDisclosure = h(
    "details",
    { class: "connect-disclosure" },
    h(
      "summary",
      {},
      icon("chevron-right", { size: 14, class: "chev" }),
      h("span", { class: "subtle" }, "Device name · "),
      nameLabel,
    ),
    h(
      "div",
      { class: "connect-disclosure-body stack tight" },
      h("label", { for: "connect-device-name", class: "tiny subtle" }, "How this device appears in your fleet"),
      nameInput,
    ),
  );

  // ---- Invite instructions (visible when invite-only, tucked when SSO on) ---
  const steps = h(
    "ol",
    { class: "steps-num" },
    h("li", {}, h("div", {}, h("span", { class: "strong plain" }, "On any of your nodes, run"), copyField("invincible invite --client"))),
    h(
      "li",
      {},
      h(
        "div",
        {},
        h(
          "span",
          {},
          standalone
            ? "Copy the link it prints and paste it below. It works once and expires in ten minutes."
            : ["Open the link it prints ", h("strong", {}, "on this device"), ", or paste it below. It works once and expires in ten minutes."],
        ),
      ),
    ),
    h("li", {}, h("div", {}, h("span", {}, "Both screens show a six-digit code. Approve on the node ", h("strong", {}, "only if the codes match"), "."))),
  );

  const note = pairingNote({ ios: isIos(navigator), standalone });
  const heading = hasSso ? "Connect to Invincible" : `${greeting()}.`;
  const lede = hasSso
    ? h("span", { class: "connect-host-pill mono" }, location.host)
    : standalone
      ? "This app isn't part of your fleet yet."
      : "This browser isn't part of your fleet yet. Pairing takes a minute and needs one of your nodes.";

  const mainCard = h(
    "section",
    { class: "card", "aria-label": hasSso ? "Connect to this node" : "How to pair" },
    statusBox,
    ssoStack,
    divider,
    hasSso ? null : steps,
    inviteForm,
    hasSso
      ? h(
          "details",
          { class: "connect-disclosure" },
          h("summary", {}, icon("chevron-right", { size: 14, class: "chev" }), "How to create a one-time invite"),
          h("div", { class: "connect-disclosure-body" }, steps),
        )
      : null,
    completionBlock,
    deviceDisclosure,
    identity
      ? h(
          "p",
          { class: "tiny subtle centered" },
          standalone ? "This app's key " : "This browser's key ",
          h("span", { class: "mono" }, shortId(identity.device, 12)),
        )
      : null,
  );

  const screen = solo(
    hero(heading, lede),
    options.app ? callout("info", "Sign this browser in first, here. Then you're asked what the app may do, if anything.", { title: "An app asks to connect to this node" }) : null,
    note === "pair-this-app"
      ? callout(
          "info",
          hasSso
            ? "An app on your Home Screen keeps its own device key, apart from Safari's. If signing in opens Safari, copy the one-time completion code back here."
            : "An app on your Home Screen keeps its own key, apart from the browser's, so it pairs on its own even if the browser already did. Links open in the browser, not here: paste the invite below instead.",
          { title: "Pair this app itself" },
        )
      : note === "home-screen-first"
        ? callout(
            "info",
            "In Safari, tap Share (in the ⋯ menu on iOS 26), then Add to Home Screen (under More if it isn't listed), and open your agent from there to connect it. The app on your Home Screen keeps its own key, apart from Safari's, and only it can get notifications.",
            { title: "On an iPhone, add it to your Home Screen first" },
          )
        : null,
    mainCard,
    // (The strip says the key's promise: nothing under it says it again, as on the joining page.)
    trustStrip(),
  );
  screen.querySelector(".solo-card")?.classList.add("connect-card");
  replace(root, screen);
  // Guarantee at most one enabled primary action on screen across all 0/1/2/3 SSO states.
  onePrimary(root);
  if (!hasSso && standalone) field.focus();
}

/** Discover methods first, then render the Connect screen in a single frame (zero layout shift). */
export async function renderConnect(
  root: HTMLElement,
  identity: BrowserIdentity | null,
  callbacks: ConnectCallbacks,
  options: ConnectScreenOptions = {},
): Promise<void> {
  const [methods, pending] = await Promise.all([discoverMethods(), loadPendingSso()]);
  renderConnectScreen(root, identity, methods, callbacks, { ...options, pending });
}

/**
 * Calm fallback shown when `#sso=<tx>.<ticket>` returns in a browser partition without this sign-in's storage (iOS PWA):
 * the code names this page's address, the node's own, and a page takes it only there (takeCompletionCode).
 */
function renderCompletionCodeScreen(root: HTMLElement, sso: { tx: string; ticket: string }, onStartOver: () => void): void {
  document.title = "Finish signing in · Invincible";
  const code = shownCompletionCode(sso, location.origin);
  const copyBtn = button("Copy completion code", {
    variant: "primary",
    icon: "copy",
    block: true,
    onClick: () => void copyText(code, "Completion code copied"),
  });
  const screen = solo(
    hero("Finish signing in", `If you started signing in from the Invincible app on your Home Screen, at ${location.host}, copy this one-time code and paste it there.`),
    h(
      "section",
      { class: "card" },
      callout("warn", `Don't share this code with anyone. Paste it only into the Invincible app on this device, at ${location.host}, and only if you started this sign-in there yourself: whoever pastes it first connects their device to your fleet.`, { title: "Only for your own app" }),
      h("div", { class: "connect-code-box mono", tabindex: 0 }, code),
      copyBtn,
      h("p", { class: "tiny subtle centered" }, "Works once and expires in 90 seconds. Only the app that started sign-in can use it."),
      button("Start over in this browser", { variant: "ghost", block: true, onClick: onStartOver }),
    ),
    h("footer", { class: "solo-foot" }, h("span", {}, "Invincible · one mind, many bodies")),
  );
  screen.querySelector(".solo-card")?.classList.add("connect-card");
  replace(root, screen);
  onePrimary(root);
}

/** Handle `#sso=<tx>.<ticket>` or `#sso-error=<code>` after OAuth / Cloudflare Access redirect. */
export async function handleSsoCallback(
  root: HTMLElement,
  identity: BrowserIdentity | null,
  callback: { kind: "ticket"; raw: string; tx: string; ticket: string } | { kind: "error"; code: string },
  callbacks: ConnectCallbacks,
): Promise<void> {
  if (callback.kind === "error") {
    await clearPendingSso();
    await renderConnect(root, identity, callbacks, { error: ssoErrorMessage(callback.code) });
    return;
  }

  const pending = await loadPendingSso();
  if (!pending || pending.tx !== callback.tx || !identity) {
    // Different storage partition (most commonly iOS Home Screen PWA → SafariViewController):
    // give the owner a 1-tap copy button to paste into the app that holds the key & clientVerifier.
    renderCompletionCodeScreen(root, callback, () => void renderConnect(root, identity, callbacks));
    return;
  }

  document.title = "Finishing sign-in · Invincible";
  replace(
    root,
    solo(
      hero("Finishing sign-in…", "Verifying your node and registering this device's key."),
      h("section", { class: "card centered" }, h("div", { class: "row centered small muted" }, h("span", { class: "spinner", "aria-hidden": "true" }), "One moment…")),
    ),
  );

  try {
    connected(root, await finishSsoTransaction(identity, pending, callback.ticket), callbacks.onConnected);
  } catch (error) {
    await clearPendingSso();
    if (error instanceof ApiError && error.status === 401 && error.serverTime !== null) {
      const skew = Date.now() - error.serverTime;
      if (Math.abs(skew) > SKEW_MS) {
        renderClockSkew(root, skew, () => void renderConnect(root, identity, callbacks));
        return;
      }
    }
    await renderConnect(root, identity, callbacks, { error: errorMessage(error) });
  }
}
