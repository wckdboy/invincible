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
    const shown: string[] = [];
    await a2aCommand(api(), "show", ["trip-planner"], {}, (s) => shown.push(s));
    expect(shown.join("\n")).not.toContain("\u001b");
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
