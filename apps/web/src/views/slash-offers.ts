import type { ConnectorPromptsView, ConnectorPromptTaken, ConnectorResourceRead, ConnectorResourcesView, McpPromptView, McpResourceTemplateView } from "@invincible/core";
import { type Ctx, errorMessage } from "../context.ts";
import { fileOf, fillTemplate, mayFill, type Offer, offerLine, offersOf, templateFields } from "../lib/mcp-offers.ts";
import { busy, button, callout, field, formActions, note } from "../ui/controls.ts";
import { openSheet } from "../ui/dialog.ts";
import { h, replace } from "../ui/dom.ts";
import { type SlashItem, type SlashMenu, slashMenu } from "../ui/slash.ts";
import { toast } from "../ui/toast.ts";

/*
 * The / menu in your chat's message box (ui/slash.ts), filled: a side question, and what each of your MCP servers offers
 * under its name. A prompt (with what it asks you to fill in, in a sheet) puts the server's words in the box, for you to
 * read, change and send, or not, and what it embeds with your message as files; a resource (one a template names, once
 * you've filled it in) goes with your message as a file, as one you attach does. Nothing is sent by picking.
 */

const NONE_PROMPTS: ConnectorPromptsView = { servers: [] };
const NONE_RESOURCES: ConnectorResourcesView = { servers: [] };

export interface SlashParts {
  input: HTMLTextAreaElement;
  form: HTMLElement;
  /** Files with your next message: a server's go there as one you attach. */
  attach(files: File[]): void;
  /** Whether this device may use connectors (connect): without it, the servers' offers aren't asked for. */
  connect: boolean;
}

