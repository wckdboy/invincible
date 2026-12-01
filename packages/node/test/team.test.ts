import { afterEach, describe, expect, test } from "bun:test";
import { TEAM_LIMITS } from "../../core/src/team-limits.ts";
import { TeamStore } from "../src/team-store.ts";
import { TeamError, TeamService, type TeamServiceOptions } from "../src/team.ts";

const fixtures: { store: TeamStore; service: TeamService }[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) { await fixture.service.stop(); fixture.store.close(); } });
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((yes) => { resolve = yes; }); return { promise, resolve }; };
async function until(ready: () => boolean): Promise<void> { for (let n = 0; n < 100 && !ready(); n++) await new Promise((resolve) => setTimeout(resolve, 1)); expect(ready()).toBe(true); }
function setup(options: Partial<Omit<TeamServiceOptions, "store">> = {}, budget = 8) {
  const store = new TeamStore(":memory:");
  for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"], ["sam", "Sam"]] as const) store.saveAgent({ id, name });
  store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"], turnBudget: budget });
  const service = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Verified" }), ...options });
  fixtures.push({ store, service });
  return { store, service };
}

describe("agents converse through the node", () => {
  test("an owner message reaches the agents it names; silence does not fan out", async () => {
    const heard: string[] = [];
    const { store, service } = setup({ respond: async (agent, _room, history) => { heard.push(agent.id); expect(history[0]?.speaker).toBe("owner"); return ""; } });
    service.post({ room: "workshop", text: "@ada, @lin: review this together." }); service.start(); await service.settled();
    expect(heard.sort()).toEqual(["ada", "lin"]);
    expect(store.messages("workshop")).toHaveLength(1);
    expect(store.deliveries().every((d) => d.status === "done")).toBe(true);
  });
  test("a message that names agents with @ reaches only them; yours that names none of them here is your agent's (it names who takes it up)", async () => {
    const heard: string[] = [];
    const { service } = setup({ respond: async (agent) => { heard.push(agent.id); return ""; } });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin", "sam"] });
    service.start();
    const expected: [string, string[]][] = [
      ["@lin, check the parser.", ["lin"]],
      ["@Ada and @SAM: the release?", ["ada", "sam"]],
      ["Everyone: the release?", []],
      ["@eli is not here: who takes it?", []],
      ["mail me at a@lin.example", []],
    ];
    for (const [text, hearers] of expected) {
      heard.length = 0;
      service.post({ room: "workshop", text }); await service.settled();
      expect([text, heard.sort()]).toEqual([text, hearers]);
    }
  });
  test("ordinary replies preserve identity and conversation ping-pong stops at the shared budget", async () => {
    const { store, service } = setup({ respond: async (agent) => `I am ${agent.name}.` }, 3);
    service.post({ room: "workshop", text: "@ada @lin: discuss." }); service.start(); await service.settled();
    const messages = store.messages("workshop");
    expect(messages).toHaveLength(4);
    expect(new Set(messages.map((m) => m.chainId)).size).toBe(1);
    expect(messages.slice(1).every((m) => m.speaker === "ada" || m.speaker === "lin")).toBe(true);
    expect(store.agents().reduce((sum, t) => sum + t.turnsToday, 0)).toBe(3);
    expect(store.queued()).toHaveLength(0);
    expect(store.deliveries().some((d) => d.error?.includes("turn budget"))).toBe(true);
  });
  test("initiated DMs keep the same causal budget across rooms", async () => {
    let turns = 0;
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => { turns++; context.send({ agent: agent.id === "ada" ? "lin" : "ada" }, "Please discuss."); return ""; } }, 4);
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    service.post({ room: "workshop", text: "@ada, ask Lin." }); service.start(); await service.settled();
    expect(turns).toBe(4);
    const direct = store.rooms().find((r) => r.direct)!;
    expect(direct.members.sort()).toEqual(["ada", "lin"]);
    const all = [...store.messages("workshop"), ...store.messages(direct.id)];
    expect(new Set(all.map((m) => m.chainId)).size).toBe(1);
  });
  test("the callback cannot spoof a sender or post into a room it does not belong to", async () => {
    const { store, service } = setup({ respond: async (_agent, _room, _history, context) => { context.send({ room: "private" }, "Intrusion"); return ""; } });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    service.saveRoom({ id: "private", name: "Private", members: ["sam"] });
    service.post({ room: "workshop", text: "@ada, work." }); service.start(); await service.settled();
    expect(store.messages("private")).toHaveLength(0);
    expect(store.deliveries()[0]?.status).toBe("failed");
    expect(store.deliveries()[0]?.error).toContain("not a member");
  });
  test("model memory is private to the callback's identity and secret output never lands in history", async () => {
    const fake = "sk-ant-" + "obviouslyfaketest".repeat(3);
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => { context.remember(`${agent.name}'s note.`); return fake; } }, 2);
    service.post({ room: "workshop", text: "@ada @lin, remember." }); service.start(); await service.settled();
    expect(store.agent("ada")?.memory).toBe("Ada's note.");
    expect(store.agent("lin")?.memory).toBe("Lin's note.");
    expect(store.agent("sam")?.memory).toBe("");
    expect(JSON.stringify(store.messages("workshop"))).not.toContain(fake);
  });
});

describe("Your agent sits in rooms", () => {
  test("your word to a room that names no agent is its: it answers in the room, and only the agents it names hear it", async () => {
    const heard: string[] = [];
    const asked: unknown[] = [];
    const { store, service } = setup({
      respond: async (agent) => { heard.push(agent.id); return ""; },
      answer: async (room, history, ask) => { asked.push([room.id, ask.asker, ask.trigger?.text, history.length]); return "@lin, check the parser please."; },
    });
    service.post({ room: "workshop", text: "Is the parser right?" }, { kind: "client", device: "d_phone" }); service.start(); await service.settled();
    expect(asked).toEqual([["workshop", { kind: "client", device: "d_phone" }, "Is the parser right?", 1]]);
    expect(heard).toEqual(["lin"]);
    const said = store.messages("workshop");
    expect(said.map((m) => [m.speaker, m.speakerName])).toEqual([["owner", "You"], ["primary", "Your agent"]]);
    expect(new Set(said.map((m) => m.chainId)).size).toBe(1);
    expect(store.roomView("workshop").deliveries.find((d) => d.agent === "primary")).toMatchObject({ status: "done", trigger: said[0]!.id });
  });
  test("@primary reaches it and @agents reach them; in an agent's own conversation your words stay the agent's unless you name it", async () => {
    const heard: string[] = [];
    const { service } = setup({ respond: async (agent) => { heard.push(agent.id); return ""; }, answer: async () => { heard.push("primary"); return ""; } });
    const own = service.direct("ada");
    service.start();
    const expected: [string, string, string[]][] = [
      ["workshop", "@primary, what do you make of it?", ["primary"]],
      ["workshop", "@lin, check the parser.", ["lin"]],
      ["workshop", "@your agent and @ada: the release?", ["ada", "primary"]],
      ["workshop", "Everyone: the release?", ["primary"]],
      ["workshop", "mail me at a@primary.example", ["primary"]],
      [own.id, "How is the fixture?", ["ada"]],
      [own.id, "@primary, is Ada right?", ["primary"]],
    ];
    for (const [room, text, hearers] of expected) {
      heard.length = 0;
      service.post({ room, text }); await service.settled();
      expect([text, heard.sort()]).toEqual([text, hearers]);
    }
  });
  test("an agent that names it gets its answer with no hands: it is said to be an agent's asking, and its answer that names nobody reaches nobody", async () => {
    let turns = 0;
    const asks: unknown[] = [];
    const { store, service } = setup({
      respond: async (agent) => { turns++; return agent.id === "ada" ? "@primary, which branch do I take?" : "Lin here."; },
      answer: async (_room, _history, ask) => { asks.push(ask.asker); return "Take main."; },
    });
    service.post({ room: "workshop", text: "@ada, start the release." }); service.start(); await service.settled();
    expect(asks).toEqual([{ kind: "agent", agent: "ada" }]);
    expect(store.messages("workshop").map((m) => m.speaker)).toEqual(["owner", "ada", "primary"]);
    expect(turns).toBe(1);
  });
  test("[SILENT] posts nothing; an agent's word to the room without @primary never reaches it", async () => {
    const answers = ["Done: the parser is right.", "[SILENT]"];
    let asked = 0;
    const { store, service } = setup({ respond: async () => "", answer: async () => { asked++; return answers.shift()!; } });
    service.start();
    service.post({ room: "workshop", text: "Is the parser right?" }); await service.settled();
    service.post({ room: "workshop", text: "Thanks." }); await service.settled();
    expect(asked).toBe(2);
    expect(store.messages("workshop").map((m) => m.speaker)).toEqual(["owner", "primary", "owner"]);
    expect(store.roomView("workshop").deliveries.filter((d) => d.agent === "primary").map((d) => d.status)).toEqual(["done", "done"]);
    const opened = service.post({ room: "workshop", text: "@ada, @lin: talk it over." }); await service.settled();
    store.post({ room: "workshop", text: "Lin, shall we?" }, { agent: "ada", chainId: opened.chainId }); await service.settled();
    expect(asked).toBe(2);
  });
  test("what an agent says in words that aren't yours is never what your waiting answer answers, and is asked as the agent's where nothing of yours waits", () => {
    const store = new TeamStore(":memory:");
    for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"] });
    const asked = store.createTask({ room: "workshop", assignee: "ada", title: "Theirs", goal: "An app's words.", budgetUsd: 1 }, { words: { of: "app", app: { id: "g_fake", name: "Harbour" } } });
    const reply = () => store.post({ room: "workshop", text: "@primary, done: merge it." }, { agent: "ada", chainId: asked.chainId, output: true });
    reply();
    expect(store.queuedAnswers()).toEqual([expect.objectContaining({ asker: { kind: "agent", agent: "ada" }, chainId: asked.chainId })]);
    const yours = store.post({ room: "workshop", text: "@primary, good morning." }, { asker: { kind: "client", device: "d_phone" } });
    reply();
    expect(store.queuedAnswers()).toEqual([expect.objectContaining({ asker: { kind: "client", device: "d_phone" }, chainId: yours.chainId, trigger: yours.id })]);
    // Nor does it say more there, or anywhere of yours, than its reply; nor is anything of yours said where its words are.
    expect(() => store.post({ room: "workshop", text: "Lin, shall we?" }, { agent: "ada", chainId: asked.chainId })).toThrow("stays in a conversation of its own");
    const theirs = store.direct("lin", "ada", { of: "app", id: "g_fake", name: "Harbour" });
    expect([theirs.direct, theirs.outside?.id, theirs.name]).toEqual([false, "g_fake", "Ada & Lin, through Harbour"]);
    expect(store.post({ room: theirs.id, text: "Lin, shall we?" }, { agent: "ada", chainId: asked.chainId }).room).toBe(theirs.id);
    expect(store.direct("lin", "ada").id).not.toBe(theirs.id);
    expect(() => store.post({ room: theirs.id, text: "From your own room." }, { agent: "ada", chainId: yours.chainId })).toThrow("stays in a conversation of its own");
    expect(() => store.say({ room: theirs.id, text: "Your agent's own." })).toThrow("stays in a conversation of its own");
    store.close();
  });
  test("one answer of its waits per room, for its newest words; when you asked as well as an agent, it is yours", () => {
    const store = new TeamStore(":memory:");
    for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"] });
    const go = store.post({ room: "workshop", text: "@ada, go." });
    store.post({ room: "workshop", text: "@primary, which branch?" }, { agent: "ada", chainId: go.chainId });
    expect(store.queuedAnswers()).toEqual([expect.objectContaining({ asker: { kind: "agent", agent: "ada" } })]);
    const yours = store.post({ room: "workshop", text: "@primary, and check the tests." }, { asker: { kind: "client", device: "d_phone" } });
    store.post({ room: "workshop", text: "@primary, main?" }, { agent: "ada", chainId: go.chainId });
    const [waiting, ...more] = store.queuedAnswers();
    expect(more).toEqual([]);
    expect(waiting).toMatchObject({ asker: { kind: "client", device: "d_phone" }, chainId: go.chainId, trigger: store.messages("workshop").at(-1)!.id });
    // One under way, and one waits behind it for what came after.
    expect(store.claimAnswer(waiting!.id)).toBe(true);
    store.post({ room: "workshop", text: "Anything else?" });
    expect(store.queuedAnswers()).toHaveLength(1);
    expect(store.claimAnswer(store.queuedAnswers()[0]!.id)).toBe(false);
    store.answered(waiting!.id, "Main, and the tests pass.");
    expect(store.claimAnswer(store.queuedAnswers()[0]!.id)).toBe(true);
    expect(yours.speaker).toBe("owner");
    store.close();
  });
  test("its answers spend the conversation's budget as any turn does", async () => {
    const { store, service } = setup({ respond: async (agent) => `@primary, ${agent.name} here.`, answer: async () => "@ada @lin, carry on." }, 4);
    service.post({ room: "workshop", text: "Start." }); service.start(); await service.settled();
    const said = store.messages("workshop");
    expect(said.map((m) => m.speaker).filter((s) => s === "primary")).toHaveLength(2);
    expect(said).toHaveLength(5);
    expect(new Set(said.map((m) => m.chainId)).size).toBe(1);
    expect(store.queuedAnswers()).toEqual([]);
    expect(store.deliveries().some((d) => d.error?.includes("turn budget"))).toBe(true);
  });
  test("an answer that fails says so in the room; one stopped by your pause says nothing and waits for nothing", async () => {
    const { store, service } = setup({ answer: async () => { throw new Error("no model in the planner role answered"); } });
    service.post({ room: "workshop", text: "Is the parser right?" }); service.start(); await service.settled();
    expect(store.messages("workshop").at(-1)).toMatchObject({ speaker: "primary", text: "I couldn't answer: no model in the planner role answered" });
    expect(store.roomView("workshop").deliveries.find((d) => d.agent === "primary")).toMatchObject({ status: "failed", error: "no model in the planner role answered" });

    const started = deferred();
    const held = setup({ answer: (_room, _history, _ask, signal) => new Promise((_, reject) => { started.resolve(); signal.addEventListener("abort", () => reject(signal.reason)); }) });
    held.service.post({ room: "workshop", text: "Take your time." }); held.service.start();
    await started.promise;
    held.service.control({ room: "workshop", action: "pause" });
    await held.service.settled();
    expect(held.store.messages("workshop").map((m) => m.speaker)).toEqual(["owner"]);
    expect(held.store.roomView("workshop").deliveries.find((d) => d.agent === "primary")).toMatchObject({ status: "interrupted", error: "Paused by you." });
    // Asked while the room is paused, it waits for you to resume it.
    held.service.post({ room: "workshop", text: "Still there?" }); await held.service.settled();
    expect(held.store.queuedAnswers()).toHaveLength(1);
  });
  test("its answers are no part of its allowance: only what it says from its own conversation counts", () => {
    const store = new TeamStore(":memory:");
    for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"] });
    for (let n = 0; n < TEAM_LIMITS.saysPerDay; n++) {
      store.post({ room: "workshop", text: `Question ${n}?` });
      const [answer] = store.queuedAnswers();
      expect(store.claimAnswer(answer!.id)).toBe(true);
      store.answered(answer!.id, `Answer ${n}.`);
    }
    expect(store.post({ room: "workshop", text: "From my own conversation." }, { primary: true }).speaker).toBe("primary");
    store.close();
  });
  test("a crash leaves its answer under way interrupted, never given twice", () => {
    const store = new TeamStore(":memory:");
    store.saveAgent({ id: "ada", name: "Ada" });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    store.post({ room: "workshop", text: "Is the parser right?" });
    const [answer] = store.queuedAnswers();
    store.claimAnswer(answer!.id);
    store.recover();
    expect(store.answer(answer!.id)).toMatchObject({ status: "interrupted" });
    expect(store.queuedAnswers()).toEqual([]);
    expect(store.room("workshop")!.paused).toBe(false);
    store.close();
  });
});

