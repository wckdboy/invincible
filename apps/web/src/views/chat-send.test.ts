import { afterAll, beforeAll, expect, test } from "bun:test";
import { ApiError, type Api } from "../api.ts";
import type { Once } from "../lib/once.ts";
import { composerEdited, openConversation, sendMessage } from "./chat.ts";

/*
 * What you typed while it worked, whose answer was lost: pressed again it goes where it went first, as the same change,
 * even where the turn has ended since (a steer that landed, sent again as a message, was a second turn, with its tools).
 */

const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
beforeAll(() => Object.defineProperty(globalThis, "document", { configurable: true, value: { hidden: false } }));
afterAll(() => {
  if (saved) Object.defineProperty(globalThis, "document", saved);
  else delete (globalThis as { document?: unknown }).document;
});

const TURN = "tn_AAAAAAAAAAAAAAAAAAAAAA";
const lostError = () => new ApiError(0, "No answer from 127.0.0.1:7777, so it may have gone through.", null, [], false, true, true);

function chat(id: string) {
  const calls: { path: string; body: Record<string, unknown>; key: string }[] = [];
  const asked: string[] = [];
  let reply: (path: string) => unknown = () => lostError();
  let end: () => void = () => {};
  const ended = new Promise<void>((resolve) => (end = resolve));
  let working = true;
  const summary = { id, title: "Plans", project: null, role: "planner", pinned: false, createdAt: 1, updatedAt: 1, count: 0, state: "streaming", queued: 0, held: null, needs: null };
  const turn = { id: TURN, conversation: id, state: "streaming", startedAt: 1, deadline: 9e15, steering: 0, text: "", watchable: true };
  const api = {
    peek: () => null,
    get: async (path: string) => (path === "/api/turns" ? { turns: working ? [turn] : [], chats: "a" } : { conversations: [summary] }),
    post: async (path: string) => (asked.push(path), { conversation: { ...summary, messages: [], turn: working ? turn : null, queue: [] } }),
    events: async function* () {
      yield { type: "turn", id: TURN, deadline: 9e15 };
      await ended;
      working = false;
      yield { type: "done", ref: "m", usage: null };
    },
    chat: async function* (body: unknown) {
      asked.push(`chat ${JSON.stringify(body).slice(0, 40)}`);
    },
    once: async (one: Once, path: string, body: Record<string, unknown>) => {
      const sent = one.begin(path, body);
      calls.push({ path, body, key: sent.key });
      const answer = reply(path);
      one.end(sent, answer instanceof ApiError && answer.unknown);
      if (answer instanceof ApiError) throw answer;
      return answer;
    },
  } as unknown as Api;
  return { api, calls, asked, ends: async () => (end(), await Bun.sleep(20)), replies: (fn: typeof reply) => void (reply = fn) };
}

test("a steer whose answer was lost, pressed again after its turn ended, is sent as that steer again: never as a message", async () => {
  const c = chat("cv_BBBBBBBBBBBBBBBBBBBBBB");
  await openConversation(c.api, "cv_BBBBBBBBBBBBBBBBBBBBBB");
  await Bun.sleep(10);
  expect(await sendMessage(c.api, "shorter", { how: "steer" })).toEqual({ problem: expect.stringContaining("may have gone through") });
  await c.ends();
  c.replies(() => ({ steered: true, waiting: 0, repeated: { at: 1 } }));
  expect(await sendMessage(c.api, "shorter")).toBe("steered");
  expect(c.calls.map(({ path, body }) => [path, body.turn, body.text])).toEqual([["/api/turns/steer", TURN, "shorter"], ["/api/turns/steer", TURN, "shorter"]]);
  expect(c.calls[1]!.key).toBe(c.calls[0]!.key);
  expect(c.asked.filter((path) => path.startsWith("chat"))).toEqual([]);
});

test("a queued message whose answer was lost goes to the queue again, whatever Enter would do now", async () => {
  const c = chat("cv_CCCCCCCCCCCCCCCCCCCCCC");
  await openConversation(c.api, "cv_CCCCCCCCCCCCCCCCCCCCCC");
  await Bun.sleep(10);
  await sendMessage(c.api, "then the docs", { how: "queue" });
  c.replies(() => ({ queue: [], held: null, started: null, repeated: { at: 1 } }));
  expect(await sendMessage(c.api, "then the docs", { how: "steer" })).toBe("queued");
  expect(c.calls.map(({ path }) => path)).toEqual(["/api/conversations/queue", "/api/conversations/queue"]);
  expect(c.calls[1]!.key).toBe(c.calls[0]!.key);
  await c.ends();
});

test("edited since, or refused for good, it is what it says now: a new message once its turn has ended", async () => {
  const c = chat("cv_DDDDDDDDDDDDDDDDDDDDDD");
  await openConversation(c.api, "cv_DDDDDDDDDDDDDDDDDDDDDD");
  await Bun.sleep(10);
  await sendMessage(c.api, "shorter", { how: "steer" });
  composerEdited();
  await c.ends();
  expect(await sendMessage(c.api, "shorter")).toBe("sent");
  expect(c.calls).toHaveLength(1);
  expect(c.asked.filter((path) => path.startsWith("chat"))).toHaveLength(1);
});
