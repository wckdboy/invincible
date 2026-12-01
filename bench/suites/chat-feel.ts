import { CHAT_TARGETS, FEEL_PARTS } from "../../packages/core/src/index.ts";
import { type Asked, ChatNode, CHUNKS, PER_TOKEN, promptText, samePrefix, SPEED } from "../chat/node.ts";
import type { Suite } from "../lib.ts";

/*
 * How your chat feels, our own share of it: a real node in the shape of the owner's (bench/chat/node.ts) answers over
 * its own HTTP, with stand-in models of a set speed. Counted, the same on every machine: what a call is given, by part;
 * how much of it the provider has already read (its cache); what is waited for before the model is asked; what a
 * client is sent for each word. Timed: from your message to the first word and to the end, the stand-ins' own time
 * taken off. The owner's targets (core's CHAT_TARGETS) are of a real model on their own node; `invincible doctor --chat`
 * says those.
 */

const HELLOS = 12;

/** What the day's name and the machine's own zone make of the time it is told, in characters: no change of ours. */
const CLOCK = 60;

/** How many of these were awaited: they ended before the first call to the strong model left. */
const before = (asked: readonly Asked[], what: Asked["what"], text?: string): number => {
  const first = asked.find((a) => a.what === "strong")!;
  return asked.filter((a) => a.what === what && a.ended !== null && a.ended <= first.at && (text === undefined || JSON.stringify(a.body).includes(text))).length;
};