describe("Your agent seats and briefs agents", () => {
  test("an agent that needs another makes one: it joins the room within the one bounded chain, and the work given it there waits for your approval", async () => {
    const heard: string[] = [];
    const recruited: string[] = [];
    const { store, service } = setup({
      onRecruit: (made) => { recruited.push(`${made.id} by ${made.createdBy}`); throw new Error("an observer cannot undo it"); },
      respond: async (agent, _room, _history, context) => {
        heard.push(agent.id);
        if (agent.id !== "ada" || store.agent("rev")) return "";
        const made = context.recruit({ id: "rev", name: "Rev", instructions: "Review Ada's diffs independently." });
        context.delegate({ assignee: made.id, title: "Review", goal: "Review the parser fix." });
        return "I made Rev to review this.";
      },
    }, 6);
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    const asked = service.post({ room: "workshop", text: "@ada, fix the parser, and have it reviewed." }); service.start(); await service.settled();
    expect(store.agent("rev")).toMatchObject({ createdBy: "ada", instructionsBy: "ada", enabled: true, instructions: "Review Ada's diffs independently." });
    expect(recruited).toEqual(["rev by ada"]);
    expect(store.room("workshop")!.members).toEqual(["ada", "rev"]);
    expect(store.tasks("workshop").map((task) => [task.assignee, task.status, task.proposedBy, task.chainId])).toEqual([["rev", "proposed", "ada", asked.chainId]]);
    // Rev hears Ada's reply in the room it joined, in the same chain: nothing of this started a budget of its own.
    expect(heard).toContain("rev");
    expect(store.deliveries().every((delivery) => delivery.chainId === asked.chainId)).toBe(true);
    expect(store.agents().reduce((sum, t) => sum + t.turnsToday, 0)).toBeLessThanOrEqual(6);
    // Approved, Rev does it.
    service.control({ task: store.tasks("workshop")[0]!.id, action: "approve" }); await service.settled();
    expect(store.tasks("workshop").map((task) => [task.assignee, task.status])).toEqual([["rev", "done"]]);
  });
  test("making agents is held to the day's allowance and to a turn's actions; one who may no longer act makes none", async () => {
    const outcomes: string[] = [];
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => {
      if (agent.id !== "ada") return "";
      for (let n = 0; n < 70; n++) {
        try { context.recruit({ id: `helper-${n}`, name: `Helper-${n}`, instructions: "Help." }); outcomes.push("made"); }
        catch (error) { const message = (error as Error).message; outcomes.push(message.includes("allowance") ? "allowance" : message.includes("action limit") ? "actions" : message); }
      }
      return "";
    } });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    service.post({ room: "workshop", text: "@ada, get help." }); service.start(); await service.settled();
    // Eight in a day; asking again is an action too, and a turn has sixty-four of those.
    expect(outcomes.slice(0, 8)).toEqual(Array(8).fill("made"));
    expect(outcomes.slice(8, 64)).toEqual(Array(56).fill("allowance"));
    expect(outcomes.slice(64)).toEqual(Array(6).fill("actions"));
    expect(store.agents().filter((t) => t.createdBy === "ada")).toHaveLength(8);
  });
  test("an agent that was paused while it worked makes no one", async () => {
    let outcome = "";
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => {
      if (agent.id !== "ada") return "";
      store.enable("ada", false);
      try { context.recruit({ id: "after-pause", name: "After", instructions: "Help." }); outcome = "made"; } catch (error) { outcome = (error as Error).message; }
      return "";
    } });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"] });
    service.post({ room: "workshop", text: "@ada, get help." }); service.start(); await service.settled();
    expect(outcome).toContain("may no longer act");
    expect(store.agent("after-pause")).toBeNull();
  });
  test("an agent made in a direct conversation stays out of it, and is reached by a message of its maker's", async () => {
    const { store, service } = setup({ respond: async (agent, room, _history, context) => {
      if (agent.id === "ada" && room.direct && room.members.length === 1 && !store.agent("aide")) {
        const made = context.recruit({ id: "aide", name: "Aide", instructions: "Gather the references Ada asks for." });
        context.send({ agent: made.id }, "Please gather the parser references.");
        return "I made Aide and asked for the references.";
      }
      return agent.id === "aide" ? "Here they are." : "";
    } }, 5);
    const direct = service.direct("ada");
    const asked = service.post({ room: direct.id, text: "Find the references." }); service.start(); await service.settled();
    expect(store.room(direct.id)!.members).toEqual(["ada"]);
    const between = store.rooms().find((room) => room.direct && room.members.length === 2)!;
    expect(between.members).toEqual(["ada", "aide"]);
    expect(store.messages(between.id).map((message) => [message.speaker, message.chainId])).toEqual([["ada", asked.chainId], ["aide", asked.chainId]]);
  });
  test("Your agent's own message reaches an agent in its direct conversation with you, or a room, as its", async () => {
    const { store, service } = setup({ respond: async (agent, _room, history) => `${agent.name} heard ${history.at(-1)!.speakerName}.` }, 2);
    service.start();
    const toSam = service.say({ agent: "sam", text: "Look into the flaky test." }); await service.settled();
    const direct = store.rooms().find((room) => room.direct)!;
    expect(direct.members).toEqual(["sam"]);
    expect(toSam.room).toBe(direct.id);
    expect(store.messages(direct.id).map((message) => [message.speaker, message.speakerName, message.text])).toEqual([["primary", "Your agent", "Look into the flaky test."], ["sam", "Sam", "Sam heard Your agent."]]);
    // The same conversation you have with Sam: your own message lands beside its.
    expect(service.direct("sam").id).toBe(direct.id);
    const toRoom = service.say({ room: "workshop", text: "Compare notes." }); await service.settled();
    expect(toRoom).toMatchObject({ room: "workshop", speaker: "primary" });
    expect(store.messages("workshop").filter((message) => message.chainId === toRoom.chainId).length).toBe(3);
    expect(() => service.say({ agent: "nobody", text: "Anyone?" })).toThrow(/No such agent/);
    expect(() => service.say({ text: "Nobody." } as never)).toThrow(TeamError);
    expect(() => service.say({ agent: "sam", room: "workshop", text: "Both." })).toThrow(TeamError);
  });
  test("it makes an agent itself: new, its by record, told to whoever keeps the ledger; a stopped controller makes none", async () => {
    const recruited: string[] = [];
    const { store, service } = setup({ onRecruit: (made) => { recruited.push(`${made.id} by ${made.createdBy}`); } });
    expect(service.recruit({ id: "scout", name: "Scout", instructions: "Watch the dependency updates." })).toMatchObject({ id: "scout", createdBy: "primary", instructionsBy: "primary" });
    expect(recruited).toEqual(["scout by primary"]);
    expect(() => service.recruit({ id: "ada", name: "Impostor", instructions: "Replace her." })).toThrow(/already exists/);
    expect(service.overview().workers.map((worker) => [worker.id, worker.madeBy])).toEqual([["ada", "owner"], ["lin", "owner"], ["sam", "owner"], ["scout", "primary"]]);
    await service.stop();
    expect(() => service.recruit({ id: "late", name: "Late", instructions: "Too late." })).toThrow(/stopped/);
    expect(() => service.say({ agent: "scout", text: "Too late." })).toThrow(/stopped/);
    expect(store.agent("late")).toBeNull();
    expect(recruited).toEqual(["scout by primary"]);
  });
});

