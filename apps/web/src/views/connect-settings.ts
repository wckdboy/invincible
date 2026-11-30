import type {
  ConnectInfoResponse,
  GithubAllowView,
  GoogleAllowView,
  SsoCloudflareConfigView,
  SsoConfigResponse,
  SsoGithubConfigView,
  SsoGoogleConfigView,
  SsoProvider,
} from "@invincible/core/connect";
import { type Ctx, errorMessage } from "../context.ts";
import type { AnyScope } from "../types.ts";
import {
  badge,
  busy,
  button,
  callout,
  copyField,
  field,
  formActions,
  list,
  listRow,
  secretInput,
  section,
  skeletonRows,
  switchControl,
} from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { h, replace, type Scope } from "../ui/dom.ts";
import type { IconName } from "../ui/icons.ts";
import { toast } from "../ui/toast.ts";
import { SCOPE_INFO } from "./fleet.ts";

/*
 * Easy Connect (SSO) administration for fleet:admin devices:
 *   - Node-local canonical publicOrigin (never derived from HTTP Host)
 *   - Google OIDC (email allowlist + observed sub auto-visibility + 1-click Pin account ID)
 *   - Cloudflare Access (team domain, AUD tags, allowed emails, Path-Split copy snippets)
 *   - GitHub OAuth / GitHub App (immutable numeric ID allowlist + inline username lookup)
 *   - Client scopes (default CLIENT_DEFAULT_SCOPES; never offers gateway:mint)
 *
 * Uses `import type` only from `@invincible/core/connect` so app.js carries zero schema code.
 */

/** Client scopes permitted for SSO enrollment: every client scope except gateway:mint. */
export const SSO_CLIENT_SCOPES: readonly AnyScope[] = [
  "chat",
  "mind:read",
  "mind:write",
  "vault:read",
  "vault:write",
  "brain:write",
  "fleet:admin",
  "sandbox",
  "connect",
];

const PROVIDER_META: Record<SsoProvider, { title: string; icon: IconName; tagline: string }> = {
  google: { title: "Google", icon: "globe", tagline: "Sign in with your Google account" },
  cloudflare: { title: "Cloudflare Access", icon: "shield", tagline: "Zero-trust edge identity" },
  github: { title: "GitHub", icon: "code", tagline: "Sign in with your GitHub account" },
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Concise status subtitle for each provider row in Settings / Fleet. */
export function ssoRowSummary(
  view: SsoGoogleConfigView | SsoCloudflareConfigView | SsoGithubConfigView,
): string {
  if (!view.configured) return PROVIDER_META[view.provider].tagline;
  if (!view.healthy && view.issue) return view.issue;
  // Sign-ins this node refused in the last day (counted here alone, never in the fleet's log).
  const refused = view.refusals?.lastDay ? ` · ${view.refusals.lastDay} refused today` : "";
  if (view.provider === "google") {
    const pinned = view.allowed.filter((e) => e.sub).length;
    const base = plural(view.allowed.length, "email");
    return `${pinned ? `${base} · ${pinned} pinned` : base}${refused}`;
  }
  if (view.provider === "cloudflare") {
    const team = view.teamDomain ? `${view.teamDomain}.cloudflareaccess.com` : "Cloudflare";
    return `${team} · ${plural(view.allowedEmails.length, "email")}${refused}`;
  }
  return `${plural(view.allowed.length, "GitHub user")}${refused}`;
}

/** Normalize user input such as `https://myteam.cloudflareaccess.com/` to `myteam`. */
export function normalizeTeamDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.cloudflareaccess\.com$/, "");
}

/** Parse a positive safe integer GitHub numeric user ID. */
export function parseGithubIdInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,14}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/** Check whether at least one SSO provider is currently enabled in a ConnectInfoResponse. */
export function hasEnabledSso(info: ConnectInfoResponse | null): boolean {
  if (!info) return false;
  return Boolean(info.sso.google || info.sso.cloudflare || info.sso.github);
}

/** Format enabled provider display names from ConnectInfoResponse. */
export function enabledProviderNames(info: ConnectInfoResponse): string[] {
  const out: string[] = [];
  if (info.sso.google) out.push("Google");
  if (info.sso.cloudflare) out.push("Cloudflare Access");
  if (info.sso.github) out.push("GitHub");
  return out;
}

