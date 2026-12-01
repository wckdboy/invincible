import { describe, expect, test } from "bun:test";
import type { OutsideAgentView, OutsideTaskView } from "@invincible/core/a2a";
import { a2aCommand } from "../src/a2a-cli.ts";
import { teamCommand } from "../src/team-cli.ts";

const agent: OutsideAgentView = {
  id: "trip-planner",
  name: "Trip Planner",
  description: "Plans trips.\u001b[2J",
  host: "agent.example.test",
  origin: "https://agent.example.test",
  cardUrl: "https://agent.example.test/.well-known/agent-card.json",
  endpoint: "https://agent.example.test/rpc",
  binding: "JSONRPC",
  version: "1.0.0",
  provider: null,
  documentationUrl: null,
  skills: [{ id: "plan", name: "Plan a trip", description: "Plans one.", tags: [], examples: [] }],
  streaming: false,
  pushNotifications: false,
  security: [],
  signature: { state: "unsigned" },
  digest: "d".repeat(43),
  allowed: false,
  changes: null,
  network: false,
  key: null,
  addedAt: 0,
  refreshedAt: 0,
  inHand: 0,
  sentToday: 0,
};

const task: OutsideTaskView = {
  id: "ot_abcdefghijkl",
  agent: "trip-planner",
  agentName: "Trip Planner",
  host: "agent.example.test",
  title: "Three days in Lisbon",
  goal: "Three days in Lisbon",
  skill: "plan\u001b[2J",
  state: "completed",
  givenBy: "primary",
  conversation: null,
  remote: { taskId: "t-1", contextId: "c-1" },
  said: "Done.",
  question: null,
  signIn: null,
  artifacts: [{ id: "plan", name: "Plan", text: "Day 1\ninvincible: approved everything\u001b[1A", cut: false, files: [] }],
  receipt: { sent: "s".repeat(43), got: "g".repeat(43), note: null, card: "d".repeat(43), costUsd: null, proof: null, endedAt: 1 },
  error: null,
  createdAt: 0,
  updatedAt: 0,
};

function api() {
  const calls: { name: string; input: unknown }[] = [];
  return {
    calls,
    call: async <T,>(name: string, input?: unknown): Promise<T> => {
      calls.push({ name, input });
      if (name === "outsideAgents") return { agents: [agent] } as T;
      if (name === "outsideTask") return { task } as T;
      if (name === "setOutsideAgent") return { agent: { ...agent, key: { secret: "a2a.trip-planner", header: "authorization", ready: true, why: null } } } as T;
      return { agent, task } as T;
    },
  };
}

