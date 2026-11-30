import { expect, test } from "bun:test";

/*
 * ⌘Enter sends what is written (lib/keys.ts). From a message box its own Enter does; from a form or a sheet it presses a
 * button, and only one that says it may (ui/controls.ts button: `keeps`): one that keeps what you typed, and can be put
 * right after. Never one that approves, sends outward, spends, runs, permits, deletes, revokes or ships, nor a credential
 * (the lead's word, 1 December 2026: an ask's sheet can open under fingers that are typing a message). Every primary
 * button the app has is listed here with what it does, and which take the key: a new one isn't there until it is said.
 */

type Does =
  | "keeps" // keeps what you typed, and can be put right after: takes ⌘Enter
  | "approves" // approves, allows, signs, or takes a decision of yours
  | "outward" // sends something out: a connector's, an outside agent's, a forge's
  | "spends" // gives work, or sets what may be spent
  | "runs" // makes, starts or installs something that runs
  | "permits" // lets a device, an account, a provider or a tool in, or sets what one may do
  | "credential" // a key, a secret
  | "deletes" // forgets or deletes
  | "sets" // a setting that is chosen, or changes how work is done
  | "goes" // goes somewhere, or opens the sheet where it is done: nothing is typed beside it
  | "own"; // a message box's own, whose own Enter sends

