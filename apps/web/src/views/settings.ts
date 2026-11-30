import type { AnyScope } from "../types.ts";
import type { Ctx, View } from "../context.ts";
import { type GuardianStyle, guardianStyle, setGuardianStyle } from "../ui/glass.ts";
import { forgetIdentity } from "../identity.ts";
import { shortId } from "../lib/text.ts";
import { chatEnter, type ChatEnterPref, type MotionPref, motionPref, setChatEnter, setMotion, setTheme, type ThemePref, themePref } from "../prefs.ts";
import { button, callout, card, copyText, kv, list, listRow, note, pageHead, section, segmented } from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { h, replace, Scope } from "../ui/dom.ts";
import { icon, type IconName } from "../ui/icons.ts";
import { appMark } from "../ui/orb.ts";
import { accountsGroup } from "./accounts.ts";
import { appsSection } from "./apps.ts";
import { easyConnectSection } from "./connect-settings.ts";
import { openInvite, SCOPE_INFO } from "./fleet.ts";
import { dropBrowserSubscription, notificationsSection } from "./notifications.ts";
import { environmentsGroup, projectsGroup } from "./settings-projects.ts";
import { nodeHost } from "../lib/mac-app.ts";

/*
 * Settings, in ten groups (the projects page of 28 November 2026, approved): one list in every app. On a wide screen the
 * groups sit beside the one open; on a phone the list is a page of its own, and each group another. Each group says
 * what it holds at once, and what it reads from the node comes into rows that keep their place: nothing on screen moves
 * once it is there, whichever answer comes late (the lead's ask of 29 November 2026, proved with the measure tool's
 * --hold, route by route).
 */

export const APP_VERSION = "0.1.0";

export type SettingsGroup = "projects" | "accounts" | "environments" | "keys" | "providers" | "permissions" | "notifications" | "appearance" | "device" | "about";

/** The ten, in their order: what each is called, its mark, what it holds, and the scope a device needs to see it (null: any). */
export const SETTINGS_GROUPS: readonly { id: SettingsGroup; label: string; icon: IconName; about: string; scope: AnyScope | null }[] = [
  { id: "projects", label: "Projects", icon: "folder", about: "Remotes, how chats work, where each is checked out", scope: "mind:read" },
  { id: "accounts", label: "Accounts and connectors", icon: "plug", about: "GitHub and Forgejo, then your services", scope: "vault:read" },
  { id: "environments", label: "Environments", icon: "server", about: "Where checkouts live and work runs", scope: "mind:read" },
  { id: "keys", label: "Keys", icon: "key", about: "Sealed in the vault; no model sees one", scope: "vault:read" },
  { id: "providers", label: "Providers", icon: "models", about: "Who answers: models, plans and seats", scope: "mind:read" },
  { id: "permissions", label: "Permissions", icon: "shield", about: "What this device and the others may do", scope: null },
  { id: "notifications", label: "Notifications", icon: "bell", about: "What reaches you, and when it stays quiet", scope: "mind:read" },
  { id: "appearance", label: "Appearance", icon: "sun", about: "Theme, motion, your agent's mark, Enter", scope: null },
  { id: "device", label: "This device", icon: "monitor", about: "Its key, what's kept here, the way out", scope: null },
  { id: "about", label: "About", icon: "info", about: "This app, and the node it talks to", scope: null },
];

/** The groups a device may see: its scopes decide, as places' do. */
export const groupsFor = (can: (scope: AnyScope) => boolean) => SETTINGS_GROUPS.filter((group) => group.scope === null || can(group.scope));

/** The group an address opens (#/settings/<group>), or null for Settings itself. */
export function groupOf(hash: string): SettingsGroup | null {
  const named = /^#\/settings\/([a-z]+)(?:[?#]|$)/.exec(hash)?.[1];
  return SETTINGS_GROUPS.some((group) => group.id === named) ? (named as SettingsGroup) : null;
}