export const suite: Suite = {
  name: "chat-feel",
  about: "your chat on a node of the owner's shape with stand-in models of a set speed: what a call is given by part, what the provider's cache can keep, what is waited for, and our own share of the time",
  headline: ["chat.prompt.tokens", "chat.prompt.tools", "chat.prompt.memory", "chat.cache.next-turn", "chat.waits.embed", "chat.waits.fold", "chat.waits.cold-embed", "chat.results.connectors", "chat.front.calls", "chat.front.handed", "chat.ours.first-word", "chat.ours.end", "chat.ours.handed-over"],
  held: { "chat.prompt.tokens": CHAT_TARGETS.prompt, "chat.front.prompt": CHAT_TARGETS.prompt, "chat.waits.fold": 0, "chat.waits.cold-embed": 0, "chat.wire.repeated": 0, "chat.front.calls": 2, "chat.front.handed": 3 },
  async run(ctx) {
    const node = await ChatNode.start(ctx.seed);
    try {
      // An ordinary first turn: what its one call is given.
      const answer = node.words(1300);
      const hello = await node.ask("Which build should the agent review this week, and what does the test report say of it?", [{ say: answer }]);
      const given = hello.feel.calls[0]!.chars;
      const whole = promptText(hello.asked.find((a) => a.what === "strong")!.body);
      ctx.quality("chat.prompt.chars", whole.length, "chars", "lower", { note: "an ordinary first turn's whole request: its tools and its messages", resolution: CLOCK });
      ctx.quality("chat.prompt.tokens", Math.round(whole.length / PER_TOKEN), "tokens", "lower", { note: `the same at ${PER_TOKEN} characters a token, as DeepSeek counted the real one (the target: under ${CHAT_TARGETS.prompt})`, resolution: CLOCK / PER_TOKEN });
      for (const part of FEEL_PARTS) ctx.quality(`chat.prompt.${part}`, given[part], "chars", "lower", { note: `of it, the node's own count of the part`, ...(part === "context" ? { resolution: CLOCK } : {}) });
      ctx.quality("chat.prompt.tool-count", hello.asked[0] ? (hello.asked.find((a) => a.what === "strong")!.body.tools ?? []).length : 0, "tools", "lower", { note: "tools whose schemas go with it" });
      ctx.quality("chat.waits.embed", before(hello.asked, "embed"), "calls", "lower", { note: "calls to the embedder an ordinary turn waits for before its model is asked" });
      const text = hello.events.reduce((sum, e) => sum + (e.type === "text" ? e.text.length : 0), 0);
      ctx.quality("chat.wire.repeated", text - answer.length, "chars", "lower", { note: "characters of an answer a client is sent more than once (each event carries only its delta)" });
      ctx.quality("chat.wire.bytes-per-char", hello.wire.length / answer.length, "bytes", "lower", { resolution: 0.2, note: "what a client is sent for each character of an answer, every event with it" });

      // The same chat goes on: what a provider that keeps what it read can serve of each call.
      const agents = await node.ask("What are my agents doing right now, and is anything waiting for me?", [{ call: [["team", {}], ["notices", {}]] }, { say: node.words(900) }], hello.conversation);
      const strong = (r: { asked: Asked[] }) => r.asked.filter((a) => a.what === "strong").map((a) => promptText(a.body));
      const [first, second] = strong(agents);
      ctx.quality("chat.cache.next-turn", samePrefix(whole, first!) / whole.length, "", "higher", { resolution: 0.002, note: "of a turn's call, the share the next turn's begins with (what its provider's cache serves)" });
      ctx.quality("chat.cache.next-round", samePrefix(first!, second!) / first!.length, "", "higher", { resolution: 0.002, note: "of a call, the share the next round of the same turn begins with" });
      const services = await node.ask("Which services can you reach for me, and what can you do with them?", [{ call: [["connectors", {}]] }, { say: node.words(900) }], hello.conversation);
      const toolChars = (r: typeof services, name: string) => r.feel.tools.filter((t) => t.name === name).reduce((sum, t) => sum + t.chars, 0);
      ctx.quality("chat.results.connectors", toolChars(services, "connectors"), "chars", "lower", { note: "what `connectors` comes to with 11 services, which every later call of the turn carries" });
      ctx.quality("chat.results.team", toolChars(agents, "team"), "chars", "lower", { note: "what `team` comes to with 5 agents" });

      // An embedder that is cold (its model loading): an answer doesn't wait for it.
      node.embedMs = 2000;
      const cold = await node.ask("Which test report is the newest, and what does the review of it say?", [{ say: node.words(900) }]);
      node.embedMs = SPEED.embed;
      ctx.quality("chat.waits.cold-embed", before(cold.asked, "embed"), "calls", "lower", { note: "calls to an embedder 2 s slow that a turn waits for before its model is asked" });

      // A long chat, its older words past what is kept whole: what the turn waits for, and once it is folded, what it carries.
      const long = node.daemon.chats.create({ title: "A long one", project: null, role: "planner" });
      for (let i = 0; i < 30; i++) {
        node.daemon.chats.addUser(long.id, node.words(400));
        node.daemon.chats.finishAnswer(long.id, node.daemon.chats.startAnswer(long.id), { content: node.words(1500), model: "stand-in/strong", steps: [], status: "done", error: null }, true);
      }
      const folded = await node.ask("And what did we say about the plan?", [{ say: node.words(900) }], long.id);
      ctx.quality("chat.waits.fold", before(folded.asked, "quick"), "calls", "lower", { note: "calls to the quick model a long chat's turn waits for before its own model is asked" });
      for (let i = 0; i < 400 && !node.daemon.chats.told(long.id).story; i++) await Bun.sleep(10);
      const next = await node.ask("And after that?", [{ say: node.words(900) }], long.id);
      ctx.quality("chat.prompt.long-history", next.feel.calls[0]!.chars.history, "chars", "lower", { note: "what was said before (its story, then its newest words), as a long chat's call is given it once folded", resolution: 8 });

      // A quick model answering first: an ordinary question is one call to it; one handed over is one to each, and the strong
      // one's is the call it would have been.
      await node.quickFirst();
      const question = "Which build should the agent review this week, and what does the test report say of it?";
      const quick = await node.ask(question, [], undefined, [{ say: answer }]);
      ctx.quality("chat.front.sort-beside", quick.asked.find((a) => a.what === "sort")!.at <= quick.asked.find((a) => a.what === "quick")!.at + SPEED.sort ? 1 : 0, "", "higher", { note: "the sorting is asked beside the answer, not before it" });
      ctx.quality("chat.front.calls", quick.asked.filter((a) => a.what !== "embed").length, "calls", "lower", { note: "model calls an ordinary question takes, answered by the quick model: its answer, and the sorting of what was asked beside it" });
      ctx.quality("chat.front.prompt", Math.round(promptText(quick.asked.find((a) => a.what === "quick")!.body).length / PER_TOKEN), "tokens", "lower", { note: `what its one call is given, at ${PER_TOKEN} characters a token`, resolution: CLOCK / PER_TOKEN });
      const handed = await node.ask(question, [{ say: answer }]);
      ctx.quality("chat.front.handed", handed.asked.filter((a) => a.what !== "embed").length, "calls", "lower", { note: "model calls a question handed over at once takes: the quick model's, the sorting beside it, then the strong one's" });
      const strongly = handed.asked.find((a) => a.what === "strong")!.body;
      ctx.quality("chat.front.same-prefix", samePrefix(promptText({ ...strongly, messages: strongly.messages.slice(0, -1) }), whole) / promptText({ ...strongly, messages: strongly.messages.slice(0, -1) }).length, "", "higher", { resolution: 0.002, note: "of the strong one's call after a hand-over, all before the question, the share that is what it would have been asked with no quick model before it" });
      const gaps: number[] = [];
      const began0 = performance.now();
      for (let i = 0; i < HELLOS; i++) {
        const turn = await node.ask(`Plan number ${i} of it.`, [{ say: answer }]);
        ctx.pulse();
        const [a, b] = turn.feel.calls;
        gaps.push(b!.sent - a!.end);
      }
      ctx.speed("chat.ours.handed-over", gaps, "ms", "lower", [began0, performance.now()], "from the quick model's handing over to the strong one's being asked");
      await node.call("setRoster", { role: "chat", models: ["stand-in/strong"] });

      // Timed: a short chat's turns, one after another, each our own share (the stand-ins' time taken off).
      const words: number[] = [];
      const ends: number[] = [];
      const sent: number[] = [];
      const began = performance.now();
      for (let i = 0; i < HELLOS; i++) {
        const turn = await node.ask(`And number ${i}, what of it?`, [{ say: answer }]);
        ctx.pulse();
        words.push(turn.feel.word! - SPEED.first);
        ends.push(turn.feel.end - SPEED.first - SPEED.chunk * (CHUNKS - 1));
        sent.push(turn.feel.calls[0]!.sent);
      }
      const span = [began, performance.now()] as const;
      ctx.speed("chat.ours.sent", sent, "ms", "lower", span, "from your message to its leaving for the model");
      ctx.speed("chat.ours.first-word", words, "ms", "lower", span, `from your message to the first word, the stand-in's ${SPEED.first} ms taken off`);
      ctx.speed("chat.ours.end", ends, "ms", "lower", span, "from your message to the end, the stand-in's own time taken off (timers' lateness in it)");
    } finally {
      await node.stop();
    }
  },
};
