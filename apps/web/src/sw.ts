import { GENERIC_NOTIFICATION, isConversationId, isNotifyActionId, isNotifyTaskId, isQuietKind, NOTIFY_OPENS, type NotifyOpen, type NotifyPayload, notifyUrl, readNotifyPayload } from "@invincible/core/notify-payload";
import { afterPush, badgeCount, type BadgeState, type Badging, NO_BADGE, readBadgeMessage, readBadgeState, showBadge } from "./lib/badge.ts";
import { placeOf, readShowing, SHOWING_QUESTION, SHOWING_WAIT_MS, showsEveryPush, showsThatVeryThing } from "./lib/showing.ts";

/*
 * Service worker: keeps the app shell available offline, and shows what the primary
 * pushes to this device (below the caching: "It comes to you").
 * The page itself comes from the network first (it carries all the CSS), the
 * cached copy only when the network is slow or gone. Other shell assets are served
 * from cache and refreshed in the background (stale-while-revalidate).
 * Anything under /api, /link, /gw, /connect or /oauth is never cached: those are signed
 * or live sign-in requests and always go straight to the network. The pairing bundle (/pair.js)
 * is not cached either: pairing needs the network anyway. (The agents are orbs,
 * drawn by the app itself: there are no pictures of them to keep.)
 */

const VERSION = "invincible-shell-v11";
// (Not the SVG icons: the app never shows them, a browser fetches its favicon itself, and the installer its icons.)
const SHELL = ["/", "/app.js", "/boot.js", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png", "/fonts/geist.woff2"];
const NEVER_CACHE = ["/api/", "/link/", "/gw/", "/connect/", "/oauth/"];

interface ExtendableEventLike extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

/** A push as it arrives: its data, if the push service carried any (decrypted by the browser). */
interface PushEventLike extends ExtendableEventLike {
  data: { json(): unknown } | null;
}

/** A message from an open page of the app. */
interface MessageEventLike extends ExtendableEventLike {
  data: unknown;
}

interface NotificationEventLike extends ExtendableEventLike {
  notification: { close(): void; data: unknown };
}

/** A page of the app that's open, as the worker sees it. */
interface WindowClientLike {
  url?: string;
  visibilityState?: string;
  /** Its window has the focus: it's the page you're looking at. */
  focused?: boolean;
  focus?(): Promise<unknown>;
  postMessage(message: unknown, transfer?: unknown[]): void;
}

interface ServiceWorkerScope {
  location: Location;
  addEventListener(type: "install" | "activate" | "pushsubscriptionchange", listener: (event: ExtendableEventLike) => void): void;
  addEventListener(type: "fetch", listener: (event: FetchEventLike) => void): void;
  addEventListener(type: "push", listener: (event: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", listener: (event: NotificationEventLike) => void): void;
  addEventListener(type: "message", listener: (event: MessageEventLike) => void): void;
  skipWaiting(): Promise<void>;
  navigator: Badging;
  registration: { showNotification(title: string, options: Record<string, unknown>): Promise<void>; pushManager?: { getSubscription(): Promise<{ endpoint: string } | null> } };
  clients: { claim(): Promise<void>; matchAll(options: { type: "window"; includeUncontrolled?: boolean }): Promise<WindowClientLike[]>; openWindow(url: string): Promise<unknown> };
}

const sw = self as unknown as ServiceWorkerScope;

sw.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => sw.skipWaiting()),
  );
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => sw.clients.claim()),
  );
});

/** Tell open pages that a newer app has been fetched, so they can offer a reload. */
async function announceUpdate(): Promise<void> {
  for (const client of await sw.clients.matchAll({ type: "window" })) client.postMessage({ type: "invincible:updated" });
}

async function fromShell(event: FetchEventLike, key: string): Promise<Response> {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(key);
  const before = key === "/app.js" ? cached?.clone() : undefined;
  const refresh = fetch(event.request)
    .then(async (response) => {
      if (response.ok) {
        if (before && (await before.text()) !== (await response.clone().text())) await announceUpdate();
        await cache.put(key, response.clone());
      }
      return response;
    })
    .catch(() => null);
  event.waitUntil(refresh);
  if (cached) return cached;
  const fresh = await refresh;
  return fresh ?? new Response("Your agent is offline and this page is not cached yet.", { status: 503 });
}

