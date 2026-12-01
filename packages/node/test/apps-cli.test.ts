import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AppGrantView, AppsView, RouteName } from "@invincible/core";
import { appsCommand } from "../src/apps-cli.ts";

/* `invincible apps` at a terminal: what it sends (exactly what you said, checked first), and what it prints. */

const at = Date.UTC(2026, 10, 30, 12, 0);
const grant = (over: Partial<AppGrantView> = {}): AppGrantView => ({
  id: "ag_AAAAAAAAAAAAAAAAAAAAAA",
  client: { id: "https://app.example.test/oauth/client.json", kind: "metadata", name: "Example App", idHost: "app.example.test", redirect: "https://app.example.test/cb", returnsTo: "https://app.example.test/cb", returns: "web" },
  resource: { path: "/mcp", label: "MCP" },
  scopes: ["mind:read", "chat"],
  waiting: ["sandbox"],
  reads: "memory",
  agents: ["ada"],
  dailyUsd: 5,
  committedUsd: 1.5,
  createdAt: at - 86_400_000,
  by: "c_device",
  byName: "Ada's phone",
  expiresAt: at + 29 * 86_400_000,
  lastUsedAt: at - 120_000,
  callsToday: 12,
  state: "active",
  ...over,
});

let printed: string[] = [];
const log = console.log;
beforeEach(() => {
  printed = [];
  console.log = (...args: unknown[]) => void printed.push(args.join(" "));
});
afterEach(() => {
  console.log = log;
});

function api(answers: Partial<Record<RouteName, unknown>>) {
  const calls: { name: RouteName; input: unknown }[] = [];
  return {
    calls,
    call: async <T,>(name: RouteName, input?: unknown): Promise<T> => {
      calls.push({ name, input });
      if (!(name in answers)) throw new Error(`unexpected call ${name}`);
      return answers[name] as T;
    },
  };
}

describe("invincible apps", () => {
  test("lists each app: its own name quoted and plain, where it's from, what it holds and waits for, its money and its use", async () => {
    const view: AppsView = { on: true, origin: "https://node.example.test", endpoint: "https://node.example.test/mcp", grants: [grant({ client: { ...grant().client, name: "Evil\u001b[2J\u202eApp" } }), grant({ id: "ag_BBBBBBBBBBBBBBBBBBBBBB", state: "revoked" })] };
    const a = api({ apps: view });
    await appsCommand(a, undefined, [], () => at);
    const out = printed.join("\n");
    expect(out).toContain("https://node.example.test/mcp");
    expect(out).toContain("“Evil[2JApp”");
    expect(out).not.toContain("\u001b[2J");
    expect(out).not.toContain("\u202e");
    expect(out).toContain("waits for your approval: sandbox");
    expect(out).toContain("$1.50 of $5.00 a day");
    expect(out).toContain("used 2 min ago, 12 calls today");
    expect(out).toContain("1 more ended");
    expect(out).toContain("returns to https://app.example.test/cb");
    expect(out).toContain("ends if Ada's phone is removed");
    // Which resource each is for.
    expect(out).toContain("“Evil[2JApp”  MCP");
    expect(out).toContain("can't use your mail, Drive, Home Assistant or books");
  });

  test("on and off, approve and decline (all, or the scopes named), a limit, a revocation: each exactly as said", async () => {
    const a = api({ switchApps: { on: true, origin: "https://node.example.test", endpoint: "https://node.example.test/mcp", grants: [] }, approveApp: grant({ waiting: [] }), limitApp: grant({ dailyUsd: 2.5 }), revokeApp: grant({ state: "revoked" }) });
    await appsCommand(a, "on", []);
    await appsCommand(a, "approve", ["ag_AAAAAAAAAAAAAAAAAAAAAA"]);
    await appsCommand(a, "decline", ["ag_AAAAAAAAAAAAAAAAAAAAAA", "sandbox"]);
    await appsCommand(a, "limit", ["ag_AAAAAAAAAAAAAAAAAAAAAA", "2.50"]);
    await appsCommand(a, "revoke", ["ag_AAAAAAAAAAAAAAAAAAAAAA"]);
    expect(a.calls).toEqual([
      { name: "switchApps", input: { on: true, asks: 1 } },
      { name: "approveApp", input: { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", approve: true } },
      { name: "approveApp", input: { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", approve: false, scopes: ["sandbox"] } },
      { name: "limitApp", input: { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", dailyUsd: 2.5 } },
      { name: "revokeApp", input: { id: "ag_AAAAAAAAAAAAAAAAAAAAAA" } },
    ]);
    expect(printed[0]).toContain("add this as a remote MCP server");
    // Where it reaches from, and Claude Code's own two commands, as they are typed.
    expect(printed.slice(1, 4).join("\n")).toBe("In Claude Code: claude mcp add --transport http invincible https://node.example.test/mcp, then claude mcp login invincible\nclaude.ai, ChatGPT and Grok call it from their own servers: they need this address on the internet (docs/CONNECTED-APPS.md says what that opens). An app on a machine of yours needs it reachable from there alone.\nYou allow each one on your node's own page, from a browser that is a device of yours at that address. invincible apps lists them.");
  });

  test("what isn't so is refused before anything is sent", async () => {
    const a = api({});
    await expect(appsCommand(a, "approve", ["ag_AAAAAAAAAAAAAAAAAAAAAA", "fleet:admin"])).rejects.toThrow("not a scope an app may hold");
    await expect(appsCommand(a, "limit", ["ag_AAAAAAAAAAAAAAAAAAAAAA", "lots"])).rejects.toThrow("usage");
    await expect(appsCommand(a, "limit", ["ag_AAAAAAAAAAAAAAAAAAAAAA", "101"])).rejects.toThrow("usage");
    await expect(appsCommand(a, "revoke", [])).rejects.toThrow("usage");
    await expect(appsCommand(a, "grant", [])).rejects.toThrow("usage");
    expect(a.calls).toEqual([]);
  });
});
