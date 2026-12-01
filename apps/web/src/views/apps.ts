import type { AppConsentView, AppGrantView, AppRequestView, AppsView } from "@invincible/core";
import { appName } from "@invincible/core/app-ask";
import { APP_ANSWERED_ONLINE, APP_ANSWERED_SEES, APP_DAYS, APP_LIMITS, APP_NOT_PACKAGES, APP_NOT_PRIVATE, APP_SCOPE_WORDS, type AppScopeName } from "@invincible/core/apps-words";
import { mayOpen } from "@invincible/core/oauth-redirects";
import type { Api } from "../api.ts";
import { type Ctx, errorMessage } from "../context.ts";
import type { WhoAmI } from "../types.ts";
import { badge, button, callout, copyField, field, formActions, kv, list, listRow, note, section, segmented, skeletonRows, switchControl } from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { type Child, h, replace, type Scope } from "../ui/dom.ts";
import { toast } from "../ui/toast.ts";

/*
 * Connected apps (docs/CONNECTED-APPS.md): an AI app (claude.ai, ChatGPT, Grok, Cursor, VS Code) you allow to reach your
 * node as a remote MCP server. Two places: the consent page, where the app sent your browser (the node's own address,
 * #/apps/allow/<request>), and Connected apps in Settings → Permissions, where each one's grant, use and money are, and
 * you revoke it. What an app calls itself is its claim: quoted, as text. Nothing here decides for you: each step is a
 * request this device signs.
 */

/** Where the consent page is: the address the node's authorization endpoint sends your browser to. */
export const CONSENT_HASH = /^#\/apps\/allow\/(ar_[A-Za-z0-9_-]{32})$/;
/** Kept across a sign-in (Easy Connect's return replaces the address): the request this browser was sent to consent to. */
const CONSENT_KEPT = "invincible.app-consent";
/** As long as the node keeps a request waiting (core's OAUTH_LIMITS.pendingTtlMs). */
const CONSENT_KEPT_MS = 10 * 60_000;

/** The request an address asks you to consent to, or null. */
export const consentOf = (hash: string): string | null => CONSENT_HASH.exec(hash)?.[1] ?? null;

/** Keep a request to consent to while you sign in (its id only: it lets nothing be done without this device's key). */
export function keepConsent(request: string): void {
  try {
    localStorage.setItem(CONSENT_KEPT, JSON.stringify({ request, at: Date.now() }));
  } catch {
    /* no storage: it is asked of a browser already signed in, at its address */
  }
}

/** The request kept, if it is still young enough to be waiting; else null. */
export function keptConsent(now = Date.now()): string | null {
  try {
    const raw = localStorage.getItem(CONSENT_KEPT);
    const kept = raw ? (JSON.parse(raw) as { request?: unknown; at?: unknown }) : null;
    return kept && typeof kept.request === "string" && typeof kept.at === "number" && now - kept.at < CONSENT_KEPT_MS ? consentOf(`#/apps/allow/${kept.request}`) : null;
  } catch {
    return null;
  }
}

/** The same, taken once. */
export function takeConsent(now = Date.now()): string | null {
  const kept = keptConsent(now);
  try {
    localStorage.removeItem(CONSENT_KEPT);
  } catch {
    /* no storage: nothing was kept */
  }
  return kept;
}

const SHORT: Record<AppScopeName, string> = {
  "mind:read": "Reads your memory and the ledger",
  chat: "Asks your agents for work",
  "mind:write": "Writes your memory",
  connect: "Uses your services",
  sandbox: "Runs code in sandboxes",
};

/** What a scope lets an app do, in plain words, with its name where the words say "{app}". */
export const scopeWords = (scope: AppScopeName, app: string): string => APP_SCOPE_WORDS[scope].replace("{app}", () => appName(app));

const usd = (n: number) => `$${n.toFixed(2)}`;

