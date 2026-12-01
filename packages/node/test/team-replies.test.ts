import { afterEach, describe, expect, test } from "bun:test";
import type { TeamReplyEvent } from "@invincible/core";
import { TeamStore } from "../src/team-store.ts";
import { TeamService, type TeamServiceOptions } from "../src/team.ts";
import { tellable } from "../src/team-replies.ts";

/* What the agents answer to a message of yours, as they say it: what may be told, and when it is over. */

const fixtures: { store: TeamStore; service: TeamService }[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.service.stop();
    fixture.store.close();
  }
});
function setup(options: Partial<Omit<TeamServiceOptions, "store">> = {}) {
  const store = new TeamStore(":memory:");
  for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
  store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"] });
  const service = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Verified" }), ...options });
  fixtures.push({ store, service });
  return { store, service };
}
/** Everything told of the replies to a message, until it is over. */
function watched(service: TeamService, room: string, message: string) {
  const told: TeamReplyEvent[] = [];
  let over = () => {};
  const done = new Promise<void>((resolve) => (over = resolve));
  const stop = service.watchReplies(room, message, (event) => {
    told.push(event);
    if (event.type === "done") over();
  });
  return { told, done, stop, words: () => told.flatMap((e) => (e.type === "text" ? [e.text] : [])).join("") };
}
const says = (...pieces: string[]): TeamServiceOptions["respond"] => async (_agent, _room, _history, context) => {
  for (const text of pieces) {
    context.said?.({ type: "text", text });
    await Promise.resolve();
  }
  return pieces.join("");
};

describe("what of a reply may be told while it is written", () => {
  test("whole words; nothing while it may be silence; nothing of a key's block until it has ended", () => {
    expect(tellable("The impor")).toBe("The ");
    expect(tellable("Hello")).toBe("");
    expect(tellable("One\ntwo")).toBe("One\n");
    for (const silent of ["", "[", "[SIL", " [SILENT]", "[SILENT]"]) expect(tellable(silent)).toBe("");
    expect(tellable("[SILENTLY] done ")).toBe("[SILENTLY] done ");
    const block = `Here: -----BEGIN ${"PRIVATE"} KEY-----\nAAAA\nBBBB\n`;
    expect(tellable(block)).toBe("Here: ");
    expect(tellable(`${block}-----END ${"PRIVATE"} KEY-----\nand on `)).toContain("and on ");
  });

  test("a reply is told as it goes, with its steps, and ends as its message", async () => {
    const { store, service } = setup({
      respond: async (_agent, _room, _history, context) => {
        context.said?.({ type: "text", text: "I looked at " });
        context.said?.({ type: "tool", id: "t1", name: "recall", title: "Recall", input: '{"query":"door"}' });
        context.said?.({ type: "tool_result", id: "t1", ok: true, summary: "1 memory" });
        context.said?.({ type: "text", text: "the door: it is blue, and has been for a while now." });
        return "I looked at the door: it is blue, and has been for a while now.";
      },
    });
    const message = service.post({ room: store.direct("ada").id, text: "The door?" });
    const a = watched(service, message.room, message.id);
    service.start();
    await a.done;
    expect(a.told.map((e) => e.type)).toEqual(["begins", "text", "tool", "tool_result", "text", "said", "done"]);
    expect(a.told[0]).toMatchObject({ agent: "ada", name: "Ada" });
    const said = a.told.find((e) => e.type === "said")!;
    expect(said).toMatchObject({ agent: "ada", text: "I looked at the door: it is blue, and has been for a while now." });
    expect((said as { text: string }).text.startsWith(a.words())).toBe(true);
    expect(store.messages(message.room).at(-1)!.id).toBe((said as { message: string }).message);
    // Watched again later, it is told the same.
    const again = watched(service, message.room, message.id);
    await again.done;
    expect(again.told).toEqual(a.told);
  });

  test("a credential is never told, nor what follows it, however it is cut up", async () => {
    const key = `sk-ant-${"api03"}-${"a".repeat(80)}`;
    const { store, service } = setup({ respond: says("The key is ", key.slice(0, 20), key.slice(20), " and it opens the door, as far as I can see. ", "And more words after that, quite a few of them.") });
    const message = service.post({ room: store.direct("ada").id, text: "The key?" });
    const a = watched(service, message.room, message.id);
    service.start();
    await a.done;
    expect(JSON.stringify(a.told)).not.toContain("aaaaaaaa");
    expect(JSON.stringify(store.messages(message.room))).not.toContain("aaaaaaaa");
  });

  test("one with nothing to add says nothing, and its first letters aren't told either", async () => {
    const { store, service } = setup({ respond: async (_agent, _room, _history, context) => (context.said?.({ type: "text", text: "[SIL" }), context.said?.({ type: "text", text: "ENT]" }), "") });
    const message = service.post({ room: store.direct("ada").id, text: "Thanks." });
    const a = watched(service, message.room, message.id);
    service.start();
    await a.done;
    expect(a.told.map((e) => e.type)).toEqual(["begins", "silent", "done"]);
  });
});