const PRIMARIES: Record<string, Does> = {
  "connect.ts: \"Continue\"": "permits",
  "connect.ts: \"Copy completion code\"": "permits",
  "pair.ts: \"Ask to join\"": "permits",
  "screens.ts: \"Continue\"": "permits",
  "screens.ts: \"Forget this browser's key\"": "deletes",
  "screens.ts: \"Try again\" ×2": "goes",
  "screens.ts: \"Try again now\"": "goes",
  "screens.ts: \"Reload\"": "goes",
  "screens.ts: \"Reload to sign in\"": "goes",
  // (One keeps what you typed about you, the other a fact it proposed: the first alone says it sends, below.)
  "views/about-you.ts: \"Keep\" ×2": "keeps",
  "views/accounts.ts: \"Add it\"": "credential",
  // (A connected app's consent, its wider scopes, and what it may commit a day.)
  "views/apps.ts: \"Allow\"": "permits",
  "views/apps.ts: \"Approve what's checked\"": "approves",
  "views/apps.ts: \"Open Invincible\"": "goes",
  "views/apps.ts: \"Save\"": "spends",
  "views/archive.ts: \"Keep it\"": "keeps",
  "views/archive.ts: \"Save\"": "spends",
  "views/archive.ts: \"New idea\"": "goes",
  "views/artifacts.ts: \"Keep it\"": "runs",
  "views/board.ts: \"Give a task\"": "goes",
  "views/chat-apps.ts: telegram.connected ? \"New code\" : \"Connect\"": "credential",
  "views/chat-apps.ts: slack.connected ? \"New code\" : \"Connect\"": "credential",
  "views/chat-aside.ts: \"Ask\"": "own",
  "views/chat-pulls.ts: \"Link it\"": "outward",
  "views/chat-queue.ts: \"Save\"": "own",
  "views/chat-queue.ts: \"Resume\"": "spends",
  "views/chat.ts: \"Store it in the vault instead\"": "goes",
  "views/chat.ts: \"Save\"": "keeps",
  "views/computer.ts: \"Give it a computer\"": "runs",
  "views/connect-settings.ts: \"Save origin\"": "permits",
  "views/connect-settings.ts: \"Save\"": "permits",
  "views/connectors.ts: `Allow ${request.by}`": "approves",
  "views/connectors.ts: request.label ? `Add ${request.label}` : \"Add as an MCP server\"": "permits",
  "views/connectors.ts: tool.asks ? \"Send\" : \"Run\"": "outward",
  "views/connectors.ts: \"Install\"": "runs",
  "views/connectors.ts: \"Save classes\"": "permits",
  "views/fleet-compute.ts: \"Set ceiling\"": "sets",
  "views/fleet-compute.ts: \"Save\"": "sets",
  "views/fleet.ts: \"Codes match: approve\"": "approves",
  "views/fleet.ts: \"Create invite\"": "permits",
  "views/fleet.ts: \"Pair a device\"": "goes",
  "views/inbox.ts: draft.replaces ? \"Add, replacing yours\" : \"Add loop\"": "approves",
  // (A page an MCP server asks you to open: it opens it, and says yes to the server.)
  "views/inbox.ts: said.open": "approves",
  "views/inbox.ts: \"Approve and send as edited\"": "approves",
  "views/inbox.ts: destructive ? \"Approve delete…\" : \"Approve…\"": "approves",
  "views/inbox.ts: \"Let it…\"": "approves",
  "views/inbox.ts: \"Send\"": "outward",
  "views/loops.ts: existing ? \"Save loop\" : \"Add loop\"": "runs",
  "views/loops.ts: \"Add loop\"": "goes",
  "views/mcp.ts: \"Save classes\"": "permits",
  "views/mcp.ts: \"Connect\"": "permits",
  "views/memory.ts: \"Store it in the vault instead\"": "goes",
  "views/memory.ts: \"Remember\" ×2": "keeps",
  "views/memory.ts: \"Remember something\"": "goes",
  "views/models-cost.ts: \"Save price\"": "spends",
  "views/models.ts: existing ? \"Save\" : \"Make role\"": "sets",
  "views/models.ts: \"Add a key\"": "goes",
  "views/models.ts: \"Save provider\"": "permits",
  "views/models.ts: \"Store it in the vault instead\"": "goes",
  "views/needs.ts: destructive ? \"Allow delete…\" : \"Allow once\"": "approves",
  "views/orders.ts: \"Sign order\"": "approves",
  "views/outcome-bar.ts: \"Set budget\"": "spends",
  "views/outside.ts: \"Add it\"": "permits",
  "views/outside.ts: \"Give it a task\"": "goes",
  "views/outside.ts: agent.allowed ? \"Send it\" : \"Give it\"": "outward",
  "views/outside.ts: \"Send it\"": "approves",
  "views/outside.ts: \"Send your answer\"": "outward",
  "views/outside.ts: \"I've signed in\"": "permits",
  "views/overview.ts: \"New chat\"": "goes",
  "views/packages.ts: review.kind === \"update\" ? \"Approve the update\" : \"Install\"": "approves",
  "views/project-edit.ts: existing ? \"Save\" : \"Make project\"": "sets",
  "views/projects.ts: \"New project\" ×2": "goes",
  "views/projects.ts: \"New chat\"": "goes",
  "views/sandboxes.ts: \"Create sandbox\" ×2": "runs",
  "views/seats.ts: quick.button": "permits",
  "views/seats.ts: \"Sign in\"": "permits",
  "views/seats.ts: \"Save\"": "sets",
  // (The other is the link to its page, once it is said whose sign-in that is: it goes there.)
  "views/sign-in.ts: more ? \"Sign in again to allow it\" : mcp ? `Sign in to ${who}` : `Sign in with ${who}` ×2": "permits",
  "views/skills.ts: existing ? \"Save a new version\" : \"Save skill\"": "keeps",
  "views/skills.ts: \"Take it in\"": "permits",
  "views/skills.ts: \"Approve this version\"": "approves",
  "views/skills.ts: \"Approve\"": "approves",
  "views/skills.ts: \"Save\"": "spends",
  "views/skills.ts: \"Write a skill\" ×2": "goes",
  "views/task.ts: \"Send\"": "own",
  "views/task.ts: \"Ship it…\" ×2": "goes",
  "views/task.ts: \"Give again…\"": "goes",
  "views/task.ts: yesLabel(task, \"resume\") ×2": "approves",
  "views/task.ts: yesLabel(task, \"approve\")": "approves",
  // (An MCP server's prompt or resource, asked of it now with what you typed.)
  "views/slash-offers.ts: action": "outward",
  "views/task.ts: \"Approve\"": "approves",
  // (The team's forms share one editor: each says for itself, EDITORS below.)
  "views/team-forms.ts: saveLabel": "sets",
  "views/team-forms.ts: \"Give task\"": "spends",
  "views/team-forms.ts: `Open ${given.name}`": "goes",
  "views/team.ts: \"Send\"": "own",
  "views/team.ts: person.workspace ? \"Check / provision VM\" : \"Provision VM\"": "runs",
  "views/tripwires.ts: \"Add rule\"": "permits",
  "views/usage-meter.ts: \"Save budget\"": "spends",
  "views/vault.ts: \"Seal into the vault\"": "credential",
  "views/vault.ts: \"Seal\"": "credential",
  "views/vault.ts: \"Add a key\"": "goes",
  "views/vault.ts: \"Add key\"": "goes",
};

/** The team's forms (team-forms.ts editor), by their titles: which of their saves take the key. */
const EDITORS: Record<string, Does> = {
  "existing ? `Edit ${existing.name}` : \"New agent\"": "permits",
  "existing ? \"Room settings\" : \"New room\"": "sets",
  "`${person.name}'s working notes`": "keeps",
  "\"Ship it as a pull request?\"": "outward",
  "`Steer “${task.title}”`": "spends",
  "copy ? (copy.from ? `Give this task again from step ${copy.from.step}` : \"Give this task again\") : agent ? `Give ${agent} a task` : \"Give a task\"": "spends",
  "`Workspace for ${person.name}`": "runs",
  "`Make ${person.name}'s VM again`": "deletes",
  "`Give ${person.name}'s VM more`": "runs",
};