export async function forgetThisBrowser(): Promise<void> {
  const ok = await confirmAction({
    title: "Forget this browser?",
    body: [
      h("p", {}, "Its device key is deleted from this browser for good. You'll need a fresh invite to pair it again."),
      h("p", {}, "The fleet still lists it until you revoke it from another device's Fleet page."),
    ],
    confirmLabel: "Forget this browser",
  });
  if (!ok) return;
  // Its push subscription goes with it (the node drops its copy when the push service says it's gone).
  await dropBrowserSubscription();
  await forgetIdentity();
  location.hash = "";
  location.reload();
}

/** Settings on a tablet (768-1023 px; I10's structure: "Settings opens as a sheet"), over the list and the chat. */
export function openSettingsSheet(ctx: Ctx, group?: SettingsGroup): void {
  const scope = new Scope();
  const body = h("div", { class: "settings-sheet" });
  // (Its full height from its first frame: a group that grows as its answer comes, or another group opened, scrolls in it
  // and never moves it. Sized to what it held, it centred itself anew: 820 on a tablet with /api/notify held 1.5 s.)
  openSheet({ title: "Settings", body, size: "wide", fill: true, onClose: () => scope.dispose() });
  settingsView(body, ctx, { scope, opts: { intent: "sheet", ...(group ? { group } : {}) } });
}

const row = (label: string, hint: string, control: HTMLElement) => listRow({ title: label, sub: hint, trail: control, wrap: true });

