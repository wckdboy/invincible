import { describe, expect, test } from "bun:test";
import type { ConnectorView, OrderView } from "@invincible/core";
import { CONNECTORS_WHOLE, TOOLS, type ToolApi } from "../src/tools.ts";

/*
 * What the primary is told of your connectors: all of it where that is short; where it is long (a dozen services, a
 * hundred and fifty tools: 30,000 characters that every later call of the answer carries), each service in a line or two
 * with its tools' names, and one whole when it names it.
 */

const connectors = TOOLS.find((t) => t.name === "connectors")!;
const tool = (name: string, asks = false) => ({ name, description: `Does ${name} as this service describes it, at some length, with what it takes and what it gives back.`, class: asks ? "outward" : "read", asks, params: { id: { type: "string", required: true }, query: { type: "string" } } });
const service = (id: string, tools: ReturnType<typeof tool>[], over: object = {}) => ({ id, label: `Service ${id}`, origin: `https://${id}.example.test`, installed: true, key: "ready", kind: "mcp", tools, ...over }) as unknown as ConnectorView;
const api = (list: ConnectorView[], orders: Partial<OrderView>[] = []): ToolApi => ({ call: async <T,>(name: string) => (name === "orders" ? { orders } : { connectors: list }) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) });
const told = (list: ConnectorView[], input: object = {}, orders: Partial<OrderView>[] = []) => connectors.run(api(list, orders), input) as Promise<string>;
const many = (n: number, over: object = {}) => Array.from({ length: n }, (_, i) => service(`svc${i}`, Array.from({ length: 14 }, (_, k) => tool(`tool_${k}`, k === 0)), over));

describe("what it is told of your connectors", () => {
  test("a few are told whole, as they were: every tool, what it takes and does, and whether it asks you", async () => {
    const text = await told([service("forge", [tool("issues"), tool("post", true)])]);
    expect(text).toContain("forge: Service forge, https://forge.example.test");
    expect(text).toContain("  - issues(id: string, query?: string) [read]: Does issues as this service describes it");
    expect(text).toContain("  - post(id: string, query?: string) [outward: asks the user]: Does post");
  });

  test("many are told in short: each service with its tools' names, which ask you, its key and its rules; and how to read one whole", async () => {
    const list = [...many(11), service("mail", [tool("search"), tool("send", true)], { private: true, key: "missing" })];
    const text = await told(list);
    expect(text.length).toBeLessThan(6_000);
    for (const c of list) expect(text).toContain(`${c.id}: Service ${c.id}, https://${c.id}.example.test`);
    expect(text).toContain("14 tools: tool_0 (asks), tool_1, tool_2");
    expect(text).toContain("2 tools: search, send (asks)");
    expect(text).toContain("(key: missing)");
    expect(text).toContain("private: once you've read it, nothing else that could carry it out runs in this answer, its own tools aside");
    expect(text).not.toContain("Does tool_1");
    expect(text).toContain("connectors with connector: \"<id>\"");
  });

  test("one named is told whole, with its standing orders, however many there are; one that isn't there is said, with those that are", async () => {
    const order = { label: "Notes", state: "active", connector: "svc3", tool: "tool_0", until: Date.UTC(2026, 11, 31), args: {}, callers: null } as unknown as OrderView;
    const text = await told(many(11), { connector: "svc3" }, [order]);
    expect(text).toContain("svc3: Service svc3");
    expect(text).toContain("  - tool_0(id: string, query?: string) [outward: asks the user]: Does tool_0");
    expect(text).toContain('standing order "Notes"');
    expect(text).not.toContain("svc4");
    expect(await told(many(3), { connector: "bank" })).toBe("No connector named bank is installed. Installed: svc0, svc1, svc2.");
    expect(await told([], { connector: "bank" })).toBe("No connectors are installed.");
  });

  test("in short, a standing order's tool says so, and what isn't installed is still named", async () => {
    const order = { label: "Notes", state: "active", connector: "svc3", tool: "tool_0", until: Date.UTC(2026, 11, 31), args: {}, callers: null } as unknown as OrderView;
    const text = await told([...many(11), service("github", [], { installed: false })], {}, [order]);
    expect(text).toContain("svc3: Service svc3, https://svc3.example.test\n  (an MCP server: its tools here in short; read one whole with connector_tool before you call it)\n  14 tools: tool_0 (asks, but for calls a standing order covers), tool_1");
    expect(text).toContain("Invincible also ships, not installed: github (Service github)");
  });

  test("where the line is: at CONNECTORS_WHOLE characters it is whole, past it short", async () => {
    let n = 1;
    while ((await told(many(n))).includes("Does tool_1") && n < 30) n++;
    expect(n).toBeGreaterThan(2);
    expect(n).toBeLessThan(8);
    expect((await told(many(n - 1))).length).toBeLessThanOrEqual(CONNECTORS_WHOLE);
  });
});
