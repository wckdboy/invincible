import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { APP_RESOURCE, Apps, appTaskUnrun } from "../src/apps.ts";
import { A2A_RESOURCE } from "../src/a2a/serve.ts";
import { AuthServer, type Grant } from "../src/auth-server.ts";
import { APP_SCOPES } from "@invincible/core";
import { APP_HELD_BACK, APP_OFFERED } from "../src/apps.ts";
import { type PrimaryTool, TOOLS } from "../src/tools.ts";

/*
 * Connected apps lists every app you allowed, whatever resource its grant is for (the MCP endpoint, or an A2A endpoint
 * registered beside it), each saying which; and a consent is split as its own resource says (A2A leaves nothing waiting).
 * Over stand-ins: a registered client, no network.
 */

const ORIGIN = "https://node.example.test";
const VERIFIER = "v".repeat(48);

function world(online = new Set<string>()) {
  const db = new Database(":memory:");
  let apps: Apps | null = null;
  const auth = new AuthServer({ db, origin: () => ORIGIN, on: () => true, resources: [APP_RESOURCE], consentPath: (id) => `/#/apps/allow/${id}`, onEvent: (e) => apps?.event(e) });
  auth.register(A2A_RESOURCE);
  apps = new Apps({ db, auth, origin: () => ORIGIN, agents: () => [{ id: "ada", name: "Ada" }], online: (id) => online.has(id), ownTools: [], indexed: () => false, ledger: () => {}, notice: () => {}, clearNotice: () => {} });
  apps.setOn({ kind: "admin", device: "n_admin", scopes: ["fleet:admin", "mind:read", "chat", "mind:write", "connect", "sandbox"] }, true);
  return { auth, apps };
}

const admin = { kind: "admin" as const, device: "n_admin", scopes: ["fleet:admin", "mind:read", "chat", "mind:write", "connect", "sandbox"] as const };

async function ask(auth: AuthServer, resource: string, scope: string): Promise<string> {
  const registered = (await (await auth.handle(new Request(`${ORIGIN}/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: `App for ${resource}`, redirect_uris: ["https://app.example.test/cb"] }) }), "/oauth/register", "198.51.100.2"))!.json()) as { client_id: string };
  const query = new URLSearchParams({ response_type: "code", client_id: registered.client_id, redirect_uri: "https://app.example.test/cb", code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"), code_challenge_method: "S256", resource: `${ORIGIN}${resource}`, scope });
  const sent = (await auth.handle(new Request(`${ORIGIN}/oauth/authorize?${query}`), "/oauth/authorize", "198.51.100.2"))!;
  return sent.headers.get("location")!.split("/#/apps/allow/")[1]!;
}

test("every app is listed, an A2A grant beside an MCP one, each saying which resource it is for", async () => {
  const online = new Set<string>();
  const { auth, apps } = world(online);
  await apps.consent({ ...admin, scopes: [...admin.scopes] }, { request: await ask(auth, "/mcp", "mind:read chat"), allow: true, scopes: ["mind:read", "chat"] }, ORIGIN);
  const a2aRequest = await ask(auth, "/a2a", "chat sandbox");
  // The consent page is told what the A2A endpoint offers, and that nothing of it waits.
  expect(apps.request({ ...admin, scopes: [...admin.scopes] }, a2aRequest)).toMatchObject({ resource: { path: "/a2a", label: "A2A", answered: true }, offered: ["chat"], waits: [], asked: ["chat"], unknown: ["sandbox"] });
  expect(apps.request({ ...admin, scopes: [...admin.scopes] }, await ask(auth, "/mcp", "chat")).resource).toEqual({ path: "/mcp", label: "MCP" });
  // Of each agent, whether what it is asked there may reach the network, which it may only where you allowed it: never at MCP's. F1.
  const agentsAt = async (resource: string) => apps.request({ ...admin, scopes: [...admin.scopes] }, resource === "/a2a" ? a2aRequest : await ask(auth, resource, "chat")).agents;
  expect([await agentsAt("/a2a"), await agentsAt("/mcp")]).toEqual([[{ id: "ada", name: "Ada" }], [{ id: "ada", name: "Ada" }]]);
  online.add("ada");
  expect([await agentsAt("/a2a"), await agentsAt("/mcp")]).toEqual([[{ id: "ada", name: "Ada", online: true }], [{ id: "ada", name: "Ada" }]]);
  const a2a = await apps.consent({ ...admin, scopes: [...admin.scopes] }, { request: a2aRequest, allow: true, scopes: ["chat"], agents: ["ada"], dailyUsd: 3 }, ORIGIN);
  expect(a2a.grant).toMatchObject({ resource: { path: "/a2a", label: "A2A" }, scopes: ["chat"], waiting: [], agents: ["ada"], dailyUsd: 3 });
  const listed = (await apps.list({ ...admin, scopes: [...admin.scopes] })).grants.map((g) => [g.resource.label, g.client.name]);
  expect(listed.sort()).toEqual([["A2A", "App for /a2a"], ["MCP", "App for /mcp"]]);
});

test("an app's request to reach what isn't served any more isn't allowed, and nothing is granted", async () => {
  const { auth, apps } = world();
  let served = true;
  auth.register({ path: "/later", scopes: ["chat"], waiting: [], on: () => served });
  const request = await ask(auth, "/later", "chat");
  served = false;
  await expect(apps.consent({ ...admin, scopes: [...admin.scopes] }, { request, allow: true, scopes: ["chat"] }, ORIGIN)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("isn't served") });
  expect((await apps.list({ ...admin, scopes: [...admin.scopes] })).grants).toEqual([]);
  served = true;
  expect((await apps.consent({ ...admin, scopes: [...admin.scopes] }, { request, allow: true, scopes: ["chat"] }, ORIGIN)).grant).toMatchObject({ resource: { path: "/later" } });
});

test("an app's task runs only where it has a VM of its own: on a node that makes one, beside an agent's VM there", () => {
  expect(appTaskUnrun({ makes: true, agent: "Ada", elsewhere: null })).toBeNull();
  expect(appTaskUnrun({ makes: false, agent: "Ada", elsewhere: null })).toStartWith("an app's task needs a Linux node with Docker, to run in a VM of its own, and this node isn't one");
  expect(appTaskUnrun({ makes: true, agent: "Ada", elsewhere: "beta" })).toStartWith("Ada's VM is on beta, and an app's task runs only where its agent's VM is on the node the app is connected to");
});

test("every tool that isn't the primary's own is decided for apps, offered or held back: one added later is offered to none until it is", () => {
  const undecided = TOOLS.filter((t) => !t.own && !APP_OFFERED.has(t.name) && !APP_HELD_BACK.has(t.name)).map((t) => t.name);
  expect(undecided).toEqual([]);
  expect([...APP_OFFERED].filter((name) => APP_HELD_BACK.has(name) || TOOLS.find((t) => t.name === name)?.own !== undefined || !TOOLS.some((t) => t.name === name))).toEqual([]);
  const { apps } = world();
  const everything = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", scopes: [...APP_SCOPES], waiting: [], agents: [], dailyUsd: 100, terms: {}, client: {} } as unknown as Grant;
  const added = { name: "added_later", title: "Added later", description: "d", input: {}, routes: ["ledger"], run: async () => "" } as PrimaryTool;
  TOOLS.push(added);
  try {
    const offered = apps.tools(everything).map((t) => t.name);
    expect(offered).not.toContain("added_later");
    expect(offered.sort()).toEqual([...APP_OFFERED].sort());
  } finally {
    TOOLS.pop();
  }
});