function openOriginSheet(ctx: Ctx, current: string | null, onSaved: () => void): void {
  const problem = h("div");
  const input = h("input", {
    class: "input mono",
    type: "url",
    value: current ?? location.origin,
    placeholder: "https://node.example.test",
    autocomplete: "off",
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
  });
  const save = button("Save origin", { variant: "primary", type: "submit" });
  const clear = current
    ? button("Clear", {
        variant: "danger",
        onClick: () =>
          void busy(clear!, async () => {
            replace(problem);
            try {
              await ctx.api.post("/api/connect/origin", { origin: null });
              toast("Public origin cleared", { tone: "info" });
              sheet.close();
              onSaved();
            } catch (error) {
              replace(problem, callout("danger", errorMessage(error)));
            }
          }),
      })
    : null;
  const form = h(
    "form",
    {
      class: "stack",
      onsubmit: (event: Event) => {
        event.preventDefault();
        replace(problem);
        const value = input.value.trim();
        if (!value) {
          replace(problem, callout("warn", "Enter an https:// origin, or click Clear."));
          return;
        }
        void busy(save, async () => {
          try {
            await ctx.api.post("/api/connect/origin", { origin: value });
            toast("Public origin saved", { tone: "ok" });
            sheet.close();
            onSaved();
          } catch (error) {
            replace(problem, callout("danger", errorMessage(error)));
          }
        });
      },
    },
    field("Canonical HTTPS origin", input, {
      hint: "Used for OAuth callback URLs and Quick Connect QR links. Never read from HTTP Host headers.",
    }),
    problem,
    formActions(clear, button("Cancel", { onClick: () => sheet.close() }), save),
  );
  const sheet = openSheet({
    title: "Public origin",
    description: "The HTTPS address phones, browsers and CLI use to reach this node.",
    body: form,
  });
}

function scopeCheckboxes(ctx: Ctx, initial: readonly AnyScope[]): { el: HTMLElement; selected(): AnyScope[] } {
  const allowed = SCOPE_INFO.filter((s) => s.scope !== "gateway:mint" && ctx.can(s.scope));
  const chosen = new Set<AnyScope>(
    initial.length
      ? initial.filter((s) => s !== "gateway:mint" && ctx.can(s))
      : SSO_CLIENT_SCOPES.filter((s) => ctx.can(s)),
  );
  const el = h(
    "div",
    { class: "scope-list" },
    ...allowed.map((s) => {
      const box = h("input", { type: "checkbox", checked: chosen.has(s.scope) });
      box.addEventListener("change", () => (box.checked ? chosen.add(s.scope) : chosen.delete(s.scope)));
      return h(
        "label",
        { class: "scope" },
        box,
        h("span", {}, h("div", { class: "scope-name" }, s.scope), h("div", { class: "tiny subtle" }, s.label)),
      );
    }),
  );
  return { el, selected: () => [...chosen] };
}