/** How long opening the app waits for the network before falling back to the cached page. */
const PAGE_TIMEOUT_MS = 3500;
/** The navigations that are the app opening: only their page is kept, as "/". */
const APP_PAGES = ["/", "/index.html"];

/**
 * Opening the app: the page from the network first (it holds all the CSS, so a cached
 * copy meant the first launch after an update still showed the old look, unannounced),
 * the cached page when the network is slow or gone.
 */
async function page(event: FetchEventLike): Promise<Response> {
  const cache = await caches.open(VERSION);
  try {
    const response = await fetch(event.request, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    if (response.ok) {
      // Anything else opened in a tab (a script, the manifest, a sign-in's return with its code) is shown, never kept as the app.
      const app = APP_PAGES.includes(new URL(event.request.url).pathname) && (response.headers.get("content-type") ?? "").startsWith("text/html");
      if (app) event.waitUntil(cache.put("/", response.clone()));
      return response;
    }
  } catch {
    /* slow or offline: the cached page */
  }
  return (await cache.match("/")) ?? new Response("Your agent is offline and this page is not cached yet.", { status: 503 });
}

sw.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;
  if (NEVER_CACHE.some((prefix) => url.pathname.startsWith(prefix))) return;
  if (request.mode === "navigate") {
    event.respondWith(page(event));
    return;
  }
  if (SHELL.includes(url.pathname)) event.respondWith(fromShell(event, url.pathname));
});

/*
 * It comes to you. The node pushes a small JSON payload, encrypted to this browser (the push
 * service can't read it): a short title, one line, and where it opens. It's read strictly
 * (notify-payload.ts): anything that isn't one of ours is shown as a plain "something needs
 * you", never as whatever it says, and never as nothing (a browser requires a push to show).
 * A tap opens the app at that place: in the window that's already open if there is one.
 */

/** What a notification remembers for its tap: one of the app's places, and a kept chat for the chat page. */
interface OpenTarget {
  open: NotifyOpen;
  conversation?: string;
  /** An agent's task (with open "task"): its own thread. */
  task?: string;
  /** An approval's own action (with open "inbox"): its card, first in the Inbox. */
  action?: string;
}

function readTarget(data: unknown): OpenTarget {
  const d = (data && typeof data === "object" ? data : {}) as { open?: unknown; conversation?: unknown; task?: unknown; action?: unknown };
  const open = typeof d.open === "string" && (NOTIFY_OPENS as readonly string[]).includes(d.open) ? (d.open as NotifyOpen) : "inbox";
  const conversation = open === "chat" && typeof d.conversation === "string" && isConversationId(d.conversation) ? d.conversation : undefined;
  const task = open === "task" && typeof d.task === "string" && isNotifyTaskId(d.task) ? d.task : undefined;
  const action = open === "inbox" && typeof d.action === "string" && isNotifyActionId(d.action) ? d.action : undefined;
  return { open, ...(conversation ? { conversation } : {}), ...(task ? { task } : {}), ...(action ? { action } : {}) };
}

/** The app's own pages, open in this browser (another site's are none of its business). */
async function appPages(): Promise<WindowClientLike[]> {
  return (await sw.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((page) => {
    try {
      return !page.url || new URL(page.url).origin === sw.location.origin;
    } catch {
      return false;
    }
  });
}

/**
 * What a page shows now, asked of it on a port of its own (its WindowClient.url is where it was opened, and doesn't
 * follow the hash): its address, or null when it doesn't answer in time.
 */
function askShowing(page: WindowClientLike): Promise<string | null> {
  return new Promise((resolve) => {
    let channel: MessageChannel;
    try {
      channel = new MessageChannel();
    } catch {
      resolve(null);
      return;
    }
    const done = (hash: string | null) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(hash);
    };
    const timer = setTimeout(() => done(null), SHOWING_WAIT_MS);
    channel.port1.onmessage = (event) => done(readShowing(event.data));
    try {
      page.postMessage(SHOWING_QUESTION, [channel.port2]);
    } catch {
      done(null);
    }
  });
}

/** Whether the page you're looking at (in front, its window focused) shows the very thing a notification opens. */
async function lookingAt(target: OpenTarget): Promise<boolean> {
  if (!placeOf(target)) return false;
  try {
    const inFront = (await appPages()).filter((page) => page.focused === true && page.visibilityState === "visible");
    const said = await Promise.all(inFront.map((page) => askShowing(page)));
    return said.some((hash) => showsThatVeryThing(target, hash));
  } catch {
    return false;
  }
}