/** Puts words in the box as if typed there (its height, its checks and its buttons follow). */
function write(input: HTMLTextAreaElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

export function slashOffers(ctx: Ctx, parts: SlashParts): SlashMenu {
  const { input } = parts;

  async function takePrompt(offer: Offer & { kind: "prompt" }, args: Record<string, string>): Promise<void> {
    const asPicked = input.value;
    const taken = await ctx.api.post<ConnectorPromptTaken>("/api/connectors/prompts/get", { connector: offer.connector, name: offer.prompt.name, ...(Object.keys(args).length ? { args } : {}) });
    if (!mayFill(asPicked, input.value)) {
      toast(`${offer.server}'s /${offer.prompt.name} wasn't put in your message`, { tone: "warn", description: "You've written something since. Pick it again to have it instead." });
      return;
    }
    write(input, taken.text);
    if (taken.files.length) parts.attach(taken.files.map((file) => fileOf(offer.server, file)));
    toast(`${offer.server}'s /${offer.prompt.name} is in your message`, { description: "Its words are the server's: read them, change them, and send them, or not." });
  }

  /** A resource read now, into the tray as a file, named by its server and its own title where it has one. */
  async function readInto(connector: string, server: string, uri: string, title?: string): Promise<void> {
    const read = await ctx.api.post<ConnectorResourceRead>("/api/connectors/resources/read", { connector, uri });
    parts.attach([fileOf(server, title ? { ...read.file, name: title } : read.file)]);
    if (read.file.type === "text/plain" && read.file.truncated) toast(`${server}'s resource was clipped`, { tone: "warn", description: "A text goes with a message up to 256 KB: the rest was left out." });
  }

  /** A sheet asking what a prompt or a template needs filled in; `go` takes the values (and says what went wrong). */
  function ask(title: string, about: string, fields: { name: string; hint: string | null; required: boolean }[], action: string, go: (values: Record<string, string>) => Promise<void>): void {
    const inputs = fields.map((f) => ({ f, el: h("input", { class: "input", type: "text", autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false", maxlength: 4000, "aria-required": String(f.required) }) }));
    const outcome = h("div");
    const go_ = button(action, { variant: "primary", type: "submit", icon: "check" });
    const form = h(
      "form",
      {
        class: "stack",
        onsubmit: (event: Event) => {
          event.preventDefault();
          const values = Object.fromEntries(inputs.flatMap(({ f, el }) => (el.value.trim() ? [[f.name, el.value.trim()]] : [])));
          const empty = inputs.find(({ f }) => f.required && !values[f.name]);
          if (empty) return void empty.el.focus();
          void busy(go_, async () => {
            try {
              await go(values);
              sheet.close();
            } catch (error) {
              replace(outcome, callout("danger", errorMessage(error)));
            }
          });
        },
      },
      ...inputs.map(({ f, el }) => field(f.required ? f.name : `${f.name} (optional)`, el, f.hint ? { hint: f.hint } : {})),
      note("What you fill in goes to the server. Never a password or a key: those belong in the vault."),
      outcome,
      formActions(button("Cancel", { onClick: () => sheet.close() }), go_),
    );
    const sheet = openSheet({ title, description: about, body: form, initialFocus: () => inputs[0]?.el });
  }

  function promptItem(offer: Offer & { kind: "prompt" }): SlashItem {
    const line = offerLine(offer);
    const p: McpPromptView = offer.prompt;
    return {
      id: `prompt:${offer.connector}:${p.name}`,
      ...line,
      icon: "command",
      keywords: [offer.server, p.title ?? "", p.description ?? ""],
      run: () => {
        if (!p.arguments.length) {
          write(input, "");
          void takePrompt(offer, {}).catch((error: unknown) => toast(`Couldn't take ${offer.server}'s /${p.name}`, { tone: "error", description: errorMessage(error) }));
          return;
        }
        write(input, "");
        ask(`/${p.name}`, `${offer.server}'s prompt${p.description ? `: ${p.description}` : ""}`, p.arguments.map((a) => ({ name: a.name, hint: a.description, required: a.required })), "Put it in my message", (values) => takePrompt(offer, values));
      },
    };
  }

  function templateItem(offer: Offer & { kind: "template" }): SlashItem {
    const t: McpResourceTemplateView = offer.template;
    const fields = templateFields(t.uriTemplate);
    return {
      id: `template:${offer.connector}:${t.uriTemplate}`,
      ...offerLine(offer),
      icon: "paperclip",
      keywords: [offer.server, t.uriTemplate],
      run: () => {
        write(input, "");
        ask(t.title ?? t.name, `From ${offer.server}: ${t.description ?? t.uriTemplate}`, fields.map((f) => ({ ...f, hint: null })), "Attach it", async (values) => {
          const uri = fillTemplate(t.uriTemplate, values);
          if (!uri) throw new Error("Fill in each of its parts.");
          await readInto(offer.connector, offer.server, uri);
        });
      },
    };
  }

  async function load(): Promise<SlashItem[]> {
    const builtIn: SlashItem = { id: "btw", label: "/btw", group: "Invincible", detail: "Ask on the side, without changing what it's doing", icon: "chat", run: () => write(input, "/btw ") };
    if (!parts.connect) return [builtIn];
    const [prompts, resources] = await Promise.all([
      ctx.api.post<ConnectorPromptsView>("/api/connectors/prompts", {}).catch(() => NONE_PROMPTS),
      ctx.api.post<ConnectorResourcesView>("/api/connectors/resources", {}).catch(() => NONE_RESOURCES),
    ]);
    const { offers, problems } = offersOf(prompts, resources);
    const items = offers.map((offer): SlashItem => {
      if (offer.kind === "prompt") return promptItem(offer);
      if (offer.kind === "template") return templateItem(offer);
      return {
        id: `resource:${offer.connector}:${offer.resource.uri}`,
        ...offerLine(offer),
        icon: "paperclip",
        keywords: [offer.server, offer.resource.uri],
        run: () => {
          write(input, "");
          void readInto(offer.connector, offer.server, offer.resource.uri, offer.resource.title ?? offer.resource.name).catch((error: unknown) => toast(`Couldn't read it from ${offer.server}`, { tone: "error", description: errorMessage(error) }));
        },
      };
    });
    const said = problems.map((p): SlashItem => ({ id: `problem:${p.connector}`, label: `${p.server} ${p.problem}`, group: p.server, detail: "Its card in Connectors puts it right.", icon: "alert", inert: true, run: () => {} }));
    return [builtIn, ...items, ...said];
  }

  return slashMenu(input, parts.form, load);
}
