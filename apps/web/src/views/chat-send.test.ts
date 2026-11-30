import { afterAll, beforeAll, expect, test } from "bun:test";
import { ApiError, type Api } from "../api.ts";
import type { Once } from "../lib/once.ts";
import { composerEdited, openConversation, retryLast, sendMessage } from "./chat.ts";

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
  let chatLost = false;
  const chats: { key: string; retry: boolean }[] = [];
  /** What the node keeps of the chat. */
  let held: unknown[] = [];
  const summary = { id, title: "Plans", project: null, role: "planner", pinned: false, createdAt: 1, updatedAt: 1, count: 0, state: "streaming", queued: 0, held: null, needs: null };
  const turn = { id: TURN, conversation: id, state: "streaming", startedAt: 1, deadline: 9e15, steering: 0, text: "", watchable: true };
  const api = {
    peek: () => null,
    get: async (path: string) => (path === "/api/turns" ? { turns: working ? [turn] : [], chats: "a" } : { conversations: [summary] }),
    post: async (path: string) => (asked.push(path), { conversation: { ...summary, messages: held, turn: working ? turn : null, queue: [] } }),
    events: async function* () {
      yield { type: "turn", id: TURN, deadline: 9e15 };
      await ended;
      working = false;
      yield { type: "done", ref: "m", usage: null };
    },
    chat: async function* (one: Once, body: Record<string, unknown>) {
      const sent = one.begin("/api/chat", body);
      asked.push(`chat ${JSON.stringify(body).slice(0, 40)}`);
      chats.push({ key: sent.key, retry: body.retry === true });
      one.end(sent, chatLost);
      if (chatLost) throw lostError();
      const content = (body.messages as { content: string }[]).at(-1)!.content;
      held = [{ id: 1, role: "user", content, status: "done", at: 1, steps: [] }, { id: 2, role: "assistant", content: "Done.", status: "done", at: 2, steps: [] }];
      yield { type: "turn", id: TURN, deadline: 9e15 };
      yield { type: "done", ref: "m", usage: null };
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
  return { api, calls, asked, chats, chatIsLost: (yes: boolean) => void (chatLost = yes), ends: async () => (end(), await Bun.sleep(20)), replies: (fn: typeof reply) => void (reply = fn) };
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

test("a message whose answer was lost, retried, is sent as it was and is the same one; after it was answered, Retry asks again", async () => {
  const c = chat("cv_EEEEEEEEEEEEEEEEEEEEEE");
  await openConversation(c.api, "cv_EEEEEEEEEEEEEEEEEEEEEE");
  await Bun.sleep(10);
  await c.ends();
  c.chatIsLost(true);
  expect(await sendMessage(c.api, "Tidy the logs.")).toBe("sent");
  await Bun.sleep(10);
  // (Other words typed into the box since are another message's: this one is still this one.)
  composerEdited();
  c.chatIsLost(false);
  retryLast(c.api);
  await Bun.sleep(10);
  expect(c.chats.map(({ retry }) => retry)).toEqual([false, false]);
  expect(c.chats[1]!.key).toBe(c.chats[0]!.key);
  retryLast(c.api);
  await Bun.sleep(10);
  expect(c.chats[2]).toMatchObject({ retry: true });
  expect(c.chats[2]!.key).not.toBe(c.chats[0]!.key);
});

test("a steer its node stopped in the middle of may have been taken: it isn't sent on as a message", async () => {
  const c = chat("cv_FFFFFFFFFFFFFFFFFFFFFF");
  await openConversation(c.api, "cv_FFFFFFFFFFFFFFFFFFFFFF");
  await Bun.sleep(10);
  await sendMessage(c.api, "shorter", { how: "steer" });
  await c.ends();
  c.replies(() => new ApiError(409, "This node stopped while it did this, so it may have gone through. Look before you do it again.", null, [], false, false, true));
  expect(await sendMessage(c.api, "shorter")).toEqual({ problem: expect.stringContaining("may have gone through") });
  expect(c.asked.filter((path) => path.startsWith("chat"))).toEqual([]);
});

test("words the page puts in the box are another message's, as typed ones are: a choice tapped, a suggestion, a secret taken out", async () => {
  // (A choice whose words were a lost steer's, tapped within five minutes, was sent as that steer again and swallowed.)
  const source = await Bun.file(new URL("./chat.ts", import.meta.url)).text();
  const sets = source.split("\n").map((line) => line.trim()).filter((line) => /\binput\.value = /.test(line));
  expect(sets).toEqual([
    // The box as the page opens, with its draft; what is put in it for you (and lets go of what was lost there); sent; and
    // given back, as it was, where it wasn't taken.
    "input.value = opts.query ?? draft;",
    "input.value = text;",
    'input.value = "";',
    "input.value = text;",
  ]);
  expect(source).toContain("const put = (text: string): void => {\n    composerEdited();\n    input.value = text;\n  };");
  expect(source).toContain("choose: answerable ? (text) => (put(text), void deliver()) : undefined");
});
