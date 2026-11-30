import { expect, test } from "bun:test";
import { z } from "zod";
import type { Apps } from "../src/apps.ts";
import type { AuthServer, Grant } from "../src/auth-server.ts";
import { serveMcp } from "../src/mcp-remote.ts";

/* What a request makes a reader recurse past its stack (a RangeError) is the request's fault: a 400, never a 500. */

test("a RangeError while a request is answered is a 400, and nothing is thrown out of the endpoint", async () => {
  const grant = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", scopes: ["mind:read"] } as unknown as Grant;
  const auth = { verify: () => ({ ok: true, grant }), resourceMetadataUrl: () => "https://node.example.test/.well-known/oauth-protected-resource/mcp" } as unknown as AuthServer;
  const apps = { on: () => true, count: () => { throw new RangeError("Maximum call stack size exceeded"); } } as unknown as Apps;
  const answer = await serveMcp(new Request("https://node.example.test/mcp", { method: "POST", headers: { authorization: `Bearer apa_${"A".repeat(43)}`, "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }), {
    auth,
    apps,
    origin: () => "https://node.example.test",
    version: "0.1.0",
    toolsOf: () => [],
    api: () => ({ call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) }),
    policy: () => "",
  });
  expect(answer.status).toBe(400);
});

/* 2026-07-28's rules, over the endpoint itself: its headers held to its body, its methods and its error codes. */

const PV = "io.modelcontextprotocol/protocolVersion";
const META = { [PV]: "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const POLICY = "invincible://policy";

function endpoint() {
  const grant = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", scopes: ["mind:read"] } as unknown as Grant;
  const deps = {
    auth: { verify: () => ({ ok: true, grant }), resourceMetadataUrl: () => "https://node.example.test/x" } as unknown as AuthServer,
    apps: { on: () => true, count: () => null, spendRefusal: () => null, record: () => {} } as unknown as Apps,
    origin: () => "https://node.example.test",
    version: "0.1.0",
    toolsOf: () => [{ name: "ledger", title: "Ledger", description: "d", input: {}, routes: [], run: async () => "said" }],
    api: () => ({ call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) }),
    policy: () => "the policy",
  };
  return async (method: string, params: Record<string, unknown> = {}, headers: Record<string, string | null> = {}) => {
    const all: Record<string, string | null> = { authorization: `Bearer apa_${"A".repeat(43)}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers };
    const answer = await serveMcp(new Request("https://node.example.test/mcp", { method: "POST", headers: Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== null)), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { _meta: META, ...params } }) }), deps);
    const body = (await answer.json()) as { result?: Record<string, any>; error?: { code: number; data?: any } };
    return { status: answer.status, code: body.error?.code, data: body.error?.data, result: body.result };
  };
}

test("a header that is missing, or isn't what the body says, is a HeaderMismatch", async () => {
  const ask = endpoint();
  for (const [name, answer] of [
    ["no version", await ask("tools/list", {}, { "mcp-protocol-version": null })],
    ["another version", await ask("tools/list", {}, { "mcp-protocol-version": "2025-11-25" })],
    ["no method", await ask("tools/list", {}, { "mcp-method": null })],
    ["another method", await ask("tools/list", {}, { "mcp-method": "tools/call" })],
    ["no name", await ask("tools/call", { name: "ledger", arguments: {} })],
    ["another name", await ask("tools/call", { name: "ledger", arguments: {} }, { "mcp-name": "recall" })],
    ["no name for a resource", await ask("resources/read", { uri: POLICY })],
    ["bad base64", await ask("tools/call", { name: "ledger", arguments: {} }, { "mcp-name": "=?base64?%%%?=" })],
  ] as const) expect([name, answer.status, answer.code]).toEqual([name, 400, -32020]);
});

test("a name carried in base64 is decoded before it is compared", async () => {
  const ask = endpoint();
  const encoded = `=?base64?${Buffer.from("ledger").toString("base64")}?=`;
  expect((await ask("tools/call", { name: "ledger", arguments: {} }, { "mcp-name": encoded })).result).toMatchObject({ resultType: "complete", content: [{ type: "text", text: "said" }] });
  expect((await ask("resources/read", { uri: POLICY }, { "mcp-name": POLICY })).result?.contents[0].text).toBe("the policy");
});

test("what this revision removed or renamed: ping is no method, a resource that isn't there is an invalid parameter", async () => {
  const ask = endpoint();
  expect(await ask("ping")).toMatchObject({ status: 404, code: -32601 });
  expect(await ask("resources/read", { uri: "invincible://nowhere" }, { "mcp-name": "invincible://nowhere" })).toMatchObject({ code: -32602 });
  expect(await ask("tools/call", { name: "nothing", arguments: {} }, { "mcp-name": "nothing" })).toMatchObject({ code: -32602 });
});

test("its versions: discover names the one it serves without a handshake; an unknown one is told what is spoken; an older one is served as the older era", async () => {
  const ask = endpoint();
  expect((await ask("server/discover")).result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"], cacheScope: "private" });
  const unknown = await ask("tools/list", { _meta: { ...META, [PV]: "2027-01-01" } }, { "mcp-protocol-version": "2027-01-01" });
  expect(unknown).toMatchObject({ status: 400, code: -32022, data: { supported: ["2026-07-28", "2025-11-25", "2025-06-18"], requested: "2027-01-01" } });
  const older = await ask("tools/list", { _meta: { [PV]: "2025-11-25" } }, { "mcp-protocol-version": "2025-11-25" });
  expect(older.status).toBe(200);
  expect(older.result?.tools.map((t: { name: string }) => t.name)).toEqual(["ledger"]);
});

test("a request nests 32 levels at most, its envelope among them", async () => {
  const ask = endpoint();
  const nested = (n: number): unknown => (n === 0 ? 1 : [nested(n - 1)]);
  expect((await ask("tools/call", { name: "ledger", arguments: { x: nested(29) } }, { "mcp-name": "ledger" })).status).toBe(200);
  expect(await ask("tools/call", { name: "ledger", arguments: { x: nested(30) } }, { "mcp-name": "ledger" })).toMatchObject({ status: 400, code: -32700 });
});

// The security review of 30 November 2026, L7.
test("a call of a tool there isn't, and one whose input isn't its, are lines in the ledger in either era: by no word of theirs", async () => {
  const lines: unknown[] = [];
  const grant = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", scopes: ["mind:read"] } as unknown as Grant;
  const deps = {
    auth: { verify: () => ({ ok: true, grant }), resourceMetadataUrl: () => "https://node.example.test/x" } as unknown as AuthServer,
    apps: { on: () => true, count: () => null, spendRefusal: () => null, record: (_g: unknown, tool: { name: string } | null, name: string, outcome: string, extra: unknown) => void lines.push([tool?.name ?? null, name, outcome, extra]) } as unknown as Apps,
    origin: () => "https://node.example.test",
    version: "0.1.0",
    toolsOf: () => [{ name: "recall", title: "Recall", description: "d", input: { q: z.string() }, routes: [], run: async () => "said" }],
    api: () => ({ call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) }),
    policy: () => "",
  };
  const post = (body: Record<string, unknown>, headers: Record<string, string>) =>
    serveMcp(new Request("https://node.example.test/mcp", { method: "POST", headers: { authorization: `Bearer apa_${"A".repeat(43)}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) }), deps as never);
  const modern = (name: string, args: unknown) => post({ method: "tools/call", params: { name, arguments: args, _meta: META } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name });
  const legacy = (name: string, args: unknown) => post({ method: "tools/call", params: { name, arguments: args } }, { "mcp-protocol-version": "2025-11-25" });
  for (const call of [modern, legacy]) {
    lines.length = 0;
    await call("words-the-app-chose", {});
    await call("recall", { q: 7 });
    await call("recall", { q: "fine" });
    expect(lines).toEqual([[null, "unknown", "refused", { status: 404 }], ["recall", "recall", "refused", { status: 400 }], ["recall", "recall", "ok", {}]]);
  }
});

