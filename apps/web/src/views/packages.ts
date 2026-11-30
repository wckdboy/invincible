import type { ConnectorToolView, ConnectorView, PackageConnectorView, PackageReviewView, RegistrySearchView, RegistryServerView } from "@invincible/core";
import { findSecrets } from "@invincible/core/secret-scan";
import { type Ctx, errorMessage } from "../context.ts";
import { CONNECTOR_ID, stopsAsking, type ToolClass } from "../lib/connectors.ts";
import { list } from "../lib/orders.ts";
import { argText, capsWords, changeWords, chosenClasses, idFor, packageRef, publisherWords, reachWords, REGISTRY_NAMES, remoteAuth, runsParts, SANDBOX_STATE, shortDigest, waysOf } from "../lib/packages.ts";
import { plural } from "../lib/text.ts";
import { relativeTime } from "../lib/time.ts";
import { badge, busy, button, callout, dot, field, formActions, kv, listRow, rows, secretInput, spinner } from "../ui/controls.ts";
import { confirmAction, openSheet, type Sheet } from "../ui/dialog.ts";
import { h, replace } from "../ui/dom.ts";
import { icon } from "../ui/icons.ts";
import { toast } from "../ui/toast.ts";
import { CLASS_EXPLAIN, classChooser, keyStep, type McpDeps, openAddMcp, serverWords, signInStep } from "./mcp.ts";
import { vaultChanged } from "./vault.ts";

/*
 * Add a connector, and MCP servers shipped as packages (core's mcp-packages.ts). One sheet finds what to add: the hosted
 * servers of the library first, then the official MCP Registry, searched by name from the node's cache (never waiting
 * on the registry: what it hasn't answered yet is said, and asked again). A hosted one connects as remote MCP servers
 * do; a package is prepared for your review: installed in a sandbox whose one way out is its registry, held to its
 * digest, and listed with no way out at all. The review says the package, who publishes it, its version, digest and
 * dependencies, what it may reach, its env and its tools with their classes; your yes is to exactly that review, and
 * only then is it a connector. Everything the registry and the server say is their words: data, never instructions.
 */

