import { actionAppAsk } from "@invincible/core/app-ask";
import type { ActionView, PairingView } from "@invincible/core";
import { type Api, nodeReachable, setAccessExpiredHandler, setNetworkHandler, setRepeatedHandler, setUnknownHandler } from "./api.ts";
import type { Ctx, NavigateOptions, Route, View } from "./context.ts";
import type { BrowserIdentity } from "./identity.ts";
import { startLive } from "./live.ts";
import type { LiveLink } from "./lib/live-link.ts";
import { setMotion, setSidebarCollapsed, setTheme, sidebarCollapsed } from "./prefs.ts";
import type { AnyScope, WhoAmI } from "./types.ts";
import { button, dot, kbd, retryFailed } from "./ui/controls.ts";
import { openSheet } from "./ui/dialog.ts";
import { h, isMac, isTyping, replace, Scope, LIST_WIDTH, TABLET_WIDTH } from "./ui/dom.ts";
import { icon, type IconName } from "./ui/icons.ts";
import { appMark, agentFace, orb } from "./ui/orb.ts";
import { guardianMark } from "./ui/glass.ts";
import { agentMark } from "./ui/mark.ts";
import { agentOfCaller } from "./lib/roster.ts";
import { type Stamp, stampedAs, stampOf, withStamp } from "./lib/back.ts";
import { type Findable, listFinds } from "./lib/find.ts";
import { type Command, isPaletteOpen, openPalette, type PaletteSource } from "./ui/palette.ts";
import { toast } from "./ui/toast.ts";
import { activityView } from "./views/activity.ts";
import { artifactsView } from "./views/artifacts.ts";
import { archiveView, openNewIdea } from "./views/archive.ts";
import { projectsView } from "./views/projects.ts";
import { chatActivityPill, chatsForPalette, chatView, lookAtWork, startNewChat } from "./views/chat.ts";
import { filterConversations } from "./lib/chats.ts";
import { KEY_ROWS, type KeyAction, keyAction, keyWords, PLAIN_KEY_ROWS, sends } from "./lib/keys.ts";
import { rowStep } from "./lib/rows.ts";
import { asksOverChat, goToOf, hashOf, homeOf, keyedOf, landingOf, placesFor, routeOf, taskOf, teamPace } from "./lib/nav.ts";
import { closesKeyboard, keyboardOpen } from "./lib/viewport.ts";
import { fromEdge, type Point, swiped } from "./lib/swipe.ts";
import { approvalFromHash, conversationFromHash } from "@invincible/core/notify-payload";
import { readOpenMessage } from "./lib/push.ts";
import { isShowingQuestion, showingAnswer } from "./lib/showing.ts";
import { badgeMessage, type Badging, showBadge } from "./lib/badge.ts";
import { readsFor } from "./lib/prefetch.ts";
import { primaryName } from "./lib/primary.ts";
import { reachability } from "./lib/reach.ts";
import { accessExpiredBanner, connectionBanner } from "./ui/banner.ts";
import { syncPush, takeDownWithdrawn } from "./views/notifications.ts";
import { connectorsView } from "./views/connectors.ts";
import { findingsView } from "./views/findings.ts";
import { fleetView, openInvite } from "./views/fleet.ts";
import { needsTotal, needsView, openWaiting } from "./views/needs.ts";
import { workNow, workSources } from "./views/work-rows.ts";
import { loopsView, openLoopSheet } from "./views/loops.ts";
import { memoryView, openRemember } from "./views/memory.ts";
import { skillsView } from "./views/skills.ts";
import { modelsView } from "./views/models.ts";
import { moreView } from "./views/more.ts";
import { overviewView } from "./views/overview.ts";
import { openCreateSandbox, sandboxesView } from "./views/sandboxes.ts";
import { forgetThisBrowser, groupOf, openSettingsSheet, settingsView } from "./views/settings.ts";
import { evalsView } from "./views/evals.ts";
import { teamView } from "./views/team.ts";
import { homeView } from "./views/home.ts";
import { backToList, type Sidebar, sidebarNav } from "./views/sidebar.ts";
import { deskNav, deskThreadRows } from "./views/desk-nav.ts";
import { taskView } from "./views/task.ts";
import { giveToAgents, openDirect } from "./views/team-forms.ts";
import { hasViewKey, viewKey } from "./views/view-keys.ts";
import { homeTimes, tableOf } from "./views/roster.ts";
import { teamLocation } from "./lib/team.ts";
import { openAddKey, vaultView } from "./views/vault.ts";
import { seatsView } from "./views/seats.ts";
import { listView } from "./views/list.ts";

/** How long what's shown has to be read again after a change whose answer was lost, before that is said either way. */
const REREAD_MS = 8_000;

/** Each place's page (the places themselves, and where each is reached from, are lib/nav.ts). */
const VIEWS: Record<Route, View> = {
  home: homeView,
  list: listView,
  chat: chatView,
  team: teamView,
  task: taskView,
  inbox: needsView,
  more: moreView,
  overview: overviewView,
  projects: projectsView,
  loops: loopsView,
  activity: activityView,
  artifacts: artifactsView,
  evals: evalsView,
  memory: memoryView,
  skills: skillsView,
  archive: archiveView,
  findings: findingsView,
  fleet: fleetView,
  sandboxes: sandboxesView,
  vault: vaultView,
  models: modelsView,
  seats: seatsView,
  connectors: connectorsView,
  settings: settingsView,
};

export interface ShellBase {
  api: Api;
  identity: BrowserIdentity;
  whoami: WhoAmI;
  /** The node's live stream, opened as the app booted (live.ts openLink); one is opened with the shell otherwise. */
  link?: LiveLink;
}

