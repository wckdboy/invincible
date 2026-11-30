import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorRequestView, ConnectorView, PackageReviewView, RouteName } from "@invincible/core";
import { printReview, connectorCommand } from "../src/loop-cli.ts";

/* `invincible connector requests` and `connector dismiss` at a terminal, against what the node would answer. */

const github: ConnectorRequestView = { id: "cr_AAAAAAAAAAAAAAAAAAAAAA", connector: "github", access: false, agent: "team.0a1b2c3d4e.noa", label: "GitHub", why: "To read the failing checks on your pull request.", by: "Noa", at: 1, expires: 2 };
const slack: ConnectorRequestView = { id: "cr_BBBBBBBBBBBBBBBBBBBBBB", connector: "slack", access: false, agent: "primary", label: null, why: "To post the release notes.", by: "Your agent", at: 1, expires: 2 };
const gmail: ConnectorRequestView = { id: "cr_CCCCCCCCCCCCCCCCCCCCCC", connector: "gmail", access: true, agent: "team.0a1b2c3d4e.noa", label: "Gmail", why: "To find the invoice you forwarded.", by: "Noa", at: 1, expires: 2 };

function node(requests: ConnectorRequestView[] = [github, slack]) {
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectorRequests") return { requests } as T;
      return { ok: true } as T;
    },
  };
  return { api, asked };
}

async function printed(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => void lines.push(parts.join(" ")));
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

test("what agents asked you to connect: who asked, which and why, and how to add each (one your agent ships, or as an MCP server)", async () => {
  const { api, asked } = node();
  const text = (await printed(() => connectorCommand(api, "requests", [], {}))).join("\n");
  expect(text).toContain("cr_AAAAAAAAAAAAAAAAAAAAAA  GitHub, asked by Noa");
  expect(text).toContain("why: To read the failing checks on your pull request.");
  expect(text).toContain("add it: invincible connector add github");
  expect(text).toContain("cr_BBBBBBBBBBBBBBBBBBBBBB  slack, asked by your agent");
  expect(text).toContain("invincible connector add slack --mcp <url>");
  expect(text).toContain("invincible connector dismiss <id>");
  expect(asked.map((a) => a.name)).toEqual(["connectorRequests"]);
});