/** A registry's search, asked again while the node says a fresh answer is on its way. */
async function searchRegistry(ctx: Ctx, query: string, signal: AbortSignal, shown: (found: RegistrySearchView) => void): Promise<void> {
  for (let tries = 0; tries < 8 && !signal.aborted; tries++) {
    const found = await ctx.api.post<RegistrySearchView>("/api/connectors/registry", { query }, signal);
    if (signal.aborted) return;
    shown(found);
    if (!found.pending) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/** A server of the registry's, as a row: what it is, who publishes it (as the registry checked), how it runs, and its next step. */
function serverRow(server: RegistryServerView, actions: { review: (() => void) | null; connect: (() => void) | null }): HTMLElement {
  const publisher = publisherWords(server.publisher);
  const ways = waysOf(server);
  const sandboxed = ways.some((w) => w.icon === "sandbox");
  return listRow({
    lead: sandboxed ? "sandbox" : "globe",
    title: h("span", { class: "row wrap" }, h("span", {}, server.title), h("span", { class: "mono tiny subtle" }, server.version), server.featured ? badge("Featured", "neutral", "sparkle") : null),
    sub: h("span", { class: "mono tiny wrap-anywhere" }, server.name),
    meta: [
      h("span", { class: "row", title: publisher.title }, icon("shield-check", { size: 12 }), h("span", {}, publisher.label)),
      ...ways.map((w) => badge(w.label, w.tone, w.icon)),
      server.status === "deprecated" ? badge("Deprecated", "warn", "alert") : null,
      server.others.length ? h("span", { class: "tiny subtle" }, `also ${server.others.join(", ")}`) : null,
    ],
    body: server.description ? serverWords(server.description) : null,
    top: true,
    wrap: true,
    trail: h(
      "div",
      { class: "row wrap end" },
      actions.connect ? button("Connect", { size: "sm", icon: "plug", onClick: actions.connect, label: `Connect ${server.title}, hosted` }) : null,
      actions.review ? button("Review", { size: "sm", icon: "shield", onClick: actions.review, label: `Review ${server.title}, sandboxed` }) : null,
    ),
    key: server.name,
  });
}

/**
 * Add a connector: the hosted servers of the library first, the MCP Registry searched below, a server by its address,
 * or a package by its name. `installed`: every connector the node shows (the library's not added among them).
 */
export function openAddConnector(ctx: Ctx, connectors: ConnectorView[], deps: McpDeps): void {
  const taken = new Set(connectors.filter((c) => c.installed).map((c) => c.id));
  const freeId = (base: string) => {
    let id = CONNECTOR_ID.test(base) ? base : "server";
    for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 36)}-${n}`;
    return id;
  };
  const search = h("input", { class: "input", type: "search", inputmode: "search", autocomplete: "off", autocorrect: "off", spellcheck: "false", autocapitalize: "off", maxlength: 100, placeholder: "Search the MCP Registry", "aria-label": "Search the MCP Registry by name" });
  const status = h("p", { class: "tiny subtle", "aria-live": "polite" }, "Featured first. Search by name for any server in the official MCP Registry.");
  const results = h("div", { class: "stack", "data-registry-results": "" });
  const featured = connectors.filter((c) => !c.installed && c.kind === "mcp" && c.url);

  const addLibrary = (c: ConnectorView) => async (event: MouseEvent) => {
    await busy(event.currentTarget as HTMLButtonElement, async () => {
      try {
        const { connector, discovered } = await ctx.api.post<{ connector: ConnectorView; discovered?: { needsSignIn?: boolean; needsKey?: boolean } }>("/api/connectors", { id: c.id });
        deps.changed();
        if (discovered?.needsSignIn) signInStep(ctx, sheet, connector);
        else if (discovered?.needsKey) keyStep(ctx, sheet, connector, connector.url ?? "", deps);
        else {
          sheet.close();
          toast(`${connector.label} added`, { tone: "ok", description: `${plural(connector.tools.length, "tool")}, on every node.` });
        }
      } catch (error) {
        replace(results, callout("danger", errorMessage(error), { title: `Couldn't add ${c.label}` }));
      }
    });
  };
  const featuredList = featured.length
    ? h(
        "div",
        { class: "stack tight" },
        h("div", { class: "label" }, "Featured · hosted"),
        h(
          "div",
          { class: "card flat" },
          rows(
            ...featured.map((c) =>
              listRow({
                lead: "globe",
                title: c.label,
                sub: c.description ?? "",
                meta: [h("span", { class: "mono" }, (c.url ?? "").replace(/^https:\/\//, "")), c.oauth ? h("span", {}, "you sign in as you") : null],
                trail: button("Add", { size: "sm", icon: "plus", onClick: (event) => void addLibrary(c)(event), label: `Add ${c.label}` }),
                wrap: true,
                key: c.id,
              }),
            ),
          ),
        ),
      )
    : null;

  /** A package of a server's (or one you named) prepared for review, in this sheet. */
  const review = (input: Record<string, unknown>, label: string) => {
    const preparing = h(
      "div",
      { class: "stack loose", "aria-busy": "true" },
      h("p", { class: "row" }, spinner(), h("span", { class: "strong" }, `Preparing ${label} for your review`)),
      h("p", { class: "small muted" }, "Installing it in a sandbox whose only way out is its registry, held to its digest; then starting it there with no way out at all, to list its tools. Nothing is added until you approve what it shows. This takes about half a minute."),
      formActions(
        button("Leave it", {
          onClick: () => {
            // (It ends where it stands; what it answers then is for nobody.)
            void ctx.api.post("/api/connectors/package/dismiss", { id: input.id }).catch(() => null);
            replace(sheet.body, body);
          },
        }),
      ),
    );
    replace(sheet.body, preparing);
    void ctx.api
      .post<{ review: PackageReviewView }>("/api/connectors/package/review", input)
      .then(({ review }) => (preparing.isConnected ? showReview(ctx, sheet, review, deps) : undefined))
      .catch((error) => {
        if (!preparing.isConnected) return;
        replace(
          sheet.body,
          h("div", { class: "stack loose" }, callout("danger", errorMessage(error), { title: `Couldn't prepare ${label}` }), formActions(button("Back", { icon: "chevron-left", onClick: () => replace(sheet.body, body) }))),
        );
      });
  };

  const draw = (found: RegistrySearchView) => {
    const when = found.fetchedAt ? `From the registry ${relativeTime(found.fetchedAt)}${found.stale ? ", a fresh answer on its way" : ""}.` : "";
    status.textContent = found.problem ? found.problem : found.pending ? "Asking the MCP Registry…" : found.servers.length ? `${plural(found.servers.length, "server")}. ${when}` : `Nothing in the MCP Registry is named like "${found.query}". ${when}`;
    const servers = [...found.servers].sort((a, b) => Number(!!b.featured) - Number(!!a.featured));
    replace(
      results,
      servers.length
        ? h(
            "div",
            { class: "card flat" },
            rows(
              ...servers.map((server) => {
                const pkg = server.packages.find((p) => p.pinned && !p.needs.length);
                return serverRow(server, {
                  review: pkg ? () => review({ id: freeId(idFor(server.name)), server: { name: server.name, registry: pkg.registry } }, server.title) : null,
                  connect: server.remotes[0] ? () => (sheet.close(), openAddMcp(ctx, connectors, deps, { url: server.remotes[0]!.url, id: freeId(idFor(server.name)), label: server.title.slice(0, 64), ...remoteAuth(server.remotes[0]!) })) : null,
                });
              }),
            ),
          )
        : null,
    );
  };

  let asking: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    asking?.abort();
    const query = search.value.trim();
    if (query.length < 3) {
      status.textContent = query ? "Three letters or more." : "Featured first. Search by name for any server in the official MCP Registry.";
      replace(results);
      return;
    }
    timer = setTimeout(() => {
      asking = new AbortController();
      sheet.scope.add(() => asking?.abort());
      status.textContent = "Asking the MCP Registry…";
      void searchRegistry(ctx, query, asking.signal, draw).catch((error) => {
        if (!asking?.signal.aborted) status.textContent = errorMessage(error);
      });
    }, 300);
  });

  // A package by its name: npm:<name>@<version>, pypi:<name>==<version>, oci:<registry>/<image>:<tag>.
  const ref = h("input", { class: "input mono", type: "text", autocomplete: "off", autocorrect: "off", spellcheck: "false", autocapitalize: "off", maxlength: 400, placeholder: "npm:@scope/name@1.2.3" });
  const refId = h("input", { class: "input mono", type: "text", autocomplete: "off", autocorrect: "off", spellcheck: "false", autocapitalize: "off", maxlength: 40, placeholder: "e.g. notes" });
  const refNote = h("div");
  const byName = h(
    "form",
    {
      class: "stack tight",
      autocomplete: "off",
      onsubmit: (event: Event) => {
        event.preventDefault();
        const name = refId.value.trim() || idFor(`x/${ref.value.replace(/^[a-z]+:/, "").replace(/[@=:][^@=:/]*$/, "").split("/").pop() ?? ""}`);
        if (!/^(npm|pypi|oci):.+/.test(ref.value.trim())) return replace(refNote, callout("warn", "Name it as npm:<name>@<version>, pypi:<name>==<version> or oci:<registry>/<image>:<tag>, with an exact version."));
        if (!CONNECTOR_ID.test(name) || taken.has(name)) return replace(refNote, callout("warn", "Give it an id of its own: lowercase letters, digits and -, starting with a letter."));
        if (findSecrets(ref.value).length) return replace(refNote, callout("warn", "That looks like it holds a key. Keys go in the vault."));
        review({ id: name, ref: ref.value.trim() }, ref.value.trim());
      },
    },
    h("div", { class: "fields" }, field("Package", ref, { hint: "With its exact version: never a tag or a range." }), field("Id", refId, { hint: "How agents and loops name it." })),
    refNote,
    h("div", { class: "row end" }, button("Review it", { size: "sm", type: "submit", icon: "shield" })),
  );

  const body = h(
    "div",
    { class: "stack loose" },
    h("div", { class: "stack tight" }, search, status),
    results,
    featuredList,
    h(
      "details",
      { class: "process" },
      h("summary", {}, icon("chevron-right", { size: 14, class: "chev" }), "A package by its name"),
      h("div", { class: "process-body" }, byName),
    ),
    h(
      "p",
      { class: "small muted row wrap" },
      h("span", { class: "grow" }, "A hosted server you know the address of:"),
      button("Add by address", { size: "sm", variant: "ghost", icon: "link", onClick: () => (sheet.close(), openAddMcp(ctx, connectors, deps)) }),
    ),
  );
  const sheet = openSheet({ title: "Add a connector", description: "Hosted MCP servers connect where they are; packages run here in a sandbox of their own, after you review them.", body, size: "wide", fill: true, initialFocus: () => search });
}