function openProviderSheet(
  ctx: Ctx,
  provider: SsoProvider,
  config: SsoConfigResponse,
  onSaved: () => void,
): void {
  const meta = PROVIDER_META[provider];
  const view = config.providers[provider];
  const problem = h("div");
  let enabled = view.configured ? view.enabled : true;

  const scopesPicker = scopeCheckboxes(ctx, view.configured ? view.scopes : []);
  const saveBtn = button("Save", { variant: "primary", type: "submit" });

  let sheet!: ReturnType<typeof openSheet>;

  async function removeProvider(): Promise<void> {
    const ok = await confirmAction({
      title: `Remove ${meta.title} SSO?`,
      body: h(
        "p",
        {},
        "New devices will no longer be able to enroll with this provider, and its sealed secret will be removed from the vault. Existing devices stay connected.",
      ),
      confirmLabel: "Remove provider",
    });
    if (!ok) return;
    try {
      await ctx.api.post("/api/connect/sso/remove", { provider });
      toast(`${meta.title} SSO removed`, { tone: "info" });
      sheet.close();
      onSaved();
    } catch (error) {
      replace(problem, callout("danger", errorMessage(error)));
    }
  }

  const removeBtn = view.configured
    ? button("Remove", { variant: "danger", onClick: () => void removeProvider() })
    : null;

  const parts: HTMLElement[] = [];

  if (!config.publicOrigin) {
    parts.push(
      callout(
        "warn",
        "Set this node's public origin first so callback URLs and Quick Connect QR links know where to return.",
        { title: "Public origin not set" },
      ),
    );
  }

  if (view.issue) {
    parts.push(callout("warn", view.issue, { title: "Configuration needs attention" }));
  }

  // ---- Setup copy fields ----------------------------------------------------
  if (provider === "google" || provider === "github") {
    if (view.callbackUrl) {
      parts.push(
        h(
          "div",
          { class: "stack tight" },
          h("div", { class: "label" }, "Authorized callback URL"),
          copyField(view.callbackUrl, "Copy callback URL"),
        ),
      );
    }
  } else {
    const cf = view as SsoCloudflareConfigView;
    const accessUrl = config.publicOrigin ? `${config.publicOrigin}${cf.accessPath}` : cf.accessPath;
    parts.push(
      h(
        "div",
        { class: "stack tight" },
        h("div", { class: "label" }, "Cloudflare Access Allow path"),
        copyField(accessUrl, "Copy Access Allow path"),
        h("div", { class: "label" }, "Bypass paths (Topology 1 — Path-Split)"),
        copyField(cf.bypassPaths.join(", "), "Copy Bypass paths"),
        callout(
          "warn",
          "Give each node its own Access application (this node's hostname, the path above) with Session Duration \"No duration, expires immediately\": a token is taken only within five minutes of being issued, and once, and Access otherwise keeps one for its whole session. Never a wildcard application: its token is good on every host it covers, so a sign-in anywhere under it would count here.",
          { title: "One Access application per node" },
        ),
        callout(
          "info",
          "Point cloudflared at this node's proxied listener (proxyPort), never its loopback port. Only people who sign in may enroll; Service Tokens never do.",
        ),
      ),
    );
  }

  parts.push(
    switchControl(`Enable ${meta.title} sign-in`, enabled, (checked) => {
      enabled = checked;
    }),
  );

  // ---- Provider-specific fields & submit payload builder --------------------
  let buildPayload: () => Record<string, unknown> | string;

  if (provider === "google") {
    const g = view as SsoGoogleConfigView;
    const clientId = h("input", {
      class: "input mono",
      type: "text",
      value: g.clientId ?? "",
      placeholder: "1234567890-abc….apps.googleusercontent.com",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
    });
    const secret = secretInput({
      placeholder: g.hasSecret ? "•••• kept in vault (leave blank to keep)" : "Paste OAuth client secret",
      label: "Client secret",
    });
    const entries: { email: string; sub: string }[] = g.allowed.length
      ? g.allowed.map((e: GoogleAllowView) => ({ email: e.email, sub: e.sub ?? "" }))
      : [{ email: "", sub: "" }];
    const rowsBox = h("div", { class: "stack tight" });

    const drawEntries = (): void => {
      replace(
        rowsBox,
        ...entries.map((entry, idx) => {
          const emailIn = h("input", {
            class: "input",
            type: "email",
            value: entry.email,
            placeholder: "you@example.test",
            autocomplete: "off",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
            "aria-label": "Allowed email",
          });
          emailIn.addEventListener("input", () => (entry.email = emailIn.value));
          const subIn = h("input", {
            class: "input mono",
            type: "text",
            value: entry.sub,
            placeholder: "Optional Google account ID (sub)",
            autocomplete: "off",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
            "aria-label": "Optional Google account ID",
          });
          subIn.addEventListener("input", () => (entry.sub = subIn.value));
          const rm = button("Remove email", {
            size: "sm",
            variant: "ghost",
            iconOnly: true,
            icon: "x",
            disabled: entries.length <= 1,
            onClick: () => {
              entries.splice(idx, 1);
              drawEntries();
            },
          });
          return h("div", { class: "sso-allow-grid" }, emailIn, subIn, rm);
        }),
      );
    };
    drawEntries();

    // Decision 3: surface observed `sub` values from node-local DB with one-click Pin account ID.
    const unpinnedObserved = g.allowed.filter((e) => e.observedSub && e.sub !== e.observedSub);
    const observedBox = unpinnedObserved.length
      ? h(
          "div",
          { class: "stack tight" },
          h("div", { class: "label" }, "Google account IDs pinned on this node"),
          h("p", { class: "tiny subtle" }, "The first account seen for each email here. Another account signing in with that email is refused. Pin it to hold it on every node."),
          ...unpinnedObserved.map((item) => {
            const pinBtn = button("Pin account ID", { size: "sm" });
            pinBtn.addEventListener("click", () => {
              const target = entries.find((e) => e.email.trim().toLowerCase() === item.email);
              if (target) {
                target.sub = item.observedSub!;
                drawEntries();
              }
              // One-click pin persists immediately when the provider is already configured with a sealed secret.
              if (g.configured && g.hasSecret && g.clientId && !secret.input.value.trim()) {
                void busy(pinBtn, async () => {
                  replace(problem);
                  try {
                    const nextAllowed = g.allowed.map((e) =>
                      e.email === item.email
                        ? { email: e.email, sub: item.observedSub! }
                        : e.sub
                          ? { email: e.email, sub: e.sub }
                          : { email: e.email },
                    );
                    await ctx.api.post("/api/connect/sso", {
                      provider: "google",
                      enabled: g.enabled,
                      clientId: g.clientId,
                      allowed: nextAllowed,
                      scopes: g.scopes,
                    });
                    toast(`Pinned account ID for ${item.email}`, { tone: "ok" });
                    sheet.close();
                    onSaved();
                  } catch (error) {
                    replace(problem, callout("danger", errorMessage(error)));
                  }
                });
              } else {
                toast("Account ID filled — click Save to apply", { tone: "info" });
              }
            });
            return h(
              "div",
              { class: "sso-observed-row" },
              h(
                "span",
                {},
                h("strong", {}, item.email),
                " · ",
                h("span", { class: "mono subtle" }, item.observedSub!),
              ),
              pinBtn,
            );
          }),
        )
      : null;

    parts.push(
      field("OAuth Client ID", clientId),
      field("Client secret", secret.wrap, {
        hint: "Sealed in the vault and never echoed back. Leave blank when updating other settings.",
      }),
      h(
        "div",
        { class: "stack tight" },
        h(
          "div",
          { class: "row between" },
          h("div", { class: "label" }, "Allowed Google accounts"),
          button("Add email", {
            size: "sm",
            icon: "plus",
            onClick: () => {
              if (entries.length >= 16) return;
              entries.push({ email: "", sub: "" });
              drawEntries();
            },
          }),
        ),
        rowsBox,
        h("div", { class: "hint" }, "Google requires a verified email. Pinning the immutable account ID (sub) protects against Workspace email reassignment."),
      ),
      ...(observedBox ? [observedBox] : []),
    );

    buildPayload = () => {
      const id = clientId.value.trim();
      const sec = secret.input.value.trim();
      if (!id) return "Enter the Google OAuth Client ID.";
      if (!g.hasSecret && !sec) return "Paste the Google OAuth client secret.";
      const allowed = entries
        .map((e) => ({ email: e.email.trim().toLowerCase(), sub: e.sub.trim() || undefined }))
        .filter((e) => e.email.length > 0);
      if (!allowed.length) return "Add at least one allowed Google email address.";
      const scopes = scopesPicker.selected();
      if (!scopes.length) return "Choose at least one client scope.";
      return {
        provider: "google",
        enabled,
        clientId: id,
        ...(sec ? { clientSecret: sec } : {}),
        allowed: allowed.map((e) => (e.sub ? { email: e.email, sub: e.sub } : { email: e.email })),
        scopes,
      };
    };
  } else if (provider === "cloudflare") {
    const cf = view as SsoCloudflareConfigView;
    const teamInput = h("input", {
      class: "input mono",
      type: "text",
      value: cf.teamDomain ?? "",
      placeholder: "myteam (or myteam.cloudflareaccess.com)",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
    });
    const audList = cf.aud.length ? [...cf.aud] : [""];
    const audBox = h("div", { class: "stack tight" });
    const drawAud = (): void => {
      replace(
        audBox,
        ...audList.map((val, idx) => {
          const inp = h("input", {
            class: "input mono",
            type: "text",
            value: val,
            placeholder: "64-hex Application Audience (AUD) tag",
            autocomplete: "off",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
            "aria-label": "Application Audience tag",
          });
          inp.addEventListener("input", () => (audList[idx] = inp.value));
          const rm = button("Remove AUD tag", {
            size: "sm",
            variant: "ghost",
            iconOnly: true,
            icon: "x",
            disabled: audList.length <= 1,
            onClick: () => {
              audList.splice(idx, 1);
              drawAud();
            },
          });
          return h("div", { class: "sso-allow-row" }, inp, rm);
        }),
      );
    };
    drawAud();

    const emailList = cf.allowedEmails.length ? [...cf.allowedEmails] : [""];
    const emailBox = h("div", { class: "stack tight" });
    const drawEmails = (): void => {
      replace(
        emailBox,
        ...emailList.map((val, idx) => {
          const inp = h("input", {
            class: "input",
            type: "email",
            value: val,
            placeholder: "you@example.test",
            autocomplete: "off",
            autocapitalize: "off",
            autocorrect: "off",
            spellcheck: "false",
            "aria-label": "Allowed email",
          });
          inp.addEventListener("input", () => (emailList[idx] = inp.value));
          const rm = button("Remove email", {
            size: "sm",
            variant: "ghost",
            iconOnly: true,
            icon: "x",
            disabled: emailList.length <= 1,
            onClick: () => {
              emailList.splice(idx, 1);
              drawEmails();
            },
          });
          return h("div", { class: "sso-allow-row" }, inp, rm);
        }),
      );
    };
    drawEmails();

    // This node's own Access application: Cloudflare sign-in is taken on a node only where you turn it on there.
    let onThisNode = cf.thisNode !== null || !cf.configured;
    const thisNodeInput = h("input", {
      class: "input mono",
      type: "text",
      value: cf.thisNode ?? cf.aud[0] ?? "",
      placeholder: "This node's own AUD tag (one of those above)",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
      "aria-label": "This node's Access application AUD tag",
    });
    const thisNodeBox = h("div", { class: "stack tight", hidden: !onThisNode }, thisNodeInput);

    parts.push(
      field("Cloudflare Zero Trust team domain", teamInput, {
        hint: "Only the team slug (e.g. myteam). Certificates are fetched from https://<team>.cloudflareaccess.com/cdn-cgi/access/certs.",
      }),
      h(
        "div",
        { class: "stack tight" },
        h(
          "div",
          { class: "row between" },
          h("div", { class: "label" }, "Application Audience (AUD) tags"),
          button("Add AUD", {
            size: "sm",
            icon: "plus",
            onClick: () => {
              if (audList.length >= 8) return;
              audList.push("");
              drawAud();
            },
          }),
        ),
        audBox,
      ),
      h(
        "div",
        { class: "stack tight" },
        h(
          "div",
          { class: "row between" },
          h("div", { class: "label" }, "Allowed emails"),
          button("Add email", {
            size: "sm",
            icon: "plus",
            onClick: () => {
              if (emailList.length >= 16) return;
              emailList.push("");
              drawEmails();
            },
          }),
        ),
        emailBox,
      ),
      h(
        "div",
        { class: "stack tight" },
        switchControl("Take Cloudflare sign-in on this node", onThisNode, (checked) => {
          onThisNode = checked;
          thisNodeBox.hidden = !checked;
        }),
        thisNodeBox,
        h("p", { class: "tiny subtle" }, "Each node takes Cloudflare sign-in only once you turn it on there, for its own application. The policy reaching another node turns nothing on."),
      ),
    );

    buildPayload = () => {
      const teamDomain = normalizeTeamDomain(teamInput.value);
      if (!teamDomain) return "Enter your Cloudflare Zero Trust team slug.";
      const aud = [...new Set(audList.map((a) => a.trim()).filter(Boolean))];
      if (!aud.length) return "Add at least one Application Audience (AUD) tag.";
      const allowedEmails = [...new Set(emailList.map((e) => e.trim().toLowerCase()).filter(Boolean))];
      if (!allowedEmails.length) return "Add at least one allowed email address.";
      const scopes = scopesPicker.selected();
      if (!scopes.length) return "Choose at least one client scope.";
      const thisNode = onThisNode ? thisNodeInput.value.trim() || (aud.length === 1 ? aud[0]! : "") : null;
      if (thisNode !== null && !aud.includes(thisNode)) return "This node's AUD tag must be one of the AUD tags above.";
      return {
        provider: "cloudflare",
        enabled,
        teamDomain,
        aud,
        allowedEmails,
        scopes,
        thisNode,
      };
    };
  } else {
    const gh = view as SsoGithubConfigView;
    const clientId = h("input", {
      class: "input mono",
      type: "text",
      value: gh.clientId ?? "",
      placeholder: "Iv23li…",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
    });
    const secret = secretInput({
      placeholder: gh.hasSecret ? "•••• kept in vault (leave blank to keep)" : "Paste GitHub App client secret",
      label: "Client secret",
    });
    const allowed: { id: number; label: string | null }[] = gh.allowed.map((e: GithubAllowView) => ({
      id: e.id,
      label: e.label,
    }));
    const listBox = h("div", { class: "stack tight" });
    const lookupStatus = h("div", { class: "hint", "aria-live": "polite" });

    const drawAllowed = (): void => {
      if (!allowed.length) {
        replace(listBox, h("div", { class: "tiny subtle" }, "No GitHub users added yet. Look up a username or enter a numeric user ID below."));
        return;
      }
      replace(
        listBox,
        ...allowed.map((entry, idx) =>
          h(
            "div",
            { class: "sso-observed-row" },
            h(
              "span",
              {},
              h("span", { class: "mono strong" }, `#${entry.id}`),
              entry.label ? h("span", { class: "subtle" }, ` · @${entry.label}`) : null,
            ),
            button("Remove user", {
              size: "sm",
              variant: "ghost",
              iconOnly: true,
              icon: "x",
              onClick: () => {
                allowed.splice(idx, 1);
                drawAllowed();
              },
            }),
          ),
        ),
      );
    };
    drawAllowed();

    const userInput = h("input", {
      class: "input mono",
      type: "text",
      placeholder: "GitHub username or numeric ID",
      autocomplete: "off",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
      "aria-label": "GitHub username or numeric ID",
    });
    const lookupBtn = button("Look up ID", { size: "sm" });
    lookupBtn.addEventListener("click", () => {
      lookupStatus.textContent = "";
      const raw = userInput.value.trim().replace(/^@/, "");
      if (!raw) return;
      const numeric = parseGithubIdInput(raw);
      if (numeric !== null) {
        if (!allowed.some((e) => e.id === numeric) && allowed.length < 16) {
          allowed.push({ id: numeric, label: null });
          drawAllowed();
        }
        userInput.value = "";
        lookupStatus.textContent = `Added numeric user ID #${numeric}.`;
        return;
      }
      void busy(lookupBtn, async () => {
        try {
          const found = await ctx.api.post<{ id: number; login: string }>("/api/connect/sso/github-user", {
            username: raw,
          });
          if (!allowed.some((e) => e.id === found.id) && allowed.length < 16) {
            allowed.push({ id: found.id, label: found.login });
            drawAllowed();
          }
          userInput.value = "";
          lookupStatus.textContent = `Pinned @${found.login} as immutable ID #${found.id}.`;
        } catch (error) {
          lookupStatus.textContent = errorMessage(error);
        }
      });
    });

    parts.push(
      field("GitHub App Client ID", clientId, {
        hint: "A GitHub App with zero repository permissions is recommended (supports up to 10 callback URLs). Classic OAuth Apps also work.",
      }),
      field("Client secret", secret.wrap, {
        hint: "Sealed in the vault and never echoed back. Leave blank when updating other settings.",
      }),
      h(
        "div",
        { class: "stack tight" },
        h("div", { class: "label" }, "Allowed GitHub users (pinned by numeric ID)"),
        listBox,
        h("div", { class: "sso-allow-row" }, userInput, lookupBtn),
        lookupStatus,
        h("div", { class: "hint" }, "Authorization checks only immutable numeric user IDs (never mutable usernames) and requires type: User."),
      ),
    );

    buildPayload = () => {
      const id = clientId.value.trim();
      const sec = secret.input.value.trim();
      if (!id) return "Enter the GitHub Client ID.";
      if (!gh.hasSecret && !sec) return "Paste the GitHub client secret.";
      if (!allowed.length) return "Add at least one allowed GitHub user ID.";
      const scopes = scopesPicker.selected();
      if (!scopes.length) return "Choose at least one client scope.";
      return {
        provider: "github",
        enabled,
        clientId: id,
        ...(sec ? { clientSecret: sec } : {}),
        allowed: allowed.map((e) => (e.label ? { id: e.id, label: e.label } : { id: e.id })),
        scopes,
      };
    };
  }

  // ---- Scopes selector ------------------------------------------------------
  parts.push(
    h(
      "div",
      { class: "stack tight" },
      h("div", { class: "label" }, "Scopes granted to devices enrolled via this provider"),
      scopesPicker.el,
      h("div", { class: "hint" }, "Defaults to standard client scopes. Model-gateway token minting (gateway:mint) and full-node enrollment are never granted via SSO."),
    ),
  );

  const form = h(
    "form",
    {
      class: "stack",
      onsubmit: (event: Event) => {
        event.preventDefault();
        replace(problem);
        const payload = buildPayload();
        if (typeof payload === "string") {
          replace(problem, callout("warn", payload));
          return;
        }
        void busy(saveBtn, async () => {
          try {
            await ctx.api.post("/api/connect/sso", payload);
            toast(`${meta.title} SSO saved`, { tone: "ok" });
            sheet.close();
            onSaved();
          } catch (error) {
            replace(problem, callout("danger", errorMessage(error)));
          }
        });
      },
    },
    ...parts,
    problem,
    formActions(removeBtn, button("Cancel", { onClick: () => sheet.close() }), saveBtn),
  );

  sheet = openSheet({
    title: `${meta.title} SSO`,
    description: meta.tagline,
    size: "wide",
    body: form,
  });
}

