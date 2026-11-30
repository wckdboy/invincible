import { describe, expect, test } from "bun:test";
import type { Ctx } from "../context.ts";
import { signal } from "../ui/signal.ts";
import { workKnown } from "./work-rows.ts";

/*
 * Needs you (its page, and Waiting on you over a phone's chat) is drawn from the team and from what is no task's (an
 * approval, a device asking to join, a key). Opened cold by its link on a phone it was drawn before the team was read, and
 * said none of it; a device that may not read the team was told of none of it at all, on any screen, beside its own count.
 */

const ctxOf = (o: { chat?: boolean; team?: unknown; problem?: unknown }) =>
  ({
    can: (scope: string) => scope !== "chat" || o.chat !== false,
    live: { team: signal(o.team ?? null), teamProblem: signal(o.problem ?? null), actions: signal([]) },
  }) as unknown as Ctx;
const TEAM = { agents: [], tasks: [], rooms: [], seen: {}, deliveries: [] };

describe("what needs you, before the team is known", () => {
  test("isn't said at all while the team may still be read: a placeholder, never a list without it", () => {
    expect(workKnown(ctxOf({}))).toBeNull();
  });

  test("is what is no task's, where the team can't be read: by this device, or just now", () => {
    expect(workKnown(ctxOf({ chat: false }))).toMatchObject({ needs: [] });
    expect(workKnown(ctxOf({ problem: new Error("no answer") }))).toMatchObject({ needs: [] });
  });

  test("is the work's and all the rest, once it is read; one read before stands when the next fails", () => {
    expect(workKnown(ctxOf({ team: TEAM }))).toMatchObject({ needs: [], done: [] });
    expect(workKnown(ctxOf({ team: TEAM, problem: new Error("no answer") }))).toMatchObject({ needs: [] });
  });

  test("the page draws that and nothing else, and asks for the team itself when it has none", async () => {
    const source = await Bun.file(new URL("./needs.ts", import.meta.url)).text();
    expect(source).toMatch(/const work = workKnown\(ctx\);/);
    expect(source).not.toMatch(/work \? decisions\(ctx, work\) : \[\]/);
    expect(source).toMatch(/if \(ctx\.can\("chat"\) && !ctx\.live\.team\.value\) void ctx\.live\.refreshTeam\(\);/);
  });
});
