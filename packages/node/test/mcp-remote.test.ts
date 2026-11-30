import { expect, test } from "bun:test";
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