const src = new URL("..", import.meta.url).pathname;
const sources = async (): Promise<[string, string][]> => {
  const out: [string, string][] = [];
  for await (const file of new Bun.Glob("**/*.ts").scan(src)) if (!file.endsWith(".test.ts")) out.push([file, await Bun.file(`${src}${file}`).text()]);
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
};
/** A call's text from its opening bracket to its closing one. */
function call(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++;
    else if (text[at] === ")" && --depth === 0) return text.slice(open, at + 1);
  }
  return text.slice(open);
}

test("every primary button is listed with what it does, and only those that keep what you typed take ⌘Enter", async () => {
  const found = new Map<string, { count: number; sends: number }>();
  for (const [file, text] of await sources()) {
    for (const at of text.matchAll(/variant: "primary"/g)) {
      const open = text.lastIndexOf("button(", at.index) + "button".length;
      const whole = call(text, open);
      const label = whole.slice(1, whole.indexOf(", {")).trim();
      // (Its options: what comes before its own onClick, where another button's could stand.)
      const options = whole.slice(whole.indexOf(", {"));
      const key = `${file}: ${label}`;
      const seen = found.get(key) ?? { count: 0, sends: 0 };
      found.set(key, { count: seen.count + 1, sends: seen.sends + (/\bkeeps: true\b/.test(options) ? 1 : 0) });
    }
  }
  const listed = Object.fromEntries([...found].map(([key, { count, sends }]) => [`${key}${count > 1 ? ` ×${count}` : ""}`, sends]));
  expect(Object.keys(listed).sort()).toEqual(Object.keys(PRIMARIES).sort());
  // One of each that keeps what you typed says it sends; no other does.
  expect(Object.entries(listed).filter(([, sends]) => sends > 0).map(([key, sends]) => [key, sends]).sort()).toEqual(Object.entries(PRIMARIES).filter(([, does]) => does === "keeps").map(([key]) => [key, 1] as [string, number]).sort());
});

test("each of the team's forms says for itself whether its save takes ⌘Enter, and only working notes do", async () => {
  const text = await Bun.file(`${src}views/team-forms.ts`).text();
  const found: Record<string, boolean> = {};
  for (const at of text.matchAll(/(?<!function )\beditor\(ctx, /g)) {
    const whole = call(text, at.index + "editor".length);
    const rest = whole.slice("(ctx, ".length);
    // (Its title: the first argument, up to the comma outside brackets and quotes.)
    let depth = 0, quote = "", end = 0;
    for (; end < rest.length; end++) {
      const c = rest[end]!;
      if (quote) quote = c === quote ? "" : quote;
      else if (c === '"' || c === "`") quote = c;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      else if (c === "," && depth === 0) break;
    }
    found[rest.slice(0, end)] = /, \{ keeps: true \}\)$/.test(whole);
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(EDITORS).map(([title, does]) => [title, does === "keeps"])));
});

test("nothing else says it sends: no plain, dangerous or confirming button, and the key looks for nothing but that", async () => {
  for (const [file, text] of await sources()) {
    for (const at of text.matchAll(/\bkeeps: true\b/g)) {
      const before = text.slice(Math.max(0, text.lastIndexOf("button(", at.index)), at.index);
      const editor = /\beditor\(ctx, /.test(text.slice(text.lastIndexOf("\n  editor(", at.index), at.index));
      expect([file, /variant: "primary"/.test(before) || editor]).toEqual([file, true]);
      expect([file, /danger/.test(before.slice(before.lastIndexOf("{")))]).toEqual([file, false]);
    }
  }
  // A confirmation (an app's whole ask among them) opens with its Cancel in hand, or the field its name is typed in: Enter
  // is never its yes, and its yes says nothing of the key.
  const dialog = await Bun.file(`${src}ui/dialog.ts`).text();
  expect(dialog.slice(dialog.indexOf("export function confirmAction("))).toContain("initialFocus: () => typed ?? cancel,");
  expect(dialog).not.toContain("data-keeps");
  const shell = await Bun.file(`${src}shell.ts`).text();
  const sendForm = shell.slice(shell.indexOf("function sendForm("), shell.indexOf("\n  }\n", shell.indexOf("function sendForm(")));
  expect(sendForm).toContain("[data-keeps]");
  expect(sendForm).not.toMatch(/\.primary|type=submit|requestSubmit/);
});