/** Each group's own: drawn into its panel when it opens, its reads kept to its scope (its own, closed as it closes). */
const GROUPS: Record<SettingsGroup, (panel: HTMLElement, ctx: Ctx, scope: Scope) => void> = {
  projects: (panel, ctx, scope) => projectsGroup(panel, ctx, scope),
  accounts: (panel, ctx, scope) => accountsGroup(panel, ctx, scope),
  environments: (panel, ctx, scope) => environmentsGroup(panel, ctx, scope),
  keys: (panel) =>
    replace(
      panel,
      section(
        "Keys",
        { note: "Your keys for model providers and services, sealed in the vault on your full nodes: your agent and its agents use them through the gateway, and no model, chat or log ever holds one." },
        list([listRow({ lead: "vault", title: "The vault", sub: "Add a key, see which are set, take one away", href: "#/vault", chevron: true })]),
      ),
    ),
  providers: (panel) =>
    replace(
      panel,
      section(
        "Providers",
        { note: "Who answers each role, the providers they come from, and the plans you hold." },
        list([
          listRow({ lead: "models", title: "Models", sub: "The roles, their models and the providers behind them", href: "#/models", chevron: true }),
          listRow({ lead: "user", title: "Seats", sub: "Your Claude, ChatGPT and Gemini plans, as your agents use them", href: "#/seats", chevron: true }),
        ]),
      ),
    ),
  permissions: (panel, ctx, scope) => {
    const known = SCOPE_INFO.filter((s) => s.scope !== "sandbox" || ctx.whoami.scopes.includes("sandbox"));
    replace(
      panel,
      section(
        "What this device may do",
        {},
        card(
          {},
          h(
            "div",
            { class: "scope-list" },
            ...known.map((s) => {
              const on = ctx.whoami.scopes.includes(s.scope);
              return h(
                "div",
                { class: `scope ${on ? "on" : "off"}` },
                icon(on ? "check-circle" : "minus", { size: 15, label: on ? "granted" : "not granted" }),
                h("div", {}, h("div", { class: "scope-name" }, s.scope), h("div", { class: "tiny subtle" }, s.label)),
              );
            }),
          ),
          note("Scopes are set when a device is paired. To change them, pair again with a new invite and revoke the old entry."),
        ),
      ),
      ctx.can("mind:read")
        ? section(
            "Your other devices",
            {},
            list([
              listRow({ lead: "fleet", title: "Fleet", sub: "Every machine and device, what each may do, and pairing a new one", href: "#/fleet", chevron: true }),
              ctx.can("fleet:admin")
                ? listRow({ lead: "phone", title: "Pair a device", sub: "Show a one-time invite or Quick Connect QR code", chevron: true, onClick: () => openInvite(ctx, "client") })
                : null,
            ]),
          )
        : null,
      ctx.whoami.scopes.length ? null : callout("warn", "This device has no scopes. Pair it again with a new invite."),
      appsSection(ctx, scope),
      easyConnectSection(ctx, scope),
    );
  },
  notifications: (panel, ctx, scope) => replace(panel, notificationsSection(ctx, scope) ?? section("Notifications", { note: "This device may not read the mind, so nothing a notification points to would open here." })),
  appearance: (panel, ctx) => {
    const theme = segmented<ThemePref>(
      [
        { value: "system", label: "System", icon: "monitor" },
        { value: "light", label: "Light", icon: "sun" },
        { value: "dark", label: "Dark", icon: "moon" },
      ],
      themePref(),
      setTheme,
      { label: "Theme" },
    );
    const motion = segmented<MotionPref>(
      [
        { value: "system", label: "System" },
        { value: "reduce", label: "Reduced" },
        { value: "full", label: "Full" },
      ],
      motionPref(),
      setMotion,
      { label: "Motion" },
    );
    // Your agent's mark on this device: the bare I-beam in one ink, or in pearl glass (until the owner chooses).
    const mark = segmented<GuardianStyle>(
      [
        { value: "mono", label: "Ink" },
        { value: "pearl", label: "Pearl glass" },
      ],
      guardianStyle(),
      setGuardianStyle,
      { label: "Your agent's mark" },
    );
    // What Enter does when you send a message while it's working (the other is Ctrl or ⌘ with Enter, or its own button).
    const enter = segmented<ChatEnterPref>(
      [
        { value: "steer", label: "Steers it" },
        { value: "queue", label: "Queues it" },
      ],
      chatEnter(),
      setChatEnter,
      { label: "Enter while it works" },
    );
    replace(
      panel,
      section("Appearance", {}, list([row("Theme", "Follows your system unless you choose.", theme.el), row("Motion", "Reduced keeps every change instant.", motion.el), row("Your agent's mark", "Its I-beam, in ink or in pearl glass: from the next page you open.", mark.el)])),
      ctx.can("chat")
        ? section(
            "Chat",
            {},
            list([
              row(
                "Enter while it works",
                "Steer: your message reaches it now, at its next safe point. Queue: it's kept on the node and sent when it's done. Ctrl or ⌘ with Enter does the other; on a phone each has its own button.",
                enter.el,
              ),
            ]),
          )
        : null,
    );
  },
  device: (panel, ctx) =>
    replace(
      panel,
      section(
        "This device",
        {},
        card(
          {},
          kv([
            ["Name", ctx.identity.name],
            ["Device key", h("span", { class: "row" }, h("span", { class: "mono" }, shortId(ctx.identity.device, 16)), button("Copy device id", { size: "sm", variant: "ghost", iconOnly: true, icon: "copy", onClick: () => void copyText(ctx.identity.device, "Device id copied") }))],
            ["Talks to", [ctx.whoami.nodeName, h("span", { class: "subtle mono" }, ` · ${nodeHost()}`)]],
            ["Fleet", [ctx.whoami.fleetName ?? "unnamed", h("span", { class: "subtle mono" }, ` · ${shortId(ctx.whoami.fleet, 10)}`)]],
          ]),
        ),
      ),
      section(
        "Kept on this device",
        {},
        list([
          listRow({ lead: "key", top: true, title: "A device key", sub: "In IndexedDB, created non-extractable: it can sign, but nothing can read it out, not even this page." }),
          listRow({ lead: "settings", top: true, title: "Display preferences", sub: "Theme, motion, sidebar, chat role, what Enter does while it works, which kept chat you had open (its id, never a word of it), and how the agents are laid out here (a board or a list, the sidebar's folded sections, an agent's side panel), in localStorage. Nothing else." }),
          listRow({ lead: "bell", top: true, title: "A push subscription, once you turn notifications on", sub: "Made by your browser, with keys only it can read with; the node is handed its address and public key, as this device's. Turning notifications off removes it in both places." }),
          listRow({ lead: "chat", top: true, title: "Chats: not on this device", sub: "Kept privately on the node you talk to, with what you queued behind them, and deleted there when you delete them; temporary chats aren't kept at all. Keys you paste are never kept." }),
        ]),
      ),
      section(
        "Leave",
        {},
        list([listRow({ title: "Forget this browser", sub: "Deletes this browser's device key. Revoke it on the Fleet page too, from any device.", trail: button("Forget this browser…", { variant: "danger", icon: "logout", onClick: () => void forgetThisBrowser() }), wrap: true })], { tone: "danger" }),
      ),
    ),
  about: (panel, ctx) =>
    replace(
      panel,
      section(
        "About",
        {},
        list([
          listRow({
            lead: appMark(40),
            title: "Invincible",
            sub: `App ${APP_VERSION} · served by ${ctx.whoami.nodeName} · one mind, many bodies`,
            trail: button("Shortcuts", { size: "sm", variant: "ghost", icon: "command", onClick: () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "?" })) }),
          }),
        ]),
      ),
    ),
};

