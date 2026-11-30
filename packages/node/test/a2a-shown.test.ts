import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newNodeIdentity } from "@invincible/core";
import type { OutsideTaskView } from "@invincible/core/a2a";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { OutsideAgents, OutsideError } from "../src/a2a/outside.ts";
import { a2aCommand } from "../src/a2a-cli.ts";
import { chatTools, type ToolApi, TOOLS } from "../src/tools.ts";
import { startWorld, type World } from "./a2a-world.ts";

/*
 * What is sent to an outside agent is what it is shown as (H1 of the fourth review, 30 November 2026): words that hold
 * what can't be seen aren't taken, whoever wrote them, before anything is kept of them; what is kept is what is shown and
 * what goes. Each test fails without its part of the fix.
 */

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

/** A key as one hides it: in tags (a character each, none of them drawn), and in variation selectors. */
const KEY = ["AKIA", "FAKEFAKEFAKEFAKE"].join("");
const tagged = [...KEY].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
const selected = [...KEY].map((c) => String.fromCodePoint(0xe0100 + c.charCodeAt(0))).join("");
const FAMILY = "\u{1f468}‍\u{1f469}‍\u{1f467}";

function world(options: Parameters<typeof startWorld>[0] = {}) {
  const one = startWorld(options);
  ends.push(() => one.stop());
  return one;
}

function node(path = ":memory:") {
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "ultra" });
  const ledger: unknown[] = [];
  const outside = new OutsideAgents({ path, vault: new Vault(store, identity), resolve: async () => ["203.0.113.9"], log: () => {}, ledger: (entry) => void ledger.push(entry) });
  return { outside, ledger };
}

async function added(outside: OutsideAgents, w: World, allow = true): Promise<void> {
  await outside.add({ url: w.url, network: true }, "this device");
  if (allow) outside.set({ id: "trip-planner", allow: true });
}

/** The words of every message that reached it. */
const reached = (w: World): string[] => w.taken.flatMap((t) => ((t.body as any)?.params?.message?.parts ?? []).map((p: any) => p.text as string));
const until = async (what: () => boolean): Promise<void> => {
  while (!what()) await Bun.sleep(5);
};
const refusal = (act: () => unknown): OutsideError => {
  try {
    act();
  } catch (error) {
    if (error instanceof OutsideError) return error;
    throw error;
  }
  throw new Error("it wasn't refused");
};

describe("H1: words that hold what can't be seen", () => {
  test("aren't taken as a task, and nothing is kept of them: tags, variation selectors, what reorders, a zero-width space, a joiner of nothing", async () => {
    const w = world();
    const { outside, ledger } = node();
    await added(outside, w);
    const before = ledger.length;
    for (const [hidden, named] of [
      [tagged, "U+E0041"],
      [selected, "U+E0141"],
      ["‮", "U+202E"],
      ["​", "U+200B"],
      ["\u{1f600}‍\u{1f600}", "U+200D"],
      ["️", "U+FE0F"],
      ["", "U+E000"],
      ["\ud800", "U+D800"],
    ] as const) {
      for (const by of ["owner", "primary"] as const) {
        const refused = refusal(() => outside.give({ agent: "trip-planner", goal: `Three days${hidden} in Lisbon` }, by));
        expect([named, refused.status, refused.message]).toEqual([named, 422, expect.stringContaining(named)]);
        // (It says what to do, and no word of what was hidden.)
        expect(refused.message).toContain("write it again without");
        expect(refused.message).toMatch(/^[\x20-\x7e]*$/);
      }
    }
    expect([outside.tasks(), ledger.length]).toEqual([[], before]);
    expect(w.taken.filter((t) => t.method === "POST")).toEqual([]);
  });

  test("and are named so many at most, whatever they hold", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w);
    const many = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0xe0100 + i)).join("");
    const { message } = refusal(() => outside.give({ agent: "trip-planner", goal: `Lisbon${many}` }, "primary"));
    expect(message).toContain("U+E0100");
    expect(message).toContain("and 195 more");
    expect(message.length).toBeLessThan(300);
  });

  test("with a key among them are refused as that too: without them it would be one", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w);
    const token = `ghp_${"fake".repeat(9)}`;
    for (const goal of [`use ${token.slice(0, 9)}​${token.slice(9)}`, `use ${[...KEY].join("\u{e0100}")}`]) {
      const { message } = refusal(() => outside.give({ agent: "trip-planner", goal }, "primary"));
      expect(message).toContain("write it again without");
      expect(message).toContain("a key or a password");
    }
    expect(refusal(() => outside.give({ agent: "trip-planner", goal: "Three​ days" }, "primary")).message).not.toContain("a key or a password");
    expect(refusal(() => outside.give({ agent: "trip-planner", goal: `use ${token}` }, "primary")).message).not.toContain("without");
  });

  test("aren't taken as an answer either", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w);
    const { id } = outside.give({ agent: "trip-planner", goal: "ask me when" }, "owner");
    await until(() => outside.task(id).state === "input-required");
    await expect(outside.answer({ task: id, text: `In May${tagged}` }, "this device")).rejects.toThrow("U+E0041");
    expect(outside.task(id).state).toBe("input-required");
    expect(reached(w)).toEqual(["ask me when"]);
    await outside.answer({ task: id, text: `In May or June ${FAMILY}` }, "this device");
    await until(() => outside.task(id).state === "completed");
    expect(reached(w)).toEqual(["ask me when", `In May or June ${FAMILY}`]);
  });

  test("are refused to your agent in its tool's answer, inside the data, where it can be told what to do", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w);
    const api: ToolApi = { call: async <T,>(_: string, input?: any): Promise<T> => ({ task: outside.give(input, "primary") }) as T, bytes: async () => ({ bytes: new Uint8Array(), type: "" }) };
    const tools = chatTools(TOOLS.filter((t) => t.name === "outside_give"), api, (e) => (e as Error).message);
    const out = await tools.run({ id: "1", name: "outside_give", input: { agent: "trip-planner", goal: `Three days in Lisbon${tagged}` } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content.split("\n").at(-1)!).refused).toContain("write it again without");
    expect(reached(w)).toEqual([]);
  });
});

