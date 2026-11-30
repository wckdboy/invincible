import { expect, spyOn, test } from "bun:test";
import type { ConnectorRequestView, ConnectorView, PackageReviewView, RouteName } from "@invincible/core";
import { connectorCommand } from "../src/loop-cli.ts";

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
    { name: "search", remote: "search", description: "Find notes.", class: "read", claims: "read", hints: { readOnly: true }, params: ["query"], change: null, definition: "{}" },
    { name: "delete_note", remote: "delete_note", description: "Delete a note.", class: "delete", claims: "delete", hints: { destructive: true }, params: ["id"], change: null, definition: "{}" },
  ],
  leftOut: [],
  changes: null,
  offers: [],
  server: "notes 1.0.0",
  problem: null,
  preparedAt: 1,
  node: "box",
};

function packagesNode() {
  const asked: { name: RouteName; input: unknown }[] = [];
  const api = {
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      if (name === "connectorRegistry") return { query: "notes", servers: [{ name: "io.github.example-org/notes", title: "Notes", description: "Notes, kept and found.", version: "1.0.0", publisher: review.publisher.namespace, repository: null, website: null, status: "active", updatedAt: 1, remotes: [], packages: [{ registry: "npm", name: "@example/notes-mcp", version: "1.0.0", pinned: true, ref: "npm:@example/notes-mcp@1.0.0", args: [], env: [], needs: [] }], others: [], featured: null }], next: null, fetchedAt: 1, stale: false, pending: false, problem: null } as T;
      if (name === "reviewPackage" || name === "updatePackage") return { review } as T;
      if (name === "packageReviews") return { reviews: [review] } as T;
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
});