/**
 * Easy Connect (SSO) section for `fleet:admin` devices.
 * Mounted inside Settings → Permissions and Fleet (`pageBody` waits for its 3-row skeleton so CLS stays 0).
 */
export function easyConnectSection(ctx: Ctx, scope: Scope): HTMLElement | null {
  if (!ctx.can("fleet:admin")) return null;
  // Four rows (public origin + 3 providers): matching skeleton height keeps layout shift at 0.
  const box = h("div", { class: "group-rows" }, list([skeletonRows(4, { avatar: true })]));

  async function load(): Promise<void> {
    try {
      const config = await ctx.api.get<SsoConfigResponse>("/api/connect/sso", scope.signal);
      if (scope.disposed) return;
      const providers: SsoProvider[] = ["google", "cloudflare", "github"];
      const originTrail =
        config.originSource === "env"
          ? badge("from env", "neutral")
          : button(config.publicOrigin ? "Change" : "Set origin", {
              size: "sm",
              variant: "ghost",
              onClick: () => openOriginSheet(ctx, config.publicOrigin, () => void load()),
            });
      replace(
        box,
        list([
          listRow({
            lead: "link",
            title: "Public origin",
            sub: config.publicOrigin ? h("span", { class: "mono" }, config.publicOrigin) : "Not set yet — needed for OAuth callbacks and Quick Connect QR",
            trail: originTrail,
          }),
          ...providers.map((provider) => {
            const view = config.providers[provider];
            const meta = PROVIDER_META[provider];
            const pill = !view.configured
              ? badge("Off", "neutral")
              : !view.enabled
                ? badge("Paused", "neutral")
                : !view.healthy
                  ? badge("Attention", "warn")
                  : badge("Enabled", "ok");
            return listRow({
              lead: meta.icon,
              title: meta.title,
              sub: ssoRowSummary(view),
              trail: pill,
              chevron: true,
              onClick: () => openProviderSheet(ctx, provider, config, () => void load()),
            });
          }),
        ]),
      );
    } catch (error) {
      if (scope.disposed || scope.signal.aborted) return;
      replace(box, callout("danger", errorMessage(error), { title: "Couldn't load Easy Connect settings" }));
    }
  }

  void load();
  return section(
    "Easy Connect (SSO)",
    {
      note: "Allow your phones, browsers and CLI to sign in with Google, Cloudflare Access or GitHub. Full nodes still require a one-time terminal invite.",
    },
    box,
  );
}