/** Where an app returns: the whole of it, never cut; what isn't https said loudly. */
export function returnsWords(client: AppRequestView["client"]): { line: string; warn: string | null } {
  const receives = "and it isn't https: another app on this device could receive it.";
  if (client.returns === "web") return { line: client.returnsTo, warn: null };
  if (client.returns === "this-computer") return { line: client.returnsTo, warn: `It returns to this computer, ${receives} Allow it only if you started this yourself just now, from an app on this computer.` };
  return { line: client.returnsTo, warn: `It returns to an app's own address, ${receives} Allow it only if you started this yourself just now, from that app.` };
}

/** What is chosen as the page opens: what it asked for that this device may give, but nothing that reads or writes memory. */
export function preselected(asked: Pick<AppRequestView, "asked" | "offered" | "waits" | "holds">): { chosen: AppScopeName[]; waits: AppScopeName[] } {
  const memory: readonly AppScopeName[] = ["mind:read", "mind:write"];
  const plain = asked.asked.filter((s) => !memory.includes(s));
  return { chosen: plain.filter((s) => asked.offered.includes(s) && !asked.waits.includes(s) && asked.holds.includes(s)), waits: plain.filter((s) => asked.waits.includes(s)) };
}

/** Whether what it reads is yours to choose: where what it asks to reach may read at all (an A2A endpoint's can't). */
export const mayRead = (asked: Pick<AppRequestView, "offered">): boolean => asked.offered.includes("mind:read");

/** An agent you may name, under its name: its handle, and what its tasks reach, where you allowed it. */
export const agentWords = (agent: AppRequestView["agents"][number]): string => `@${agent.id}${agent.online ? ` · Asked by this app, ${APP_ANSWERED_ONLINE}.` : ""}`;

/** Beside the agents you name: that what they say goes back to it, where it does; or null. */
export const answersWords = (resource: AppRequestView["resource"], app: string): string | null =>
  resource.answered ? `What an agent says at the end of a task ${appName(app)} asked for, and you approved, goes back to it. ${APP_ANSWERED_SEES} Name none whose instructions or repository you keep private.` : null;

/** When a grant ends, beside its days: with the device that allowed it. */
export const endsWords = (device: string | null): string => `Ends if ${device ?? "the device that allowed it"} is removed.`;

/** How long until Allow answers: a second after the page comes into view (or comes back), so no press meant for another page is one here. */
export class Held {
  private since: number;
  constructor(
    private readonly ms = 1000,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.since = this.now();
  }
  again(): void {
    this.since = this.now();
  }
  left(): number {
    return Math.max(0, this.ms - (this.now() - this.since));
  }
}

// ---- The consent page ---------------------------------------------------------

/**
 * The consent page: who asks (in its own words, quoted), where it returns, what it may do, which agents it may ask, what
 * it may commit a day, and for how long. Allowed, a device that holds fleet:admin and the wider scopes it asked for is
 * offered their approval as a step of its own; then back to the app.
 */
