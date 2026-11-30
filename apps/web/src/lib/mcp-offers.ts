import type { ConnectorPromptsView, ConnectorResourcesView, McpFileView, McpPromptView, McpResourceTemplateView, McpResourceView } from "@invincible/core";
import { rank } from "./fuzzy.ts";

/*
 * What your MCP servers offer the message box besides tools (the node's connectorPrompts and connectorResources): each
 * server's prompts, under its name, as / commands, and its resources (and templates for more) to attach to your message.
 * A prompt taken is the server's words put in the box for you to read, change and send, or not; a resource read is a
 * file with the message, as any file you attach. Their words are the servers' own: shown as text, never acted on.
 */

/** One thing the box's / menu offers from a server. */
export type Offer =
  | { kind: "prompt"; connector: string; server: string; prompt: McpPromptView }
  | { kind: "resource"; connector: string; server: string; resource: McpResourceView }
  | { kind: "template"; connector: string; server: string; template: McpResourceTemplateView };

/** A server that couldn't be asked, said in the menu as a line (it isn't signed in, it needs its key, it didn't answer). */
export interface OfferProblem {
  connector: string;
  server: string;
  problem: string;
}

/** Each server's prompts, then its resources and templates, in the order the servers came; and the ones that couldn't be asked. */
export function offersOf(prompts: ConnectorPromptsView, resources: ConnectorResourcesView): { offers: Offer[]; problems: OfferProblem[] } {
  const offers: Offer[] = [];
  const problems = new Map<string, OfferProblem>();
  const order = [...new Set([...prompts.servers, ...resources.servers].map((s) => s.connector))];
  for (const connector of order) {
    const p = prompts.servers.find((s) => s.connector === connector);
    const r = resources.servers.find((s) => s.connector === connector);
    const server = p?.label ?? r?.label ?? connector;
    for (const prompt of p?.prompts ?? []) offers.push({ kind: "prompt", connector, server, prompt });
    for (const resource of r?.resources ?? []) offers.push({ kind: "resource", connector, server, resource });
    for (const template of r?.templates ?? []) offers.push({ kind: "template", connector, server, template });
    const problem = p?.problem ?? r?.problem;
    if (problem) problems.set(connector, { connector, server, problem });
  }
  return { offers, problems: [...problems.values()] };
}

/** How an offer reads in the menu: its line (a prompt as its command), the server it's under, and a second line. */
export function offerLine(offer: Offer): { label: string; group: string; detail: string | null } {
  if (offer.kind === "prompt") {
    const args = offer.prompt.arguments.map((a) => (a.required ? a.name : `${a.name}?`)).join(" ");
    return { label: `/${offer.prompt.name}${args ? ` ${args}` : ""}`, group: offer.server, detail: offer.prompt.description ?? offer.prompt.title };
  }
  if (offer.kind === "resource") return { label: `Attach ${offer.resource.title ?? offer.resource.name}`, group: offer.server, detail: offer.resource.description ?? offer.resource.uri };
  return { label: `Attach ${offer.template.title ?? offer.template.name}…`, group: offer.server, detail: offer.template.description ?? offer.template.uriTemplate };
}

/** What a / typed at the start of the box is looking for: the word after it, or null when the box holds anything else. */
export function slashQuery(value: string): string | null {
  return /^\/(\S*)$/u.exec(value)?.[1] ?? null;
}

/** The offers that fit what's typed after the /, best first (all of them, in order, for none). */
export function fitting<T extends { label: string; keywords?: string[] }>(query: string, items: T[]): T[] {
  return rank(query, items).map((r) => r.item);
}

/** A template's variables (RFC 6570: {id}, {+path}, {?q,page}), each once, in order: a query's are yours to leave out. */
export function templateFields(uriTemplate: string): { name: string; required: boolean }[] {
  const fields: { name: string; required: boolean }[] = [];
  for (const [, op, list] of uriTemplate.matchAll(/\{([+#./;?&]?)([^}]+)\}/g)) {
    for (const raw of list!.split(",")) {
      const name = raw.replace(/[*]$|:\d+$/, "").trim();
      const known = fields.find((f) => f.name === name);
      const required = op !== "?" && op !== "&";
      if (known) known.required ||= required;
      else if (name) fields.push({ name, required });
    }
  }
  return fields;
}

/**
 * A template filled in (RFC 6570's simple forms): {name} and {name} in a path with its value encoded, {+name} as typed
 * but for what can't be in an address, {?a,b} as a query of the ones you gave. Null while a variable isn't given.
 */
export function fillTemplate(uriTemplate: string, values: Record<string, string>): string | null {
  let missing = false;
  // (Only what you gave: a name is a server's, "constructor" if it likes.)
  const said = (name: string): string => (Object.hasOwn(values, name) ? values[name]!.trim() : "");
  const filled = uriTemplate.replace(/\{([+#./;?&]?)([^}]+)\}/g, (_all, op: string, list: string) => {
    const names = list.split(",").map((n) => n.replace(/[*]$|:\d+$/, "").trim());
    const given = names.filter((n) => said(n) !== "");
    if (op === "?" || op === "&") return given.length ? `${op}${given.map((n) => `${encodeURIComponent(n)}=${encodeURIComponent(said(n))}`).join("&")}` : "";
    if (given.length < names.length) missing = true;
    const each = given.map((n) => (op === "+" || op === "#" ? encodeURI(said(n)) : encodeURIComponent(said(n))));
    return `${op === "+" ? "" : op}${each.join(",")}`;
  });
  return missing ? null : filled;
}

/**
 * The name a server's file goes with your message by: the server's, then the file's own, in letters, digits and a few
 * signs, and short. It is the server's to choose, and your agent is told it: a name, never a sentence.
 */
export function fileNameOf(server: string, name: string, type: McpFileView["type"]): string {
  const clean = (text: string) => text.replace(/[^\p{L}\p{N} ._()+-]+/gu, "-").replace(/\s+/g, " ").replace(/^[-. ]+|[- ]+$/g, "");
  const own = clean(name.replace(/^[a-z][a-z0-9+.-]*:\/*/i, (scheme) => `${scheme.replace(/:\/*$/, "")} `));
  const ext = type === "text/plain" ? "" : `.${type.slice(6).replace("jpeg", "jpg")}`;
  return `${`${clean(server).slice(0, 40)} · ${own.slice(0, 48).trimEnd() || "file"}`}${ext}`;
}

/** Whether a prompt's words may go into your message box now: only into the box as it was when you picked it (its answer
 * comes when its server likes, and what you typed meanwhile is yours). */
export const mayFill = (asPicked: string, now: string): boolean => asPicked === now;

/** A server's file as one you'd attach (the tray makes it ready and sends it up, as any file). */
export function fileOf(server: string, file: McpFileView): File {
  if (file.type === "text/plain") return new File([file.text], fileNameOf(server, file.name, file.type), { type: "text/plain" });
  const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  return new File([bytes], fileNameOf(server, file.name, file.type), { type: file.type });
}