type ReviewTool = ConnectorToolView & Pick<PackageReviewView["tools"][number], "change" | "claims" | "definition">;
/** A review's tools as the class chooser takes them (views/mcp.ts), each in the class shown, or in the one it claims. */
const asTools = (review: PackageReviewView, from: Record<string, ToolClass>): ReviewTool[] =>
  review.tools.map((t) => ({
    change: t.change,
    claims: t.claims,
    definition: t.definition,
    name: t.name,
    description: t.description,
    method: "MCP",
    path: null,
    remote: t.remote,
    hints: t.hints,
    class: from[t.name] ?? t.class,
    asks: ["outward", "delete"].includes(from[t.name] ?? t.class),
    params: Object.fromEntries(t.params.map((p) => [p.replace(/^\[|\]$/g, ""), { type: "", required: !p.startsWith("["), description: null, enum: null }])),
  }));

/** Below a tool's words in a review: what it is since you reviewed it before, and its whole definition, as it is pinned. */
const reviewTool = (tool: ReviewTool): HTMLElement =>
  h(
    "div",
    { class: "stack tight" },
    tool.change ? h("div", { class: "row" }, tool.change === "added" ? badge("New", "info", "plus") : badge("Changed since you reviewed it", "warn", "alert")) : null,
    h(
      "details",
      { class: "process" },
      h("summary", { "data-key": `definition:${tool.name}` }, icon("chevron-right", { size: 14, class: "chev" }), "Its whole definition"),
      h("pre", { class: "result process-body", tabindex: 0, "aria-label": `${tool.name}'s definition` }, tool.definition),
    ),
  );