export async function renderAppConsent(root: HTMLElement, deps: { api: Api; whoami: WhoAmI }, request: string): Promise<void> {
  document.title = "Allow an app · Invincible";
  const body = h("main", { class: "solo-card consent" }, h("div", { class: "consent-head" }, h("h1", {}, "Allow an app?"), h("p", { class: "muted" }, "Reading what it asks…")), list([skeletonRows(4)]));
  replace(root, h("div", { class: "solo" }, body));
  let asked: AppRequestView;
  try {
    asked = await deps.api.post<AppRequestView>("/api/apps/request", { id: request });
  } catch (error) {
    replace(body, h("div", { class: "consent-head" }, h("h1", {}, "This request has ended")), callout("quiet", `${errorMessage(error)}`), formActions(button("Open Invincible", { variant: "primary", onClick: () => leave("/#/settings/permissions") })));
    return;
  }
  const name = asked.client.name;
  const where = returnsWords(asked.client);
  // What its resource grants at once, and what it leaves waiting for your approval (the MCP endpoint's wider scopes).
  const atOnce = asked.offered.filter((s) => !asked.waits.includes(s));
  const first = preselected(asked);
  const chosen = new Set<AppScopeName>(first.chosen);
  const waits = new Set<AppScopeName>(first.waits);
  let reads: "memory" | "ledger" = "memory";
  let spend = 0;
  let days: number = APP_LIMITS.defaultDays;
  const agents = new Set<string>();

  const check = (label: Child, words: Child, on: boolean, change: (on: boolean) => void, disabled = false) => {
    const input = h("input", { type: "checkbox", checked: on, disabled });
    input.addEventListener("change", () => change(input.checked));
    return h("label", { class: "consent-scope" }, input, h("span", { class: "grow" }, h("span", { class: "strong" }, label), h("span", { class: "small muted" }, words)));
  };
  const readsChoice = segmented<"memory" | "ledger">([{ value: "memory", label: "Memory and the ledger" }, { value: "ledger", label: "The ledger alone" }], reads, (value) => (reads = value), { label: "What it reads", block: true });
  const agentsBox = h("div", { class: "stack tight" });
  const drawAgents = () =>
    replace(
      agentsBox,
      asked.agents.length
        ? asked.agents.map((a) => check(a.name, agentWords(a), agents.has(a.id), (on) => (on ? agents.add(a.id) : agents.delete(a.id)), !chosen.has("chat")))
        : h("p", { class: "small muted" }, "You have no agents yet."),
    );
  drawAgents();
  const everyday = atOnce.map((scope) =>
    check(
      SHORT[scope],
      asked.holds.includes(scope) ? scopeWords(scope, name) : `${scopeWords(scope, name)} This device doesn't hold ${scope}, so it can't give it.`,
      chosen.has(scope),
      (on) => {
        if (on) chosen.add(scope);
        else chosen.delete(scope);
        readsChoice.disable("ledger", !chosen.has("mind:read"));
        drawAgents();
      },
      !asked.holds.includes(scope),
    ),
  );
  const wider = asked.waits.map((scope) => check(SHORT[scope], scopeWords(scope, name), waits.has(scope), (on) => (on ? waits.add(scope) : waits.delete(scope))));
  const spendNote = h("p", { class: "small muted" });
  const sayNoSpend = () => (spendNote.textContent = spend === 0 ? "$0: nothing it asks for that spends money runs. You can raise it later in Connected apps." : `What the tasks it asks for may commit in a day, each one's budget as it is asked.`);
  sayNoSpend();
  const spendChoice = asked.admin
    ? segmented<string>([0, 1, 5, 20].map((n) => ({ value: String(n), label: n === 0 ? "$0" : `$${n}` })), "0", (value) => {
        spend = Number(value);
        sayNoSpend();
      }, { label: "Spend a day", block: true }).el
    : h("p", { class: "small" }, "$0 a day: a device that holds fleet:admin sets more.");
  const daysChoice = segmented<string>(APP_DAYS.map((n) => ({ value: String(n), label: n === 1 ? "1 day" : `${n} days` })), String(days), (value) => (days = Number(value)), { label: "For how long", block: true }).el;
  const problem = h("div", { class: "hint", "aria-live": "polite" });

  const allow = button("Allow", {
    variant: "primary",
    onClick: async () => {
      if (held.left() > 0) return;
      if (!chosen.size && !waits.size) {
        problem.textContent = "Choose what it may do first.";
        return;
      }
      allow.disabled = true;
      problem.textContent = "";
      try {
        const answer = await deps.api.post<AppConsentView>("/api/apps/consent", {
          request,
          allow: true,
          scopes: [...chosen, ...waits],
          reads: chosen.has("mind:read") ? reads : "memory",
          agents: chosen.has("chat") ? [...agents] : [],
          dailyUsd: spend,
          days,
        });
        afterConsent(body, deps, answer, name);
      } catch (error) {
        allow.disabled = false;
        problem.textContent = errorMessage(error);
      }
    },
  });
  // Held a second after the page comes into view, and again each time it comes back (Held).
  const held = new Held();
  let holding: ReturnType<typeof setTimeout> | undefined;
  const hold = () => {
    held.again();
    clearTimeout(holding);
    allow.setAttribute("aria-disabled", "true");
    holding = setTimeout(() => allow.removeAttribute("aria-disabled"), held.left());
  };
  hold();
  window.addEventListener("focus", hold);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && hold());
  const answers = answersWords(asked.resource, name);
  const deny = button("Deny", {
    onClick: async () => {
      try {
        const answer = await deps.api.post<AppConsentView>("/api/apps/consent", { request, allow: false });
        leave(answer.redirect);
      } catch (error) {
        problem.textContent = errorMessage(error);
      }
    },
  });

  replace(
    body,
    h("div", { class: "consent-head" }, h("h1", {}, `Allow ${appName(name)} to reach your agent?`), h("p", { class: "muted" }, "An app asks to use your node as a connector. Nothing is given until you choose here.")),
    kv([
      ["It calls itself", h("span", { class: "strong" }, appName(name, 120))],
      ["It asks to reach", asked.resource.label === "MCP" ? "your agent's tools, as a remote MCP server" : `your agent, as an ${asked.resource.label} agent`],
      ["Its address", asked.client.idHost ? h("span", { class: "mono" }, asked.client.idHost) : h("span", {}, "registered here, with no address of its own")],
      ["Its id", h("span", { class: "mono wrap-anywhere" }, asked.client.id)],
      ["It returns to", h("span", { class: "mono wrap-anywhere" }, where.line)],
    ]),
    callout(where.warn ? "warn" : "quiet", where.warn ?? "Allow it only if you started this yourself just now."),
    asked.unknown.length ? note(`It also asked for ${asked.unknown.join(", ")}, which no app can have.`) : null,
    h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "What it may do now"), ...everyday, mayRead(asked) && (chosen.size || asked.holds.includes("mind:read")) ? field("What it reads", readsChoice.el, { hint: "The ledger alone: the ledger and what needs you, nothing of your memory, archive, skills or kept work." }) : null),
    wider.length ? h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "What waits for your approval"), note("Asked for here, each waits for your approval from a device that holds it: it isn't given by this page."), ...wider) : null,
    h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "Which agents it may ask for work"), agentsBox, answers ? note(answers) : null),
    h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "Its money"), spendChoice, spendNote),
    h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "For how long"), daysChoice, h("p", { class: "small muted" }, endsWords(asked.device))),
    note(`${APP_NOT_PRIVATE} ${APP_NOT_PACKAGES}`, " Every call it makes to a connected service that does more than read, and every task it asks for, waits for you."),
    problem,
    formActions(deny, allow),
  );
  readsChoice.disable("ledger", !chosen.has("mind:read"));
}