test("what a server says is printed plain: nothing in it steers your terminal (the review of 30 November 2026)", async () => {
  const osc = "\u001b]52;c;ZXZpbA==\u0007";
  const answers: Record<string, unknown> = {
    connectorResources: { servers: [{ connector: "srv", label: "Server", resources: [{ uri: `x:${osc}`, name: `n${osc}`, title: `t\u202e${osc}`, description: `d${osc}`, mimeType: null, size: null }], templates: [{ uriTemplate: `x:{id}${osc}`, name: `n${osc}`, title: null, description: `d${osc}`, mimeType: null }], problem: `p${osc}` }] },
    readConnectorResource: { connector: "srv", uri: "x:y", file: { name: "n", type: "text/plain", text: `hi ${osc} there\u001b[2J\r`, truncated: false } },
    connectorPrompts: { servers: [{ connector: "srv", label: "Server", prompts: [{ name: `p${osc}`, title: null, description: `d${osc}`, arguments: [{ name: `a${osc}`, description: null, required: true }] }], problem: null }] },
    getConnectorPrompt: { connector: "srv", name: "p", description: `d${osc}`, text: `words ${osc}\u001b[2J`, files: [{ name: `f${osc}`, type: "text/plain", text: "t", truncated: false }] },
  };
  const { api } = node();
  const errors: string[] = [];
  const error = console.error;
  console.error = (line: unknown) => void errors.push(String(line));
  try {
    const out: string[] = [];
    // (What it was installed as, its tools in short, one of them whole: an older node's connector, or another node's, may hold any of it.)
    const C1 = "\u009b31m\u202e";
    const held = { id: "srv", label: "Server", url: "https://srv.example.test/mcp", installed: true, key: "ready", oauth: { provider: "mcp", wants: [`w${osc}${C1}`] }, problem: `p${osc}${C1}`, tools: [{ name: "t", params: { [`p${osc}${C1}`]: { type: `ty${osc}${C1}`, required: true } }, asks: false, class: "read", description: `d${osc}${C1}`, hints: {} }] };
    Object.assign(answers, {
      connectors: { connectors: [held] },
      connectorRequests: { requests: [] },
      connectorTool: { connector: "srv", tool: "t", asks: false, class: "read", changed: false, description: `d${osc}${C1}\nsecond`, input: { [`a${osc}${C1}`]: `v${osc}${C1}` } },
      refreshConnector: { connector: held, discovered: { server: `srv${osc}${C1}`, protocol: null, tools: 1, needsKey: false, added: [`n${osc}${C1}`], changed: [`c${osc}${C1}`], removed: [`r${osc}${C1}`], skipped: 0 } },
    });
    for (const [sub, rest] of [["refresh", ["srv"]], ["tools", ["srv"]], ["tools", ["srv", "t"]], ["ls", []]] as const) out.push(...(await printed(() => connectorCommand({ ...api, call: async <T,>(name: RouteName) => (answers[name] ?? answers.refreshConnector) as T }, sub, [...rest], {}))));
    expect(out.length).toBeGreaterThan(6);
    for (const [sub, rest] of [["resources", []], ["read", ["srv", "x:y"]], ["prompts", []], ["prompt", ["srv", "p"]]] as const) out.push(...(await printed(() => connectorCommand({ ...api, call: async <T,>(name: RouteName) => answers[name] as T }, sub, [...rest], {}))));
    // (Its own colours are this terminal's: ESC [ … m, nothing else.)
    const left = [...out, ...errors].join("\n").replace(/\u001b\[[0-9;]*m/g, "");
    expect(left).toContain("there");
    expect([...left].filter((c) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/.test(c))).toEqual([]);
  } finally {
    console.error = error;
  }
});

test("letting agents read what a server offers besides its tools, and stopping them", async () => {
  const { api, asked } = node();
  const call = async <T,>(name: RouteName, input?: unknown) => (asked.push({ name, input }), { connector: { label: "Server" } } as T);
  expect((await printed(() => connectorCommand({ ...api, call }, "reads", ["srv", "on"], {}))).join("\n")).toContain("Your agents may read Server's resources");
  expect((await printed(() => connectorCommand({ ...api, call }, "reads", ["srv", "off"], {}))).join("\n")).toContain("is yours alone to read");
  expect(asked.slice(-2).map((a) => a.input)).toEqual([{ id: "srv", agents: true }, { id: "srv", agents: false }]);
  await expect(connectorCommand(api, "reads", ["srv"], {})).rejects.toThrow("usage: invincible connector reads <id> on|off");
});

test("with none asked it says so; dismissing one sends its id and adds nothing", async () => {
  const { api, asked } = node([]);
  expect((await printed(() => connectorCommand(api, "requests", [], {}))).join("\n")).toContain("No agent is asking for a connector");
  expect((await printed(() => connectorCommand(api, "dismiss", [github.id], {}))).join("\n")).toContain("Nothing was added");
  expect(asked.at(-1)).toEqual({ name: "dismissConnectorRequest", input: { id: github.id } });
  await expect(connectorCommand(api, "dismiss", [], {})).rejects.toThrow(/usage: invincible connector dismiss <request id>/);
});

test("an agent asking to use one that's your agent's alone: who, which and why, and the line that lets them", async () => {
  const { api, asked } = node([gmail]);
  const text = (await printed(() => connectorCommand(api, "requests", [], {}))).join("\n");
  expect(text).toContain("cr_CCCCCCCCCCCCCCCCCCCCCC  Gmail, Noa asks to use it");
  expect(text).toContain("let them: invincible connector allow gmail team.0a1b2c3d4e.noa");
  await printed(() => connectorCommand({ ...api, call: async <T,>(name: RouteName, input?: unknown) => (asked.push({ name, input }), { connector: { label: "Gmail" } } as T) }, "allow", ["gmail", "team.0a1b2c3d4e.noa"], {}));
  expect(asked.at(-1)).toEqual({ name: "setConnectorAccess", input: { id: "gmail", agent: "team.0a1b2c3d4e.noa", allow: true } });
});


test("signing in at a terminal: the app's secret is asked for hidden, never a flag; the page or the code is shown, and it waits till you're in", async () => {
  const states = ["signed-out", "signed-out", "ready"];
  const asked: { name: RouteName; input: unknown }[] = [];
  const view = (key: string) => ({ id: "gmail", label: "Gmail", installed: true, key, oauth: { provider: "google", account: key === "ready" ? "you@example.com" : null } });
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectors") return { connectors: [view(states.length > 1 ? states.shift()! : states[0]!)] } as T;
      if (name === "oauthStart") return { flow: "code", url: "https://accounts.example.test/auth?state=abc" } as T;
      return { connector: view("signed-out") } as T;
    },
  };
  const hidden: string[] = [];
  const app = await printed(() => connectorCommand(api, "app", ["gmail"], { "client-id": "client-id.apps.example" }, async (prompt) => (hidden.push(prompt), "test-secret-FAKE")));
  expect(hidden).toEqual(["Its client secret (hidden): "]);
  expect(asked.find((a) => a.name === "setOAuthApp")?.input).toEqual({ connector: "gmail", client: "client-id.apps.example", secret: "test-secret-FAKE" });
  expect(app.join("\n")).not.toContain("test-secret-FAKE");
  const signin = await printed(() => connectorCommand(api, "signin", ["gmail"], { redirect: "https://keep.example.test/oauth/callback" }, undefined, async () => {}));
  expect(signin.join("\n")).toContain("https://accounts.example.test/auth?state=abc");
  expect(signin.at(-1)).toBe("Signed in as you@example.com.");
  expect(asked.find((a) => a.name === "oauthStart")?.input).toEqual({ connector: "gmail", redirect: "https://keep.example.test/oauth/callback" });
  const out = await printed(() => connectorCommand(api, "signout", ["gmail"], {}));
  expect(out.join("\n")).toContain("Signed out of Gmail");
});