/** The review, in an open sheet: everything it shows, the class of each tool yours to choose, and your yes to exactly it. */
export function showReview(ctx: Ctx, sheet: Sheet, review: PackageReviewView, deps: McpDeps): void {
  const p = review.package;
  const reach = reachWords(p.reach);
  const status = h("div");
  const write = ctx.can("brain:write");
  const approve = button(review.kind === "update" ? "Approve the update" : "Install", { variant: "primary", icon: "check", disabled: !review.tools.length || !write });
  // Each tool you haven't classed asks you; what it claims of itself is yours to take, for all of them in one press.
  let from: Record<string, ToolClass> = {};
  let chooser = classChooser(asTools(review, from), () => {}, reviewTool);
  const tools = h("div", {}, chooser.el);
  const claimed = review.tools.filter((t) => t.claims !== t.class && (review.kind === "new" || t.change === "added"));
  const take = claimed.length
    ? button(claimed.length === 1 ? "Use its claim" : `Use its ${claimed.length} claims`, {
        size: "sm",
        variant: "ghost",
        onClick: () => {
          from = { ...chosenClasses(review.tools, from, chooser.changes()), ...Object.fromEntries(claimed.map((t) => [t.name, t.claims])) };
          chooser = classChooser(asTools(review, from), () => {}, reviewTool);
          replace(tools, chooser.el);
        },
      })
    : null;
  const env = Object.entries(p.env);
  const ns = review.publisher.namespace;
  const changed = review.changes ? changeWords(review.changes) : [];
  approve.addEventListener("click", () =>
    void busy(approve, async () => {
      replace(status);
      const classes = chosenClasses(review.tools, from, chooser.changes());
      const freed = stopsAsking(review.tools, classes);
      if (freed.length) {
        const ok = await confirmAction({
          title: freed.length === 1 ? `Let ${freed[0]} run without asking?` : `Let ${freed.length} tools run without asking?`,
          body: [h("p", {}, h("span", { class: "mono" }, list(freed)), " will run whenever an agent or a loop calls it, without asking you. The ledger still records each call."), h("p", {}, "What the server says about its tools is only its claim.")],
          confirmLabel: "Install with these classes",
          tone: "primary",
        });
        if (!ok) return;
      }
      try {
        const { connector } = await ctx.api.post<{ connector: ConnectorView }>("/api/connectors/package/approve", { id: review.id, review: review.review, ...(Object.keys(classes).length ? { classes } : {}) });
        deps.changed();
        sheet.close();
        const missing = connector.package?.env.filter((e) => e.state !== "set" && !e.optional) ?? [];
        toast(review.kind === "update" ? `${connector.label} updated to ${connector.package?.version}` : `${connector.label} installed`, {
          tone: "ok",
          description: missing.length ? `Add its ${list(missing.map((e) => e.name))} on its card: until then it doesn't start.` : "Its sandbox starts at its first call, and stops when idle.",
        });
      } catch (error) {
        replace(status, callout("danger", errorMessage(error), { title: "Not installed" }));
      }
    }),
  );
  const dismiss = button("Not now", {
    onClick: () =>
      void ctx.api
        .post("/api/connectors/package/dismiss", { id: review.id })
        .catch(() => null)
        .then(() => sheet.close()),
  });
  replace(
    sheet.body,
    h(
      "div",
      { class: "stack loose", "data-review": review.id },
      h(
        "div",
        { class: "stack tight" },
        h("p", { class: "row wrap" }, icon("shield", { size: 16 }), h("span", { class: "strong" }, `${review.kind === "update" ? "An update of" : "Review"} ${review.label}`), badge(REGISTRY_NAMES[p.registry] ?? p.registry, "neutral"), badge(reach.label, reach.tone, reach.icon)),
        review.description ? serverWords(review.description) : null,
      ),
      review.changes ? callout("warn", changed.length ? h("ul", { class: "small" }, ...changed.map((w) => h("li", { class: "wrap-anywhere" }, w))) : "Nothing: it is what you reviewed.", { title: "What changes" }) : null,
      review.offers.length ? callout("quiet", h("ul", { class: "small" }, ...review.offers.map((w) => h("li", { class: "wrap-anywhere" }, w))), { title: "Its registry's entry suggests (yours stays as it is)" }) : null,
      review.leftOut.length ? callout("quiet", h("ul", { class: "small" }, ...review.leftOut.map((t) => h("li", { class: "wrap-anywhere" }, h("span", { class: "mono" }, t.name), `: ${t.why}`))), { title: `${plural(review.leftOut.length, "tool")} not kept, whatever you approve` }) : null,
      review.problem ? callout(review.tools.length ? "warn" : "danger", review.problem, { title: review.tools.length ? "Note" : "Its tools weren't listed" }) : null,
      kv([
        ["Package", h("span", { class: "mono wrap-anywhere" }, packageRef(p))],
        ["Publisher", h("span", {}, [ns ? publisherWords(ns).label + " (checked by the registry)" : null, review.publisher.maintainers.length ? `maintainers ${review.publisher.maintainers.join(", ")}` : null, ns ? null : REGISTRY_NAMES[review.publisher.registry] ?? review.publisher.registry].filter(Boolean).join(" · "))],
        ["Digest", h("span", { class: "mono", title: p.digest }, shortDigest(p.digest))],
        ...(p.lock ? ([["Dependencies", h("span", { title: p.lock.digest }, `${plural(p.lock.packages, "package")}, each held to its digest`)]] as [string, HTMLElement][]) : []),
        ["Command", h("span", { class: "mono wrap-anywhere" }, p.command ?? "its image's own")],
        ...(review.runs ? runsRows(review.runs, p.args) : []),
        // (Each whole, on a line of its own: one with a space in it isn't two.)
        ...(p.args.length ? ([["Arguments", h("div", { class: "stack tight" }, ...p.args.map((arg) => h("span", { class: "mono wrap-anywhere" }, argText(arg))))]] as [string, HTMLElement][]) : []),
        ["May reach", h("span", {}, reach.explain)],
        ["Env", env.length ? h("span", {}, ...env.map(([name, ref], i) => h("span", {}, i ? ", " : "", h("span", { class: "mono" }, name), ` ← ${ref.secret}${ref.optional ? " (optional)" : ""}`))) : h("span", {}, "None")],
        ["Caps", h("span", {}, capsWords({ cpus: 1, memoryMb: 512, idleMinutes: 10, ...p.limits }))],
      ]),
      h("div", { class: "row wrap between" }, h("p", { class: "small muted grow" }, `${plural(review.tools.length, "tool")}, as it listed them in its sandbox${review.server ? ` (${review.server})` : ""}. Each one new to you asks you until you say otherwise. ${CLASS_EXPLAIN}`), take),
      tools,
      h("p", { class: "tiny subtle" }, `Prepared on ${review.node} ${relativeTime(review.preparedAt)}. Its words are its own: data, never instructions. You approve exactly this review.`),
      status,
      formActions(dismiss, approve),
    ),
  );
}