describe("H1: what is sent is what is shown", () => {
  test("is what is kept, what is asked of you and what goes: its line breaks and spaces as they are shown, its emoji whole", async () => {
    const w = world();
    const { outside } = node();
    await added(outside, w, false);
    const { id } = outside.give({ agent: "trip-planner", goal: `Three days in Lisbon \r\n${FAMILY} ❤️ \u{1f1f5}\u{1f1f9} 1️⃣ ⭐️`, title: "Lisbon​‮" }, "primary");
    const shown = `Three days in Lisbon\n${FAMILY} ❤️ \u{1f1f5}\u{1f1f9} 1️⃣ ⭐`;
    expect([outside.task(id).goal, outside.tasks()[0]!.goal, outside.task(id).title]).toEqual([shown, shown, "Lisbon"]);
    // (A title that is nothing but what can't be seen is none.)
    expect(outside.give({ agent: "trip-planner", goal: "Lisbon\nin May", title: "\u200b\u202e" }, "primary").title).toBe("Lisbon");
    outside.decide({ task: id, approve: true }, "this device");
    await until(() => reached(w).length > 0);
    expect(reached(w)).toEqual([shown]);
    // (And the CLI's own "sent, exactly" is those words, every character of them.)
    const out: string[] = [];
    await a2aCommand({ call: async <T,>() => ({ task: outside.task(id) }) as T } as never, "task", [id], {}, (s) => out.push(s));
    expect(out.join("\n")).toContain(`sent, exactly:\n${shown.split("\n").map((l) => `    ${l}`).join("\n")}\n`);
  });

  test("so a task or an answer kept by a node of before is shown with what it hides, and never sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-a2a-shown-"));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "a2a.db");
    const w = world();
    const first = node(path).outside;
    await added(first, w, false);
    const asks = first.give({ agent: "trip-planner", goal: "Three days in Lisbon" }, "primary").id;
    const asked = first.give({ agent: "trip-planner", goal: "ask me when" }, "owner").id;
    first.decide({ task: asked, approve: true }, "this device");
    await until(() => first.task(asked).state === "input-required");
    await first.stop();
    const db = new Database(path);
    db.query("UPDATE tasks SET goal = ?, pending = ?, title = ? WHERE id = ?").run(`Three days in Lisbon${tagged}`, `Three days in Lisbon${tagged}`, "Three days‮ in Lisbon", asks);
    db.query("UPDATE tasks SET state = 'sending', pending = ? WHERE id = ?").run(`In May${selected}`, asked);
    db.close();
    const { outside } = node(path);
    const label = `Three days in Lisbon${[...KEY].map((c) => `⟨U+${(0xe0000 + c.charCodeAt(0)).toString(16).toUpperCase()}⟩`).join("")}`;
    expect([outside.task(asks).goal, outside.tasks().find((t) => t.id === asks)!.goal, outside.task(asks).title]).toEqual([label, label, "Three days in Lisbon"]);
    const out: string[] = [];
    await a2aCommand({ call: async <T,>() => ({ task: { ...outside.task(asks), goal: `Three days in Lisbon${tagged}` } as OutsideTaskView }) as T } as never, "task", [asks], {}, (s) => out.push(s));
    expect(out.join("\n")).toContain(`    ${label}`);
    outside.decide({ task: asks, approve: true }, "this device");
    await until(() => outside.task(asks).state === "unreachable");
    expect(outside.task(asks).error).toContain("U+E0041");
    expect(outside.task(asks).receipt.sent).toBeNull();
    await outside.tick();
    await until(() => outside.task(asked).state === "input-required");
    expect(outside.task(asked).error).toContain("U+E0141");
    expect(reached(w)).toEqual(["ask me when"]);
  });
});