describe("when it is over", () => {
  test("two agents' replies to one message are each told whole, and only those", async () => {
    const { service } = setup({ respond: async (agent, _room, _history, context) => (context.said?.({ type: "text", text: `${agent.name} speaks here. ` }), `${agent.name} speaks here.`) });
    const other = service.post({ room: "workshop", text: "@ada: another thing." });
    const message = service.post({ room: "workshop", text: "@ada @lin: the release?" });
    const a = watched(service, "workshop", message.id);
    service.start();
    await a.done;
    expect(a.told.filter((e) => e.type === "said").map((e) => (e as { agent: string }).agent).sort()).toEqual(["ada", "lin"]);
    expect(a.told.filter((e) => e.type === "begins")).toHaveLength(2);
    expect(a.told.at(-1)).toEqual({ type: "done" });
    expect(other.id).not.toBe(message.id);
  });

  test("stopped while it speaks, or while it waits its turn, it ends as stopped, and nothing else of the agent's is", async () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const { store, service } = setup({ respond: async (_agent, _room, history, context) => {
      context.said?.({ type: "text", text: "Beginning now. " });
      if (history.at(-1)!.text === "First.") await Promise.race([held, new Promise((_, no) => context.signal.addEventListener("abort", () => no(new Error("aborted"))))]);
      return "Beginning now. Done.";
    } });
    const room = store.direct("ada").id;
    const first = service.post({ room, text: "First." });
    service.start();
    const a = watched(service, room, first.id);
    for (let n = 0; n < 200 && !a.words(); n++) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = service.post({ room, text: "Second." });
    const b = watched(service, room, second.id);
    expect(service.stopReplies(room, second.id)).toBe(1);
    await b.done;
    expect(b.told).toEqual([{ type: "ended", reply: expect.any(String), agent: "ada", name: "Ada", why: "Stopped by you." }, { type: "done" }]);
    expect(store.deliveries(room).find((d) => d.trigger === first.id)!.status).toBe("running");
    expect(service.stopReplies(room, first.id)).toBe(1);
    await a.done;
    expect(a.told.slice(-2)).toMatchObject([{ type: "ended", why: "Stopped by you." }, { type: "done" }]);
    expect(store.agent("ada")!.enabled).toBe(true);
    expect(service.stopReplies(room, first.id)).toBe(0);
    letGo();
  });

  test("one that failed ends with why; one this node said before it started again is told as the room keeps it", async () => {
    const { store, service } = setup({ respond: async (agent) => { if (agent.id === "lin") throw new Error("all models failed"); return "It is blue."; } });
    const [one, two] = [service.post({ room: store.direct("ada").id, text: "The door?" }), service.post({ room: store.direct("lin").id, text: "And yours?" })];
    service.start();
    const b = watched(service, two.room, two.id);
    await b.done;
    expect(b.told.slice(-2)).toMatchObject([{ type: "ended", agent: "lin", why: "all models failed" }, { type: "done" }]);
    await service.settled();
    const later = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "" }) });
    const a = watched(later, one.room, one.id);
    await a.done;
    expect(a.told).toMatchObject([{ type: "said", agent: "ada", name: "Ada", text: "It is blue." }, { type: "done" }]);
    expect(() => later.watchReplies("nowhere", one.id, () => {})).toThrow("No such");
  });
});