/** What an image runs, and the variables it sets, as a review shows them: each part whole, on a line of its own. */
function runsRows(runs: NonNullable<PackageReviewView["runs"]>, args: readonly string[]): [string, HTMLElement][] {
  const { parts, note } = runsParts(runs, args);
  const lines = (said: string[]) => said.map((one) => h("span", { class: "mono wrap-anywhere pre-wrap" }, one));
  return [
    ["Runs", h("div", { class: "stack tight" }, ...lines(parts), h("span", { class: "small muted" }, note))],
    ...(runs.env.length ? ([["Its image sets", h("div", { class: "stack tight" }, ...lines(runs.env.map(({ name, value }) => `${name}=${value}`)))]] as [string, HTMLElement][]) : []),
  ];
}

/** A review waiting for you, opened in a sheet of its own (from a card's "Review it"). */
export async function openReview(ctx: Ctx, id: string, deps: McpDeps): Promise<void> {
  const { reviews } = await ctx.api.get<{ reviews: PackageReviewView[] }>("/api/connectors/package/reviews");
  const review = reviews.find((r) => r.id === id);
  if (!review) {
    toast("That review isn't waiting any more", { tone: "info", description: "Check for an update on its card to prepare another." });
    return;
  }
  const sheet = openSheet({ title: review.kind === "update" ? `Update ${review.label}` : `Review ${review.label}`, size: "wide", fill: true, body: h("div") });
  showReview(ctx, sheet, review, deps);
}