/** Back to the app, where its redirect goes (its own return, with the code or the refusal), or on in this app: nothing else is opened. */
export function leave(to: string, page = { go: (there: string) => location.assign(there), refuse: () => void toast("Where it asked to return can't be opened.", { tone: "error" }) }): void {
  if (to.startsWith("/#/") || mayOpen(to)) page.go(to);
  else page.refuse();
}

/**
 * Allowed. What it waits for, a device that holds fleet:admin and those scopes may approve now, as a step of its own:
 * each scope in plain words, none checked until you check it. Then back to the app.
 */
function afterConsent(body: HTMLElement, deps: { api: Api; whoami: WhoAmI }, answer: AppConsentView, name: string): void {
  const grant = answer.grant;
  const mayApprove = grant ? grant.waiting.filter((s) => deps.whoami.scopes.includes(s)) : [];
  if (!grant || !mayApprove.length || !deps.whoami.scopes.includes("fleet:admin")) {
    replace(body, h("div", { class: "consent-head" }, h("h1", {}, "Allowed"), h("p", { class: "muted" }, `Returning you to ${appName(name)}…`)), grant?.waiting.length ? note(`It waits for your approval of ${grant.waiting.join(", ")}, in Needs you.`) : null);
    leave(answer.redirect);
    return;
  }
  const approving = new Set<AppScopeName>();
  const rows = mayApprove.map((scope) => {
    const input = h("input", { type: "checkbox", checked: false });
    input.addEventListener("change", () => (input.checked ? approving.add(scope) : approving.delete(scope)));
    return h("label", { class: "consent-scope" }, input, h("span", { class: "grow" }, h("span", { class: "strong" }, SHORT[scope]), h("span", { class: "small muted" }, scopeWords(scope, name))));
  });
  const problem = h("div", { class: "hint", "aria-live": "polite" });
  const approve = button("Approve what's checked", {
    variant: "primary",
    onClick: async () => {
      if (!approving.size) return leave(answer.redirect);
      approve.disabled = true;
      try {
        await deps.api.post<AppGrantView>("/api/apps/approve", { id: grant.id, approve: true, scopes: [...approving] });
        leave(answer.redirect);
      } catch (error) {
        approve.disabled = false;
        problem.textContent = errorMessage(error);
      }
    },
  });
  replace(
    body,
    h("div", { class: "consent-head" }, h("h1", {}, `${appName(name)} is allowed`), h("p", { class: "muted" }, "It also asked for more. Approve it now from this device, which holds it, or later in Needs you.")),
    h("section", { class: "stack" }, h("h2", { class: "eyebrow" }, "Also approve"), ...rows),
    problem,
    formActions(button("Not now", { onClick: () => leave(answer.redirect) }), approve),
  );
}