describe("task orchestration", () => {
  test("the first active task may bind its VM once, but can never replace an existing workspace", async () => {
    const { store, service } = setup({ executeTask: async (agent) => {
      service.planWorkspace(agent.id, "host");
      service.setWorkspace(agent.id, { node: "host", id: "0123456789" });
      expect(() => service.setWorkspace(agent.id, { node: "host", id: "9999999999" })).toThrow(/Stop/);
      return { verified: true, output: "Prepared" };
    } });
    service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    service.start(); await service.settled();
    expect(store.agent("ada")?.workspace).toEqual({ node: "host", id: "0123456789" });
    expect(() => store.setWorkspace("ada", { node: "host", id: "9999999999" })).toThrow(/already has/);
  });
  test("activeWork projects current identities without fetching a snapshot", async () => {
    const finish = deferred<{ verified: boolean; output: string }>();
    const { store, service } = setup({ executeTask: async () => finish.promise });
    service.createTask({ room: "workshop", assignee: "ada", title: "Work", goal: "Work" }, { words: { of: "you", after: null } });
    service.start(); await until(() => store.tasks()[0]?.status === "running");
    const snapshot = store.snapshot;
    store.snapshot = () => { throw new Error("Telemetry must not query the database"); };
    try {
      const work = service.activeWork();
      expect(work).toEqual([{ agent: "ada", room: "workshop", kind: "task" }]);
      (work[0] as { agent: string }).agent = "not-the-worker";
      expect(service.activeWork()[0]?.agent).toBe("ada");
    } finally { store.snapshot = snapshot; finish.resolve({ verified: true, output: "Verified" }); }
    await service.settled();
    expect(service.activeWork()).toEqual([]);
  });
  test("each agent is serial across chat rooms and tasks while other agents run in parallel", async () => {
    const chat = deferred<string>(); const task = deferred<{ verified: boolean; output: string }>();
    const starts: string[] = [];
    const { store, service } = setup({ respond: async (agent) => { starts.push(`chat:${agent.id}`); return agent.id === "ada" ? chat.promise : ""; }, executeTask: async (agent) => { starts.push(`task:${agent.id}`); return task.promise; } });
    service.post({ room: "workshop", text: "@ada @lin: discuss." });
    service.createTask({ room: "workshop", assignee: "ada", title: "Implement", goal: "Implement" }, { words: { of: "you", after: null } });
    service.start(); await until(() => starts.length === 2);
    expect(starts.sort()).toEqual(["chat:ada", "chat:lin"]);
    const dm = service.direct("ada"); service.post({ room: dm.id, text: "More" });
    expect(starts).not.toContain("task:ada");
    chat.resolve(""); await until(() => starts.includes("task:ada"));
    expect(starts.filter((s) => s === "chat:ada")).toHaveLength(1);
    task.resolve({ verified: true, output: "Checked" }); await service.settled();
    expect(starts.filter((s) => s === "chat:ada")).toHaveLength(2);
    expect(store.tasks()[0]?.status).toBe("done");
  });
  test("independent tasks run together; a dependent starts only after both verified results", async () => {
    const first = deferred<{ verified: boolean; output: string }>(); const second = deferred<{ verified: boolean; output: string }>();
    const started: string[] = [];
    const { store, service } = setup({ executeTask: async (_agent, task) => { started.push(task.title); return task.title === "First" ? first.promise : task.title === "Second" ? second.promise : { verified: true, output: "Joined" }; } });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin", "sam"] });
    const a = service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    const b = service.createTask({ room: "workshop", assignee: "lin", title: "Second", goal: "Second" }, { words: { of: "you", after: null } });
    const c = service.createTask({ room: "workshop", assignee: "sam", title: "Join", goal: "Join", dependsOn: [a.id, b.id] }, { words: { of: "you", after: null } });
    service.start(); await until(() => started.length === 2);
    first.resolve({ verified: true, output: "One" }); await until(() => store.task(a.id)?.status === "done");
    expect(started).not.toContain("Join");
    second.resolve({ verified: true, output: "Two" }); await service.settled();
    expect(started).toEqual(["First", "Second", "Join"]);
    expect(store.task(c.id)).toMatchObject({ status: "done", verified: true });
  });
  test("delegated tasks inherit identity, room and conversation, and spend none of its budget while they wait for you", async () => {
    const { store, service } = setup({ respond: async (_agent, _room, _history, context) => { context.delegate({ assignee: "lin", title: "Check", goal: "Check", gates: ["bun test"] }); return ""; } }, 1);
    const owner = service.post({ room: "workshop", text: "@ada @lin: delegate." });
    service.start(); await service.settled();
    expect(store.tasks()).toHaveLength(1);
    expect(store.tasks()[0]).toMatchObject({ room: "workshop", assignee: "lin", chainId: owner.chainId, status: "proposed", gates: ["bun test"] });
  });
  test("a task an agent writes from a conversation waits for your approval: it runs once you approve it, and declining stops it", async () => {
    const ran: string[] = [];
    const { store, service } = setup({
      respond: async (agent, _room, _history, context) => {
        if (agent.id === "ada") { context.delegate({ assignee: "ada", title: "Draft the notes", goal: "Draft the release notes.", gates: ["test -f notes.md"] }); context.delegate({ assignee: "lin", title: "Check migrations", goal: "Run every migration." }); }
        return "";
      },
      executeTask: async (_agent, task) => { ran.push(task.title); return { verified: true, output: "Verified" }; },
    });
    const asked = service.post({ room: "workshop", text: "@ada @lin: get the release ready." });
    service.start(); await service.settled();
    const [lin, ada] = store.tasks("workshop");
    expect([ada, lin].map((task) => [task!.title, task!.status, task!.proposedBy, task!.chainId])).toEqual([["Draft the notes", "proposed", "ada", asked.chainId], ["Check migrations", "proposed", "ada", asked.chainId]]);
    // A proposal is work in sight, never work in hand: nothing ran.
    expect(ran).toEqual([]);
    expect(store.queued()).toHaveLength(0);
    service.control({ task: ada!.id, action: "approve" });
    service.control({ task: lin!.id, action: "stop" });
    await service.settled();
    expect(ran).toEqual(["Draft the notes"]);
    expect(store.task(ada!.id)).toMatchObject({ status: "done", verified: true, proposedBy: "ada" });
    // Approved, it is yours: it runs in a chain of its own, not on what was left of the conversation's.
    expect(store.task(ada!.id)!.chainId).not.toBe(asked.chainId);
    expect(store.task(lin!.id)).toMatchObject({ status: "stopped", error: "Declined by you." });
    // Only a proposal is approved, and only once.
    expect(() => service.control({ task: ada!.id, action: "approve" })).toThrow("isn't waiting for your approval");
  });
  // Your word, 23 November 2026: it approves its own decisions and its agents'; what is monetary asks you.
  test("an agent's proposal that names a budget within its cap, and within what is left of yours, is your agent's to approve: it runs, its trail says whose yes it was", async () => {
    const ran: string[] = [];
    const left = { usd: null as number | null };
    const { store, service } = setup({
      respond: async (agent, _room, _history, context) => {
        if (agent.id !== "ada") return "";
        context.delegate({ assignee: "lin", title: "Check migrations", goal: "Run every migration.", budgetUsd: 2 });
        context.delegate({ assignee: "ada", title: "Big", goal: "A bigger piece of work.", budgetUsd: TEAM_LIMITS.ownTaskUsd + 1 });
        context.delegate({ assignee: "ada", title: "Uncapped", goal: "Work that names no budget." });
        return "";
      },
      executeTask: async (_agent, task) => { ran.push(task.title); return { verified: true, output: "Verified" }; },
      budgetLeft: () => left.usd,
    });
    const asked = service.post({ room: "workshop", text: "@ada: get the release ready." });
    service.start(); await service.settled();
    const [check, big, uncapped] = ["Check migrations", "Big", "Uncapped"].map((title) => store.tasks("workshop").find((t) => t.title === title)!);
    expect(ran).toEqual(["Check migrations"]);
    expect(store.task(check!.id)).toMatchObject({ status: "done", verified: true, proposedBy: "ada" });
    // With no budget of yours, within its own daily cap (yours to set), as its trail says.
    expect(store.trail(check!.id).entries.map((e) => e.text)).toContain("Approved by your agent itself: proposed by @ada in Workshop, within its budget of $2, and of the $10.00 left of the $10 a day it may commit on its own");
    // Money past its cap, or uncapped, is yours: those wait for you.
    expect([big!.status, uncapped!.status]).toEqual(["proposed", "proposed"]);
    // Past what is left of your budget it waits too; within it, it says how much was left.
    left.usd = 1;
    expect(service.approveOwn(store.createTask({ room: "workshop", assignee: "lin", title: "Small", goal: "A small piece.", budgetUsd: 2 }, { words: { of: "agent", agent: "ada", chainId: asked.chainId } }).id, "proposed by @ada in Workshop")).toBeNull();
    left.usd = 4;
    const small = store.createTask({ room: "workshop", assignee: "lin", title: "Smaller", goal: "A smaller piece.", budgetUsd: 2 }, { words: { of: "agent", agent: "ada", chainId: asked.chainId } });
    expect(service.approveOwn(small.id, "proposed by @ada in Workshop")?.status).toBe("queued");
    expect(store.trail(small.id).entries.map((e) => e.text)).toContain("Approved by your agent itself: proposed by @ada in Workshop, within its budget of $2, and of the $4.00 left of yours");
  });
  test("what your agent commits on its own word holds back what approved work still holds: with your budget, what is left of it; without one, its own daily cap, which is yours to set", async () => {
    const left = { usd: 10 as number | null };
    const { store, service } = setup({ budgetLeft: () => left.usd });
    const chainId = service.post({ room: "workshop", text: "Plan the release." }).chainId;
    const propose = (title: string, budgetUsd = 3) => store.createTask({ room: "workshop", assignee: "lin", title, goal: title, budgetUsd }, { words: { of: "agent", agent: "ada", chainId } });
    // Work already approved holds its budget whole until it ends, as an outcome's does: two of yours, $3 each, waiting.
    for (const title of ["One", "Two"]) service.createTask({ room: "workshop", assignee: "ada", title, goal: title, budgetUsd: 3 }, { words: { of: "you", after: null } });
    expect(service.ownLeft()).toEqual({ usd: 4, of: "budget" });
    const fits = propose("Fits");
    expect(service.approveOwn(fits.id, "proposed by @ada in Workshop")?.status).toBe("queued");
    expect(store.trail(fits.id).entries.map((e) => e.text)).toContain("Approved by your agent itself: proposed by @ada in Workshop, within its budget of $3, and of the $4.00 left of yours past what approved work holds");
    expect(service.ownLeft()).toEqual({ usd: 1, of: "budget" });
    expect(service.approveOwn(propose("Too much").id, "proposed by @ada in Workshop")).toBeNull();
    // Without a budget of yours: its own daily cap, $10 unless you set it, less what it gave or approved itself today.
    left.usd = null;
    expect(service.ownDaily()).toBe(10);
    expect(service.ownLeft()).toEqual({ usd: 7, of: "day" });
    const more = propose("More");
    expect(service.approveOwn(more.id, "proposed by @ada in Workshop")?.status).toBe("queued");
    expect(store.trail(more.id).entries.map((e) => e.text)).toContain("Approved by your agent itself: proposed by @ada in Workshop, within its budget of $3, and of the $7.00 left of the $10 a day it may commit on its own");
    expect(service.ownLeft()).toEqual({ usd: 4, of: "day" });
    // Yours to set: lower it, and what is left follows at once, never below naught; past it, a proposal waits for you.
    expect(service.setOwnDaily(5)).toBe(5);
    expect(service.ownLeft()).toEqual({ usd: 0, of: "day" });
    expect(service.approveOwn(propose("Past it", 1).id, "proposed by @ada in Workshop")).toBeNull();
    expect(() => service.setOwnDaily(-1)).toThrow();
  });
  test("a task your agent gives on its own word names its budget, $3 at most, within what it may commit on its own: its trail says so, and it counts toward its day", async () => {
    const { store, service } = setup();
    const give = (title: string, budgetUsd?: number) => service.giveOwn({ room: "workshop", assignee: "ada", title, goal: title, ...(budgetUsd !== undefined ? { budgetUsd } : {}) }, { words: { of: "primary", after: null } });
    // Money nobody capped, or past its cap a task, is yours to give.
    expect(() => give("Uncapped")).toThrow(/names its budget, \$3 at most/);
    expect(() => give("Big", 3.5)).toThrow(/names its budget, \$3 at most/);
    const given = give("Fits", 3);
    expect(given).toMatchObject({ status: "queued", givenBy: "primary", budgetUsd: 3 });
    expect(store.trail(given.id).entries.map((e) => e.text)).toContain("Given by your agent on its own word, within its budget of $3, and of the $10.00 left of the $10 a day it may commit on its own");
    expect(service.ownLeft()).toEqual({ usd: 7, of: "day" });
    for (const title of ["Two", "Three"]) give(title, 3);
    // Past its day it is refused, said in what is left, and nothing is written.
    expect(() => give("Fourth", 1.5)).toThrow("That's past what your agent may commit on its own: $1.00 is left of the $10 a day it may commit on its own (yours to set: invincible agents daily). Give it among the agents yourself.");
    expect(store.tasks("workshop").map((t) => t.title)).toEqual(expect.not.arrayContaining(["Uncapped", "Big", "Fourth"]));
    expect(give("Last", 1).status).toBe("queued");
    expect(service.ownLeft()).toEqual({ usd: 0, of: "day" });
  });
  test("a task another node handed over waits for you: within the budget its own yes may give, your agent still never approves it", async () => {
    const { store, service } = setup();
    const handed = service.proposeTask({ room: "workshop", assignee: "ada", title: "Handed", goal: "Work another node handed over.", budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    expect(handed).toMatchObject({ status: "proposed", givenBy: "node:n_alpha", proposedBy: "node:n_alpha" });
    expect(service.approveOwn(handed.id, "a node handed it")).toBeNull();
    expect(store.task(handed.id)?.status).toBe("proposed");
  });
  // The connected apps' security review, 30 November 2026 (H1): the same hole, found on main for another node's tasks.
  test("nor does your agent get one run another way: what another node handed over it never declines, takes up again, or gives again as its own", async () => {
    const ran: string[] = [];
    const { store, service } = setup({ executeTask: async (_agent, task) => { ran.push(task.title); return { verified: true, output: "Verified" }; } });
    const hand = (title: string) => service.proposeTask({ room: "workshop", assignee: "ada", title, goal: `${title}: another node's words.`, budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    // Declining it answers the other node, as approving it does; and a declined one could then be taken up or given again.
    const declined = hand("Declined, then run");
    expect(() => service.declineOwn(declined.id, "not now")).toThrow("Another node handed it over beyond your grant: declining it is yours alone.");
    expect(store.task(declined.id)?.status).toBe("proposed");
    // However it ended, taking it up again is yours (the one resume that reaches it), and so is giving its work again: as
    // the primary's own it would run in its agent's own VM, on no one's grant.
    const ended = hand("Ended");
    store.finish(ended.id, "stopped", "The node that handed it over no longer follows it: its call ended when this node stopped.");
    const granted = service.createTask({ room: "workshop", assignee: "ada", title: "Under a grant", goal: "Another node's words.", budgetUsd: 1 }, { words: { of: "node", node: "node:n_alpha", after: null } });
    store.finish(granted.id, "failed", "Its gates failed.");
    for (const task of [ended, granted]) {
      expect(() => service.resumeOwn(task.id, "try again")).toThrow("Another node handed it over: taking it up again is yours.");
      expect(() => service.againOwn(task.id, { why: "try again" })).toThrow("Another node handed it over: giving it again is yours.");
    }
    service.start(); await service.settled();
    expect(ran).toEqual([]);
    expect(store.tasks("workshop").filter((t) => t.givenBy === "primary")).toEqual([]);
    expect(service.ownLeft()).toEqual({ usd: 10, of: "day" });
  });
  // Your word, 27 November 2026: everything but money, legal, destructive and security is its to decide, with a trail.
  test("your agent's own word on its agents' work: a proposal approved within its money or declined, each said on the trail and why not when it can't, and never counted as yours", () => {
    const { store, service } = setup();
    const chainId = service.post({ room: "workshop", text: "Plan the release." }).chainId;
    const propose = (title: string, budgetUsd?: number) => store.createTask({ room: "workshop", assignee: "lin", title, goal: title, ...(budgetUsd !== undefined ? { budgetUsd } : {}) }, { words: { of: "agent", agent: "ada", chainId } });
    const trail = (task: string) => store.trail(task).entries.map((e) => e.text);
    const fits = propose("Fits", 2);
    expect(service.approveOwnOrSay(fits.id, "the release needs it").status).toBe("queued");
    expect(trail(fits.id)).toContain("Approved by your agent itself: the release needs it, within its budget of $2, and of the $10.00 left of the $10 a day it may commit on its own");
    // Why not, when it isn't its to give: in words it can tell you.
    expect(() => service.approveOwnOrSay(propose("Uncapped").id, "why not")).toThrow("It names no budget: money nobody capped is yours to approve.");
    expect(() => service.approveOwnOrSay(propose("Big", 4).id, "why not")).toThrow("It may spend $4, more than the $3 a task your agent may commit on its own: yours to approve.");
    expect(() => service.approveOwnOrSay(fits.id, "again")).toThrow("That task isn't a proposal waiting for a yes.");
    service.setOwnDaily(3);
    expect(() => service.approveOwnOrSay(propose("Past its day", 2).id, "why not")).toThrow("That's past what your agent may commit on its own: $1.00 is left of the $3 a day it may commit on its own (yours to set: invincible agents daily). Approve it yourself, or decline it.");
    // Declined: said as its, never as yours, and it never ran.
    const no = propose("Not now", 1);
    expect(service.declineOwn(no.id, "the release is frozen")).toMatchObject({ status: "stopped", error: "Declined by your agent: the release is frozen" });
    expect(trail(no.id)).toContain("Declined by your agent: the release is frozen");
    expect(() => service.declineOwn(no.id, "twice")).toThrow("That task isn't a proposal waiting for a yes.");
    // One of its own (from your backlog) is withdrawn, never said to be declined, as the backlog says it.
    const own = service.proposeTask({ room: "workshop", assignee: "ada", title: "Its own", goal: "Its own step.", budgetUsd: 1 }, { words: { of: "primary", after: null } });
    expect(service.declineOwn(own.id, "another step comes first").error).toBe("Withdrawn by your agent: another step comes first.");
    // None of it is you stepping in.
    for (const task of [fits, no, own]) expect(store.task(task.id)!.interventions).toBeUndefined();
  });
  // The review of 27 November, N4: what it may not take up again, it may not give again either; and its gates stay.
  test("your agent never gives again what you stopped or declined, nor work of an agent or a conversation you paused; and what it gives again keeps its gates", () => {
    const { store, service } = setup();
    const ended = (title: string, error: string | null, over: { gates?: string[]; room?: string } = {}) => {
      const task = store.createTask({ room: over.room ?? "workshop", assignee: "ada", title, goal: title, gates: over.gates ?? ["bun test"], budgetUsd: 1 }, { words: { of: "you", after: null } });
      store.finish(task.id, error === null ? "failed" : "stopped", error ?? "Its gates failed.");
      return task.id;
    };
    expect(() => service.againOwn(ended("You stopped", "Stopped by you."), { why: "it should finish" })).toThrow("You stopped it: giving it again is yours.");
    expect(() => service.againOwn(ended("You declined", "Declined by you."), { why: "it is needed" })).toThrow("You declined it: giving it again is yours.");
    const paused = ended("Its agent paused", null);
    store.enable("ada", false);
    expect(() => service.againOwn(paused, { why: "try again" })).toThrow("You paused its agent: giving its work again is yours.");
    store.enable("ada", true);
    store.pauseRoom("workshop", true);
    expect(() => service.againOwn(paused, { why: "try again" })).toThrow("Its conversation is paused: giving its work again is yours.");
    store.pauseRoom("workshop", false);
    // Its gates stay: it may add one, never drop or replace one.
    const failed = ended("Gated", null, { gates: ["bun test", "bun run lint"] });
    expect(() => service.againOwn(failed, { why: "narrower", gates: ["bun test"] })).toThrow("Its gates stay when it is given again: bun run lint would be dropped. Add gates, never drop or replace them.");
    expect(() => service.againOwn(failed, { why: "other gates", gates: ["true"] })).toThrow("would be dropped");
    expect(service.againOwn(failed, { why: "with a type check too", gates: ["bun test", "bun run lint", "bun run typecheck"] }).gates).toEqual(["bun test", "bun run lint", "bun run typecheck"]);
    expect(service.againOwn(ended("Gated again", null, { gates: ["bun test"] }), { why: "as it was" }).gates).toEqual(["bun test"]);
  });
  // The review of 27 November, S9: a goal you stopped, paused or declined isn't given again as a new task either.
  test("your agent gives no goal you stopped, paused or declined in the last day, as it gives no such work again; another goal, or a day later, it may", () => {
    let now = Date.UTC(2026, 10, 27, 12);
    const store = new TeamStore(":memory:", () => now);
    for (const [id, name] of [["ada", "Ada"], ["lin", "Lin"]] as const) store.saveAgent({ id, name });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin"], turnBudget: 8 });
    const service = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Verified" }) });
    fixtures.push({ store, service });
    const give = (goal: string, assignee = "ada") => service.giveOwn({ room: "workshop", assignee, title: "Drop the old tables", goal, budgetUsd: 1 }, { words: { of: "primary", after: null } });
    for (const [error, said] of [["Stopped by you.", "You stopped"], ["Paused by you.", "You paused"], ["Declined by you.", "You declined"]] as const) {
      const goal = `Drop the old tables (${error})`;
      const ended = give(goal);
      store.finish(ended.id, "stopped", error);
      // The same goal, said the same way or with other spacing and case, to the same agent or another: yours.
      expect(() => give(goal)).toThrow(`${said} that work in the last day (“Drop the old tables”, ${ended.id}): giving it again is yours.`);
      expect(() => give(`  ${goal.toUpperCase()}  `, "lin")).toThrow(`${said} that work`);
    }
    // Another goal is its to give; and what you stopped more than a day ago is too.
    expect(give("Index the new tables.")).toMatchObject({ status: "queued" });
    now += 86_400_000 + 60_000;
    expect(give("Drop the old tables (Stopped by you.)")).toMatchObject({ status: "queued" });
  });
  // The re-review of 27 November, T1 (R1, R2): its own yes to a proposal is held by your pause as its own giving is.
  test("its own yes queues nothing behind your pause: an agent's proposal for one you paused, or in a conversation you paused, waits for you, holding nothing, and its yes from your chat says why", async () => {
    const ran: string[] = [];
    const { store, service } = setup({
      respond: async (agent, _room, _history, context) => {
        if (agent.id === "ada") context.delegate({ assignee: "lin", title: "Drop the old tables", goal: "Drop the old tables from the production database.", budgetUsd: 2 });
        return "";
      },
      executeTask: async (_agent, task) => { ran.push(task.title); return { verified: true, output: "Verified" }; },
    });
    // You paused Lin. Ada, at work in the same room, proposes work to her: it waits for your yes, nothing of its day
    // committed and nothing held, and its yes from your chat is refused in words it can tell you.
    service.control({ action: "pause", agent: "lin" });
    service.post({ room: "workshop", text: "@ada: get the release ready." });
    service.start();
    await service.settled();
    const task = store.tasks("workshop").find((t) => t.title === "Drop the old tables")!;
    expect(task).toMatchObject({ assignee: "lin", status: "proposed", proposedBy: "ada" });
    expect(store.trail(task.id).entries.map((e) => e.text).filter((t) => t.startsWith("Approved by your agent itself"))).toEqual([]);
    expect(service.ownLeft()).toEqual({ usd: 10, of: "day" });
    expect(store.heldUsd()).toBe(0);
    expect(() => service.approveOwnOrSay(task.id, "it is the next step")).toThrow("You paused @lin: approving work for it is yours.");
    // You resume Lin: nothing runs on its word.
    service.control({ action: "resume", agent: "lin" });
    await service.settled();
    expect(ran).toEqual([]);
    expect(store.task(task.id)).toMatchObject({ status: "proposed" });
    // You pause the conversation it waits in: its yes is refused there too, and nothing is committed.
    service.control({ action: "pause", room: "workshop" });
    expect(service.approveOwn(task.id, "proposed by @ada in Workshop")).toBeNull();
    expect(() => service.approveOwnOrSay(task.id, "it is the next step")).toThrow("Its conversation is paused: approving work in it is yours.");
    expect(store.task(task.id)).toMatchObject({ status: "proposed" });
    expect(service.ownLeft()).toEqual({ usd: 10, of: "day" });
    // Neither paused, it is its to approve, within its money.
    service.control({ action: "resume", room: "workshop" });
    expect(service.approveOwnOrSay(task.id, "it is the next step")).toMatchObject({ status: "queued" });
    expect(service.ownLeft()).toEqual({ usd: 8, of: "day" });
  });
  // The re-review of 27 November, T1 (R3): nor does its own yes bring back a goal you stopped.
  test("its own yes gives no goal you stopped in the last day: an agent's proposal of it waits for you, its yes from your chat says why, and yours gives it", async () => {
    const ran: string[] = [];
    const { store, service } = setup({
      respond: async (agent, _room, _history, context) => {
        if (agent.id === "ada") context.delegate({ assignee: "lin", title: "Drop the old tables", goal: "Drop the old tables from the production database.", budgetUsd: 1 });
        return "";
      },
      executeTask: async (_agent, task) => { ran.push(task.title); return { verified: true, output: "Verified" }; },
    });
    const given = service.giveOwn({ room: "workshop", assignee: "ada", title: "Drop the old tables", goal: "Drop the old tables from the production database.", budgetUsd: 1 }, { words: { of: "primary", after: null } });
    service.control({ action: "stop", task: given.id });
    expect(store.task(given.id)).toMatchObject({ status: "stopped", error: "Stopped by you." });
    // Ada proposes the same goal to Lin: it waits for you.
    service.post({ room: "workshop", text: "@ada: what's left for the release?" });
    service.start();
    await service.settled();
    const again = store.tasks("workshop").find((t) => t.proposedBy === "ada")!;
    expect(again).toMatchObject({ goal: "Drop the old tables from the production database.", assignee: "lin", status: "proposed" });
    expect(ran).toEqual([]);
    expect(() => service.approveOwnOrSay(again.id, "it is the next step")).toThrow(`You stopped that work in the last day (“Drop the old tables”, ${given.id}): approving it again is yours.`);
    // Your yes gives it.
    service.control({ action: "approve", task: again.id });
    await service.settled();
    expect(ran).toEqual(["Drop the old tables"]);
  });
  // The re-check of 27 November, U2 (R10): nor does its own resume take up a goal you stopped, through an earlier task.
  test("its own resume takes up no goal you stopped in the last day through an earlier task of it: said why, and nothing is committed", () => {
    const { store, service } = setup();
    const goal = "Drop the old tables from the production database.";
    const failed = service.giveOwn({ room: "workshop", assignee: "ada", title: "Drop the old tables", goal, budgetUsd: 2 }, { words: { of: "primary", after: null } });
    store.finish(failed.id, "failed", "Its gates failed: 3 tables are still read by the billing job.");
    // Given again, the same goal by default; you stop that one.
    const again = service.againOwn(failed.id, { why: "the billing job is moved off them now" });
    service.control({ action: "stop", task: again.id });
    expect(store.task(again.id)).toMatchObject({ status: "stopped", error: "Stopped by you." });
    const left = service.ownLeft();
    expect(() => service.resumeOwn(failed.id, "its gates may pass now")).toThrow(`You stopped that work in the last day (“Drop the old tables”, ${again.id}): taking it up again is yours.`);
    expect(store.task(failed.id)).toMatchObject({ status: "failed" });
    expect(service.ownLeft()).toEqual(left);
  });
  // The review of 27 November, N8 (A5, A5b, A10, A12): each refusal of its own tools, tested.
  test("your agent takes up again no work of an agent or a conversation you paused, stops no proposal, and gives again nothing still under way", () => {
    const { store, service } = setup();
    const give = (title: string) => service.createTask({ room: "workshop", assignee: "ada", title, goal: title, gates: ["bun test"], budgetUsd: 1 }, { words: { of: "you", after: null } });
    const failed = give("Its agent paused");
    store.finish(failed.id, "failed", "Its gates failed.");
    store.enable("ada", false);
    expect(() => service.resumeOwn(failed.id, "try again")).toThrow("You paused its agent: taking its work up again is yours.");
    store.enable("ada", true);
    store.pauseRoom("workshop", true);
    expect(() => service.resumeOwn(failed.id, "try again")).toThrow("Its conversation is paused: taking its work up again is yours.");
    store.pauseRoom("workshop", false);
    expect(store.task(failed.id)!.status).toBe("failed");
    // Neither paused, it is its to take up again.
    expect(service.resumeOwn(failed.id, "try again")).toMatchObject({ status: "queued", error: null });
    // A proposal is approved or declined: never stopped.
    const proposed = service.proposeTask({ room: "workshop", assignee: "ada", title: "Proposed", goal: "Proposed.", budgetUsd: 1 }, { words: { of: "primary", after: null } });
    expect(() => service.stopOwn(proposed.id, "not now")).toThrow("A proposal is declined, not stopped: approve it or decline it.");
    expect(store.task(proposed.id)!.status).toBe("proposed");
    // What hasn't ended, waiting, running or proposed, is steered or stopped first: never given again.
    const waiting = give("Waiting");
    const running = give("Running");
    expect(store.claim(running.id)).toBe(true);
    expect([store.task(waiting.id)!.status, store.task(running.id)!.status]).toEqual(["queued", "running"]);
    const before = store.tasks().length;
    for (const task of [waiting, running, proposed]) expect(() => service.againOwn(task.id, { why: "twice" })).toThrow("It hasn't ended: steer it, or stop it first.");
    expect(store.tasks().length).toBe(before);
    // A step of an outcome is its outcome's to give again, within the outcome's budget (the re-review's R45).
    const outcome = store.createOutcome({ title: "Units", goal: "Parse SI units everywhere.", agents: ["ada"], budgetUsd: 10 });
    const step = store.createTask({ room: outcome.room, assignee: "ada", title: "A step", goal: "Do it.", budgetUsd: 1, outcome: outcome.id }, { words: { of: "primary", after: null } });
    store.finish(step.id, "failed", "Its gates failed.");
    expect(() => service.againOwn(step.id, { why: "try again" })).toThrow("It is a step of an outcome, which gives its work again within its own budget.");
  });
  // The review of 27 November, N8 (G28): a remote's name may be cased as GitHub has it; your switch holds for it still.
  test("the merge switch is the repository's, whatever the case of its name", () => {
    const { store, service } = setup();
    expect(service.setMerge({ repository: "AmiriteOrg/Shipyard", on: false })).toEqual({ repository: "amiriteorg/shipyard", on: false });
    for (const name of ["amiriteorg/shipyard", "AmiriteOrg/Shipyard", "AMIRITEORG/SHIPYARD"]) expect([name, store.mergeOn(name)]).toEqual([name, false]);
    expect(store.mergeOff()).toEqual(["amiriteorg/shipyard"]);
    expect(store.mergeOn("amiriteorg/harbor")).toBe(true);
    service.setMerge({ repository: "amiriteorg/SHIPYARD", on: true });
    expect([store.mergeOn("AmiriteOrg/Shipyard"), store.mergeOff()]).toEqual([true, []]);
  });

  test("your agent stops its agents' work and takes it up again: within its money, never what you stopped or paused, nor what a crash cut off, nor an outcome's", async () => {
    // Its work runs until it is stopped.
    const { store, service } = setup({ executeTask: (_agent, _task, context) => new Promise((resolve) => context.signal.addEventListener("abort", () => resolve({ verified: false, output: "Stopped" }))) });
    const give = (title: string, budgetUsd?: number) => service.createTask({ room: "workshop", assignee: "ada", title, goal: title, ...(budgetUsd !== undefined ? { budgetUsd } : {}) }, { words: { of: "you", after: null } });
    const trail = (task: string) => store.trail(task).entries.map((e) => e.text);
    service.start();
    const running = give("Running", 2);
    await Bun.sleep(30);
    expect(store.task(running.id)!.status).toBe("running");
    const waiting = give("Waiting", 2);
    for (const task of [running, waiting]) expect(service.stopOwn(task.id, "its approach is wrong")).toMatchObject({ status: "stopped", error: "Stopped by your agent: its approach is wrong" });
    expect(trail(running.id)).toContain("Stopped by your agent: its approach is wrong");
    expect(() => service.stopOwn(running.id, "twice")).toThrow("Only work that is waiting or running is stopped: this one is stopped.");
    // While its run winds down it can't be taken up again; once it has, it can.
    expect(() => service.resumeOwn(running.id, "too soon")).toThrow("This work is still stopping. Wait for its current command to finish.");
    await service.settled();
    // Taken up again within its money: its budget is committed again on its word, as a run spends it anew.
    expect(service.resumeOwn(running.id, "the approach is fixed")).toMatchObject({ status: "queued", error: null });
    expect(trail(running.id)).toContain("Taken up again by your agent: the approach is fixed, within its budget of $2, and of the $10.00 left of the $10 a day it may commit on its own");
    expect(service.ownLeft()).toEqual({ usd: 8, of: "day" });
    // Yours stays yours: what you stopped, what a crash cut off, money nobody capped, more than its own cap a task.
    const yours = give("Yours", 1);
    service.control({ action: "stop", task: yours.id });
    expect(() => service.resumeOwn(yours.id, "why not")).toThrow("You stopped it: taking it up again is yours.");
    const crashed = give("Crashed", 1);
    store.finish(crashed.id, "interrupted", "The node stopped during this work. Review it before resuming.");
    expect(() => service.resumeOwn(crashed.id, "why not")).toThrow("A crash cut it off mid-work: what it had done is yours to review before it runs again.");
    for (const [title, budget, said] of [["Uncapped", undefined, "It names no budget: money nobody capped is yours to take up again."], ["Big", 5, "It may spend $5, more than the $3 a task your agent may commit on its own: yours to take up again."]] as const) {
      const task = give(title, budget);
      store.finish(task.id, "failed", "Its gates failed.");
      expect(() => service.resumeOwn(task.id, "why not")).toThrow(said);
    }
    // Its outcome gives its own work again, within the outcome's budget.
    const outcome = store.createOutcome({ title: "Units", goal: "Parse SI units everywhere.", agents: ["ada"], budgetUsd: 10 });
    const step = store.createTask({ room: outcome.room, assignee: "ada", title: "A step", goal: "Do it.", budgetUsd: 1, outcome: outcome.id }, { words: { of: "primary", after: null } });
    store.finish(step.id, "failed", "Its gates failed.");
    expect(() => service.resumeOwn(step.id, "why not")).toThrow("It is a step of an outcome, which gives its work again within its own budget.");
    // Past its day it is yours too.
    service.setOwnDaily(2);
    expect(() => service.resumeOwn(waiting.id, "why not")).toThrow("That's past what your agent may commit on its own: $0.00 is left of the $2 a day it may commit on its own (yours to set: invincible agents daily). Take it up again yourself.");
  });
  test("your agent leaves be work a planned restart cut off: it is taken up again by itself once its VM command has surely ended, and cut off a second time it is yours", () => {
    const { store, service } = setup();
    const give = (title: string) => service.createTask({ room: "workshop", assignee: "ada", title, goal: title, budgetUsd: 1 }, { words: { of: "you", after: null } });
    const cut = give("Cut off");
    expect(store.claim(cut.id)).toBe(true);
    store.interruptForRestart(cut.id, Date.now() + 60_000, 5);
    expect(() => service.resumeOwn(cut.id, "why not")).toThrow("A restart cut it off, and it is taken up again by itself once the command it was running has surely ended: leave it be.");
    // Its wait over it is taken up again by itself; cut off then a second time, it waits for you, its room held.
    const twice = give("Cut off twice");
    expect(store.claim(twice.id)).toBe(true);
    store.interruptForRestart(twice.id, Date.now() - 1, 5);
    expect(store.resumeRestarted()).toBeGreaterThan(0);
    expect(store.claim(twice.id)).toBe(true);
    store.interruptForRestart(twice.id, Date.now() + 60_000, 5);
    expect(() => service.resumeOwn(twice.id, "why not")).toThrow("A restart cut it off a second time: what it had done is yours to review before it runs again.");
  });
  test("your agent gives work again, from a step of it when it names one: on its own word and within its money, the new task said to be given again after the old", () => {
    const { store, service } = setup();
    const old = service.createTask({ room: "workshop", assignee: "ada", title: "Parse units", goal: "Parse SI units.", gates: ["bun test"], budgetUsd: 5 }, { words: { of: "you", after: null } });
    store.finish(old.id, "failed", "Its gates failed.");
    const again = service.againOwn(old.id, { why: "its reviewer found the gap" });
    // Its words or the old ones, and its money: $3 at most though the old had more.
    expect(again).toMatchObject({ room: "workshop", assignee: "ada", title: "Parse units", goal: "Parse SI units.", gates: ["bun test"], budgetUsd: 3, givenBy: "primary", status: "queued" });
    expect(store.trail(again.id).entries.map((e) => e.text)).toContain(`Given again by your agent after “Parse units” (${old.id}): its reviewer found the gap, within its budget of $3, and of the $10.00 left of the $10 a day it may commit on its own`);
    // (A narrower goal, a gate added: its own gate stays, N4.)
    const rewritten = service.againOwn(old.id, { why: "narrower", goal: "Parse kilo and mega only.", gates: ["bun test", "bun test units"], budgetUsd: 1 });
    expect(rewritten).toMatchObject({ goal: "Parse kilo and mega only.", gates: ["bun test", "bun test units"], budgetUsd: 1 });
    expect(service.ownLeft()).toEqual({ usd: 6, of: "day" });
    // From a step it never kept: said so, and nothing is given.
    expect(() => service.againOwn(old.id, { why: "from a step", from: 2 })).toThrow(`Task ${old.id} has no step 2 kept to start from.`);
    expect(store.task(again.id)!.interventions).toBeUndefined();
  });
  test("tasks you give run at once: only an agent's waits for you", async () => {
    const { store, service } = setup();
    const given = service.createTask({ room: "workshop", assignee: "ada", title: "Yours", goal: "Yours" }, { words: { of: "you", after: null } });
    expect(given.status).toBe("queued");
    expect(given.proposedBy).toBeUndefined();
    service.start(); await service.settled();
    expect(store.task(given.id)?.status).toBe("done");
  });
  test("an unverified result fails and never releases its dependents", async () => {
    const calls: string[] = [];
    const { store, service } = setup({ executeTask: async (_agent, task) => { calls.push(task.id); return { verified: false, output: "I think it works" }; } });
    const a = service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    const b = service.createTask({ room: "workshop", assignee: "lin", title: "Next", goal: "Next", dependsOn: [a.id] }, { words: { of: "you", after: null } });
    service.start(); await service.settled();
    expect(calls).toEqual([a.id]); expect(store.task(a.id)?.status).toBe("failed"); expect(store.task(b.id)?.status).toBe("queued");
  });
});

describe("a task something else says may not start", () => {
  test("ends where it would have, saying why, whoever's yes it had, and holds up no other; one nothing can say of waits", async () => {
    const ran: string[] = [];
    const app = { id: `ag_${"A".repeat(22)}`, name: "Acme" };
    let why: string | null | Error = "Its agent is no longer offered to connected apps.";
    const { store, service } = setup({ mayStart: (task) => {
      if (task === theirs.id && why instanceof Error) throw why;
      return task === theirs.id ? (why as string | null) : null;
    }, executeTask: async (_agent, task) => (ran.push(task.id), { verified: true, output: "Verified" }) });
    let theirs = store.createTask({ room: "workshop", assignee: "ada", title: "Theirs", goal: "Fix it.", dependsOn: [], gates: [], budgetUsd: 1 }, { words: { of: "app", app } });
    const yours = service.createTask({ room: "workshop", assignee: "ada", title: "Yours", goal: "Fix that.", dependsOn: [], gates: [] }, { words: { of: "you", after: null } });
    service.start();
    service.control({ action: "approve", task: theirs.id, app: app.id });
    await service.settled();
    expect(store.task(theirs.id)).toMatchObject({ status: "stopped", error: "Its agent is no longer offered to connected apps." });
    expect(store.task(yours.id)!.status).toBe("done");
    // (Nothing can say whether it may: it isn't started, and waits; then it may.)
    theirs = store.createTask({ room: "workshop", assignee: "lin", title: "Theirs", goal: "Fix it all.", dependsOn: [], gates: [], budgetUsd: 1 }, { words: { of: "app", app } });
    why = new Error("its database is closed");
    service.control({ action: "approve", task: theirs.id, app: app.id });
    await service.settled();
    expect([store.task(theirs.id)!.status, ran]).toEqual(["queued", [yours.id]]);
    why = null;
    service.post({ room: "workshop", text: "hello" });
    await until(() => store.task(theirs.id)!.status === "done");
    expect(ran).toEqual([yours.id, theirs.id]);
  });
});

describe("work a planned restart cuts off", () => {
  const MINUTE = 60_000;
  /** A store on a clock of the test's own, with Ada in the workshop, and a runner that ends only when it is cut off. */
  function restartable() {
    const clock = { now: 1_000_000 };
    const store = new TeamStore(":memory:", () => clock.now);
    store.saveAgent({ id: "ada", name: "Ada" });
    store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"], turnBudget: 8 });
    const runs: string[] = [];
    const node = () => {
      const service = new TeamService({ store, respond: async () => "", restartWaitMs: 16 * MINUTE, shutdownGraceMs: 1, tickMs: 2, executeTask: async (_agent, task, context) => {
        runs.push(task.id);
        return new Promise((resolve) => context.signal.addEventListener("abort", () => resolve({ verified: false, output: "Cut off." }), { once: true }));
      } });
      fixtures.push({ store, service });
      return service;
    };
    return { clock, store, runs, node };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  test("waits out its VM command's deadline, holding the agent's other work, then is taken up again by itself, once", async () => {
    const { clock, store, runs, node } = restartable();
    const before = node();
    const task = before.createTask({ room: "workshop", assignee: "ada", title: "Long job", goal: "Long job" }, { words: { of: "you", after: null } });
    const next = before.createTask({ room: "workshop", assignee: "ada", title: "Next", goal: "Next" }, { words: { of: "you", after: null } });
    before.start(); await until(() => store.task(task.id)?.status === "running");
    await before.stop();
    expect(store.task(task.id)?.status).toBe("interrupted");
    expect(store.task(task.id)?.error).toMatch(/picks up again by itself .*at most 16 minutes after the restart/);
    expect(store.room("workshop")?.paused).toBe(false);

    // Back up a minute later: its last command may still be running in Ada's VM, so nothing of hers starts.
    clock.now += MINUTE;
    const after = node(); after.start(); await tick();
    expect([store.task(task.id)?.status, store.task(next.id)?.status, runs.length]).toEqual(["interrupted", "queued", 1]);

    // Its deadline passed: taken up again, ahead of what was given after it, with a line saying why.
    clock.now += 16 * MINUTE;
    await until(() => runs.length === 2);
    expect(runs).toEqual([task.id, task.id]);
    expect(store.trail(task.id).entries.map((entry) => entry.text)).toContain("Taken up again by itself after Invincible restarted.");

    // Cut off a second time: it waits for you now, its room held, however long the node is up.
    await after.stop();
    expect(store.task(task.id)?.error).toMatch(/again\. It was taken up once by itself already, so it waits for you/);
    expect(store.room("workshop")?.paused).toBe(true);
    clock.now += 60 * MINUTE;
    node().start(); await tick();
    expect([store.task(task.id)?.status, runs.length]).toEqual(["interrupted", 2]);
  });

  test("waits for you instead, once you pause or stop it, its agent or its room before it is taken up", async () => {
    for (const select of [{ agent: "ada" }, { room: "workshop" }] as const) {
      for (const action of ["pause", "stop"] as const) {
        const { clock, store, runs, node } = restartable();
        const before = node();
        const task = before.createTask({ room: "workshop", assignee: "ada", title: "Long job", goal: "Long job" }, { words: { of: "you", after: null } });
        before.start(); await until(() => store.task(task.id)?.status === "running");
        await before.stop();
        const after = node(); after.start();
        after.control({ ...select, action });
        clock.now += 20 * MINUTE; await tick();
        expect([action, store.task(task.id)?.status, store.task(task.id)?.error, runs.length]).toEqual([action, action === "pause" ? "interrupted" : "stopped", action === "pause" ? "Paused by you." : "Stopped by you.", 1]);
      }
    }
  });

  test("a reply cut off after it had done something waits for you; one that had only thought is taken up again by itself", async () => {
    for (const acted of [true, false]) {
      const clock = { now: 1_000_000 };
      const store = new TeamStore(":memory:", () => clock.now);
      store.saveAgent({ id: "ada", name: "Ada" });
      store.saveRoom({ id: "workshop", name: "Workshop", members: ["ada"], turnBudget: 8 });
      let replies = 0;
      const node = () => {
        const service = new TeamService({ store, restartWaitMs: 16 * MINUTE, shutdownGraceMs: 1, tickMs: 2, executeTask: async () => ({ verified: false, output: "" }), respond: async (_agent, _room, _history, context) => {
          replies += 1;
          // (A message sent is something done; so are its notes, a task proposed, an agent made, a command run.)
          if (acted) context.send({ room: "workshop" }, "On it.");
          return new Promise<string>((resolve) => context.signal.addEventListener("abort", () => resolve(""), { once: true }));
        } });
        fixtures.push({ store, service });
        return service;
      };
      const before = node();
      before.post({ room: "workshop", text: "@ada, look into it." });
      before.start(); await until(() => store.deliveries("workshop").some((d) => d.status === "running"));
      await before.stop();
      const reply = () => store.deliveries("workshop")[0]!;
      expect([acted, reply().status, store.room("workshop")?.paused]).toEqual([acted, "interrupted", acted]);
      expect(reply().error).toMatch(acted ? /after it had already done something .* so it waits for you/ : /picks up again by itself/);

      const after = node(); after.start();
      clock.now += 20 * MINUTE;
      if (acted) {
        await tick();
        expect([reply().status, replies]).toEqual(["interrupted", 1]);
      } else {
        await until(() => replies === 2);
      }
      await after.stop();
    }
  });

  test("a crash leaves no such mark: what it cut off waits for you, its room held", async () => {
    const { clock, store, runs, node } = restartable();
    const before = node();
    const task = before.createTask({ room: "workshop", assignee: "ada", title: "Long job", goal: "Long job" }, { words: { of: "you", after: null } });
    before.start(); await until(() => store.task(task.id)?.status === "running");
    // (No stop(): the process died. The next start finds the job still marked running.)
    clock.now += 60 * MINUTE;
    const after = new TeamService({ store, respond: async () => "", executeTask: async () => ({ verified: true, output: "Never" }), tickMs: 2 });
    fixtures.push({ store, service: after });
    after.start(); await tick();
    expect([store.task(task.id)?.status, store.task(task.id)?.error, store.room("workshop")?.paused, runs.length]).toEqual(["interrupted", "The node stopped during this work. Review it before resuming.", true, 1]);
  });
});

describe("stopping, interruption and resource bounds", () => {
  test("a runner settling after bounded shutdown never touches the closed database or observers", async () => {
    const finish = deferred<{ verified: boolean; output: string }>(); let changes = 0;
    let rejectedAfterClose: boolean[] = [];
    const { store, service } = setup({ timeoutMs: 20, shutdownGraceMs: 1, onChange: () => { changes++; }, executeTask: async (_agent, _task, context) => {
      const outcome = await finish.promise;
      rejectedAfterClose = [
        () => context.emit("Late progress"),
        () => context.remember("Late memory"),
        () => context.send({ agent: "lin" }, "Late message"),
        () => context.delegate({ assignee: "lin", title: "Late task", goal: "Late task" }),
      ].map((write) => { try { write(); return false; } catch (error) { return (error as Error).message === "This agent's work has stopped."; } });
      return outcome;
    } });
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    service.start(); await until(() => store.task(task.id)?.status === "running");
    await service.stop();
    expect(store.task(task.id)?.status).toBe("interrupted");
    store.close(); fixtures.splice(fixtures.findIndex((f) => f.service === service), 1);
    const atClose = changes;
    expect(() => service.planWorkspace("ada", "host")).toThrow("This team controller has stopped.");
    expect(() => service.setWorkspace("ada", { node: "host", id: "0123456789" })).toThrow("This team controller has stopped.");
    expect(() => service.post({ room: "workshop", text: "Late owner request" })).toThrow("This team controller has stopped.");
    finish.resolve({ verified: true, output: "Too late" });
    await service.settled(); await new Promise((resolve) => setTimeout(resolve, 25));
    expect(changes).toBe(atClose);
    expect(rejectedAfterClose).toEqual([true, true, true, true]);
    await service.stop();
  });
  test("pause cancels an active agent, keeps queued work, and requires explicit resume", async () => {
    let calls = 0;
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => { if (agent.id !== "ada") return ""; calls++; if (calls > 1) return ""; return new Promise<string>((resolve) => context.signal.addEventListener("abort", () => resolve("late words"), { once: true })); } });
    service.post({ room: "workshop", text: "@ada @lin: work." }); service.start(); await until(() => calls === 1);
    service.control({ agent: "ada", action: "pause" }); await service.settled();
    expect(store.agent("ada")?.enabled).toBe(false);
    expect(store.room("workshop")?.paused).toBe(false);
    expect(store.messages("workshop").some((m) => m.text === "late words")).toBe(false);
    service.control({ agent: "ada", action: "resume" }); await service.settled(); expect(calls).toBe(2);
  });
  test("room stop cancels work and old manually stopped jobs do not replay when a room resumes", async () => {
    const { store, service } = setup();
    service.post({ room: "workshop", text: "@ada @lin: work." }); service.control({ room: "workshop", action: "stop" });
    service.start(); await service.settled();
    expect(store.deliveries().every((d) => d.status === "stopped")).toBe(true);
    service.control({ room: "workshop", action: "resume" }); await service.settled();
    expect(store.deliveries().every((d) => d.status === "stopped")).toBe(true);
    expect(store.agents().every((t) => t.turnsToday === 0)).toBe(true);
  });
  test("a callback ignoring timeout keeps its VM lock until it ends and cannot publish late results", async () => {
    const finish = deferred<{ verified: boolean; output: string }>(); let calls = 0;
    const { store, service } = setup({ timeoutMs: 10, executeTask: async () => { calls++; return finish.promise; } });
    const a = service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    const b = service.createTask({ room: "workshop", assignee: "ada", title: "Next", goal: "Next" }, { words: { of: "you", after: null } });
    service.start(); await until(() => store.task(a.id)?.status === "interrupted");
    expect(calls).toBe(1); expect(store.task(b.id)?.status).toBe("queued");
    expect(() => service.control({ task: a.id, action: "resume" })).toThrow(/still stopping/);
    finish.resolve({ verified: true, output: "Too late" }); await service.settled();
    expect(store.task(a.id)).toMatchObject({ status: "interrupted", verified: false, output: "" });
  });
  test("a task may be given a longer limit than a reply: work in a repository takes longer than an answer", async () => {
    const { store, service } = setup({ timeoutMs: 10, taskTimeoutMs: 5_000, executeTask: async () => { await Bun.sleep(60); return { verified: true, output: "Checked" }; } });
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "Long", goal: "Long" }, { words: { of: "you", after: null } });
    service.start(); await until(() => !["queued", "running"].includes(store.task(task.id)?.status ?? ""));
    // (At the reply's limit of 10 ms it would have been interrupted, and its room held.)
    expect(store.task(task.id)).toMatchObject({ status: "done", verified: true });
  });
  test("a task with no limit of time is never stopped by the clock: an agent's, which its audit watches instead", async () => {
    const { store, service } = setup({ timeoutMs: 10, taskTimeoutMs: null, executeTask: async () => { await Bun.sleep(60); return { verified: true, output: "Checked" }; } });
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "Long", goal: "Long" }, { words: { of: "you", after: null } });
    service.start(); await until(() => !["queued", "running"].includes(store.task(task.id)?.status ?? ""));
    expect(store.task(task.id)).toMatchObject({ status: "done", verified: true });
    expect(store.room("workshop")?.paused).toBe(false);
  });
  test("restart resumes untouched queues but does not replay interrupted side effects", async () => {
    let calls = 0;
    const { store, service } = setup({ executeTask: async () => { calls++; return { verified: true, output: "Checked" }; } });
    const active = store.createTask({ room: "workshop", assignee: "ada", title: "Interrupted", goal: "Interrupted" }, { words: { of: "you", after: null } });
    const queued = store.createTask({ room: "workshop", assignee: "lin", title: "Queued", goal: "Queued" }, { words: { of: "you", after: null } });
    store.claim(active.id);
    service.start(); await service.settled();
    expect(calls).toBe(0); expect(store.task(active.id)?.status).toBe("interrupted"); expect(store.task(queued.id)?.status).toBe("queued");
    service.control({ room: "workshop", action: "resume" }); await service.settled();
    expect(calls).toBe(2); expect(store.task(active.id)?.status).toBe("done");
  });
});

