import { ApiError, apiFor, provenWhoami, setUnauthorizedHandler } from "./api.ts";
import { errorMessage } from "./context.ts";
import { type BrowserIdentity, createIdentity, KeyStoreUnavailable, loadIdentity } from "./identity.ts";
import { macApp, nodeHost, registersServiceWorker } from "./lib/mac-app.ts";
import { syncThemeColor } from "./prefs.ts";
import { renderAccessExpired, renderClockSkew, renderInsecure, renderKeyStoreUnavailable, renderNotYourNode, renderPairFailed, renderRevoked, renderUnreachable, renderWelcome } from "./screens.ts";
import { openLink } from "./live.ts";
import { renderShell } from "./shell.ts";
import type { WhoAmI } from "./types.ts";
import { toast } from "./ui/toast.ts";
import { handShared } from "./views/chat.ts";
import { isShare, readShare } from "./lib/share.ts";
import { namePrimary } from "./lib/primary.ts";
import { syncPush, takeDownWithdrawn } from "./views/notifications.ts";
import { preloadTerminal } from "./views/terminal.ts";
import { consentOf, keepConsent, keptConsent, renderAppConsent, takeConsent } from "./views/apps.ts";

/*
 * Boot: secure context → device key → (pairing | welcome | the app).
 * The pairing flow is a separate bundle (/pair.js, with the invite schema),
 * fetched only when a #pair= link is opened; daily use never loads it.
 */

const PAIR_MODULE = "/pair.js";
/** Signed requests are only accepted within a minute of the node's clock. */
const SKEW_MS = 50_000;
/** How long opening the app waits for the node before saying it can't reach it (and trying again on its own). */
const WHOAMI_TIMEOUT_MS = 12_000;
/** Times in a row the node couldn't be reached, for the back-off of the next try. */
let unreachable = 0;

/** Once per page: theme colour, service worker and its "new version" message. */
function init(): void {
  // iOS shows a control's pressed look (:active) only where something listens for touches: this listens, and does nothing.
  document.addEventListener("touchstart", () => {}, { passive: true });
  syncThemeColor();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", syncThemeColor);
  // (Not in the Mac app, where each page is let in only right after its node proved itself: lib/mac-app.ts.)
  if (!("serviceWorker" in navigator) || !isSecureContext || !registersServiceWorker()) return;
  let offered = false;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    if (offered || (event.data as { type?: string } | null)?.type !== "invincible:updated") return;
    offered = true;
    toast("A new version of your agent is ready", { action: { label: "Reload", run: () => location.reload() }, duration: 0 });
  });
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
    /* offline shell is a convenience, not a requirement */
  });
}

/** A 401 means a revoked or unknown key, unless this device's clock is simply wrong. */
function renderRefused(root: HTMLElement, error: ApiError): void {
  const skew = error.serverTime === null ? 0 : Date.now() - error.serverTime;
  if (Math.abs(skew) > SKEW_MS) renderClockSkew(root, skew, () => location.reload());
  else renderRevoked(root);
}

/** Something shared from another app (Android's share sheet: lib/share.ts): read once, and the chat is where it lands. */
const shared = location.pathname === "/" && isShare(location.search) ? readShare(location.search) : null;
if (location.pathname === "/" && isShare(location.search)) history.replaceState(null, "", "/#/chat");