/** Whether this browser must show every push (Safari does, or takes the subscription away), by its push service. */
async function mustShowEvery(): Promise<boolean> {
  try {
    return showsEveryPush((await sw.registration.pushManager?.getSubscription())?.endpoint);
  } catch {
    return true;
  }
}

async function showPush(event: PushEventLike): Promise<void> {
  let payload: NotifyPayload | null = null;
  try {
    payload = event.data ? readNotifyPayload(event.data.json()) : null;
  } catch {
    payload = null;
  }
  const shown = payload ?? GENERIC_NOTIFICATION;
  const target = readTarget(shown);
  // Quiet while you're looking at that very thing (X2): the page in front already shows it, live. Nothing is said over
  // it where the browser allows a push to show nothing while a page of the app is in front; where it doesn't (Safari),
  // it's shown without a sound.
  const looking = await lookingAt(target);
  if (looking && !(await mustShowEvery())) return;
  // News (a news kind) is told quietly: no sound or vibration, and the same thing told again replaces it without a
  // word. What needs you lets you know, every time, even when it replaces its own notification.
  const quiet = looking || isQuietKind(shown.kind);
  await sw.registration.showNotification(shown.title, {
    body: shown.body,
    tag: shown.tag,
    silent: quiet,
    renotify: !quiet,
    icon: "/icon-192.png",
    // Android's status bar draws a badge from its alpha alone: the field in white on nothing, not the tile (a white
    // square). No picture (`image`): its words are the message, and a picture would only decorate it.
    badge: "/icon-mono-96.png",
    // Where a tap opens: the place, and the chat or the task it names (a task's own thread, never the one that needs you most).
    data: target,
  });
  // (The page in front counts what waits exactly: a push about what it shows adds nothing.)
  if (!looking) await countOnIcon(shown);
}

/*
 * The number on the app's icon (lib/badge.ts): an open page sets it, and tells the worker its count; a push
 * about something new that waits for you adds one. Kept with the shell, so it lasts from one push to the next.
 */
const BADGE_KEY = "/badge.json";

async function badgeState(): Promise<BadgeState> {
  try {
    return readBadgeState(await (await (await caches.open(VERSION)).match(BADGE_KEY))?.json());
  } catch {
    return NO_BADGE;
  }
}

const keepBadge = async (state: BadgeState): Promise<void> =>
  (await caches.open(VERSION)).put(BADGE_KEY, new Response(JSON.stringify(state), { headers: { "content-type": "application/json" } }));

async function countOnIcon(shown: NotifyPayload): Promise<void> {
  try {
    const before = await badgeState();
    const after = afterPush(before, shown);
    if (after === before) return;
    await keepBadge(after);
    await showBadge(sw.navigator, badgeCount(after));
  } catch {
    /* the count is a nicety: the notification is already shown */
  }
}

sw.addEventListener("message", (event) => {
  const count = readBadgeMessage(event.data);
  if (count !== null) event.waitUntil(keepBadge({ base: count, tags: [] }).catch(() => {}));
});

async function openFromNotification(data: unknown): Promise<void> {
  const target = readTarget(data);
  const pages = await appPages();
  // The page you're looking at, else any that's open.
  const page = pages.find((p) => p.visibilityState === "visible") ?? pages[0];
  if (page) {
    page.postMessage({ type: "invincible:open", open: target.open, conversation: target.conversation ?? null, ...(target.task ? { task: target.task } : {}), ...(target.action ? { action: target.action } : {}) });
    try {
      await page.focus?.();
      return;
    } catch {
      /* it couldn't be brought forward: open the place in a window of its own */
    }
  }
  await sw.clients.openWindow(notifyUrl(target));
}

sw.addEventListener("push", (event) => {
  event.waitUntil(showPush(event));
});

sw.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openFromNotification(event.notification.data));
});

/** The browser replaced this device's subscription: an open page hands the new one to the node (the worker holds no key to sign with). */
sw.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(sw.clients.matchAll({ type: "window" }).then((pages) => pages.forEach((page) => page.postMessage({ type: "invincible:push-changed" }))));
});