// ---- Connected apps, in Settings → Permissions ---------------------------------------

function grantRow(ctx: Ctx, g: AppGrantView, redraw: () => void): HTMLElement {
  const admin = ctx.can("fleet:admin");
  const now = Date.now();
  const used = g.lastUsedAt ? `used ${Math.max(1, Math.round((now - g.lastUsedAt) / 60_000))} min ago` : "never used";
  const ends = `ends in ${Math.max(1, Math.round((g.expiresAt - now) / 86_400_000))} days`;
  const holds = g.scopes.map((s) => (s === "mind:read" && g.reads === "ledger" ? "Reads the ledger" : SHORT[s])).join(" · ") || "Nothing";
  const waiting = g.waiting.length
    ? h(
        "div",
        { class: "stack tight" },
        h("p", { class: "small" }, h("span", { class: "strong" }, "Waits for your approval: "), g.waiting.map((s) => SHORT[s]).join(", ")),
        admin
          ? h(
              "div",
              { class: "row wrap" },
              button("Approve", { size: "sm", onClick: () => void decide(ctx, g, true, redraw) }),
              button("Decline", { size: "sm", variant: "ghost", onClick: () => void decide(ctx, g, false, redraw) }),
            )
          : h("p", { class: "tiny subtle" }, "A device that holds fleet:admin approves it."),
      )
    : null;
  return listRow({
    lead: "plug",
    title: appName(g.client.name),
    sub: h("span", {}, `${g.resource.label} · `, g.client.idHost ? h("span", { class: "mono" }, g.client.idHost) : "registered here", " · returns to ", h("span", { class: "mono wrap-anywhere" }, g.client.returnsTo)),
    meta: [holds],
    body: h(
      "div",
      { class: "stack tight" },
      waiting,
      h(
        "p",
        { class: "small tnum" },
        `${usd(g.committedUsd)} of ${usd(g.dailyUsd)} a day`,
        g.agents.length ? ` · may ask ${g.agents.map((a) => `@${a}`).join(", ")}` : " · may ask no agent",
        ` · ${used}, ${g.callsToday} calls today · ${ends}. ${endsWords(g.byName)}`,
      ),
      admin ? h("div", { class: "row wrap" }, button("Change its limit", { size: "sm", variant: "ghost", onClick: () => openLimit(ctx, g, redraw) })) : null,
    ),
    trail: button("Revoke", { size: "sm", variant: "danger", onClick: () => void revoke(ctx, g, redraw) }),
    top: true,
    key: g.id,
  });
}

async function decide(ctx: Ctx, g: AppGrantView, approve: boolean, redraw: () => void): Promise<void> {
  try {
    await ctx.api.post("/api/apps/approve", { id: g.id, approve });
    toast(approve ? `${appName(g.client.name)} has it at its next call` : "Declined");
    redraw();
  } catch (error) {
    toast(errorMessage(error), { tone: "error" });
  }
}