async function boot(): Promise<void> {
  const root = document.getElementById("app")!;
  // (In the Mac app the page holds no key and asks the network for nothing, its code the app's own, every byte as the node
  // signed it: lib/mac-app.ts. Anywhere else, a page that isn't in a secure context is the insecure one.)
  if (!macApp() && (!isSecureContext || !crypto?.subtle)) {
    renderInsecure(root);
    return;
  }
  // In the Mac app, the terminal's emulator now, right after the node proved itself, rather than when a terminal opens.
  if (macApp()) preloadTerminal();

  let identity: BrowserIdentity | null;
  try {
    identity = await loadIdentity();
  } catch (error) {
    // Never treat an unreadable key store as "not paired": pairing would write a new key over the enrolled one.
    if (error instanceof KeyStoreUnavailable) {
      renderKeyStoreUnavailable(root, errorMessage(error.cause));
      return;
    }
    throw error;
  }
  // An app sent your browser here to be allowed (#/apps/allow/<request>): kept for this tab, so a sign-in first (whose
  // return replaces the address) comes back to it.
  const consent = consentOf(location.hash);
  if (consent) keepConsent(consent);
  const onInvite = (invite: string) => {
    history.replaceState(null, "", `${location.pathname}${location.search}#pair=${invite}`);
    void boot();
  };

  // SSO callback arrives in the URL fragment (`#sso=<tx>.<ticket>` or `#sso-error=<code>`):
  // strip it immediately from history before any async step so the ticket never lingers in history.
  const ssoTicketMatch = location.hash.match(/[#&]sso=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)/);
  const ssoErrorMatch = !ssoTicketMatch ? location.hash.match(/[#&]sso-error=([a-z0-9_-]+)/) : null;
  if (ssoTicketMatch || ssoErrorMatch) {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
    if (!identity?.enrolled) {
      try {
        const { handleSsoCallback } = (await import(PAIR_MODULE)) as typeof import("./pair.ts");
        await handleSsoCallback(
          root,
          identity,
          ssoTicketMatch
            ? { kind: "ticket", raw: `${ssoTicketMatch[1]!}.${ssoTicketMatch[2]!}`, tx: ssoTicketMatch[1]!, ticket: ssoTicketMatch[2]! }
            : { kind: "error", code: ssoErrorMatch![1]! },
          { onInvite, onConnected: () => void boot() },
        );
      } catch {
        renderPairFailed(root, "Your agent was just updated. Reload this page to continue signing in.");
      }
      return;
    }
  }

  const inviteText = location.hash.match(/[#&]pair=([A-Za-z0-9._-]+)/)?.[1];
  if (inviteText) {
    if (identity?.enrolled) {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
    } else {
      identity ??= await createIdentity();
      try {
        const { renderPairing } = (await import(PAIR_MODULE)) as typeof import("./pair.ts");
        renderPairing(root, identity, inviteText, () => void boot());
      } catch {
        // A cached app may point at a pairing bundle the node has since replaced.
        renderPairFailed(root, "Your agent was just updated. Reload this page to continue pairing.");
      }
      return;
    }
  }
  if (!identity?.enrolled) {
    // Easy Connect (SSO discovery + pasted invite): lazy-loaded with /pair.js; falls back to static welcome if offline.
    try {
      const { renderConnect } = (await import(PAIR_MODULE)) as typeof import("./pair.ts");
      await renderConnect(root, identity, { onInvite, onConnected: () => void boot() }, { app: keptConsent() !== null });
    } catch {
      renderWelcome(root, identity, onInvite);
    }
    return;
  }

  const api = apiFor(identity);
  setUnauthorizedHandler(() => {});
  // The node's live stream (live.ts), opened beside the first question: by the time the shell is drawn it has said
  // what it tells of, and what the shell shows is read once, after that.
  const link = openLink(api);
  let whoami: WhoAmI;
  try {
    // Proven: the node at this address signs this browser's challenge, so it is the one this browser paired with (it
    // pins the first; the slice 8 note's item 11). Another, or a proof that fails: nothing more is asked of it.
    const answered = await provenWhoami(identity, AbortSignal.timeout(WHOAMI_TIMEOUT_MS));
    if (answered.proven.kind === "other" || answered.proven.kind === "false") {
      link.stop();
      renderNotYourNode(root, answered.proven);
      return;
    }
    whoami = answered.whoami;
    namePrimary(whoami.primaryName);
    unreachable = 0;
  } catch (error) {
    link.stop();
    if (error instanceof ApiError && error.accessExpired) renderAccessExpired(root);
    else if (error instanceof ApiError && error.status === 401) renderRefused(root, error);
    else {
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      renderUnreachable(root, timedOut ? `No answer from ${nodeHost()} within ${WHOAMI_TIMEOUT_MS / 1000} s.` : errorMessage(error), () => void boot(), unreachable++);
    }
    return;
  }
  // Allowing an app: its own page, outside the app, once this device has proved its node (views/apps.ts).
  const allowing = takeConsent() ?? consent;
  if (allowing) {
    link.stop();
    history.replaceState(null, "", `${location.pathname}${location.search}`);
    void renderAppConsent(root, { api, whoami }, allowing);
    return;
  }
  if (shared) handShared(shared);
  // Notifications: the node's copy of this device's subscription is kept current (never asks, never turns on what you
  // turned off; one its push service dropped is made again). Begun before the views, whose card says it can't reach
  // this device only once this is done.
  void syncPush(api);
  // What was answered on another device meanwhile is taken down here when the app is looked at again.
  document.addEventListener("visibilitychange", () => void (!document.hidden && takeDownWithdrawn(api)));
  const shell = renderShell(root, { api, identity, whoami, link });

  // One refused request isn't proof of revocation: ask once more before leaving the app.
  let state: "ok" | "checking" | "refused" = "ok";
  setUnauthorizedHandler(() => {
    if (state !== "ok") return;
    state = "checking";
    api
      .get<WhoAmI>("/api/whoami")
      .then(() => {
        state = "ok";
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          state = "refused";
          shell.dispose();
          renderRefused(root, error);
        } else state = "ok";
      });
  });
}

init();
void boot();