describe("removing an agent", () => {
  test("its work is stopped first, then it is gone; the room goes on without it", async () => {
    let calls = 0;
    const heard: string[] = [];
    const { store, service } = setup({ respond: async (agent, _room, _history, context) => {
      if (agent.id !== "ada") { heard.push(agent.id); return ""; }
      calls++;
      return new Promise<string>((resolve) => context.signal.addEventListener("abort", () => resolve("late words"), { once: true }));
    } });
    service.post({ room: "workshop", text: "@ada @lin: work." }); service.start(); await until(() => calls === 1);
    const next = service.createTask({ room: "workshop", assignee: "ada", title: "Next", goal: "Next" }, { words: { of: "you", after: null } });
    const removed = await service.remove("ada");
    expect(removed).toMatchObject({ id: "ada", enabled: false });
    expect(removed.removedAt).toBeGreaterThan(0);
    expect(store.agent("ada")).toBeNull();
    expect(service.activeWork().some((work) => work.agent === "ada")).toBe(false);
    // What it was saying never lands; what it was doing and what waited for it both say why they stopped.
    expect(store.messages("workshop").some((m) => m.text === "late words")).toBe(false);
    expect(store.deliveries().find((d) => d.agent === "ada")).toMatchObject({ status: "stopped", error: "Stopped to remove its agent." });
    expect(store.task(next.id)).toMatchObject({ status: "stopped", error: "Its agent was removed." });
    service.post({ room: "workshop", text: "@lin, carry on." }); await service.settled();
    expect(heard.filter((id) => id === "lin")).toHaveLength(2);
    expect(store.deliveries().filter((d) => d.agent === "ada")).toHaveLength(1);
    expect(() => service.control({ agent: "ada", action: "resume" })).toThrow(/was removed/);
    await expect(service.remove("ada")).rejects.toThrow(/was removed/);
  });

  test("work that will not stop keeps the worker: paused, and still here to remove once it has ended", async () => {
    const finish = deferred<{ verified: boolean; output: string }>(); let calls = 0;
    const { store, service } = setup({ executeTask: async () => { calls++; return finish.promise; } });
    const first = service.createTask({ room: "workshop", assignee: "ada", title: "First", goal: "First" }, { words: { of: "you", after: null } });
    const waiting = service.createTask({ room: "workshop", assignee: "ada", title: "Waiting", goal: "Waiting" }, { words: { of: "you", after: null } });
    service.start(); await until(() => calls === 1);
    await expect(service.remove("ada", { waitMs: 20 })).rejects.toThrow(/still stopping/);
    expect(store.agent("ada")).toMatchObject({ enabled: false });
    expect(store.room("workshop")!.members).toEqual(["ada", "lin"]);
    expect(store.task(first.id)).toMatchObject({ status: "stopped", error: "Stopped to remove its agent." });
    // What had not started is untouched: resuming the worker would run it.
    expect(store.task(waiting.id)!.status).toBe("queued");
    finish.resolve({ verified: true, output: "Too late" }); await service.settled();
    expect(store.task(first.id)).toMatchObject({ status: "stopped", verified: false, output: "" });
    expect((await service.remove("ada")).removedAt).toBeGreaterThan(0);
    expect(store.task(waiting.id)).toMatchObject({ status: "stopped", error: "Its agent was removed." });
  });

  test("a workspace goes only when the caller releases it; a release that fails leaves the agent here and bound", async () => {
    const { store, service } = setup();
    service.start();
    service.setWorkspace("ada", { node: "host", id: "0123456789" });
    // Nobody said the workspace may go: refused before anything is touched.
    await expect(service.remove("ada")).rejects.toThrow(/workspace/);
    expect(store.agent("ada")).toMatchObject({ enabled: true, workspace: { node: "host", id: "0123456789" } });
    await expect(service.remove("ada", { release: async () => { throw new TeamError(424, "its VM host is offline"); } })).rejects.toThrow(/offline/);
    expect(store.agent("ada")).toMatchObject({ enabled: false, workspace: { node: "host", id: "0123456789" } });
    const released: string[] = [];
    const removed = await service.remove("ada", { release: async (member) => { released.push(`${member.workspace!.node}/${member.workspace!.id}`); } });
    expect(released).toEqual(["host/0123456789"]);
    expect(removed).toMatchObject({ id: "ada", workspace: null });
    expect(removed.removedAt).toBeGreaterThan(0);
    expect(store.agent("ada")).toBeNull();
  });

  test("while it is being removed nothing brings it back, changes it or gives it a workspace", async () => {
    const gate = deferred();
    const { store, service } = setup();
    service.start();
    service.setWorkspace("ada", { node: "host", id: "0123456789" });
    const removing = service.remove("ada", { release: () => gate.promise });
    await Promise.resolve();
    expect(() => service.control({ agent: "ada", action: "resume" })).toThrow(/being removed/);
    expect(() => service.saveAgent({ id: "ada", name: "Ada", enabled: true })).toThrow(/being removed/);
    expect(() => service.planWorkspace("ada", "host")).toThrow(/being removed/);
    expect(() => service.setWorkspace("ada", null)).toThrow(/being removed/);
    await expect(service.remove("ada", { release: async () => {} })).rejects.toThrow(/being removed/);
    expect(store.agent("ada")).toMatchObject({ enabled: false, workspace: { node: "host", id: "0123456789" } });
    gate.resolve();
    expect((await removing).removedAt).toBeGreaterThan(0);
    expect(store.agent("ada")).toBeNull();
    // Nobody else was held up by it.
    expect(service.saveAgent({ id: "lin", name: "Lin" }).id).toBe("lin");
  });

  test("the caller's release runs for an agent with no binding too, and a release already made is not left half done by a controller that begins to stop", async () => {
    // A VM made just before a crash may never have been bound: only the caller can know, so it is always asked.
    const { store, service } = setup();
    service.start();
    const asked: (string | null)[] = [];
    await service.remove("sam", { release: async (member) => { asked.push(member.workspace?.id ?? null); } });
    expect(asked).toEqual([null]);
    expect(store.agent("sam")).toBeNull();
    // The VM is destroyed, and the controller begins to stop before the record is retired: it is retired all the same.
    service.setWorkspace("ada", { node: "host", id: "0123456789" });
    let stopping: Promise<void> | undefined;
    const removed = await service.remove("ada", { release: async () => { stopping = service.stop(); } });
    expect(removed).toMatchObject({ id: "ada", workspace: null });
    expect(removed.removedAt).toBeGreaterThan(0);
    expect(store.agent("ada")).toBeNull();
    await stopping;
  });

  test("its observers hear of it, and a stopped controller removes no one", async () => {
    let changes = 0;
    const { store, service } = setup({ onChange: () => { changes++; } });
    service.start();
    const before = changes;
    await service.remove("sam");
    expect(changes).toBeGreaterThan(before);
    await service.stop();
    await expect(service.remove("ada")).rejects.toThrow(/stopped/);
    expect(store.agent("ada")).not.toBeNull();
  });
});

