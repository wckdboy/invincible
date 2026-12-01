import type { ActionView } from "./api.ts";
import { canonical } from "./canonical.ts";
import { sha256B64u } from "./crypto.ts";
import { domain } from "./identity.ts";

/*
 * What a device showed of an ask, in one digest its answer is signed with (decideAction's `shown`). An app that reaches
 * its node through something that passes its requests on (inv relay) shows what that gave it: something could have shown
 * one ask and taken the yes for another, or left out what the ask warns of. The node works the digest out of the ask as
 * it is now, for the device that answers, and refuses an answer to anything else.
 *
 * All of an ask that is shown is in it: what would be called and with what, whoever asked and why, until when, the app it
 * came from, and what Invincible says over it (`before`), which may change while it waits: then it is shown again.
 */
export type ShownAsk = Pick<ActionView, "id" | "connector" | "tool" | "class" | "target" | "args" | "by" | "why" | "expires" | "app" | "before">;

export const askShown = (ask: ShownAsk): string =>
  sha256B64u(
    domain(
      "invincible-ask/v1",
      canonical({ id: ask.id, connector: ask.connector, tool: ask.tool, class: ask.class, target: ask.target, args: ask.args, by: ask.by, why: ask.why, expires: ask.expires, app: ask.app ?? null, before: ask.before ?? null }),
    ),
  );
