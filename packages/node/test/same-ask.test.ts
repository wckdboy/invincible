import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { CATALOG } from "@invincible/models";
import { type Caller, ConnectorService } from "../src/connectors.ts";

/*
 * An ask the same in every part as one that still waits for you is that one (the lead's word, 1 December 2026): two agents
 * that answer each other filed seven alike in one room. Who asks, the connector, the tool as it is, the arguments and the
 * words it came through: one part different, and it is another.
 */

function world(github: Record<string, object | (() => object)> = {}) {
  let now = Date.now();
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:");
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  const vault = new Vault(store, identity);
  vault.set("github", "github_pat_FAKEFAKEFAKEFAKE0000_one", { provider: "github", origin: "https://api.github.com" });
  store.emit(identity, "connector.set", { id: "github", manifest: CATALOG.github!.manifest });
  const sent: string[] = [];
  const ledgered: { target: string; detail?: string }[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const said = github[new URL(String(input)).pathname];
    if ((init?.method ?? "GET") === "GET") return said ? Response.json(typeof said === "function" ? said() : said) : Response.json({ message: "Not Found" }, { status: 404 });
    return sent.push(String(init!.body)), Response.json({ number: 4 }, { status: 201 });
  }) as unknown as typeof globalThis.fetch;
  const make = () => new ConnectorService({ store, vault, identity, local: new Database(":memory:"), ledger: (e) => ledgered.push(e), log: () => {}, fetch, now: () => now });
  return { service: make(), again: make, store, identity, sent, ledgered, later: (ms: number) => void (now += ms) };
}
const ADA: Caller = { kind: "agent", by: "arm:team.ab12.ada" };
const issue = (over: object = {}, why = "You asked.") => ({ connector: "github", tool: "issue.create", args: { owner: "lin-example", repo: "notes", title: "Theta", ...over }, why });
const asked = async (w: ReturnType<typeof world>, input = issue(), caller: Caller = ADA) => {
  const outcome = await w.service.call(input, caller);
  if (outcome.status !== "asked") throw new Error(outcome.status);
  return outcome;
};
const waiting = (w: ReturnType<typeof world>) => w.service.actions().filter((one) => one.state === "waiting");

describe("an ask like one that still waits", () => {
  test("is that one: one ask, its id again, and a line in the ledger for each time it was asked", async () => {
    const w = world();
    const first = await asked(w);
    expect(first.same).toBeUndefined();
    // (The words it gives for it are no part of it; neither is the order of its arguments.)
    const second = await asked(w, { ...issue({}, "Again, please."), args: { title: "Theta", repo: "notes", owner: "lin-example" } });
    expect(second).toEqual({ ...first, same: true });
    expect(waiting(w).map((one) => [one.id, one.why])).toEqual([[first.action, "You asked."]]);
    expect(w.ledgered.filter((e) => e.target.startsWith("POST ")).map((e) => e.detail)).toEqual([`action ${first.action}, asked by arm:team.ab12.ada`, `action ${first.action}, asked again by arm:team.ab12.ada`]);
    expect(w.sent).toEqual([]);
  });

  test("is another where one part differs: who, the arguments, the tool, or whose words they are", async () => {
    const w = world();
    const ids = [
      await asked(w),
      await asked(w, issue(), { kind: "agent", by: "arm:team.ab12.grace" }),
      await asked(w, issue(), { ...ADA, through: "the app's server" } as Caller),
      await asked(w, issue(), { ...ADA, through: "another server" } as Caller),
      await asked(w, issue({ title: "theta" })),
      await asked(w, issue({ repo: "other" })),
      await asked(w, issue({ body: "" })),
      await asked(w, { ...issue(), tool: "issue.comment", args: { owner: "lin-example", repo: "notes", number: 4, body: "Theta" } } as never),
    ].map((one) => one.action);
    expect(new Set(ids).size).toBe(ids.length);
    // Each is itself when it is asked again.
    expect((await asked(w, issue(), { ...ADA, through: "the app's server" } as Caller)).action).toBe(ids[2]!);
    expect(waiting(w)).toHaveLength(ids.length);
  });

  test("is another connector's, or another tool's, though it is called alike and goes to the same place", async () => {
    const w = world();
    const manifest = structuredClone(CATALOG.github!.manifest) as { id: string; tools: Record<string, object> };
    manifest.tools["issue.open"] = manifest.tools["issue.create"]!;
    w.store.emit(w.identity, "connector.set", { id: "github", manifest } as never);
    w.store.emit(w.identity, "connector.set", { id: "work", manifest: { ...manifest, id: "work" } } as never);
    const ids = [await asked(w), await asked(w, { ...issue(), tool: "issue.open" }), await asked(w, { ...issue(), connector: "work" })].map((one) => one.action);
    expect(new Set(ids).size).toBe(3);
  });

  test("is not asked any more where the same call may now go on its own", async () => {
    let shut = false;
    const w = world({
      "/user": { login: "lin-example", id: 501, type: "User" },
      "/repos/lin-example/notes": () => ({ full_name: "lin-example/notes", private: shut, fork: false, default_branch: "main", owner: { login: "lin-example", id: 501, type: "User" } }),
    });
    const primary: Caller = { kind: "agent", by: "arm:primary" };
    const first = await asked(w, issue(), primary);
    shut = true;
    w.later(60_000);
    expect((await w.service.call(issue(), primary)).status).toBe("done");
    expect([waiting(w).map((one) => one.id), w.sent.length]).toEqual([[first.action], 1]);
  });

  test("is another once the first was answered or ran out, and where its tool changed", async () => {
    const w = world();
    const first = await asked(w);
    w.service.decide(first.action, false, null);
    const second = await asked(w);
    expect([second.action === first.action, second.same]).toEqual([false, undefined]);
    w.later(second.expires - Date.now() + 60_000);
    const third = await asked(w);
    expect(third.action).not.toBe(second.action);
    const manifest = structuredClone(CATALOG.github!.manifest) as { tools: Record<string, { description: string }> };
    manifest.tools["issue.create"]!.description += " Differently.";
    w.store.emit(w.identity, "connector.set", { id: "github", manifest } as never);
    expect((await asked(w)).action).not.toBe(third.action);
  });

  test("is another after a restart: whose words the first came in isn't written down", async () => {
    const w = world();
    const first = await asked(w);
    w.service = w.again();
    const second = await asked(w);
    expect([second.action === first.action, second.same]).toEqual([false, undefined]);
  });
});
