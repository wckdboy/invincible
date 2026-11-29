import type { AccountFacts, AccountSignInView, AccountsView } from "@invincible/core";
import { type Ctx, errorMessage } from "../context.ts";
import { badge, button, callout, copyText, field, list, listRow, secretInput, section, segmented, skeletonRows } from "../ui/controls.ts";
import { confirmAction, openSheet } from "../ui/dialog.ts";
import { h, replace, type Scope } from "../ui/dom.ts";
import { toast } from "../ui/toast.ts";

/*
 * Your accounts on the forges, and then your connectors (the projects page of 28 November 2026, approved: "Accounts and
 * connectors", GitHub and Forgejo first). An account is added with a token you made on its forge, typed into a hidden
 * field and sent to the node once: it checks it there, seals it in the vault and sends it to that forge alone, and no
 * page ever shows it again. GitHub's own sign-in runs on a GitHub App of yours; until you give its client id it says
 * what it needs, and that a token works meanwhile.
 */

export const FORGE_NAMES: Readonly<Record<string, string>> = { github: "GitHub", forgejo: "Forgejo" };

/** How an account was added, in a few words: GitHub's own sign-in, or a token (what it may do, where its forge says). */
export function accountLine(account: Pick<AccountFacts, "via" | "scopes">): string {
  if (account.via === "app") return "GitHub's own sign-in, renewed on its own";
  return account.scopes.length ? `A token: ${account.scopes.slice(0, 4).join(", ")}${account.scopes.length > 4 ? "…" : ""}` : "A token";
}

/** What a group draws before its answer comes: as many placeholder rows as it most often shows, at its foot. */
const PLACES = 2;

export function accountsGroup(panel: HTMLElement, ctx: Ctx, scope: Scope): void {
  const mayAdd = ctx.can("vault:write");
  // (What it reads comes last, all of it at once: an answer that comes late adds below what is there, and moves nothing.)
  const rows = h("div", { class: "group-rows" }, skeletonRows(PLACES, { avatar: true }));
  replace(
    panel,
    section(
      "Accounts and connectors",
      {
        note: "Your GitHub and Forgejo accounts first: your agents read and ship the repositories they hold through the node, which keeps each token sealed and sends it to its forge alone. Then the services your agent uses.",
        actions: mayAdd ? button("Add an account", { size: "sm", icon: "plus", onClick: () => void addAccount(ctx).then((added) => added && void read()) }) : undefined,
      },
      rows,
    ),
  );
  const connectors = () => list([listRow({ lead: "plug", title: "Connectors", sub: "The services your agent uses: GitHub's API, mail, Home Assistant, MCP servers", href: "#/connectors", chevron: true })]);
  const read = async (): Promise<void> => {
    try {
      const view = await ctx.api.get<AccountsView>("/api/accounts", scope.signal);
      replace(
        rows,
        list(
          [
            ...view.accounts.map((account) =>
              listRow({
                lead: account.kind === "github" ? "globe" : "server",
                title: h("span", {}, h("strong", {}, account.login), h("span", { class: "subtle" }, ` on ${account.host}`)),
                sub: accountLine(account),
                meta: [badge(FORGE_NAMES[account.kind] ?? account.kind, "neutral")],
                trail: mayAdd ? button("Take away", { size: "sm", variant: "ghost", onClick: () => void remove(account) }) : undefined,
              }),
            ),
            ...view.unknown.map((account) => listRow({ lead: "info", title: `${account.login} on ${account.url}`, sub: `A ${account.kind} account, a later release's: kept, used for nothing here` })),
          ],
          { empty: { icon: "plug", title: "No accounts yet", body: "Add your GitHub account, or a Forgejo's such as sovware.io, to work in its repositories.", compact: true } },
        ),
        view.githubApp ? null : h("p", { class: "tiny subtle group-note" }, "GitHub's own sign-in is off until its App is given: a token works meanwhile."),
        connectors(),
      );
    } catch (error) {
      if (!scope.signal.aborted) replace(rows, callout("danger", errorMessage(error), { title: "Couldn't read your accounts" }), connectors());
    }
  };
  const remove = async (account: AccountFacts): Promise<void> => {
    const ok = await confirmAction({ title: `Take away ${account.login} on ${account.host}?`, body: [h("p", {}, "Its token is taken out of the vault, and nothing here reads its repositories through it again.")], confirmLabel: "Take it away" });
    if (!ok) return;
    try {
      await ctx.api.post("/api/accounts/remove", { id: account.id });
      toast("Account taken away", { tone: "info" });
      void read();
    } catch (error) {
      toast(errorMessage(error), { tone: "error" });
    }
  };
  void read();
}

type Forge = "github" | "forgejo";