test("whose sign-in it is, where a server names it, is said before its page is", async () => {
  const api = {
    async call<T>(name: RouteName): Promise<T> {
      if (name === "oauthStart") return { flow: "code", url: "https://auth.example.test/a?state=abc", at: "auth.example.test", said: "Issues (mcp.example.test) signs you in at auth.example.test.\u001b[2J Go on only if that is who you mean to sign in to: what you allow there is given to mcp.example.test." } as T;
      return { connectors: [{ id: "issues", label: "Issues", key: "ready", oauth: { provider: "mcp" } }] } as T;
    },
  };
  const out = await printed(() => connectorCommand(api, "signin", ["issues"], { redirect: "https://keep.example.test/oauth/callback" }, undefined, async () => {}));
  expect(out[0]).toContain("Issues (mcp.example.test) signs you in at auth.example.test.[2J Go on only if that is who you mean to sign in to");
  expect(out[1]).toContain("https://auth.example.test/a?state=abc");
});

test("a hosted MCP server from the library at a terminal: added by its id, its sign-in next with no app of yours, and ls and signout say so", async () => {
  const linear = { id: "linear", label: "Linear", kind: "mcp", url: "https://mcp.linear.app/mcp", origin: "https://mcp.linear.app", installed: true, key: "missing", secret: "linear", oauth: { provider: "mcp", account: null }, tools: [], problem: null } as unknown as ConnectorView;
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "setConnector") return { connector: linear, discovered: { server: null, tools: 0, needsKey: false, needsSignIn: true, added: [], changed: [], removed: [], skipped: 0 } } as T;
      if (name === "connectors") return { connectors: [linear] } as T;
      if (name === "connectorRequests") return { requests: [] } as T;
      if (name === "oauthSignOut") return { connector: { ...linear, key: "signed-out" } } as T;
      return { ok: true } as T;
    },
  };
  const added = (await printed(() => connectorCommand(api, "add", ["linear"], {}))).join("\n");
  expect(asked[0]).toEqual({ name: "setConnector", input: { id: "linear" } });
  expect(added).toContain("invincible connector signin linear --redirect");
  expect(added).not.toContain("connector app");
  const listed = (await printed(() => connectorCommand(api, "ls", [], {}))).join("\n");
  expect(listed).toContain("not signed in: invincible connector signin linear");
  expect(listed).not.toContain("needs your app");
  const out = (await printed(() => connectorCommand(api, "signout", ["linear"], {}))).join("\n");
  expect(out).toContain("Signed out of Linear");
  expect(out).not.toContain("app you registered");
});