async function revoke(ctx: Ctx, g: AppGrantView, redraw: () => void): Promise<void> {
  const ok = await confirmAction({ title: `Revoke ${appName(g.client.name)}?`, body: "Its tokens are gone at once and its next call is refused. To use it again, connect it again from the app.", confirmLabel: "Revoke" });
  if (!ok) return;
  try {
    await ctx.api.post("/api/apps/revoke", { id: g.id });
    toast("Revoked");
    redraw();
  } catch (error) {
    toast(errorMessage(error), { tone: "error" });
  }
}

function openLimit(ctx: Ctx, g: AppGrantView, redraw: () => void): void {
  const input = h("input", { class: "input", type: "number", min: "0", max: String(APP_LIMITS.dailyMaxUsd), step: "0.5", value: String(g.dailyUsd), inputmode: "decimal" });
  const problem = h("div", { class: "hint", "aria-live": "polite" });
  const sheet = openSheet({
    title: `What ${appName(g.client.name)} may commit`,
    description: "In dollars a day: the budgets of the tasks it asks for, counted as it asks. $0: nothing that spends runs.",
    size: "small",
    body: h("div", { class: "stack" }, field("Dollars a day", input, { hint: `0 to ${APP_LIMITS.dailyMaxUsd}` }), problem),
    footer: formActions(
      button("Cancel", { onClick: () => sheet.close() }),
      button("Save", {
        variant: "primary",
        onClick: async () => {
          const value = Number(input.value);
          if (!Number.isFinite(value) || value < 0 || value > APP_LIMITS.dailyMaxUsd) return void (problem.textContent = `0 to ${APP_LIMITS.dailyMaxUsd} dollars`);
          try {
            await ctx.api.post("/api/apps/limit", { id: g.id, dailyUsd: Math.round(value * 100) / 100 });
            sheet.close();
            redraw();
          } catch (error) {
            problem.textContent = errorMessage(error);
          }
        },
      }),
    ),
  });
}

/** Connected apps: whether apps may connect and where, then each one's grant, its use and money, and Revoke. */
export function appsSection(ctx: Ctx, scope: Scope): HTMLElement | null {
  if (!ctx.can("mind:read")) return null;
  // (Its rows' place is held from the first frame: the switch, the address, two apps.)
  const box = h("div", { class: "group-rows" }, list([skeletonRows(3, { avatar: true })]));
  const load = async (): Promise<void> => {
    let view: AppsView;
    try {
      view = await ctx.api.get<AppsView>("/api/apps", scope.signal);
    } catch (error) {
      if (scope.disposed || scope.signal.aborted) return;
      replace(box, callout("danger", errorMessage(error), { title: "Couldn't load connected apps" }));
      return;
    }
    if (scope.disposed) return;
    const live = view.grants.filter((g) => g.state === "active");
    const ended = view.grants.length - live.length;
    const toggle = ctx.can("fleet:admin")
      ? switchControl("Apps may connect", view.on, async (on) => {
          try {
            await ctx.api.post("/api/apps/switch", { on });
            void load();
          } catch (error) {
            toast(errorMessage(error), { tone: "error" });
          }
        }, { hint: view.origin ? "At your node's public origin, each one allowed by you, on its own page" : "Set your node's public origin first (Easy Connect, below)" })
      : badge(view.on ? "On" : "Off", "neutral");
    replace(
      box,
      list([
        listRow({ lead: "link", title: "Remote MCP", sub: view.on ? "Add the address below in claude.ai, ChatGPT, Grok, Cursor or VS Code." : "Off: no app can connect, and those you allowed are refused until it's on.", trail: toggle, wrap: true }),
        view.on && view.endpoint ? listRow({ title: "Its address", sub: copyField(view.endpoint), wrap: true }) : null,
        ...live.map((g) => grantRow(ctx, g, () => void load())),
      ]),
      live.length ? null : note("No app is connected."),
      ended ? note(`${ended} more ended (revoked or expired).`) : null,
      note(`${APP_NOT_PRIVATE} ${APP_NOT_PACKAGES}`),
    );
  };
  void load();
  return section("Connected apps", { note: "AI apps that reach your agent as a remote MCP server: each with what you gave it, its last use and what it committed. Revoking one ends it at once." }, box);
}