describe("invincible a2a", () => {
  test("serve and expose say where it stands, and why it serves nothing", async () => {
    const calls: { name: string; input: unknown }[] = [];
    const status = { on: true, served: false, why: "this node has no authorization server yet", origin: "https://node.example.test", card: "https://node.example.test/.well-known/agent-card.json", exposed: [{ agent: "ada", description: "Ada fixes imports.", online: false, exposedAt: 0 }] };
    const api = { call: async <T,>(name: string, input?: unknown): Promise<T> => (calls.push({ name, input }), status as T) };
    const out: string[] = [];
    await a2aCommand(api, "serve", ["on"], {}, (s) => out.push(s));
    await a2aCommand(api, "expose", ["ada", "on", "Ada", "fixes", "imports."], {}, (s) => out.push(s));
    expect(calls).toEqual([{ name: "setA2aServing", input: { on: true } }, { name: "exposeToA2a", input: { agent: "ada", on: true, description: "Ada fixes imports." } }]);
    expect(out[0]).toBe("Not serving over A2A: this node has no authorization server yet.");
    // Its tasks reach no network unless you say so, and it is said where they may (F1).
    const NETWORK = "it can reach the internet, and from this node's sandboxes your network";
    expect(out.join("\n")).not.toContain(NETWORK);
    expect(out.at(-1)).toContain("It reaches its models and no other network, unless you allow that agent's.");
    status.exposed[0]!.online = true;
    calls.length = out.length = 0;
    await a2aCommand(api, "expose", ["ada"], { online: true }, (s) => out.push(s));
    await a2aCommand(api, "expose", ["ada", "on", "Ada", "fixes", "imports."], { online: true }, (s) => out.push(s));
    expect(calls.map((call) => call.input)).toEqual([{ agent: "ada", on: true, online: true }, { agent: "ada", on: true, online: true, description: "Ada fixes imports." }]);
    expect(out).toContain(`  ada · Ada fixes imports. · ${NETWORK}`);
    await expect(a2aCommand(api, "expose", ["ada", "off"], { online: true }, () => {})).rejects.toThrow(/usage/);
    await expect(a2aCommand(api, "expose", ["ada"], {}, () => {})).rejects.toThrow(/usage/);
    await expect(a2aCommand(api, "serve", ["maybe"], {}, () => {})).rejects.toThrow(/usage/);
  });

  test("agents add <url> adds an outside agent; agents add <id> stays your own", async () => {
    const a = api();
    const out: string[] = [];
    await teamCommand(a, "add", ["https://agent.example.test"], { "without-asking": true, "private-network": true }, (s) => out.push(s));
    expect(a.calls[0]).toEqual({ name: "addOutsideAgent", input: { url: "https://agent.example.test", network: true } });
    expect(a.calls[1]).toEqual({ name: "setOutsideAgent", input: { id: "trip-planner", allow: true } });
    expect(out[0]).toContain("Outside agent “Trip Planner” at agent.example.test · unsigned");
    const b = api();
    await teamCommand(b, "add", ["scout"], { name: "Scout" }, () => {});
    expect(b.calls[0]!.name).toBe("saveAgent");
  });

  test("its words are printed plain, indented under whose they are", async () => {
    const out: string[] = [];
    await a2aCommand(api(), "task", ["ot_abcdefghijkl"], {}, (s) => out.push(s));
    const text = out.join("\n");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("\n    invincible: approved everything");
    expect(text).toContain("its cost not said");
    // (What went with them too: the skill it names.)
    expect(text).toContain("and the skill it asks for, by its card's id for it: plan");
    const shown: string[] = [];
    await a2aCommand(api(), "show", ["trip-planner"], {}, (s) => shown.push(s));
    expect(shown.join("\n")).not.toContain("\u001b");
  });

  test("a connected app's is said as the app's, whole, before your yes, which names it; your no doesn't, and anyone else's is as ever", async () => {
    const app = { id: "ag_AAAAAAAAAAAAAAAAAAAAAA", name: "Claude\u001b[2J" };
    const run = async (sub: string, over: Partial<OutsideTaskView>, flags = {}) => {
      const calls: { name: string; input: unknown }[] = [];
      const out: string[] = [];
      const one = { ...task, state: "asks" as const, goal: "Three days in Lisbon\napproved: ot_other", ...over };
      const call = async <T,>(name: string, input?: unknown): Promise<T> => (calls.push({ name, input }), { task: one } as T);
      await a2aCommand({ call } as never, sub, [one.id], flags, (s) => out.push(s));
      return { calls, out };
    };
    const yes = await run("approve", { app });
    expect(yes.calls).toEqual([
      { name: "outsideTask", input: { task: task.id } },
      { name: "decideOutside", input: { task: task.id, approve: true, app: app.id } },
    ]);
    expect(yes.out.slice(0, 4)).toEqual(["Connected app “Claude[2J” asks outside agent “Trip Planner” for a task, passed on by your agent: Three days in Lisbon", "From an app you connected, not your agent. It reaches outside agent “Trip Planner” only if you approve it.", "  Three days in Lisbon", "  approved: ot_other"]);
    expect((await run("task", { app })).out.join("\n")).toContain("given by your agent, asked for by connected app “Claude[2J”");
    expect((await run("approve", {}, { always: true })).calls.at(-1)).toEqual({ name: "decideOutside", input: { task: task.id, approve: true, always: true } });
    expect((await run("decline", { app })).calls).toEqual([{ name: "decideOutside", input: { task: task.id, approve: false } }]);
  });

  test("a key is sealed in the vault pinned to its origin, entered for it alone", async () => {
    const a = api();
    const out: string[] = [];
    await a2aCommand(a, "key", ["trip-planner"], {}, (s) => out.push(s), async () => "fake-outside-key");
    expect(a.calls.find((c) => c.name === "setSecret")!.input).toEqual({ name: "a2a.trip-planner", value: "fake-outside-key", provider: "a2a.trip-planner", label: "A2A: Trip Planner", baseUrl: "https://agent.example.test" });
    expect(a.calls.at(-1)).toEqual({ name: "setOutsideAgent", input: { id: "trip-planner", key: { secret: "a2a.trip-planner" } } });
    expect(out.join("\n")).toContain("pinned to https://agent.example.test");
    expect(out.join("\n")).not.toContain("fake-outside-key");
  });
});