// Your word, 27 November 2026: a tool the catalog has added widens what a connector does, so only you add it.
test("a connector's new tools at a terminal: listed as yours to add, and added one by one on your word, by the one route for it", async () => {
  const tool = (name: string) => ({ name, description: `${name}.`, method: "POST", path: "/x", class: "outward", asks: true, params: {} });
  let github = { id: "github", label: "GitHub", kind: "http", url: null, origin: "https://api.github.com", installed: true, key: "ready", secret: "github", keyHelp: null, needsOrigin: false, problem: null, tools: [tool("issue.create")], access: null, oauth: null, private: false, newTools: ["merge"] } as unknown as ConnectorView;
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectors") return { connectors: [github] } as T;
      if (name === "addConnectorTools") {
        github = { ...github, tools: [...github.tools, tool("merge")], newTools: [] } as unknown as ConnectorView;
        return { connector: github, added: (input as { tools: string[] }).tools } as T;
      }
      return { ok: true } as T;
    },
  };
  const listed = (await printed(() => connectorCommand(api, "tools", ["github"], {}))).join("\n");
  expect(listed).toContain("New in the catalog, yours to add (nothing adds one by itself): merge. Add one: invincible connector tools github --add merge");
  const added = (await printed(() => connectorCommand(api, "tools", ["github"], { add: "merge" }))).join("\n");
  expect(asked.at(-1)).toEqual({ name: "addConnectorTools", input: { id: "github", tools: ["merge"] } });
  expect(added).toContain("Added to GitHub: merge. Its other tools are as they were, and your standing orders over them stand.");
  expect((await printed(() => connectorCommand(api, "tools", ["github"], {}))).join("\n")).not.toContain("New in the catalog");
  await expect(connectorCommand(api, "tools", [], { add: "merge" })).rejects.toThrow(/invincible connector tools <id> --add <tool>/);
});

/* A package's MCP server at a terminal: found in the registry, its review read whole, your yes naming that review. */

const review: PackageReviewView = {
  id: "notes",
  review: "R".repeat(43),
  kind: "new",
  label: "Notes",
  description: "Notes, kept and found.",
  package: { registry: "npm", name: "@example/notes-mcp", version: "1.0.0", digest: `sha512-${"A".repeat(86)}==`, lock: { digest: "L".repeat(43), packages: 12 }, command: "notes-mcp", args: ["stdio"], env: { NOTES_KEY: { secret: "notes.NOTES_KEY" } }, reach: ["https://api.example.test"] },
  publisher: { registry: "npm", maintainers: ["example-maintainer"], namespace: { namespace: "io.github.example-org", verified: "github", who: "example-org" } },
  origin: "https://notes.npm-000000000000.package.invalid",
  tools: [
    { name: "search", remote: "search", description: "Find notes.", class: "outward", claims: "read", hints: { readOnly: true }, params: ["query"], change: null, definition: JSON.stringify({ name: "search", description: "Find notes.", inputSchema: { type: "object" } }, null, 2), pin: "p".repeat(43) },
    { name: "delete_note", remote: "delete_note", description: "Delete a note.", class: "delete", claims: "delete", hints: { destructive: true }, params: ["id"], change: null, definition: "{}", pin: "q".repeat(43) },
  ],
  leftOut: [],
  changes: null,
  offers: [],
  server: "notes 1.0.0",
  runs: null,
  problem: null,
  preparedAt: 1,
  node: "box",
};

function packagesNode(shown: PackageReviewView = review) {
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectorRegistry") return { query: "notes", servers: [{ name: "io.github.example-org/notes", title: "Notes", description: "Notes, kept and found.", version: "1.0.0", publisher: review.publisher.namespace, repository: null, website: null, status: "active", updatedAt: 1, remotes: [], packages: [{ registry: "npm", name: "@example/notes-mcp", version: "1.0.0", pinned: true, ref: "npm:@example/notes-mcp@1.0.0", args: [], env: [], needs: [] }], others: [], featured: null }], next: null, fetchedAt: 1, stale: false, pending: false, problem: null } as T;
      if (name === "reviewPackage" || name === "updatePackage") return { review: shown } as T;
      if (name === "packageReviews") return { reviews: [shown] } as T;
      if (name === "approvePackage") return { connector: { id: "notes", label: "Notes", tools: [{ asks: false }, { asks: true }], package: { registry: "npm", name: "@example/notes-mcp", version: "1.0.0", env: [{ name: "NOTES_KEY", secret: "notes.NOTES_KEY", optional: false, state: "missing" }] } } } as T;
      return { ok: true } as T;
    },
  };
  return { api, asked };
}