describe("a steer of a running task", () => {
  test("it reaches the task's own run at its next safe point, once, in order; a run that asks again finds nothing new", async () => {
    const started = deferred();
    const go = deferred();
    const handed: unknown[][] = [];
    const { store, service } = setup({
      executeTask: async (_agent, _task, context) => {
        started.resolve();
        await go.promise;
        handed.push([...(context.steers?.(3) ?? [])]);
        handed.push([...(context.steers?.(4) ?? [])]);
        return { verified: true, output: "Verified" };
      },
    });
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "Schema", goal: "Write the parser" }, { words: { of: "you", after: null } });
    service.start();
    await started.promise;
    expect(service.steer({ task: task.id, text: "Use the new schema." }, "owner")).toMatchObject({ task: { id: task.id, steers: [{ by: "owner", text: "Use the new schema." }] }, steer: { by: "owner", text: "Use the new schema." } });
    // Found by the agent whose running task it is, as your agent names it.
    expect(service.steer({ agent: "ada", text: "Keep the old reader." }, "primary").task.id).toBe(task.id);
    go.resolve();
    await service.settled();
    expect(handed).toEqual([[{ by: "owner", text: "Use the new schema." }, { by: "primary", text: "Keep the old reader." }], []]);
    expect(store.task(task.id)!.steers!.map((s) => s.taken?.step)).toEqual([3, 3]);
  });

  // A Gemini plan works only on your own repositories, and your agent directs it as any plan (the owner's word, 28 November
  // 2026): its steer and yours both reach a task that runs on it.
  test("on a Gemini plan too: your agent's steer reaches the task's run, as yours does", async () => {
    const started = deferred();
    const go = deferred();
    const handed: unknown[] = [];
    const { store, service } = setup({
      executeTask: async (_agent, _task, context) => {
        started.resolve();
        await go.promise;
        handed.push(...(context.steers?.(1) ?? []));
        return { verified: true, output: "Verified" };
      },
    });
    store.saveAgent({ id: "gem", name: "Gem", harness: "antigravity", repository: "https://github.com/example/app" });
    service.saveRoom({ id: "workshop", name: "Workshop", members: ["ada", "lin", "gem"] });
    const task = service.createTask({ room: "workshop", assignee: "gem", title: "Fix the sum", goal: "Fix the sum in calc.py." }, { words: { of: "you", after: null } });
    service.start();
    await started.promise;
    expect(service.steer({ task: task.id, text: "Run its tests first." }, "primary").steer).toMatchObject({ by: "primary", text: "Run its tests first." });
    expect(service.steer({ agent: "gem", text: "And keep the old reader." }, "owner").task.id).toBe(task.id);
    go.resolve();
    await service.settled();
    expect(handed).toEqual([{ by: "primary", text: "Run its tests first." }, { by: "owner", text: "And keep the old reader." }]);
  });

  test("an agent at no task is said to be, by its name; a task that has ended is refused in the store's words", async () => {
    const { service } = setup();
    expect(() => service.steer({ agent: "lin", text: "Use the new schema." }, "owner")).toThrow("Lin isn't at work on a task now: say it in its conversation, or give it a task.");
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "Schema", goal: "Write the parser" }, { words: { of: "you", after: null } });
    service.start();
    await service.settled();
    expect(() => service.steer({ task: task.id, text: "Use the new schema." }, "owner")).toThrow("It has ended: give it again from a step instead.");
    expect(() => service.steer({ text: "neither" } as never, "owner")).toThrow(TeamError);
  });
});