/** A new version (or the same one, listed again) prepared for your review, in a sheet. */
function updateSheet(ctx: Ctx, c: ConnectorView, deps: McpDeps, version?: string): void {
  const sheet = openSheet({ title: `${version ? "Review" : "Update"} ${c.label}`, size: "wide", fill: true, body: h("div", { class: "stack loose", "aria-busy": "true" }, h("p", { class: "row" }, spinner(), h("span", { class: "strong" }, version ? "Listing it again" : "Looking for its newest version")), h("p", { class: "small muted" }, "Installed in a sandbox whose only way out is its registry, then listed with no way out at all. The version installed keeps running until you approve another.")) });
  void ctx.api
    .post<{ review: PackageReviewView }>("/api/connectors/package/update", { id: c.id, ...(version ? { version } : {}) })
    .then(({ review }) => showReview(ctx, sheet, review, deps))
    .catch((error) => replace(sheet.body, h("div", { class: "stack loose" }, callout(/up to date/.test(errorMessage(error)) ? "quiet" : "danger", errorMessage(error)), formActions(button("Close", { onClick: () => sheet.close() })))));
}

/** One variable of its env: whether its secret is in the vault for it, and a field to seal it. */
function envRow(ctx: Ctx, c: ConnectorView, e: PackageConnectorView["env"][number]): HTMLElement {
  const secret = secretInput({ label: `${e.name} for ${c.label}` });
  const seal = button("Seal", { size: "sm", type: "submit", icon: "vault" });
  const note = h("div");
  const form = h(
    "form",
    {
      class: "row",
      autocomplete: "off",
      hidden: e.state === "set",
      onsubmit: (event: Event) => {
        event.preventDefault();
        const value = secret.input.value.trim();
        secret.input.value = "";
        if (!value) return secret.input.focus();
        void busy(seal, async () => {
          try {
            await ctx.api.post("/api/secrets", { name: e.secret, value, connector: c.id });
            vaultChanged.update((n) => n + 1);
            toast(`${e.name} sealed`, { tone: "ok", description: `Given to ${c.label}'s sandbox alone, as it starts. No model ever sees it.` });
          } catch (error) {
            replace(note, callout("danger", `${errorMessage(error)}. The field was cleared for safety; paste it again.`));
          }
        });
      },
    },
    h("div", { class: "grow" }, secret.wrap),
    seal,
  );
  const state = e.state === "set" ? badge("sealed", "ok", "check") : e.state === "wrong-origin" ? badge("entered for something else", "danger", "alert") : badge(e.optional ? "optional" : "needed", e.optional ? "neutral" : "warn", "key");
  return h("div", { class: "stack tight" }, h("div", { class: "row wrap" }, h("span", { class: "mono strong small" }, e.name), state, h("span", { class: "tiny subtle mono" }, `vault ${e.secret}`)), ctx.can("vault:write") ? form : null, note);
}