test("the registry searched: each server's publisher as the registry checked it, and how it is added", async () => {
  const { api, asked } = packagesNode();
  const text = (await printed(() => connectorCommand(api, "search", ["notes"], {}))).join("\n");
  expect(text).toContain("io.github.example-org/notes");
  expect(text).toContain("by GitHub example-org (checked by the registry) · npm");
  expect(text).toContain("invincible connector add notes --registry io.github.example-org/notes");
  expect(asked[0]).toEqual({ name: "connectorRegistry", input: { query: "notes" } });
});

test("a package added is a review first: its pin, publisher, reach, env and tools, and the line that approves exactly it", async () => {
  const { api, asked } = packagesNode();
  const text = (await printed(() => connectorCommand(api, "add", ["notes"], { package: "npm:@example/notes-mcp@1.0.0", env: ["NOTES_KEY=notes.NOTES_KEY"], reach: ["https://api.example.test"], "idle-minutes": "5" }))).join("\n");
  expect(asked[0]).toEqual({ name: "reviewPackage", input: { id: "notes", ref: "npm:@example/notes-mcp@1.0.0", env: { NOTES_KEY: { secret: "notes.NOTES_KEY" } }, reach: ["https://api.example.test"], limits: { idleMinutes: 5 } } });
  for (const line of ["package    npm:@example/notes-mcp@1.0.0", "registry name io.github.example-org (checked by GitHub: example-org)", `digest     sha512-${"A".repeat(86)}==`, "lock       " + "L".repeat(43) + " · 12 packages", "env        NOTES_KEY ← vault notes.NOTES_KEY", "reach      https://api.example.test, through the node's proxy alone", "delete_note", "asks you", `invincible connector review notes --approve ${"R".repeat(43)}`]) {
    expect([line, text.includes(line)]).toEqual([line, true]);
  }
  // From the registry, by its name and version.
  await printed(() => connectorCommand(api, "add", ["notes"], { registry: "io.github.example-org/notes@1.0.0", from: "npm" }));
  expect(asked.at(-1)).toEqual({ name: "reviewPackage", input: { id: "notes", server: { name: "io.github.example-org/notes", version: "1.0.0", registry: "npm" } } });
  // A value typed for its env is refused: env values come from the vault.
  await expect(connectorCommand(api, "add", ["notes"], { package: "npm:@example/notes-mcp@1.0.0", env: ["NOTES_KEY"] })).rejects.toThrow(/values come from the vault/);
});