export const settingsView: View = (root, ctx, { scope, opts }) => {
  const sheet = opts.intent === "sheet";
  const visible = groupsFor((s) => ctx.can(s));
  // (A phone is the list, or one group; a wider screen, and the tablet's sheet, both side by side.)
  const narrow = !sheet && matchMedia("(max-width: 639px)").matches;
  const asked = (opts as { group?: SettingsGroup }).group ?? groupOf(location.hash);
  let open: SettingsGroup | null = visible.some((group) => group.id === asked) ? asked : narrow ? null : (visible[0]?.id ?? null);

  const panel = h("div", { class: "settings-panel" });
  const nav = h("nav", { class: "settings-groups", "aria-label": "Settings" });
  let groupScope: Scope | null = null;
  scope.add(() => groupScope?.dispose());

  const drawNav = (): void =>
    replace(
      nav,
      list(
        visible.map((group) =>
          listRow({
            lead: group.icon,
            title: group.label,
            sub: group.about,
            chevron: narrow,
            ...(sheet ? { onClick: () => show(group.id) } : { href: `#/settings/${group.id}` }),
          }),
        ),
        { nav: "Settings" },
      ),
    );
  const mark = (): void => {
    // (Its rows, one a group, in the groups' order: the open one marked.)
    for (const [at, el] of [...nav.querySelectorAll<HTMLElement>(".item")].entries()) {
      if (visible[at]?.id === open) el.setAttribute("aria-current", "page");
      else el.removeAttribute("aria-current");
    }
  };
  const show = (group: SettingsGroup | null): void => {
    open = group;
    groupScope?.dispose();
    groupScope = new Scope();
    if (group) {
      GROUPS[group](panel, ctx, groupScope);
      // (On a phone a group is a page, its name its heading: its first part's heading, where it says the same, is left
      // to a screen reader, so nothing is said twice.)
      const first = panel.querySelector<HTMLElement>(":scope > .section:first-child > .section-head > h2");
      if (narrow && first && first.textContent === visible.find((one) => one.id === group)?.label) first.classList.add("sr-only");
    } else replace(panel);
    mark();
    if (narrow) layout();
  };

  const back = h("a", { class: "settings-back", href: "#/settings" }, icon("chevron-left", { size: 16 }), h("span", {}, "Settings"));
  const layout = (): void => {
    const page = h("div", { class: `page settings ${narrow ? "settings-narrow" : "settings-wide"}` });
    // (Every page has its heading: a phone's group its own name, under the way back to Settings.)
    const group = narrow && open ? visible.find((one) => one.id === open) : undefined;
    if (!sheet) page.append(...(group ? [back, pageHead(group.label)] : [pageHead("Settings", "Your projects, accounts and machines, and how your agent looks and talks to you on this device.")]));
    if (narrow) page.append(open ? panel : nav);
    else page.append(h("div", { class: "settings-split" }, nav, panel));
    replace(root, page);
  };
  drawNav();
  show(open);
  layout();
};