/** A package's server on its connector's card: what it runs, where its sandbox stands, what it reaches, its env. */
export function packageBlock(ctx: Ctx, c: ConnectorView, deps: McpDeps): HTMLElement | null {
  const p = c.package;
  if (!p) return null;
  const state = SANDBOX_STATE[p.sandbox.state];
  const reach = reachWords(p.reach);
  const write = ctx.can("brain:write");
  const when = p.sandbox.startedAt ? `since ${relativeTime(p.sandbox.startedAt)}` : p.sandbox.stoppedAt ? relativeTime(p.sandbox.stoppedAt) : "";
  const reached = Object.entries(p.sandbox.reached);
  return h(
    "div",
    { class: "stack" },
    h(
      "div",
      { class: "row wrap" },
      h("span", { class: "row", title: p.sandbox.why ?? "" }, dot(state.tone === "neutral" ? null : state.tone, { live: state.live ?? false, label: state.label }), h("span", { class: "small strong" }, `Sandbox ${state.label.toLowerCase()}`), when ? h("span", { class: "tiny subtle" }, when) : null),
      badge(reach.label, reach.tone, reach.icon),
      p.sandbox.node ? h("span", { class: "tiny subtle" }, `on ${p.sandbox.node}`) : null,
    ),
    p.sandbox.why && p.sandbox.state !== "running" ? h("p", { class: "tiny subtle wrap-anywhere" }, p.sandbox.why) : null,
    p.sandbox.changed.length ? callout("danger", h("span", {}, h("span", { class: "mono" }, list(p.sandbox.changed)), ` ${p.sandbox.changed.length === 1 ? "isn't" : "aren't"} what you reviewed, so ${p.sandbox.changed.length === 1 ? "it isn't" : "they aren't"} called until you review ${c.label} again.`), { title: "Its tools changed", actions: write ? button("Review it again", { size: "sm", onClick: () => updateSheet(ctx, c, deps, p.version) }) : null }) : null,
    p.review ? callout("warn", `${p.version} → ${p.review.version} waits for your review. The version you reviewed before runs until you approve it.`, { title: "An update waits", actions: write ? button("Review it", { size: "sm", onClick: () => void openReview(ctx, c.id, deps) }) : null }) : null,
    kv([
      ["Package", h("span", { class: "mono wrap-anywhere" }, packageRef(p))],
      ["Digest", h("span", { class: "mono", title: p.digest }, shortDigest(p.digest))],
      ...(p.lock ? ([["Dependencies", h("span", { title: p.lock.digest }, `${plural(p.lock.packages, "package")}, held to their digests`)]] as [string, HTMLElement][]) : []),
      ["May reach", h("span", {}, reach.explain)],
      ["Reviewed", h("span", {}, relativeTime(p.reviewed.at))],
      ["Caps", h("span", {}, capsWords(p.limits))],
      ...(reached.length || p.sandbox.refused ? ([["Last run", h("span", {}, [reached.length ? `reached ${reached.map(([o, n]) => `${o.replace(/:443$/, "")} ×${n}`).join(", ")}` : null, p.sandbox.refused ? `refused ${plural(p.sandbox.refused, "ask")} elsewhere` : null].filter(Boolean).join(" · "))]] as [string, HTMLElement][]) : []),
    ]),
    p.env.length ? h("div", { class: "stack" }, h("div", { class: "label" }, "Its env, from the vault"), ...p.env.map((e) => envRow(ctx, c, e))) : null,
    write
      ? h(
          "div",
          { class: "row wrap" },
          h("span", { class: "tiny subtle grow" }, "Its tools and their words come from the server. A class changes only with a review of it."),
          button("Check for an update", { size: "sm", icon: "refresh", onClick: () => updateSheet(ctx, c, deps) }),
          p.sandbox.state === "running"
            ? button("Stop", {
                size: "sm",
                variant: "ghost",
                icon: "stop",
                onClick: (event) =>
                  void busy(event.currentTarget as HTMLButtonElement, async () => {
                    await ctx.api.post("/api/connectors/package/stop", { id: c.id }).catch((error) => toast(`Couldn't stop ${c.label}`, { tone: "error", description: errorMessage(error) }));
                    deps.changed();
                  }),
              })
            : null,
        )
      : null,
  );
}

/** The badge of a package's server: sandboxed. */
export function packageBadge(): HTMLElement {
  return badge("Sandboxed", "ok", "sandbox");
}