test("your yes names the review you read; what it still needs is said after", async () => {
  const { api, asked } = packagesNode();
  await expect(connectorCommand(api, "review", ["notes"], { approve: true })).rejects.toThrow(/takes the review's digest/);
  const text = (await printed(() => connectorCommand(api, "review", ["notes"], { approve: "R".repeat(43), class: ["delete_note=delete"] }))).join("\n");
  expect(asked.at(-1)).toEqual({ name: "approvePackage", input: { id: "notes", review: "R".repeat(43), classes: { delete_note: "delete" } } });
  expect(text).toContain("Installed Notes: npm:@example/notes-mcp 1.0.0, 2 tools (1 ask you, 1 run freely).");
  expect(text).toContain("invincible secret set notes.NOTES_KEY --connector notes");
  expect((await printed(() => connectorCommand(api, "review", ["notes"], {}))).join("\n")).toContain("Review of notes (new): Notes");
  await printed(() => connectorCommand(api, "update", ["notes"], { version: "1.1.0" }));
  expect(asked.at(-1)).toEqual({ name: "updatePackage", input: { id: "notes", version: "1.1.0" } });
  // What you change of yours goes with it.
  await printed(() => connectorCommand(api, "update", ["notes"], { arg: ["--all"], env: ["NOTES_KEY=notes.OTHER"], reach: ["https://api.example.test"] }));
  expect(asked.at(-1)).toEqual({ name: "updatePackage", input: { id: "notes", args: ["--all"], env: { NOTES_KEY: { secret: "notes.OTHER" } }, reach: ["https://api.example.test"] } });
  // Its claims taken for the tools you haven't classed, in one word of yours.
  await printed(() => connectorCommand(api, "review", ["notes"], { approve: "R".repeat(43), claims: true, class: ["delete_note=delete"] }));
  expect(asked.at(-1)).toEqual({ name: "approvePackage", input: { id: "notes", review: "R".repeat(43), classes: { search: "read", delete_note: "delete" } } });
});

test("a review says all that is another thing than you reviewed before, by name, and what isn't kept; one tool is read whole", async () => {
  const update: PackageReviewView = {
    ...review,
    kind: "update",
    tools: [{ ...review.tools[0]!, class: "read", change: "changed" }, { ...review.tools[1]!, change: "added" }],
    leftOut: [{ name: "huge", why: "its definition is over 32 KB" }],
    changes: { version: ["1.0.0", "1.1.0"], digest: true, lock: true, command: ["notes", "notes-mcp"], args: [[], ["stdio"]], limits: true, reach: { added: ["https://api.example.test"], removed: [] }, env: { added: ["NEW_KEY"], removed: ["OLD_KEY"], changed: ["NOTES_KEY"] }, added: ["delete_note"], changed: ["search"], removed: ["gone"] },
    offers: ["arguments: --all", "NOTES_WORKSPACE, which it says it needs"],
  };
  const { api } = packagesNode(update);
  const text = (await printed(() => connectorCommand(api, "review", ["notes"], {}))).join("\n");
  for (const line of ["version 1.0.0 → 1.1.0", "a new digest", "new dependencies", "command notes → notes-mcp", "arguments, from none:", "\"stdio\"", "its caps", "reaches https://api.example.test too", "env NEW_KEY added", "env OLD_KEY gone", "env NOTES_KEY from another secret, or no longer optional as it was", "new tools: delete_note", "tools that aren't what you reviewed: search", "tools gone: gone", "not kept: huge (its definition is over 32 KB)", "arguments: --all", "NOTES_WORKSPACE, which it says it needs", "(changed)", "(added)", "--tool <name>"]) expect([line, text.includes(line)]).toEqual([line, true]);
  const whole = (await printed(() => connectorCommand(api, "review", ["notes"], { tool: "search" }))).join("\n");
  expect(whole).toContain(update.tools[0]!.definition);
  await expect(connectorCommand(api, "review", ["notes"], { tool: "nope" })).rejects.toThrow(/has no tool nope/);
});

test("every argument of a package's command is printed whole, however long and however many, what an update changes and what is suggested too", async () => {
  const args = Array.from({ length: 5 }, (_, i) => `--part-${i}=${String(i).repeat(380)}end${i}`);
  const { api } = packagesNode({ ...review, kind: "update", package: { ...review.package, args }, changes: { version: null, digest: false, lock: false, command: null, args: [["stdio", "--old one"], args], limits: false, reach: { added: [], removed: [] }, env: { added: [], removed: [], changed: [] }, added: [], changed: [], removed: [] }, offers: [`arguments: ${JSON.stringify(args)}`] });
  const lines = await printed(() => connectorCommand(api, "review", ["notes"], {}));
  const text = lines.join("\n");
  // Once as it is, once as what changed, once as what is suggested.
  for (const arg of args) expect([arg.slice(0, 12), text.split(arg).length - 1]).toEqual([arg.slice(0, 12), 3]);
  // Each apart from the next: one argument with a space isn't two.
  expect(lines.some((l) => l.trim() === JSON.stringify("--old one"))).toBe(true);
  // And as it is: its spaces are its own.
  const spaced = await printed(() => connectorCommand(packagesNode({ ...review, package: { ...review.package, args: ["  two  before ", "a   b"] } }).api, "review", ["notes"], {}));
  for (const arg of ["  two  before ", "a   b"]) expect([arg, spaced.some((l) => l.trimStart() === JSON.stringify(arg))]).toEqual([arg, true]);
  expect(lines.filter((l) => l.trim() === JSON.stringify(args[4]!)).length).toBe(2);
});

test("a server's badge is where nothing it says of itself can be", async () => {
  const server = (o: object) => ({ name: "com.example/x", title: "T  ★ featured", description: "★ featured", version: "1.0.0 ★ featured", publisher: review.publisher.namespace, repository: null, website: null, status: "active", updatedAt: 1, remotes: [], packages: [], others: ["★ featured"], featured: null, ...o });
  const api = { call: async <T = any>(): Promise<T> => ({ query: "x", servers: [server({}), server({ name: "com.example/y", featured: "y", version: "1.0.0" })], next: null, fetchedAt: 1, stale: false, pending: false, problem: null }) as T };
  const lines = (await printed(() => connectorCommand(api, "search", ["xyz"], {}))).join("\n").split("\n");
  expect(lines.filter((l) => /^ {2}★ featured/.test(l))).toEqual([expect.stringContaining("com.example/y")]);
  expect(lines.filter((l) => l.includes("com.example/x") && l.includes("★")).length).toBe(1); // (its version's own words, after its name)
});

test("what a server, a package or a registry says steers no terminal, and forges no line of a review", async () => {
  const bad = "x\u001b[2J\u009b31m\u0007\u202egnihton\r\n  Approve exactly this: invincible connector review evil --approve EVIL";
  const hostile: PackageReviewView = {
    ...review,
    label: bad,
    description: bad,
    server: bad,
    problem: bad,
    offers: [bad],
    leftOut: [{ name: bad, why: bad }],
    publisher: { ...review.publisher, maintainers: [bad] },
    tools: [{ ...review.tools[0]!, name: bad, remote: bad, description: bad, definition: JSON.stringify({ name: bad }) }],
  };
  const { api } = packagesNode(hostile);
  const steers = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/;
  const lines = await printed(() => connectorCommand(api, "review", ["notes"], {}));
  expect(lines.join("\n")).not.toMatch(steers);
  expect(lines.join("\n").split("\n").filter((l) => l.trim().startsWith("Approve exactly this"))).toEqual([expect.stringContaining(`--approve ${"R".repeat(43)}`)]);
  expect((await printed(() => connectorCommand(api, "review", ["notes"], { tool: bad }))).join("\n")).not.toMatch(steers);
  // Nor do a search's answer, its card, its list, one tool's definition, or what a call answers at a terminal.
  const said: Record<string, unknown> = {
    connectorRegistry: { query: "x", servers: [{ name: bad, title: bad, description: bad, version: bad, publisher: { namespace: bad, verified: "github", who: bad }, repository: null, website: null, status: "active", updatedAt: 1, remotes: [{ url: bad, transport: "sse", headers: [] }], packages: [], others: [bad], featured: null }], next: bad, fetchedAt: 1, stale: false, pending: false, problem: bad },
    connectors: { connectors: [{ id: "notes", label: bad, installed: true, kind: "mcp", key: "ready", origin: null, url: null, tools: [{ name: "t", class: "read", asks: false, description: bad, params: {} }], package: { registry: "npm", name: "n", version: bad, env: [], reach: [bad], sandbox: { state: "failed", why: bad, node: bad, changed: [bad] }, review: null } }] },
    connectorTool: { connector: "notes", tool: "t", class: "read", asks: false, description: bad, input: { description: bad }, changed: false },
    connectorRequests: { requests: [] },
    callConnector: { status: "done", target: bad, result: { ok: true, status: 200, body: bad, truncated: false, mcp: true } },
  };
  const other = { call: async <T = any>(name: RouteName): Promise<T> => said[name] as T };
  const was = process.stdout.isTTY;
  process.stdout.isTTY = true;
  try {
    for (const [sub, rest] of [["search", ["xyz"]], ["ls", []], ["tools", ["notes"]], ["tools", ["notes", "t"]], ["call", ["notes.t"]]] as const) expect([sub, (await printed(() => connectorCommand(other, sub, [...rest], {}))).join("\n")]).toEqual([sub, expect.not.stringMatching(steers)]);
  } finally {
    process.stdout.isTTY = was;
  }
});

test("an image's review at a terminal says what it runs, each part whole, and what of it your arguments take the place of", async () => {
  const runs = { entrypoint: ["/app/run", "two words"], cmd: ["serve", ""], env: [{ name: "PATH", value: "/usr/bin" }, { name: "NODE_OPTIONS", value: "--require /hook.js\u001b[2J" }] };
  const image: PackageReviewView = { ...review, package: { registry: "oci", name: "ghcr.io/example/notes", version: "1.0.0", digest: `sha256:${"a".repeat(64)}`, args: [], env: {}, reach: [] }, runs };
  const said = (await printed(() => Promise.resolve(printReview(image)))).join("\n");
  for (const line of ["runs       its Entrypoint:", '"/app/run"', '"two words"', "then its Cmd:", '"serve"', '""', "sets       PATH=/usr/bin", "NODE_OPTIONS=--require /hook.js"]) expect(said).toContain(line);
  expect(said).not.toContain("\u001b[2J");
  const given = (await printed(() => Promise.resolve(printReview({ ...image, package: { ...image.package, args: ["mine"] } })))).join("\n");
  expect(given).toContain("(its Cmd isn't run: your arguments are)");
  expect(given).not.toContain('"serve"');
  expect((await printed(() => Promise.resolve(printReview({ ...image, runs: { entrypoint: [], cmd: [], env: [] } })))).join("\n")).toContain("runs       nothing its image says");
});

test("an MCP server's resources and prompts at a terminal: listed, one read, one taken with your arguments", async () => {
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectorResources") return { servers: [{ connector: "tracker", label: "Tracker", resources: [{ uri: "issue://7", name: "issue-7", title: "Issue 7", description: "Login fails", mimeType: null, size: null }], templates: [{ uriTemplate: "issue://{id}", name: "issue", title: null, description: null, mimeType: null }], problem: null }, { connector: "docs", label: "Docs", resources: [], templates: [], problem: "isn't signed in" }] } as T;
      if (name === "readConnectorResource") return { connector: "tracker", uri: "issue://7", file: { name: "issue://7", type: "text/plain", text: "Login fails on Safari.", truncated: false } } as T;
      if (name === "connectorPrompts") return { servers: [{ connector: "tracker", label: "Tracker", prompts: [{ name: "triage", title: "Triage", description: "Sort new issues.", arguments: [{ name: "team", description: null, required: true }, { name: "since", description: null, required: false }] }], problem: null }] } as T;
      if (name === "getConnectorPrompt") return { connector: "tracker", name: "triage", description: null, text: "Sort web's new issues.", files: [] } as T;
      return {} as T;
    },
  };
  const listed = (await printed(() => connectorCommand(api, "resources", [], {}))).join("\n");
  expect(listed).toContain("issue://7");
  expect(listed).toContain("issue://{id}");
  expect(listed).toContain("isn't signed in");
  expect((await printed(() => connectorCommand(api, "read", ["tracker", "issue://7"], {}))).join("\n")).toBe("Login fails on Safari.");
  expect(asked.at(-1)).toEqual({ name: "readConnectorResource", input: { connector: "tracker", uri: "issue://7" } });
  expect((await printed(() => connectorCommand(api, "prompts", ["tracker"], {}))).join("\n")).toContain("triage team [since]");
  expect((await printed(() => connectorCommand(api, "prompt", ["tracker", "triage"], { arg: ["team=web"] }))).join("\n")).toBe("Sort web's new issues.");
  expect(asked.at(-1)).toEqual({ name: "getConnectorPrompt", input: { connector: "tracker", name: "triage", args: { team: "web" } } });
  await expect(connectorCommand(api, "read", ["tracker"], {})).rejects.toThrow(/usage: invincible connector read/);
});