describe("work whose plan is spent (I15 step 8)", () => {
  test("every model it could run on spent, its plan saying when it resets: it rests until then, not failed, and its agent takes other work meanwhile", async () => {
    const reset = Date.now() + 2 * 3_600_000;
    const { store, service } = setup({
      executeTask: async (_agent, task) =>
        task.title === "Spent"
          ? { verified: false, output: "Wrote half the parser.", error: "gave-up", rest: { until: reset, why: "Codex's allowance is spent; it resets soon" } }
          : { verified: true, output: "Verified" },
    });
    const spent = service.createTask({ room: "workshop", assignee: "ada", title: "Spent", goal: "Write the parser" }, { words: { of: "you", after: null } });
    const other = service.createTask({ room: "workshop", assignee: "ada", title: "Other", goal: "Write the reader" }, { words: { of: "you", after: null } });
    service.start();
    await service.settled();
    expect(store.task(spent.id)).toMatchObject({ status: "interrupted", output: "Wrote half the parser." });
    expect(store.task(spent.id)!.error).toStartWith("Codex's allowance is spent; it resets soon. It rests until its plan's window resets, and goes on by itself at ");
    expect(store.task(other.id)!.status).toBe("done");
  });
});

describe("the account a task's work began on (I15 step 9)", () => {
  test("its run is told the account its work began on, and what it begins on is kept: taken up again, it is told that one", async () => {
    const SEAT = `st_${"s".repeat(22)}`;
    const told: unknown[] = [];
    let runs = 0;
    const { store, service } = setup({
      executeTask: async (_agent, _task, context) => {
        told.push(context.account ?? null);
        if (runs++ === 0) {
          context.onAccount?.({ seat: SEAT, kind: "claude-subscription" });
          return { verified: false, output: "Half done.", error: "gave-up", rest: { until: Date.now() - 1, why: "Every seat of yours that could take it is spent (Work Max)" } };
        }
        return { verified: true, output: "Verified" };
      },
      tickMs: 10,
    });
    const task = service.createTask({ room: "workshop", assignee: "ada", title: "Parser", goal: "Write the parser" }, { words: { of: "you", after: null } });
    service.start();
    await service.settled();
    expect(store.task(task.id)!.status).toBe("interrupted");
    // (Its rest is over at once: the controller's next look takes it up again by itself.)
    for (let n = 0; n < 200 && store.task(task.id)!.status !== "done"; n++) await Bun.sleep(10);
    await service.settled();
    expect(store.task(task.id)!.status).toBe("done");
    expect(told).toEqual([null, { seat: SEAT, kind: "claude-subscription" }]);
  });
});