test("a notification is counted as a request is, and past the limit refused as one", async () => {
  let left = 2;
  const grant = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", resource: "/mcp", scopes: [] } as unknown as Grant;
  const deps = {
    auth: { verify: () => ({ ok: true, grant }), resourceMetadataUrl: () => "https://node.example.test/x" } as unknown as AuthServer,
    apps: { on: () => true, count: () => (left-- > 0 ? null : "this app reached its 2 calls a minute: try again later"), record: () => {} } as unknown as Apps,
    origin: () => "https://node.example.test",
    version: "0.1.0",
    toolsOf: () => [],
    api: () => ({ call: async <T,>() => ({}) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) }),
    policy: () => "",
  };
  const notify = (headers: Record<string, string>, meta?: unknown) =>
    serveMcp(new Request("https://node.example.test/mcp", { method: "POST", headers: { authorization: `Bearer apa_${"A".repeat(43)}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", ...(meta ? { params: { _meta: meta } } : {}) }) }), deps);
  const statuses = [(await notify({ "mcp-protocol-version": "2025-11-25" })).status, (await notify({ "mcp-protocol-version": "2026-07-28", "mcp-method": "notifications/initialized" }, META)).status, (await notify({ "mcp-protocol-version": "2025-11-25" })).status];
  expect(statuses).toEqual([202, 202, 429]);
});