export function renderShell(root: HTMLElement, base: ShellBase): { dispose(): void } {
  const lifetime = new AbortController();
  const scopes = new Set<AnyScope>(base.whoami.scopes);
  const can = (scope: AnyScope) => scopes.has(scope);
  const visible = placesFor(can);
  // (Whether this device sees the work at all: a device that may not chat has no sidebar of it, and opens on its Inbox.)
  const hasWork = visible.some((spec) => spec.id === "home");
  const narrow = matchMedia("(max-width: 767px)");
  const desk = matchMedia("(min-width: 1024px)");
  // (Where the app is list-first, a phone's and a tablet's; and a tablet's alone: ui/dom.ts LIST_WIDTH, TABLET_WIDTH.)
  const listFirst = matchMedia(LIST_WIDTH);
  const tabletWide = matchMedia(TABLET_WIDTH);
  const home = (): Route => homeOf(visible, { narrow: narrow.matches });

  let current: Route | null = null;
  /** The stamp of the entry the app is on (lib/back.ts). */
  let entry: Stamp | null = null;
  let viewScope: Scope | null = null;
  let pending: { route: Route; opts: NavigateOptions } | null = null;
  let titleObserver: IntersectionObserver | null = null;

  const live = startLive(base.api, can, {
    onNewPairing(pairing: PairingView) {
      if (current === "inbox") return;
      toast(pairing.via ? `${pairing.name} asks for full access` : `${pairing.name} asks to join`, {
        description: "Compare the six-digit code before you approve.",
        action: { label: "Review", run: () => ctx.navigate("inbox") },
        duration: 12_000,
      });
    },
    onNewAction(action: ActionView) {
      if (current === "inbox") return;
      // Who asks, by name and with their orb, still: an agent while its task runs, else the primary (its loops are its).
      // (A connected app's: the app, marked, never your agent.)
      const app = actionAppAsk(action, action.connector);
      const agent = app ? null : agentOfCaller(action.by);
      const mate = agent ? live.team.value?.agents.find((one) => one.id === agent) : undefined;
      const who = agent ? (mate?.name ?? agent) : primaryName();
      toast(app ? app.line : action.class === "delete" ? `${who} asks to delete something` : `${who} asks for your approval`, {
        description: `${action.connector}.${action.tool}: ${action.target}`,
        lead: agent ? agentFace({ id: agent, profile: mate?.avatar, size: 28 }) : app ? h("span", { class: "decision-icon", "aria-hidden": "true" }, icon("plug", { size: 15 })) : orb({ size: 28 }),
        action: { label: "Review", run: () => ctx.navigate("inbox") },
        duration: 12_000,
      });
    },
  }, { link: base.link });
  // A change whose answer was lost: everything shown is read again before that is said, and its button let go only then.
  setUnknownHandler(() => Promise.race([live.again(), new Promise<boolean>((done) => setTimeout(() => done(false), REREAD_MS))]));
  // A change sent again that had gone through already says when, and that nothing was done for it.
  setRepeatedHandler((words) => toast(words, { tone: "info", description: "Its answer was lost on the way, and nothing was done again." }));
  // One failed request is doubted, and the node asked once more, before the banner says it can't be reached (lib/reach.ts).
  setNetworkHandler(
    reachability({
      set: (ok) => live.online.set(ok),
      says: () => live.online.value,
      browserOffline: () => !navigator.onLine,
      probe: () => nodeReachable(),
      after: (ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
    }),
  );

  const ctx: Ctx = {
    ...base,
    can,
    live,
    navigate(route, opts = {}) {
      const target = visible.find((r) => r.id === route) ? route : home();
      pending = { route: target, opts };
      const hash = hashOf(target, opts);
      if (location.hash === hash) render();
      else location.hash = hash;
    },
    palette: (query, from) => {
      // Your chats and projects, so the palette can find them by name.
      chatsForPalette(base.api, { chat: can("chat"), read: can("mind:read") });
      openPalette(paletteSource, query, from);
    },
    search: (from) => {
      chatsForPalette(base.api, { chat: can("chat"), read: can("mind:read") });
      openPalette(findSource, "", from, "bottom");
    },
  };

  // ---------- layout ----------
  const main = h("main", { class: "view", id: "main", tabindex: -1 });
  const banner = h("div", { class: "banner", role: "status", hidden: true });
  const topTitle = h("span", { class: "title" });

  // The roster (views/sidebar.ts): a sidebar beside the pane on a wide screen, a rail of faces on one between. A phone has
  // none: its home is the list (views/list.ts), and the arrow at a thread's start, the top bar's button or a swipe from the
  // left edge goes back to it. Made only where it shows (from 768 px), and again as the screen grows to that, so a phone
  // does none of the sidebar's work.
  // From 1024 px it is a desk's: T3 Code's projects and their threads (views/desk-nav.ts); between 768 and 1023 px the rail.
  let sidebar: Sidebar | null = null;
  let sidebarKind: "desk" | "rail" | null = null;
  let sidebarAt: Parameters<Sidebar["at"]>[0] | null = null;
  const syncSidebar = (): void => {
    const kind = hasWork && !narrow.matches ? (desk.matches ? "desk" : "rail") : null;
    if (kind === sidebarKind) return;
    if (sidebar) {
      sidebar.dispose();
      sidebar.el.remove();
      sidebar = null;
    }
    sidebarKind = kind;
    if (!kind) return;
    sidebar = kind === "desk" ? deskNav(ctx, { toggle: () => toggleSidebar() }) : sidebarNav(ctx, { toggle: () => toggleSidebar() });
    shell.prepend(sidebar.el);
    if (sidebarAt) sidebar.at(sidebarAt);
  };
  // A sidebar folded away comes back from the top of the page, as T3 Code's does.
  const expand = button("Show the sidebar", { variant: "ghost", size: "sm", iconOnly: true, icon: "sidebar", title: "Show the sidebar  ( [ )", onClick: () => toggleSidebar() });
  expand.classList.add("side-expand");
  // Search on a phone: a button at the top bar's end, which the palette grows out of.
  const searchButton = (): HTMLButtonElement =>
    button("Search", { variant: "ghost", iconOnly: true, icon: "search", onClick: (event) => ctx.palette(undefined, event.currentTarget as Element), label: `Search and commands (${isMac() ? "⌘" : "Ctrl"}+K)` });
  // Back to the list, a phone's home, from the top bar's start (or a swipe from the left edge).
  const rosterButton = (): HTMLButtonElement => {
    const el = button("Your agents", { variant: "ghost", iconOnly: true, icon: "chevron-left", onClick: () => backToList(ctx) });
    el.classList.add("roster-button");
    return el;
  };

  const topSearch = searchButton();
  topSearch.classList.add("topbar-search");
  // Top bar (a place's page; a thread has its own header): on a phone the roster's button, the title once the page's own
  // has scrolled away, and at its end what is going on and search.
  const fleetPill = h("a", { class: "fleet-pill", href: "#/fleet", hidden: !can("mind:read") });
  const topbar = h(
    "header",
    { class: "topbar" },
    rosterButton(),
    topTitle,
    h(
      "div",
      { class: "actions" },
      chatActivityPill(),
      fleetPill,
      topSearch,
    ),
  );

  // (A device with no work to show has no sidebar: its top bar keeps the way home, search and "…" on any screen.)
  const shell = h("div", { class: "shell", "data-sidebar-none": hasWork ? null : "" }, h("div", { class: "main-col" }, hasWork ? expand : null, topbar, banner, main));
  syncSidebar();
  replace(root, shell);

  // ---------- the on-screen keyboard ----------
  // iOS keeps the page full height under its keyboard: while you type, what is docked at the bottom (Home's message box)
  // sits right above the keyboard, not behind the home indicator's strip.
  const viewport = window.visualViewport;
  if (viewport) {
    let fullHeight = window.innerHeight;
    const syncKeyboard = () => {
      fullHeight = Math.max(fullHeight, window.innerHeight);
      const open = keyboardOpen({ coarse: matchMedia("(pointer: coarse)").matches, typing: isTyping(document.activeElement), fullHeight, visibleHeight: viewport.height });
      if (open) document.documentElement.dataset.keyboard = "open";
      else delete document.documentElement.dataset.keyboard;
    };
    viewport.addEventListener("resize", syncKeyboard, { signal: lifetime.signal });
    document.addEventListener("focusin", syncKeyboard, { signal: lifetime.signal });
    document.addEventListener("focusout", () => setTimeout(syncKeyboard, 50), { signal: lifetime.signal });
    window.addEventListener("orientationchange", () => (fullHeight = 0), { signal: lifetime.signal });
    lifetime.signal.addEventListener("abort", () => delete document.documentElement.dataset.keyboard);
  }
  // A finger's tap on the page that no field, button or link takes puts the keyboard away (lib/viewport.ts closesKeyboard):
  // iOS leaves it up after such a tap.
  const TAKES_A_TAP = "input, textarea, select, button, a[href], label, summary, form, video, audio, iframe, [contenteditable]:not([contenteditable='false']), [role='button'], [role='link'], [role='menuitem'], [role='tab'], [role='option'], [role='switch'], [role='checkbox'], [role='slider'], [tabindex]:not([tabindex='-1'])";
  let down: { x: number; y: number; at: number; id: number } | null = null;
  document.addEventListener("pointerdown", (event) => (down = event.isPrimary ? { x: event.clientX, y: event.clientY, at: event.timeStamp, id: event.pointerId } : null), { capture: true, passive: true, signal: lifetime.signal });
  document.addEventListener(
    "pointerup",
    (event) => {
      const tapped = down;
      down = null;
      const typed = document.activeElement;
      if (!tapped || tapped.id !== event.pointerId || !(event.target instanceof Element) || !(typed instanceof HTMLElement)) return;
      const tap = { coarse: event.pointerType === "touch", typing: isTyping(typed), takesTap: event.target.closest(TAKES_A_TAP) !== null };
      if (closesKeyboard({ ...tap, from: [tapped.x, tapped.y], to: [event.clientX, event.clientY], ms: event.timeStamp - tapped.at })) typed.blur();
    },
    { capture: true, passive: true, signal: lifetime.signal },
  );

  // ---------- back by a finger ----------
  // A swipe from the screen's left edge goes back to the list wherever no sidebar shows, as the iPhone's back gesture
  // (lib/swipe.ts); not on the list itself, and not over a row scrolled across, which the swipe scrolls back instead.
  const sidebarShows = (): boolean => Boolean(sidebar) && !narrow.matches && !sidebarCollapsed();
  const scrolledAcross = (target: EventTarget | null): boolean => {
    for (let el = target instanceof Element ? target : null; el; el = el.parentElement) if (el.scrollLeft > 0) return true;
    return false;
  };
  let edge: Point | null = null;
  document.addEventListener(
    "touchstart",
    (event) => {
      const touch = event.touches[0];
      const at = touch ? { x: touch.clientX, y: touch.clientY } : null;
      edge = at && event.touches.length === 1 && current !== "list" && fromEdge(at) && !sidebarShows() && !isPaletteOpen() && !document.querySelector("dialog[open]") && !scrolledAcross(event.target) ? at : null;
    },
    { passive: true, signal: lifetime.signal },
  );
  document.addEventListener(
    "touchmove",
    (event) => {
      const touch = event.touches[0];
      if (!edge || !touch) return;
      const decided = swiped(edge, { x: touch.clientX, y: touch.clientY });
      if (decided === null) return;
      edge = null;
      if (decided) backToList(ctx);
    },
    { passive: true, signal: lifetime.signal },
  );
  document.addEventListener("touchend", () => (edge = null), { passive: true, signal: lifetime.signal });

  // Warm what the first moves need once the page has settled: the primary's kept chats, so a first visit to Chat is instant.
  if (can("chat")) setTimeout(() => !lifetime.signal.aborted && chatsForPalette(base.api, { chat: true, read: false }), 600);
  // A press on a link to a place asks for what that place reads first, a tap's length before the tap (lib/prefetch.ts).
  const visibleIds = visible.map((place) => place.id);
  const ahead = (event: Event) => {
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href^="#/"]') : null;
    if (!link) return;
    const href = link.getAttribute("href") ?? "";
    // (A task's thread reads its trail first: asked as the view asks it, so the answer is the view's.)
    const task = taskOf(href);
    if (task && visibleIds.includes("task")) base.api.post("/api/team/trail", { task, after: 0 }).catch(() => {});
    for (const read of readsFor(href, visibleIds)) {
      (typeof read === "string" ? base.api.get(read) : base.api.post(read.post, read.body)).catch(() => {});
    }
  };
  document.addEventListener("pointerdown", ahead, { capture: true, passive: true, signal: lifetime.signal });

  // ---------- live chrome ----------
  // One count of what needs you, everywhere (the iPhone's): the page's title and the app's icon say the count Home's
  // header, its Needs you and the list say (views/needs.ts needsTotal: each thing waiting, and each task that needs
  // you), never the Inbox's alone beside it.
  const needsNow = (): number => needsTotal(ctx);
  let titleLabel = "Invincible";
  const retitle = (): void => {
    const n = needsNow();
    // (A phone's list, and your agent until it is named, are called what the app is: said once.)
    const title = `${n ? `(${n}) ` : ""}${titleLabel === "Invincible" ? "" : `${titleLabel} · `}Invincible`;
    if (document.title !== title) document.title = title;
  };
  // The number on the app's icon, once the Inbox has been read (lib/badge.ts). The service worker is told it too, and
  // counts on from there the pushes that come while the app is closed.
  let iconSaid = -1;
  const toIcon = () => {
    if (!live.inboxLoaded.value) return;
    const n = needsNow();
    if (n === iconSaid) return;
    iconSaid = n;
    void showBadge(navigator as Badging, n);
    if (isSecureContext && "serviceWorker" in navigator) {
      navigator.serviceWorker.ready.then((registration) => registration.active?.postMessage(badgeMessage(n))).catch(() => {});
    }
  };
  for (const source of [...workSources(ctx), live.inboxCount, live.inboxLoaded] as { subscribe(listener: () => void): () => void }[]) lifetime.signal.addEventListener("abort", source.subscribe(() => (retitle(), toIcon())));
  live.fleet.watch((fleet) => {
    if (!fleet) {
      // As wide as it will be, the counts' places held by figure spaces (a tabular digit's width), so the pill doesn't
      // grow under the pointer when the fleet answers.
      replace(fleetPill, dot(null), h("span", { class: "tnum" }, `${base.whoami.fleetName ?? "fleet"} · \u2007/\u2007 online`));
      return;
    }
    const nodes = fleet.devices.filter((d) => d.kind === "node" && !d.revokedAt);
    const onlineCount = nodes.filter((d) => d.id === fleet.self || fleet.peers.find((p) => p.device === d.id)?.online).length;
    const tone = onlineCount === nodes.length ? "ok" : onlineCount === 0 ? "danger" : "warn";
    replace(fleetPill, dot(tone, { live: true }), h("span", { class: "tnum" }, `${fleet.name || base.whoami.fleetName || "fleet"} · ${onlineCount}/${nodes.length} online`));
    fleetPill.setAttribute("aria-label", `Fleet ${fleet.name}: ${onlineCount} of ${nodes.length} nodes online`);
  });
  // The banner under the top bar while the primary can't be reached, and "Reconnected" for a moment once it can (ui/banner.ts).
  const reach = connectionBanner(banner, () => void live.refreshFleet(), lifetime.signal);
  const showAccessExpired = accessExpiredBanner(banner);
  setAccessExpiredHandler(() => {
    if (!lifetime.signal.aborted) showAccessExpired();
  });
  lifetime.signal.addEventListener("abort", () => {
    setAccessExpiredHandler(() => {});
    setUnknownHandler(async () => false);
    setRepeatedHandler(() => {});
  });
  live.online.subscribe((ok) => {
    reach(ok);
    // Whatever failed while the node was away is asked again, so the page heals by itself.
    if (ok) retryFailed(main);
  });

  function toggleSidebar(): void {
    setSidebarCollapsed(!sidebarCollapsed());
  }

  // ---------- routing ----------
  // (The agents are at #/team, and #/agents as well.)
  const routeFromHash = (): Route | null => routeOf(location.hash, visible);

  /** The page has had its first render to itself (a phone's, whose team is read after it: lib/nav.ts teamPace). */
  let up = false;
  /** How the team is read: as the page on screen has it, on this screen (not at all by a device that may not). */
  const watch = (): void => {
    const pace = hasWork && current ? teamPace(current, { narrow: narrow.matches, up }) : null;
    live.watchTeam(pace?.every ?? null, pace?.gap);
  };
  // (A phone's list grown to a wider screen is its sidebar there: the pane goes to your agent's conversation.)
  narrow.addEventListener("change", () => (watch(), syncSidebar(), current === "list" && !narrow.matches && render()), { signal: lifetime.signal });
  desk.addEventListener("change", () => syncSidebar(), { signal: lifetime.signal });

  // The row each entry was left by, so the way back (Esc, the browser's) has it in hand again, or the one that took its
  // place (opening a result you hadn't seen settles it: it folds into Done).
  const rowsLeft = new Map<number, { key: string; at: number }>();
  const pageRows = () => [...main.querySelectorAll<HTMLElement>("[data-rows] [data-key]")].filter((row) => row.getClientRects().length > 0);
  document.addEventListener(
    "click",
    (event) => {
      const row = (event.target as Element | null)?.closest?.("[data-rows] [data-key]") as HTMLElement | null;
      if (row?.dataset.key && entry && main.contains(row)) rowsLeft.set(entry.at, { key: row.dataset.key, at: pageRows().indexOf(row) });
    },
    { capture: true, signal: lifetime.signal },
  );
  /** That row, in hand once the page has drawn it (a moment at most), unless something else is by then. */
  function takeUpRow(left: { key: string; at: number }, scope: Scope): void {
    const until = Date.now() + 2000;
    const look = (): void => {
      if (scope.disposed || (document.activeElement && document.activeElement !== document.body && document.activeElement !== main)) return;
      const rows = pageRows();
      const row = rows.find((one) => one.dataset.key === left.key) ?? rows[Math.min(left.at, rows.length - 1)];
      const at = row && (row.matches("a, button") ? row : row.querySelector<HTMLElement>("a, button"));
      if (at) at.focus();
      else if (Date.now() < until) scope.timeout(look, 50);
    };
    look();
  }

  function render(): void {
    const route = routeFromHash() ?? home();
    const spec = visible.find((r) => r.id === route)!;
    const opts = pending?.route === route ? pending.opts : route === "team" ? teamLocation(location.hash) : route === "task" ? { task: taskOf(location.hash) ?? undefined } : route === "inbox" ? { approval: approvalFromHash(location.hash) ?? undefined } : {};
    pending = null;
    // A phone and a tablet have no Needs you screen (the lead's defaults of 28 November 2026): its address opens your
    // agent's chat with every ask over it, an approval it names its card at once; a device that may not chat has it.
    if (route === "inbox" && asksOverChat(visible, listFirst.matches)) {
      history.replaceState(history.state, "", "#/chat");
      render();
      openWaiting(ctx, "approval" in opts && typeof opts.approval === "string" ? opts.approval : undefined);
      return;
    }
    // A phone's home is its list; a wider screen has the list as its sidebar, and its address opens your agent's chat.
    if (route === "list" && !narrow.matches) {
      history.replaceState(history.state, "", "#/chat");
      render();
      return;
    }
    // A tablet opens Settings as a sheet over the list and the chat (I10's structure), its address too.
    if (route === "settings" && tabletWide.matches) {
      // (The group it named opens in the sheet: read before the address is the chat's.)
      const group = groupOf(location.hash) ?? undefined;
      history.replaceState(history.state, "", "#/chat");
      render();
      openSettingsSheet(ctx, group);
      return;
    }
    viewScope?.dispose();
    viewScope = new Scope();
    const changed = current !== route;
    // (Each entry stamped as the app comes to it, for the way back to a phone's list: lib/back.ts.)
    const own = stampOf(history.state);
    entry = stampedAs(own, entry, route === "list");
    if (own?.at !== entry.at || own.list !== entry.list) history.replaceState(withStamp(history.state, entry), "");
    current = route;
    shell.dataset.route = route;
    // A thread (its, an agent's, a room's, a task's) has no top bar: its header is whose it is. On a phone it is the whole
    // screen, its arrow going back to the list.
    shell.dataset.pane = route === "list" ? "list" : route === "chat" || route === "task" || (route === "team" && opts.room) ? "timeline" : "page";
    sidebarAt = { route, room: route === "team" ? (opts.room ?? null) : null, task: route === "task" ? (opts.task ?? null) : null };
    sidebar?.at(sidebarAt);
    watch();
    topTitle.textContent = spec.label;
    titleLabel = spec.label;
    retitle();
    replace(main);
    VIEWS[route](main, ctx, { scope: viewScope, opts });
    // The top bar names the page only once the page's own heading has scrolled away.
    titleObserver?.disconnect();
    const headed = (heading: HTMLElement): void => {
      topTitle.classList.add("tucked");
      titleObserver = new IntersectionObserver(([entry]) => topTitle.classList.toggle("tucked", Boolean(entry?.isIntersecting)), { rootMargin: "-60px 0px 0px 0px" });
      titleObserver.observe(heading);
    };
    const headingNow = () => main.querySelector<HTMLElement>(".page-head h1");
    const heading = headingNow();
    topTitle.classList.remove("tucked");
    if (heading) headed(heading);
    else if (shell.dataset.pane === "page") {
      // (A page drawn once it has been read has its heading then: the agents' page said its name twice, in the bar too.)
      const drawn = new MutationObserver(() => {
        const heading = headingNow();
        if (!heading) return;
        drawn.disconnect();
        headed(heading);
      });
      drawn.observe(main, { childList: true, subtree: true });
      viewScope.add(() => drawn.disconnect());
    }
    if (changed) {
      // (What its line says is asked for again where it shows.)
      if (route === "home" || route === "team") work();
      window.scrollTo({ top: 0 });
      if (document.activeElement === document.body || document.activeElement?.closest(".sidebar")) main.focus({ preventScroll: true });
    }
    const left = own ? rowsLeft.get(own.at) : undefined;
    if (left) takeUpRow(left, viewScope);
  }

  // A notification named a kept chat in the address ("#/chat?c=…"): that's the chat to show.
  const chatFromAddress = (): void => {
    const conversation = conversationFromHash(location.hash);
    if (conversation) pending = { route: "chat", opts: { conversation } };
  };
  window.addEventListener("hashchange", chatFromAddress, { signal: lifetime.signal });
  window.addEventListener("hashchange", render, { signal: lifetime.signal });
  // A notification tapped while the app is open: the service worker says where to go. And when the browser
  // replaces this device's push subscription, the node is handed the new one.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener(
      "message",
      (event: MessageEvent) => {
        const open = readOpenMessage(event.data);
        if (open) ctx.navigate(open.route, open.conversation ? { conversation: open.conversation } : open.task ? { task: open.task } : open.action ? { approval: open.action } : {});
        // The worker asks what this page shows, so a notification about that very thing says nothing over it (lib/showing.ts).
        else if (isShowingQuestion(event.data)) event.ports[0]?.postMessage(showingAnswer(location.hash));
        else if ((event.data as { type?: string } | null)?.type === "invincible:push-changed") void syncPush(base.api);
      },
      { signal: lifetime.signal },
    );
  }

  // ---------- command palette ----------
  const paletteSource = {
    commands(): Command[] {
      const go: Command[] = goToOf(visible).map((spec) => ({
        id: `go:${spec.id}`,
        label: spec.label,
        group: "Go to",
        icon: spec.icon,
        keywords: [...spec.keywords],
        hint: spec.key ? `G ${spec.key.toUpperCase()}` : undefined,
        run: () => ctx.navigate(spec.id),
      }));
      const actions: Command[] = [];
      // (Each with its key, as the shortcuts' sheet says it: lib/keys.ts. What this page does with one is there while it can.)
      const keyed = (...keys: string[]) => keyWords(keys, isMac());
      if (hasViewKey("stop")) actions.push({ id: "stop", label: "Stop what is running here", group: "This page", icon: "stop", hint: keyed("mod", "."), keywords: ["cancel", "interrupt"], run: () => void (viewKey("stop") || toast("Nothing is running here")) });
      if (hasViewKey("panel")) actions.push({ id: "panel", label: "Details, or the side panel", group: "This page", icon: "sidebar", hint: keyed("mod", "D"), run: () => void viewKey("panel") });
      if (hasViewKey("terminal")) actions.push({ id: "terminal", label: "Terminal", group: "This page", icon: "terminal", hint: keyed("mod", "J"), run: () => void (viewKey("terminal") || toast("No terminal here", { description: "A task's terminal opens on a wide screen, where its agent's VM is on this node." })) });
      if (entry && entry.at > 0) actions.push({ id: "back", label: "Back", group: "This page", icon: "chevron-left", hint: "Esc", run: () => history.back() });
      if (can("chat")) actions.push({ id: "new-chat", label: "New chat", group: "Actions", icon: "chat", hint: keyed("mod", "N"), keywords: ["clear", "conversation"], run: () => (startNewChat(), ctx.navigate("chat")) });
      if (can("vault:write")) actions.push({ id: "add-key", label: "Add an API key", group: "Actions", icon: "key", keywords: ["vault", "secret", "seal", "token", "credential"], run: () => openAddKey(ctx) });
      if (can("brain:write")) actions.push({ id: "add-mcp", label: "Add an MCP server", group: "Actions", icon: "plug", keywords: ["mcp", "tools", "server", "connect"], run: () => ctx.navigate("connectors", { intent: "add-mcp" }) });
      if (can("brain:write")) actions.push({ id: "add-connector", label: "Add a connector", group: "Actions", icon: "plug", keywords: ["github", "cloudflare", "home assistant", "install", "service"], run: () => ctx.navigate("connectors", { intent: "catalog" }) });
      if (can("fleet:admin") && can("chat")) actions.push({ id: "give", label: "Give a task to the agents", group: "Actions", icon: "layers", hint: keyed("mod", "Shift", "N"), keywords: ["task", "agents", "delegate", "best suited", "assign"], run: () => giveToAgents(ctx) });
      if (can("fleet:admin")) {
        actions.push({ id: "invite-client", label: "Pair a phone or browser", group: "Actions", icon: "phone", keywords: ["invite", "device", "add"], run: () => openInvite(ctx, "client") });
        actions.push({ id: "invite-node", label: "Add a machine to the fleet", group: "Actions", icon: "server", keywords: ["invite", "node", "join"], run: () => openInvite(ctx, "node") });
      }
      if (can("mind:write")) actions.push({ id: "remember", label: "Remember something", group: "Actions", icon: "memory", keywords: ["note", "add memory"], run: () => openRemember(ctx) });
      if (can("mind:write")) actions.push({ id: "new-idea", label: "New idea", group: "Actions", icon: "lightbulb", keywords: ["archive", "note", "keep", "thought"], run: () => openNewIdea(ctx) });
      if (can("sandbox")) actions.push({ id: "create-sandbox", label: "Create a sandbox", group: "Actions", icon: "sandbox", keywords: ["container", "vm", "new"], run: () => openCreateSandbox(ctx) });
      if (can("mind:read")) actions.push({ id: "place", label: "Where would this run?", group: "Actions", icon: "compass", keywords: ["placement", "playground", "schedule"], run: () => ctx.navigate("fleet", { intent: "place" }) });
      if (can("brain:write")) actions.push({ id: "add-loop", label: "Add a loop", group: "Actions", icon: "repeat", keywords: ["schedule", "cron", "every", "routine"], run: () => openLoopSheet(ctx) });
      if (can("mind:read")) actions.push({ id: "heartbeat", label: "Run the heartbeat's checks now", group: "Actions", icon: "review", keywords: ["health", "check", "notices"], run: () => ctx.navigate("loops", { intent: "check" }) });
      const appearance: Command[] = [
        { id: "theme-system", label: "Theme: match system", group: "Appearance", icon: "monitor", keywords: ["auto"], run: () => setTheme("system") },
        { id: "theme-light", label: "Theme: light", group: "Appearance", icon: "sun", run: () => setTheme("light") },
        { id: "theme-dark", label: "Theme: dark", group: "Appearance", icon: "moon", run: () => setTheme("dark") },
        { id: "motion-reduce", label: "Reduce motion", group: "Appearance", icon: "zap", keywords: ["animation", "accessibility"], run: () => setMotion("reduce") },
        { id: "motion-system", label: "Motion: match system", group: "Appearance", icon: "zap", keywords: ["animation"], run: () => setMotion("system") },
        { id: "sidebar", label: "Show or hide the sidebar", group: "Appearance", icon: "sidebar", hint: `${keyWords(["mod", "B"], isMac())} or [`, run: toggleSidebar },
      ];
      const device: Command[] = [
        { id: "places", label: "Everything else…", group: "Go to", icon: "more", keywords: ["places", "menu", "index", "more", "settings"], run: () => ctx.navigate("more") },
        { id: "shortcuts", label: "Keyboard shortcuts", group: "Help", icon: "command", hint: "?", run: openShortcuts },
        { id: "forget", label: "Forget this browser…", group: "Help", icon: "logout", keywords: ["sign out", "unpair", "remove key"], run: () => void forgetThisBrowser() },
      ];
      // The roster's own (⌘K for everything else, the owner's word of 27 November 2026): each agent and each room, by name
      // and by what it is doing.
      const table = can("chat") ? tableOf(ctx) : null;
      const agents: Command[] = (table?.seats ?? [])
        .filter((seat) => seat.id !== "primary")
        .map((seat) => ({ id: `agent:${seat.id}`, label: seat.name, group: "Agents", icon: "agents", keywords: [seat.line], run: () => (seat.room ? ctx.navigate("team", { room: seat.room }) : void openDirect(ctx, { id: seat.id })) }));
      const rooms: Command[] = (table?.rooms ?? []).map((room) => ({ id: `room:${room.id}`, label: room.name, group: "Rooms", icon: "hash", keywords: [room.line], run: () => ctx.navigate("team", { room: room.id }) }));
      return [...go, ...agents, ...rooms, ...actions, ...appearance, ...device];
    },
    dynamic(query: string): Command[] {
      const out: Command[] = [];
      const { chats, projects } = chatsForPalette(base.api, { chat: can("chat"), read: can("mind:read") });
      const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      for (const p of projects.filter((p) => words.every((w) => `${p.name} ${p.id}`.toLowerCase().includes(w))).slice(0, 3)) {
        out.push({ id: `project:${p.id}`, label: p.name, group: "Projects", icon: "folder", run: () => ctx.navigate("projects", { project: p.id }) });
      }
      // Tasks by their titles, theirs that need you first (as the work lists them), five at most.
      const work = hasWork && can("chat") ? workNow(ctx) : null;
      if (work) {
        const tasks = [...work.needs, ...work.active, ...work.working, ...work.done].filter((row) => words.every((w) => `${row.title} ${row.agent.name} ${row.project.name}`.toLowerCase().includes(w)));
        for (const row of tasks.slice(0, 5)) out.push({ id: `task:${row.id}`, label: row.title, group: "Tasks", icon: "layers", hint: `${row.agent.name} · ${row.word}`, run: () => ctx.navigate("task", { task: row.id }) });
      }
      for (const c of filterConversations(chats, query, projectName).slice(0, 5)) {
        out.push({ id: `chat:${c.id}`, label: c.title, group: "Chats", icon: c.pinned ? "pin" : "chat", hint: c.project ? projectName(c.project) : undefined, run: () => ctx.navigate("chat", { conversation: c.id }) });
      }
      if (can("mind:read")) out.push({ id: "q-memory", label: `Search memory for “${query}”`, group: "Search", icon: "memory", run: () => ctx.navigate("memory", { query }) });
      if (can("chat")) out.push({ id: "q-chat", label: `Ask your agent: “${query}”`, group: "Search", icon: "mark", run: () => ctx.navigate("chat", { query }) });
      return out;
    },
  };

  // ---------- the list's search (its pill, at a phone's and a tablet's list's bottom) ----------
  // The iPhone's (lib/find.ts; the lead's word of 28 November 2026): nothing before a word is typed; then your agent and the
  // agents, the rooms, your chats and the pages, each by its words, the rows with their faces and lines as the list shows
  // them. ⌘K keeps the palette's everything.
  const findSource: PaletteSource = {
    commands: () => [],
    find(query: string): Command[] {
      const table = can("chat") ? tableOf(ctx) : null;
      const [primary, ...seats] = table?.seats ?? [];
      const times = homeTimes(ctx);
      const latestFirst = (a: { key: string }, b: { key: string }) => (times.get(b.key) ?? 0) - (times.get(a.key) ?? 0);
      const rows: (Findable & { key: string; face: () => Element; run: () => void })[] = [
        ...(primary ? [{ kind: "primary" as const, key: "primary", name: primaryName(), line: primary.line, face: () => guardianMark({ size: 32 }), run: () => ctx.navigate("chat") }] : []),
        ...seats
          .map((seat) => ({
            kind: "agent" as const,
            key: `person:${seat.id}`,
            name: seat.name,
            line: seat.row?.plain ?? seat.line,
            face: () => agentMark({ id: seat.id, profile: seat.row?.avatar, size: 32 }),
            run: () => (seat.room ? ctx.navigate("team", { room: seat.room }) : void openDirect(ctx, { id: seat.id })),
          }))
          .sort(latestFirst),
        ...(table?.rooms ?? [])
          .map((room) => ({ kind: "room" as const, key: `room:${room.id}`, name: room.name, line: room.plain, face: () => h("span", { class: "roster-room-face" }, icon("agents", { size: 16 })), run: () => ctx.navigate("team", { room: room.id }) }))
          .sort(latestFirst),
      ];
      const { chats, projects } = chatsForPalette(base.api, { chat: can("chat"), read: can("mind:read") });
      const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
      // (Your agent's page is its row, above.)
      const pages = goToOf(visible).filter((spec) => spec.id !== "chat");
      const found = listFinds(query, { rows, chats, pages, projectName });
      const row = (group: string, fallback: IconName) => (r: (typeof rows)[number]): Command => ({ id: r.key, label: r.name, detail: r.line, group, icon: fallback, face: r.face, run: r.run });
      return [
        ...found.agents.map(row("Agents", "user")),
        ...found.rooms.map(row("Rooms", "agents")),
        ...found.chats.map((c): Command => ({ id: `chat:${c.id}`, label: c.title, group: "Chats", icon: c.pinned ? "pin" : "chat", hint: c.project ? projectName(c.project) : undefined, run: () => ctx.navigate("chat", { conversation: c.id }) })),
        ...found.pages.map((spec): Command => ({ id: `go:${spec.id}`, label: spec.label, group: "Pages", icon: spec.icon, run: () => ctx.navigate(spec.id) })),
      ];
    },
  };

  function openShortcuts(): void {
    const mod = isMac() ? "⌘" : "Ctrl";
    const row = (label: string, ...keys: string[]) => [h("span", {}, label), h("span", { class: "keys" }, ...kbd(...keys))];
    const plain = (writing: boolean) => PLAIN_KEY_ROWS.filter((key) => Boolean(key.writing) === writing).flatMap((key) => [h("span", {}, key.label), h("span", { class: "keys" }, ...key.keys.flatMap((keys) => kbd(...keys)))]);
    const heading = (text: string) => h("h3", { class: "eyebrow" }, text);
    openSheet({
      title: "Keyboard shortcuts",
      size: "small",
      body: h(
        "div",
        { class: "help-list" },
        // T3 Code's, and Invincible's own where T3 Code leaves a key free (lib/keys.ts).
        heading("Anywhere"),
        ...KEY_ROWS.filter((key) => !key.app || document.documentElement.dataset.shell === "mac").flatMap((key) => row(key.label, ...key.keys.map((part) => (part === "mod" ? mod : part)))),
        heading("Through the lists"),
        ...plain(false),
        heading("In a message"),
        ...plain(true),
        heading("Go to"),
        ...keyedOf(visible).flatMap((spec) => row(spec.label, "G", spec.key.toUpperCase())),
      ),
    });
  }

  // ---------- keyboard ----------
  let gPressed = 0;
  document.addEventListener("keydown", onKey, { signal: lifetime.signal });
  function onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    // ⌘Enter keeps what is written in a form or a sheet, where its button says so (a message box's own Enter sends it).
    if (sends(event, isMac()) && isTyping(event.target)) {
      if (sendForm(event.target as HTMLElement)) event.preventDefault();
      return;
    }
    // T3 Code's keys (lib/keys.ts), from a message box as well: the palette over anything; the rest not over a sheet.
    const action = keyAction(event, { mac: isMac(), app: document.documentElement.dataset.shell === "mac" });
    if (action === "palette") {
      event.preventDefault();
      ctx.palette();
      return;
    }
    if (action) {
      if (!isPaletteOpen() && !document.querySelector("dialog[open]") && runKey(action)) event.preventDefault();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || isPaletteOpen() || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") return onEscape(event);
    if (isTyping(event.target)) return;
    if (event.key === "?") {
      event.preventDefault();
      openShortcuts();
    } else if (event.key === "[") {
      toggleSidebar();
    } else if (event.key === "/") {
      event.preventDefault();
      ctx.palette();
    } else if (event.key.toLowerCase() === "g") {
      gPressed = Date.now();
    } else if (Date.now() - gPressed < 1200) {
      const spec = keyedOf(visible).find((r) => r.key === event.key.toLowerCase());
      gPressed = 0;
      if (spec) {
        event.preventDefault();
        ctx.navigate(spec.id);
      }
    } else if (/^[jk]$/i.test(event.key) && stepRow(event.key.toLowerCase() === "j" ? 1 : -1)) event.preventDefault();
  }

  /** Esc, over no sheet: an answer being written is stopped; else the box is left; else the way back (never out of the app). */
  function onEscape(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    // (A terminal's is its shell's.)
    if (target.closest?.(".xterm")) return;
    if (viewKey("escape")) event.preventDefault();
    else if (isTyping(target)) {
      // (A search field with words in it clears them first, the browser's own.)
      if (!(target instanceof HTMLInputElement && target.type === "search" && target.value)) target.blur();
    } else if (entry && entry.at > 0) {
      event.preventDefault();
      history.back();
    }
  }

  /** What was typed in a field, kept, by the button beside it that says it keeps it (ui/controls.ts `keeps`), in its form or
   * its sheet. None there, and nothing is pressed: an ask's sheet can open under fingers that are typing a message. */
  function sendForm(field: HTMLElement): boolean {
    const holder = field.closest("form")?.querySelector("[data-keeps]") ? field.closest("form") : field.closest("dialog[open]");
    const send = holder?.querySelector<HTMLButtonElement>("[data-keeps]");
    if (!send || send.disabled || !send.getClientRects().length) return false;
    send.click();
    return true;
  }

  /** J and K: the row below or above the one in hand, in its list; from no row, into the page's own list (Work's, Needs
   * you's), else the sidebar's, from the row you are on. */
  function stepRow(by: 1 | -1): boolean {
    const lists = [...document.querySelectorAll<HTMLElement>("[data-rows]")]
      .map((root) => ({ root, rows: [...root.querySelectorAll<HTMLElement>(root.dataset.rows!)].filter((row) => row.getClientRects().length > 0) }))
      .filter((list) => list.rows.length);
    const list = lists.find((one) => one.rows.includes(document.activeElement as HTMLElement)) ?? lists.find((one) => main.contains(one.root)) ?? lists.find((one) => one.root.closest(".sidebar"));
    if (!list) return false;
    const inHand = list.rows.indexOf(document.activeElement as HTMLElement);
    const at = inHand >= 0 ? inHand : list.rows.findIndex((row) => row.getAttribute("aria-current") === "page");
    const row = list.rows[rowStep(list.rows.length, at, by)];
    row?.focus();
    row?.scrollIntoView({ block: "nearest" });
    return true;
  }

  /** What a key does (lib/keys.ts), and whether it did anything: one that didn't is left to the browser. */
  function runKey(action: Exclude<KeyAction, "palette">): boolean {
    if (typeof action === "object" || action === "previous" || action === "next") {
      // A desk's threads, in its sidebar's order.
      const rows = deskThreadRows();
      const at = rows.findIndex((row) => row.getAttribute("aria-current") === "page");
      const to = typeof action === "object" ? rows[action.thread - 1] : action === "next" ? rows[at < 0 ? 0 : at + 1] : rows[at < 0 ? rows.length - 1 : at - 1];
      if (!to) return false;
      to.click();
      return true;
    }
    switch (action) {
      case "new-chat":
        if (!can("chat")) return false;
        startNewChat();
        ctx.navigate("chat");
        return true;
      case "give":
        if (!can("fleet:admin") || !can("chat")) return false;
        giveToAgents(ctx);
        return true;
      case "sidebar":
        if (!hasWork || narrow.matches) return false;
        toggleSidebar();
        return true;
      case "primary":
        if (!can("chat")) return false;
        ctx.navigate("chat");
        return true;
      case "needs":
        ctx.navigate("inbox");
        return true;
      case "back":
        history.back();
        return true;
      case "forward":
        history.forward();
        return true;
      case "panel":
      case "terminal":
      case "stop":
        return viewKey(action);
    }
  }

  // ---------- go ----------
  // Its line says what it is doing wherever it shows (Home's header, its seat among the agents): asked for here while no
  // chat is on screen to ask it.
  const work = (): void => {
    if (hasWork && (current === "home" || current === "team")) void lookAtWork(base.api, { chat: can("chat"), read: can("mind:read") });
  };
  // (Asked again when the turns or the runs change; every 15 s while the node's stream is down.)
  lifetime.signal.addEventListener("abort", live.follow(["turns", "runs"], work, 15_000));
  // What was answered on another device is taken down here as soon as the node says your notifications changed.
  if (can("mind:read")) lifetime.signal.addEventListener("abort", live.follow(["notify"], () => takeDownWithdrawn(base.api, true), null));
  chatFromAddress();
  const initial = routeFromHash() ?? home();
  // (Tidied to its page; Team's address keeps its room and tab, and a task's its id, which is what a reload comes back to.)
  const landing = landingOf(initial, location.hash);
  if (location.hash !== landing) history.replaceState(null, "", landing);
  render();
  work();
  // A phone's chat, and its other pages, read the team once the page is up, and follow it from then on (what needs you, a
  // chat's tasks and the count are drawn from it, and the list is whole when the way back comes to it). Not on the page's
  // way up: the sidebar's reading there slowed a phone's first render. (The list, a phone's home, reads it as it opens.)
  const early = setTimeout(() => {
    up = true;
    watch();
  }, 2000);
  lifetime.signal.addEventListener("abort", () => clearTimeout(early));
  return {
    dispose() {
      lifetime.abort();
      sidebar?.dispose();
      viewScope?.dispose();
      titleObserver?.disconnect();
      live.stop();
    },
  };
}