/** The sheet that adds one: GitHub's own sign-in, or a token; a Forgejo's address and token. Resolves true once added. */
export function addAccount(ctx: Ctx): Promise<boolean> {
  return new Promise((resolve) => {
    let forge: Forge = "github";
    let added = false;
    const problem = h("div");
    const token = secretInput({ placeholder: "Paste it here", label: "Its token" });
    const address = h("input", { class: "input mono", type: "url", maxlength: 200, autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", placeholder: "https://sovware.io" });
    const addressField = field("Its address", address, { hint: "Where you open it: a Forgejo's, or a Gitea's." });
    const tokenHint = h("div", { class: "hint" });
    const githubSignIn = h("div", { class: "stack tight" });
    const hints: Record<Forge, string> = {
      github: "A fine-grained token with Contents and Pull requests to read and write, or a classic one with repo. Made on GitHub: Settings, Developer settings, Personal access tokens.",
      forgejo: "A token with read:user and write:repository (read:repository to read alone). Made on it: Settings, Applications.",
    };
    const shown = (): void => {
      addressField.hidden = forge !== "forgejo";
      githubSignIn.hidden = forge !== "github";
      replace(tokenHint, hints[forge]);
      replace(problem);
    };
    const kinds = segmented<Forge>(
      [
        { value: "github", label: "GitHub" },
        { value: "forgejo", label: "Forgejo" },
      ],
      forge,
      (value) => ((forge = value), shown()),
      { label: "Its forge" },
    );
    // GitHub's own sign-in: what it needs first, or its code to enter on GitHub's page, waited for.
    const signInWith = button("Sign in with GitHub", {
      icon: "external",
      onClick: () => void startSignIn(),
    });
    replace(githubSignIn, signInWith);
    let waiting = false;
    const startSignIn = async (): Promise<void> => {
      replace(problem);
      try {
        let view = await ctx.api.post<AccountSignInView>("/api/accounts/sign-in", { kind: "github" });
        if (view.state === "needs-app") {
          // (What it needs, in this app's words, and where its client id goes: a token works meanwhile.)
          const clientId = h("input", { class: "input mono", type: "text", maxlength: 64, autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "off", placeholder: "Iv23li…", "aria-label": "Its client id" });
          const turnOn = async (): Promise<void> => {
            replace(problem);
            try {
              await ctx.api.post("/api/accounts/app", { kind: "github", clientId: clientId.value.trim() });
              await startSignIn();
            } catch (error) {
              replace(problem, callout("danger", errorMessage(error), { title: "Not turned on" }));
            }
          };
          replace(
            githubSignIn,
            callout(
              "quiet",
              h(
                "div",
                { class: "stack tight" },
                h("p", {}, "It runs on a GitHub App of yours. Register one on GitHub (Settings, Developer settings, GitHub Apps), turn on its device flow, and give it Contents and Pull requests to read and write. Then give its client id here; it isn't a secret."),
                h("div", { class: "row" }, clientId, button("Turn it on", { size: "sm", onClick: () => void turnOn() })),
              ),
              { title: "GitHub's sign-in needs your GitHub App first", icon: "info" },
            ),
            h("p", { class: "tiny subtle" }, "Meanwhile, a token works: paste one below."),
          );
          return;
        }
        waiting = true;
        const code = h("div", { class: "sign-in-code mono", "aria-live": "polite" }, view.code ?? "");
        replace(
          githubSignIn,
          h("p", {}, "Enter this code on GitHub's page, then come back:"),
          h("div", { class: "row" }, code, button("Copy the code", { size: "sm", variant: "ghost", iconOnly: true, icon: "copy", onClick: () => void copyText(view.code ?? "", "Code copied") })),
          view.page ? h("a", { class: "btn", href: view.page, target: "_blank", rel: "noopener noreferrer" }, "Open GitHub's page") : null,
        );
        while (waiting && view.state === "waiting" && view.id) {
          await new Promise((done) => setTimeout(done, 3000));
          if (!waiting) return;
          view = await ctx.api.post<AccountSignInView>("/api/accounts/sign-in/state", { id: view.id });
        }
        if (view.state === "added" && view.account) {
          added = true;
          toast(`Signed in: ${view.account.login} on ${view.account.host}`, { tone: "info" });
          sheet.close();
          return;
        }
        replace(githubSignIn, signInWith);
        replace(problem, callout("warn", view.why ?? "Not signed in.", { title: "Not signed in" }));
      } catch (error) {
        replace(problem, callout("danger", errorMessage(error), { title: "GitHub's sign-in didn't start" }));
      }
    };
    const add = async (): Promise<void> => {
      replace(problem);
      const typed = token.input.value.trim();
      if (!typed) return replace(problem, callout("warn", "Paste the token you made on it."));
      if (forge === "forgejo" && !/^https:\/\//.test(address.value.trim())) return replace(problem, callout("warn", "Its address is an https:// one."));
      try {
        const { account } = await ctx.api.post<{ account: AccountFacts }>("/api/accounts", { kind: forge, ...(forge === "forgejo" ? { url: address.value.trim() } : {}), token: typed });
        // (Read once and cleared: a token is never kept on this page.)
        token.input.value = "";
        added = true;
        toast(`Added ${account.login} on ${account.host}`, { tone: "info" });
        sheet.close();
      } catch (error) {
        token.input.value = "";
        replace(problem, callout("danger", errorMessage(error), { title: "Not added" }));
      }
    };
    const sheet = openSheet({
      title: "Add an account",
      description: "Its token goes to your node once, which checks it on its forge and seals it in the vault. No page shows it again.",
      size: "wide",
      body: h(
        "form",
        { class: "stack", onsubmit: (e: Event) => { e.preventDefault(); void add(); } },
        field("Its forge", kinds.el),
        githubSignIn,
        addressField,
        h("div", { class: "field" }, h("label", { for: token.input.id || "" }, "Or its token"), token.wrap, tokenHint),
        problem,
      ),
      footer: [button("Cancel", { onClick: () => sheet.close() }), button("Add it", { variant: "primary", onClick: () => void add() })],
      onClose: () => {
        waiting = false;
        token.input.value = "";
        resolve(added);
      },
    });
    shown();
  });
}