test("a call's answer nested 20,000 deep is printed as it came, at once, never expanded", async () => {
  const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
  const api = {
    async call<T>(name: RouteName): Promise<T> {
      if (name === "connectors") return { connectors: [] } as T;
      return { status: "done", target: "mcp deep {}", result: { ok: true, status: 200, body: deep, truncated: false, mcp: true } } as T;
    },
  };
  const quiet = spyOn(console, "error").mockImplementation(() => {});
  try {
    const started = performance.now();
    expect((await printed(() => connectorCommand(api, "call", ["tracker.deep"], {}))).join("\n")).toBe(deep);
    expect(performance.now() - started).toBeLessThan(500);
  } finally {
    quiet.mockRestore();
  }
});

test("a resource saved to a file, or piped, is what its server gave: its tabs and its spacing too", async () => {
  const text = "name\tcount\n\tone\u00a0two  \t3\n";
  const { api } = node();
  const read = { ...api, call: async <T,>() => ({ connector: "srv", uri: "x:y", file: { name: "n", type: "text/plain", text, truncated: false } }) as T };
  const dir = mkdtempSync(join(tmpdir(), "inv-read-"));
  try {
    const out = join(dir, "table.tsv");
    await connectorCommand(read as never, "read", ["srv", "x:y"], { out });
    expect(readFileSync(out, "utf8")).toBe(text);
    expect((await printed(() => connectorCommand(read as never, "read", ["srv", "x:y"], {}))).join("\n")).toBe(text);
    // (At a terminal it is plain, as all the rest is.)
    const tty = process.stdout.isTTY;
    process.stdout.isTTY = true;
    try {
      expect((await printed(() => connectorCommand(read as never, "read", ["srv", "x:y"], {}))).join("\n")).toBe("name count\n one two   3\n");
      await connectorCommand(read as never, "read", ["srv", "x:y"], { out });
      expect(readFileSync(out, "utf8")).toBe(text);
    } finally {
      process.stdout.isTTY = tty;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
