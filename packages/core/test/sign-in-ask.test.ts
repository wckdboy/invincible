import { describe, expect, test } from "bun:test";
import { SSO_APPROVAL_SCOPES } from "../src/connect.ts";
import { CLIENT_DEFAULT_SCOPES, SCOPES } from "../src/scopes.ts";
import { SCOPE_WORDS, scopeWords, signInAsk } from "../src/sign-in-ask.ts";

describe("a signed-in device's ask, in every surface's words", () => {
  const row = { name: "Ada's laptop", via: "google" as const, scopes: [...SSO_APPROVAL_SCOPES] };
  const plain = "Invite, approve and revoke devices; decide approvals; dismiss alerts · Add, replace and delete keys · Change providers, the roster, loops and connectors";

  test("said as a sign-in asking for more, never as a device asking to join", () => {
    expect(signInAsk(row, [...CLIENT_DEFAULT_SCOPES])).toEqual({
      line: "Ada's laptop signed in with Google",
      title: "Ada's laptop asks for full access",
      asksFor: plain.split(" · "),
      asks: `Asks for: ${plain}`,
      approving: `Signed in with Google; it has the everyday permissions. Approving also lets it: ${plain}.`,
      codeLine: "Approve only if Ada's laptop shows exactly this code.",
      mayApprove: true,
    });
    expect(signInAsk({ name: "Ada's laptop" }, null)).toBeNull();
  });

  test("approvable only by a device holding every scope it asks for; not known yet, the node decides", () => {
    expect(signInAsk(row, ["fleet:admin", "brain:write"])!.mayApprove).toBe(false);
    expect(signInAsk(row, [])!.mayApprove).toBe(false);
    expect(signInAsk(row, null)!.mayApprove).toBe(true);
  });

  test("every scope has its words, and one from a newer node is said as it is", () => {
    expect(SCOPE_WORDS.map((s) => s.scope).toSorted()).toEqual([...SCOPES].toSorted());
    expect(scopeWords("some:new")).toBe("some:new");
  });
});
