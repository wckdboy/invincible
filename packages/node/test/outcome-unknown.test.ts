import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { type ActionView, type ConnectorManifest, HlcClock, newNodeIdentity } from "@invincible/core";
import { foundFleet, LedgerStore, Vault } from "@invincible/ledger";
import { CATALOG, type ConnectorResult } from "@invincible/models";
import { type Caller, ConnectorCallError, ConnectorService, type ConnectorServiceOptions, type NativeTool } from "../src/connectors.ts";
import { mergeNative } from "../src/merge.ts";

/*
 * An approved send whose answer is lost is recorded as unknown, never as "not sent": it may have gone through. It shows in
 * Needs you, it is never sent again by itself, and the same call asks you for a day, whatever would have answered it. One
 * that certainly didn't leave is still said so. Real sockets on this machine; nothing leaves it.
 */

const HOUR = 60 * 60_000;
const START = Date.UTC(2026, 11, 1, 9);
const loop: Caller = { kind: "agent", by: "loop:x" };
const primary: Caller = { kind: "agent", by: "primary" };
let server: Server;
let port: number;
/** What the service does with each request: an answer's bytes, or nothing at all. */
let does: (socket: Socket, request: string) => void = () => {};
const got: string[] = [];
const sockets = new Set<Socket>();
const says = (status: string, body = "{}", type = "application/json") => `HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`;
const lost = (socket: Socket) => void socket.destroy();
const answer = (bytes: string) => (socket: Socket) => void socket.end(bytes);

beforeAll(async () => {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", (data) => {
      got.push(String(data).split("\r\n")[0]!);
      does(socket, String(data));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

const forge = (origin = `http://127.0.0.1:${port}`) => ({
  id: "forge",
  label: "Forge",
  origin,
  tools: {
    post: { description: "Post publicly.", method: "POST", path: "/posts", params: { text: { type: "string", required: true } }, class: "outward" },
    create: { description: "Create a note.", method: "POST", path: "/notes", params: { text: { type: "string", required: true } }, class: "create" },
    read: { description: "Read it.", method: "GET", path: "/posts", class: "read" },
  },
});

function world(o: { natives?: Record<string, NativeTool>; manifest?: unknown; id?: string; own?: Pick<ConnectorServiceOptions, "repositories" | "shipment"> } = {}) {
  let now = START;
  const identity = newNodeIdentity();
  const store = new LedgerStore(":memory:", new HlcClock(() => now));
  foundFleet(store, identity, { fleetName: "homelab", nodeName: "solo" });
  const vault = new Vault(store, identity);
  store.emit(identity, "connector.set", { id: o.id ?? "forge", manifest: (o.manifest ?? forge()) as Record<string, unknown> });
  const ledger: { verdict: string; reason?: string; detail?: string; target?: string }[] = [];
  const local = new Database(":memory:");
  // (A catalog's connector goes to its own origin, which is the service on this machine here.)
  const fetchHere = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace(/^https:\/\/(api\.github\.com|gmail\.googleapis\.com)/, `http://127.0.0.1:${port}`), init)) as typeof fetch;
  const make = () => new ConnectorService({ fetch: fetchHere, store, vault, identity, local, ledger: (e) => void ledger.push(e), log: () => {}, now: () => now, ...(o.natives ? { natives: o.natives } : {}), ...o.own });
  const service = make();
  const notices = () => store.lwwPrefix<{ key: string; title: string; body: string; severity: string; source: string; dismissed?: boolean }>("notice:").flatMap((e) => (e.value ? [e.value] : []));
  const action = (id: string): ActionView => service.actions(10_000).find((a) => a.id === id)!;
  const asked = async (args: Record<string, string> = { text: "hello" }, by: Caller = loop, tool = "post", connector = o.id ?? "forge") => {
    const outcome = await service.call({ connector, tool, args }, by);
    if (outcome.status !== "asked") throw new Error(`not asked: ${JSON.stringify(outcome)}`);
    return outcome.action;
  };
  const approved = async (args?: Record<string, string>, by?: Caller, tool?: string) => {
    const id = await asked(args, by, tool);
    service.decide(id, true, null);
    await service.drain();
    return action(id);
  };
  const read = (id: string): ActionView => service.befores(service.actions(10_000)).find((a) => a.id === id)!;
  return { store, identity, vault, local, service, make, ledger, notices, action, read, asked, approved, pass: (ms: number) => void (now += ms) };
}
const thrown = async (work: Promise<unknown>): Promise<ConnectorCallError> => {
  const error = await work.then(
    (value) => new Error(`answered ${JSON.stringify(value)}`),
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConnectorCallError);
  return error as ConnectorCallError;
};

describe("an approved send whose answer is lost", () => {
  test("is recorded as unknown, once, and never as not sent; it shows in Needs you, and is never sent again by itself", async () => {
    const w = world();
    does = lost;
    got.length = 0;
    const action = await w.approved();
    expect(action).toMatchObject({ state: "failed", outcome: "unknown", receipt: "outcome unknown: the connection was lost before an answer came (POST /posts). It may have gone through: nothing is sent again by itself" });
    expect(w.ledger.at(-1)).toMatchObject({ verdict: "approved", reason: "sent after your approval; what came of it is unknown" });
    expect(w.notices()).toEqual([expect.objectContaining({ key: `action-unknown:${action.id}`, severity: "warn", title: "It may have gone through: Forge post", source: "outbox" })]);
    expect(w.notices()[0]!.body).toContain("Look in Forge before you send it again");
    expect(w.notices()[0]!.body).toContain(action.id);
    await w.service.drain();
    await w.make().drain();
    expect(got).toEqual(["POST /posts HTTP/1.1"]);
  });

  test("with the status a service or a proxy gave, where one came", async () => {
    const w = world();
    does = answer(says("502 Bad Gateway", "<html>bad</html>", "text/html"));
    expect(await w.approved()).toMatchObject({ state: "failed", outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: it answered 502 \(POST \/posts\)/) });
    does = (socket) => {
      socket.write("HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: 400\r\n\r\n{");
      setTimeout(() => socket.destroy(), 20);
    };
    expect(await w.approved({ text: "two" })).toMatchObject({ outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: it answered 201, and the answer broke off/) });
  });

  test("what the service said with it is in its receipt and in your own call's answer, never in its notice; a private one's nowhere", async () => {
    const w = world();
    does = answer(says("503 Service Unavailable", '{"error":"try later"}'));
    const action = await w.approved();
    expect(action.receipt).toBe('outcome unknown: it answered 503 (POST /posts). It may have gone through: nothing is sent again by itself. It said: 503 {"error":"try later"}');
    expect(w.notices()[0]!.body).not.toContain("try later");
    const own = await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "mine" } }, { kind: "owner", device: "c_phone" }));
    expect(own.message).toBe('Forge: it answered 503, so it may have gone through. Look before you send it again. It said: 503 {"error":"try later"}');
    const u = world();
    u.service.sign({ connector: "forge", tool: "post", args: { text: "under" }, label: "Posts" }, null);
    const under = await thrown(u.service.call({ connector: "forge", tool: "post", args: { text: "under" } }, { kind: "agent", by: "arm:team.0123456789.ada" }));
    expect(under.message).toBe('outcome unknown: it answered 503. Don\'t send it again: it may have gone through, and your owner is told. It said: 503 {"error":"try later"}');
    const v = world({ manifest: { ...forge(), private: true } });
    const secret = await v.approved();
    expect(secret.receipt).toBe("outcome unknown: it answered 503. It may have gone through: nothing is sent again by itself");
    v.service.sign({ connector: "forge", tool: "post", args: { text: "under" }, label: "Posts" }, null);
    v.pass(25 * HOUR);
    const byOrder = await thrown(v.service.call({ connector: "forge", tool: "post", args: { text: "under" } }, { kind: "agent", by: "arm:team.0123456789.ada" }));
    expect(byOrder.message).toBe("outcome unknown: it answered 503. Don't send it again: it may have gone through, and your owner is told.");
    const told = await thrown(v.service.call({ connector: "forge", tool: "post", args: { text: "mine" } }, { kind: "owner", device: "c_phone" }));
    expect(told.message).toBe("Forge: it answered 503, so it may have gone through. Look before you send it again.");
    expect(JSON.stringify([v.notices(), v.ledger])).not.toContain("try later");
  });

  test("one it answered with a 303 was done, and says where what came of it is", async () => {
    const w = world();
    does = answer(`HTTP/1.1 303 See Other\r\nlocation: /posts/7\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    got.length = 0;
    expect(await w.approved()).toMatchObject({ state: "done", receipt: `303 [Forge answered 303, done: what came of it is at http://127.0.0.1:${port}/posts/7, which isn't followed]` });
    expect(got).toEqual(["POST /posts HTTP/1.1"]);
  });

  test("one that certainly didn't leave is still said so, and one the service refused or failed is what it said", async () => {
    const free = createServer();
    const nowhere = await new Promise<number>((resolve) => free.listen(0, "127.0.0.1", () => { const { port: at } = free.address() as { port: number }; free.close(() => resolve(at)); }));
    const w = world({ manifest: forge(`http://127.0.0.1:${nowhere}`) });
    const refused = await w.approved();
    expect(refused.outcome).toBeUndefined();
    expect(refused.receipt).toStartWith("not sent: ");
    expect(w.notices()).toEqual([]);
    const v = world();
    does = answer(says("422 Unprocessable Entity", '{"why":"no"}'));
    expect(await v.approved()).toMatchObject({ state: "failed", receipt: expect.stringContaining("422") });
    expect((await v.approved({ text: "b" })).outcome).toBeUndefined();
    does = answer(says("201 Created", '{"id":1}'));
    expect(await v.approved({ text: "c" })).toMatchObject({ state: "done" });
    expect(v.notices()).toEqual([]);
  });

  test("a crash while sending is said the same way, in Needs you too", async () => {
    const w = world();
    const id = await w.asked();
    w.local.query("INSERT INTO outbox (id, state, at) VALUES (?, 'sending', 0)").run(id);
    w.service.decide(id, true, null);
    await w.service.drain();
    expect(w.action(id)).toMatchObject({ state: "failed", outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: this node stopped while sending it/) });
    expect(w.notices().map((n) => n.key)).toEqual([`action-unknown:${id}`]);
  });

  test("of a private connector, and of a private loop's call, neither its receipt nor its notice says a word of it", async () => {
    let fail = false;
    const natives: Record<string, NativeTool> = {
      "gmail.send": async (_m, _args, send) => {
        fail = true;
        return send({ kind: "http", method: "POST", url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", headers: {}, body: "{}", class: "outward", target: "POST /gmail/v1/users/me/messages/send?secret=words" });
      },
    };
    const w = world({ id: "gmail", manifest: { ...CATALOG.gmail!.manifest, auth: undefined }, natives });
    does = lost;
    const id = await w.asked({ to: "anna@example.test", subject: "Our plan", body: "The words of it." }, primary, "send", "gmail");
    w.service.decide(id, true, null);
    await w.service.drain();
    expect(fail).toBe(true);
    const action = w.action(id);
    expect(action).toMatchObject({ outcome: "unknown", receipt: "outcome unknown: the connection was lost before an answer came. It may have gone through: nothing is sent again by itself" });
    const said = JSON.stringify([w.notices(), w.ledger.at(-1)]);
    for (const word of ["anna", "Our plan", "words", "messages/send"]) expect([word, said.includes(word)]).toEqual([word, false]);
    expect(w.notices()[0]!.title).toBe("It may have gone through: Gmail send");
  });
});

describe("a native that makes several requests", () => {
  const step = (method: "GET" | "POST", path: string, cls: "read" | "create" | "outward") => ({ kind: "http" as const, method, url: `https://api.github.com${path}`, headers: {}, ...(method === "POST" ? { body: "{}" } : {}), class: cls, target: `${method} ${path}` });
  const github = { ...CATALOG.github!.manifest, auth: undefined };
  const native = (work: NativeTool) => world({ id: "github", manifest: github, natives: { "github.merge": work } });
  const merged = async (w: ReturnType<typeof world>) => {
    const id = await w.asked({ owner: "ada", repo: "app", number: 7, sha: "a".repeat(40) } as never, loop, "merge", "github");
    w.service.decide(id, true, null);
    await w.service.drain();
    return w.action(id);
  };
  const result = (ok: boolean, body: string, status = ok ? 200 : 500): ConnectorResult => ({ ok, status, contentType: "text/plain", body, truncated: false, durationMs: 1 });

  test("one whose changing step's answer was lost is unknown, whatever it makes of it: \"not merged\", \"nothing more was shipped\"", async () => {
    const w = native(async (_m, _a, send) => {
      await send(step("GET", "/pull", "read"));
      const said = await send(step("POST", "/merge", "outward")).catch(() => null);
      return result(false, `not merged: ${said?.status ?? "no answer"}`);
    });
    does = (socket, request) => (request.startsWith("GET") ? socket.end(says("200 OK")) : socket.destroy());
    expect(await merged(w)).toMatchObject({ outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: the connection was lost before an answer came \(POST \/merge\)/) });
    // (Left to throw, or thrown on as the native's own: the same, and it names the step.)
    for (const own of [false, true]) {
      const thrown = await merged(native(async (_m, _a, send) => {
        await send(step("POST", "/merge", "outward")).catch((error: unknown) => {
          throw own ? new Error("GitHub didn't say") : error;
        });
        return result(true, "never");
      }));
      expect([own, thrown.outcome, thrown.receipt?.startsWith("outcome unknown: the connection was lost before an answer came (POST /merge)")]).toEqual([own, "unknown", true]);
    }
    does = (socket, request) => socket.end(request.startsWith("GET") ? says("200 OK") : says("502 Bad Gateway", "<html>bad</html>", "text/html"));
    expect(await merged(native(async (_m, _a, send) => (await send(step("GET", "/pull", "read")), result(false, `not merged: ${(await send(step("POST", "/merge", "outward"))).status}`))))).toMatchObject({ outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: it answered 502 \(POST \/merge\)/) });
  });

  test("one that broke after a step of its had changed something is unknown: part of it was done", async () => {
    does = (socket, request) => (request.startsWith("POST /branch") ? socket.end(says("201 Created")) : socket.destroy());
    const w = native(async (_m, _a, send) => {
      await send(step("POST", "/branch", "create"));
      await send(step("GET", "/check", "read"));
      return result(true, "never");
    });
    expect(await merged(w)).toMatchObject({ outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: it stopped after part of it was done/) });
  });

  test("a step that leaves nothing anyone sees (an object no branch names) is no part of it, lost or done; the next that counts is", async () => {
    const loose = step("POST", "/git/blobs", "create");
    // Lost, and the native says so; lost, and it stops there; done, and it stops after: nothing was shipped.
    does = lost;
    const told = await merged(native(async (_m, _a, send) => (await send(loose, { unreferenced: true }).catch(() => null), result(false, "nothing more was shipped"))));
    expect([told.outcome, told.receipt]).toEqual([undefined, "500 nothing more was shipped"]);
    const stopped = await merged(native(async (_m, _a, send) => send(loose, { unreferenced: true })));
    expect([stopped.outcome, stopped.receipt]).toEqual([undefined, "not sent: GitHub unreachable: the connection was lost before an answer came"]);
    does = answer(says("500 Internal Server Error"));
    const failed = await merged(native(async (_m, _a, send) => result(false, `couldn't upload it: ${(await send(loose, { unreferenced: true })).status}`)));
    expect([failed.outcome, failed.receipt]).toEqual([undefined, "500 couldn't upload it: 500"]);
    does = answer(says("201 Created"));
    const after = await merged(native(async (_m, _a, send) => {
      await send(loose, { unreferenced: true });
      throw new Error("it broke");
    }));
    expect([after.outcome, after.receipt]).toEqual([undefined, "not sent: GitHub unreachable: it broke"]);
    does = (socket, request) => (request.startsWith("POST /git/blobs") ? socket.end(says("201 Created")) : socket.destroy());
    expect(await merged(native(async (_m, _a, send) => (await send(loose, { unreferenced: true }), await send(step("POST", "/git/refs", "create")).catch(() => null), result(false, "nothing more was shipped"))))).toMatchObject({ outcome: "unknown", receipt: expect.stringMatching(/\(POST \/git\/refs\)/) });
  });

  test("one that ended before any step changed something, or that says how it ended, is what it says", async () => {
    does = (socket, request) => (request.startsWith("GET") ? socket.destroy() : socket.end(says("201 Created")));
    const before = await merged(native(async (_m, _a, send) => (await send(step("GET", "/pull", "read")), result(true, "never"))));
    expect([before.outcome, before.receipt?.startsWith("not sent: ")]).toEqual([undefined, true]);
    // (Reads that went through changed nothing, whatever stops it then.)
    does = (socket) => void socket.end(says("200 OK"));
    const read = await merged(native(async (_m, _a, send) => {
      await send(step("GET", "/pull", "read"));
      throw new Error("it has no branch");
    }));
    expect([read.outcome, read.receipt]).toEqual([undefined, "not sent: GitHub unreachable: it has no branch"]);
    const said = await merged(native(async (_m, _a, send) => (await send(step("POST", "/branch", "create")), result(false, "422 the branch was made; the pull request was refused", 422))));
    expect([said.outcome, said.receipt]).toEqual([undefined, "422 422 the branch was made; the pull request was refused"]);
    does = lost;
    const found = await merged(native(async (_m, _a, send) => (await send(step("POST", "/merge", "outward")).catch(() => null), result(true, "200 merged: GitHub says so when asked again"))));
    expect([found.outcome, found.state]).toEqual([undefined, "done"]);
  });
});

describe("github.merge, over the connection its reads used", () => {
  test("its one PUT is done and its answer lost: it goes once, and is unknown, never GitHub's word on a second", async () => {
    const PULL = { state: "open", merged: false, head: { sha: "a".repeat(40), ref: "b", repo: { full_name: "ada/app" } }, base: { ref: "main", repo: { full_name: "ada/app" } }, mergeable: true, mergeable_state: "clean" };
    const read: string[] = [];
    const keep = (status: string, body: unknown) => {
      const text = JSON.stringify(body);
      return `HTTP/1.1 ${status}\r\ncontent-type: application/json\r\ncontent-length: ${text.length}\r\nconnection: keep-alive\r\n\r\n${text}`;
    };
    const github = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("data", (data) => {
        const [method, path] = String(data).split(" ") as [string, string];
        read.push(`${method} ${path}`);
        if (method === "GET") return void socket.write(keep("200 OK", path.endsWith("/pulls/7") ? PULL : { default_branch: "main", allow_squash_merge: true }));
        if (read.filter((r) => r.startsWith("PUT")).length === 1) return void socket.destroy();
        socket.write(keep("405 Method Not Allowed", { message: "Pull Request is not mergeable" }));
      });
    });
    await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
    const before = port;
    port = (github.address() as { port: number }).port;
    try {
      const w = world({ id: "github", manifest: { ...CATALOG.github!.manifest, auth: undefined }, natives: { "github.merge": mergeNative() } });
      const id = await w.asked({ owner: "ada", repo: "app", number: 7, sha: "a".repeat(40) } as never, loop, "merge", "github");
      w.service.decide(id, true, null);
      await w.service.drain();
      expect(read).toEqual(["GET /repos/ada/app/pulls/7", "GET /repos/ada/app", "PUT /repos/ada/app/pulls/7/merge"]);
      expect(w.action(id)).toMatchObject({ state: "failed", outcome: "unknown", receipt: expect.stringMatching(/^outcome unknown: the connection was lost before an answer came \(PUT /) });
    } finally {
      port = before;
      github.close();
    }
  });
});

describe("the same call, after one whose outcome is unknown", () => {
  const order = (w: ReturnType<typeof world>) => w.service.sign({ connector: "forge", tool: "post", args: { text: "*" }, label: "Posts" }, null);

  test("asks you for a day, though your standing order covers it, and says why; another day's doesn't", async () => {
    const w = world();
    order(w);
    does = lost;
    const refused = await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    expect(refused.message).toMatch(/^outcome unknown: .* Don't send it again: it may have gone through, and your owner is told\.$/);
    const first = w.service.actions().find((a) => a.outcome === "unknown")!;
    expect(first.order?.label).toBe("Posts");
    does = answer(says("201 Created", '{"id":1}'));
    got.length = 0;
    w.pass(23 * HOUR);
    const again = await w.asked({ text: "hello" });
    expect(w.action(again)).toMatchObject({ state: "waiting", why: expect.stringMatching(new RegExp(`^The same call was sent at 2026-12-01 09:00 UTC and nobody knows what came of it \\(${first.id}\\): look before you approve it`)) });
    expect(got).toEqual([]);
    w.pass(2 * HOUR);
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop)).status).toBe("done");
  });

  test("under an order, so does any call of the same tool, however its words differ; another tool's doesn't", async () => {
    const w = world({ manifest: { ...forge(), tools: { ...forge().tools, post: { ...forge().tools.post, params: { text: { type: "string", required: true }, note: { type: "string" } } }, other: { ...forge().tools.post, path: "/other" } } } });
    for (const tool of ["post", "other"]) w.service.sign({ connector: "forge", tool, args: { text: "*" }, label: tool }, null);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "pay 2" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    got.length = 0;
    for (const args of [{ text: "pay 2 " }, { text: "pay 2", note: "" }, { text: "pay 3" }, { text: "PAY 2" }]) {
      const id = await w.asked(args as Record<string, string>);
      expect([args, w.action(id).why]).toEqual([args, expect.stringMatching(/^A call of the same tool was sent at 2026-12-01 09:00 UTC and nobody knows what came of it \(a_[^)]+\): look before you approve this one/)]);
    }
    expect(got).toEqual([]);
    expect((await w.service.call({ connector: "forge", tool: "other", args: { text: "pay 2" } }, loop)).status).toBe("done");
  });

  test("asked anyway, another call of that tool says nothing of it; the same one does, as it is built and not as it is written", async () => {
    const w = world({ manifest: { ...forge(), tools: { ...forge().tools, post: { ...forge().tools.post, path: "/posts/{id}", params: { id: { type: "string", required: true }, text: { type: "string" } } } } } });
    does = lost;
    await w.approved({ id: "7", text: "hi" });
    expect(w.action(await w.asked({ id: "8", text: "hi" })).why).toBeNull();
    expect(w.action(await w.asked({ text: "hi", id: "7" })).why).toStartWith("The same call was sent at");
  });

  test("your no to it doesn't release it: it keeps asking for the rest of the day, and so does any call of that tool", async () => {
    // (A no says not to send it now, and nothing of what became of the first. It was taken for the last of it once, and the
    // next one to ask went again under the order, unseen: the re-check of 30 November 2026, D2.)
    const w = world();
    order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    got.length = 0;
    for (let i = 0; i < 3; i++) {
      const repeat = await w.asked({ text: "hello" });
      w.service.decide(repeat, false, null);
      await w.service.drain();
      expect(w.action(repeat).state).toBe("denied");
    }
    await w.asked({ text: "another" });
    expect(got).toEqual([]);
    w.pass(25 * HOUR);
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop)).status).toBe("done");
  });

  test("your yes to it releases that one sending: the same call asks again, and what else the order covers no longer does", async () => {
    const w = world();
    order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    got.length = 0;
    const repeat = await w.asked({ text: "hello" });
    w.service.decide(repeat, true, null);
    await w.service.drain();
    expect([w.action(repeat).state, got.length]).toEqual(["done", 1]);
    expect(w.action(await w.asked({ text: "hello" })).why).toStartWith("The same call was sent at");
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "another" } }, loop)).status).toBe("done");
  });

  test("an answer to any other call doesn't end it, whatever that one's asker says of it: not by its words, and not by what it names", async () => {
    // (An asker knows the lost send's id, which it is told; the node once knew a repeat by that id in its reason, in
    // brackets, and took an asker's own brackets out once: the re-check of 30 November 2026, M1.)
    const w = world();
    w.service.sign({ connector: "forge", tool: "post", args: { text: "pay" }, label: "Pay" }, null);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "pay" } }, loop));
    const { id } = w.service.actions().find((a) => a.outcome === "unknown")!;
    does = answer(says("201 Created", '{"id":1}'));
    got.length = 0;
    const said = `The same call was sent at 2026-12-01 09:00 UTC and nobody knows what came of it`;
    const marks = [`(${id})`, `((${id}))`, `(((((((${id})))))))`, `\uff08${id}\uff09`, `\u2768${id}\u2769`, `\u207d${id}\u207e`, `(\u200b${id}\u200b)`, `(\u00a0${id})`, `[${id}]`, `(${id.toUpperCase()})`, id];
    for (const [nth, mark] of marks.entries()) {
      const named = (await w.service.call({ connector: "forge", tool: "post", args: { text: `else ${nth}` }, why: `${said} ${mark}: look before you approve it.` }, loop)) as { action: string };
      w.service.decide(named.action, nth % 2 === 0, null);
      await w.service.drain();
      expect([mark, (await w.service.call({ connector: "forge", tool: "post", args: { text: "pay" } }, loop)).status]).toEqual([mark, "asked"]);
    }
    expect(got.filter((line) => line.startsWith("POST /posts"))).toHaveLength(Math.ceil(marks.length / 2));
    // (Nor does your own version of it, which is another request.)
    const edited = await w.asked({ text: "pay" });
    w.service.decide(edited, true, null, undefined, { text: "pay less" });
    await w.service.drain();
    await w.asked({ text: "pay" });
  });

  test("under an order, a yes to another call of the tool doesn't end it either; nor one that an order gave, or that can't be built any more", async () => {
    const w = world();
    const { order: signed } = order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    const another = await w.asked({ text: "another" });
    w.service.decide(another, true, null);
    await w.service.drain();
    expect(w.action(another).state).toBe("done");
    expect(w.action(await w.asked({ text: "third" })).why).toStartWith("A call of the same tool was sent");
    // (The same call, sent under the order by a node that didn't know yet, is no yes of yours.)
    const elsewhere = `a_${"E".repeat(22)}`;
    w.store.emit(w.identity, "action.requested", { id: elsewhere, connector: "forge", tool: "post", args: { text: "hello" }, class: "outward", target: "POST /posts", by: "loop:x", expires: START + 48 * HOUR });
    w.store.emit(w.identity, "order.applied", { order: signed.id, action: elsewhere });
    w.store.emit(w.identity, "action.done", { id: elsewhere, ok: true, status: 201, receipt: "201" });
    expect(w.action(elsewhere)).toMatchObject({ state: "done", order: { label: "Posts" } });
    expect(w.action(await w.asked({ text: "fourth" })).why).toStartWith("A call of the same tool was sent");
    // Its tool made otherwise since, neither it nor your yes to another builds a call any more: those aren't the same one.
    const { post } = forge().tools;
    w.store.emit(w.identity, "connector.set", { id: "forge", manifest: { ...forge(), tools: { post: { ...post, params: { words: { type: "string", required: true } } } } } as Record<string, unknown> });
    w.service.sign({ connector: "forge", tool: "post", args: { words: "*" }, label: "Posts anew" }, null);
    expect(w.action(await w.asked({ words: "fifth" })).why).toStartWith("A call of the same tool was sent");
  });

  test("nor does a yes to one that was asked before it was lost, or that nobody answered", async () => {
    const w = world();
    const waiting = await w.asked({ text: "hello" });
    order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    w.service.decide(waiting, true, null);
    await w.service.drain();
    await w.asked({ text: "hello" });
    await w.asked({ text: "other" });
  });

  test("while it is being sent it asks too, before anyone knows what comes of it", async () => {
    const w = world();
    order(w);
    let reached!: () => void;
    const begun = new Promise<void>((resolve) => (reached = resolve));
    let go!: () => void;
    const released = new Promise<void>((resolve) => (go = resolve));
    does = (socket) => {
      reached();
      void released.then(() => socket.end(says("201 Created", '{"id":1}')));
    };
    got.length = 0;
    const first = w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop);
    await begun;
    const second = await w.asked({ text: "hello" });
    expect(w.action(second).why).toMatch(/^The same call is being sent now \(a_[^)]+\): see what comes of it before you approve this one\.$/);
    // (Another call isn't the same one; and once it is known, it isn't being sent.)
    does = answer(says("201 Created", '{"id":2}'));
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "other" } }, loop)).status).toBe("done");
    go();
    expect((await first).status).toBe("done");
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop)).status).toBe("done");
    expect(got).toHaveLength(3);
    // One the node stopped in the middle of, as its outbox kept it, is being sent as far as anyone knows.
    const v = world();
    const held = await v.asked({ text: "stopped" });
    order(v);
    v.store.emit(v.identity, "action.decided", { id: held, verdict: "approved" }, { trust: "owner" });
    v.local.query("INSERT INTO outbox (id, state, at) VALUES (?, 'sending', 0)").run(held);
    expect(v.action(await v.asked({ text: "stopped" })).why).toStartWith(`The same call is being sent now (${held})`);
    // (Said to be unknown once the node looks, and asked for that then; one sent, and known, isn't.)
    await v.service.drain();
    expect(v.action(await v.asked({ text: "stopped" })).why).toStartWith("The same call was sent at");
  });

  test("a send your repeat's yes lost again asks again", async () => {
    const w = world();
    order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    const repeat = await w.asked({ text: "hello" });
    w.service.decide(repeat, true, null);
    await w.service.drain();
    expect(w.action(repeat).outcome).toBe("unknown");
    expect(w.action(await w.asked({ text: "hello" })).why).toContain(`(${repeat})`);
  });

  test("one lost while its own approval was being read is seen: nothing awaits between the two", async () => {
    let shipped = 0;
    const natives: Record<string, NativeTool> = { "github.ship": async () => (shipped++, { ok: true, status: 201, contentType: null, body: "shipped", truncated: false, durationMs: 1 }) };
    const w = world({ id: "github", manifest: CATALOG.github!.manifest, natives, own: { repositories: () => ["https://github.com/ada/app"], shipment: () => ({ files: ["src/a.ts"], base: "a".repeat(40) }) } });
    // (What GitHub says counts only with a key of yours there: an obvious fake.)
    w.vault.set(CATALOG.github!.manifest.auth!.secret, ["FAKE", "github", "key"].join("-"), { origin: "https://api.github.com", provider: "github" });
    const args = { owner: "ada", repo: "app", artifact: "art_AAAAAAAAAAAAAAAAAAAAAA", branch: "invincible/units", title: "Units" };
    const first = await w.asked(args, { kind: "agent", by: "primary", yours: true }, "ship", "github");
    let reading!: () => void;
    const begun = new Promise<void>((resolve) => (reading = resolve));
    let go!: () => void;
    const released = new Promise<void>((resolve) => (go = resolve));
    does = (socket, request) => {
      reading();
      void released.then(() => socket.end(request.includes("/git/ref/") ? says("200 OK", JSON.stringify({ ref: "refs/heads/main", object: { sha: "a".repeat(40), type: "commit" } })) : says("200 OK", JSON.stringify({ full_name: "ada/app", default_branch: "main", private: true, fork: false, owner: { login: "ada", id: 1, type: "Organization" } }))));
    };
    const own = w.service.call({ connector: "github", tool: "ship", args }, primary);
    await begun;
    w.store.emit(w.identity, "action.decided", { id: first, verdict: "approved" }, { trust: "owner" });
    w.store.emit(w.identity, "action.done", { id: first, ok: false, receipt: "outcome unknown: no answer came in time. It may have gone through" });
    go();
    const outcome = await own;
    expect([outcome.status, shipped]).toEqual(["asked", 0]);
    expect(w.action((outcome as { action: string }).action).why).toStartWith("The same call was sent at");
    // (Another's too, which its own approval would have answered unseen.)
    const other = { ...args, artifact: "art_BBBBBBBBBBBBBBBBBBBBBB", branch: "invincible/another" };
    const also = await w.service.call({ connector: "github", tool: "ship", args: other }, primary);
    expect([also.status, (also as { before?: { said: string; same: boolean } }).before, shipped]).toEqual(["asked", { said: expect.stringMatching(/^A call of the same tool was sent at/), same: false }, 0]);
    // (And a day on, it is its own to approve: what made this one ask is what was lost.)
    w.pass(25 * HOUR);
    expect([(await w.service.call({ connector: "github", tool: "ship", args: { ...args, branch: "invincible/other" } }, primary)).status, shipped]).toEqual(["done", 1]);
  });

  test("a 504 in the service's own JSON is no word that it wasn't done: under your order it goes once", async () => {
    const w = world();
    order(w);
    does = answer(says("504 Gateway Timeout", '{"message":"Endpoint request timed out"}'));
    got.length = 0;
    expect((await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "pay 1" } }, loop))).unknown).toBe(true);
    await w.asked({ text: "pay 1" });
    expect(got).toEqual(["POST /posts HTTP/1.1"]);
  });

  test("whoever asks, and keeps what they said of why; your yes to it sends it, and your own call is your word", async () => {
    const w = world();
    order(w);
    does = lost;
    await thrown(w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, loop));
    does = answer(says("201 Created", '{"id":1}'));
    const outcome = await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" }, why: "It's nine." }, { kind: "agent", by: "arm:team.0123456789.ada" });
    expect(outcome.status).toBe("asked");
    const id = (outcome as { action: string }).action;
    expect(w.action(id).why).toEndWith("It's nine.");
    w.service.decide(id, true, null);
    await w.service.drain();
    expect(w.action(id).state).toBe("done");
    expect((await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" } }, { kind: "owner", device: "c_phone" })).status).toBe("done");
  });

  // A connected app learns nothing of your agents' calls, nor of another app's: you are told, it isn't.
  test("a connected app's repeat asks you and says why to you; the app is told it waits, and nothing of the call before it", async () => {
    const w = world();
    does = lost;
    const first = await w.approved({ text: "hello" });
    expect(first.outcome).toBe("unknown");
    does = answer(says("201 Created", '{"id":1}'));
    const outcome = await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" }, why: "It's nine." }, { kind: "agent", by: "arm:app.ag_AAAAAAAAAAAAAAAAAAAAAA" });
    expect(Object.keys(outcome).sort()).toEqual(["action", "class", "expires", "status", "target"]);
    expect(JSON.stringify(outcome)).not.toContain(first.id);
    // Its why is its own words alone; what Invincible says of it is read with it, never kept in it.
    const said = new RegExp(`^The same call was sent at .* \\(${first.id}\\): look before you approve it\\.$`);
    const id = (outcome as { action: string }).action;
    expect(w.action(id).why).toBe("It's nine.");
    expect(w.read(id).before).toMatch(said);
    const asked = w.store.eventsSince({}, 1_000).events.map((event) => JSON.stringify(event)).filter((event) => event.includes("action.requested") && event.includes(id));
    expect([asked.length, asked.join("").includes(first.id)]).toEqual([1, false]);
    // (Your agent, as ever, is told; and what it waits for is read the same way.)
    const agents = await w.service.call({ connector: "forge", tool: "post", args: { text: "hello" }, why: "It's ten." }, loop);
    expect(agents).toMatchObject({ status: "asked", before: { same: true } });
    expect(w.read((agents as { action: string }).action)).toMatchObject({ before: expect.stringMatching(said), why: expect.stringMatching(/^The same call was sent at .*: look before you approve it\. It's ten\.$/) });
  });

  test("a connected app's own, its answer lost, is unknown as any is: told it may have gone through, never sent again, and its repeat asks you, under an order of yours naming it too", async () => {
    const APP = "ag_AAAAAAAAAAAAAAAAAAAAAA";
    const app: Caller = { kind: "agent", by: `arm:app.${APP}` };
    const call = (w: ReturnType<typeof world>, text: string) => w.service.call({ connector: "forge", tool: "post", args: { text } }, app);
    for (const under of ["your yes", "an order"] as const) {
      const w = world();
      does = lost;
      got.length = 0;
      if (under === "an order") {
        w.service.sign({ connector: "forge", tool: "post", args: { text: "*" }, callers: [`app.${APP}`], label: "Its posts", app: APP }, null);
        expect((await thrown(call(w, "hello"))).message).toMatch(/^outcome unknown: .* Don't send it again: it may have gone through, and your owner is told\.$/);
      } else {
        const asked = await call(w, "hello");
        w.service.decide((asked as { action: string }).action, true, null, undefined, undefined, APP);
        await w.service.drain();
      }
      const first = w.service.actions().find((a) => a.outcome === "unknown")!;
      expect([under, first.state, first.by]).toEqual([under, "failed", `arm:app.${APP}`]);
      expect(w.notices()).toEqual([expect.objectContaining({ key: `action-unknown:${first.id}`, severity: "warn" })]);
      await w.service.drain();
      await w.make().drain();
      expect([under, got]).toEqual([under, ["POST /posts HTTP/1.1"]]);
      // Its repeat, and (under the order) any other call of the tool: each waits for you, who is told why; it isn't.
      does = answer(says("201 Created", '{"id":1}'));
      for (const text of ["hello", "other"]) {
        const again = await call(w, text);
        expect([under, text, Object.keys(again).sort()]).toEqual([under, text, ["action", "class", "expires", "status", "target"]]);
        const id = (again as { action: string }).action;
        expect([under, text, w.action(id).why]).toEqual([under, text, null]);
        if (text === "hello" || under === "an order") expect([under, text, w.read(id).before]).toEqual([under, text, expect.stringContaining(`(${first.id}): look before you approve`)]);
        else expect([under, text, w.read(id).before]).toEqual([under, text, undefined]);
      }
      expect([under, got]).toEqual([under, ["POST /posts HTTP/1.1"]]);
    }
  });

  test("what is said over an ask is read with it as things stand: of one lost since it was asked, not a day on, not once it is answered, and of another tool never", async () => {
    const w = world();
    // (Three who ask the same: asked twice by one, it is one ask while it waits.)
    const waits = await w.asked({ text: "hello" }, { kind: "agent", by: "loop:y" });
    const other = await w.asked({ text: "other" });
    const making = await w.asked({ text: "hello" }, { kind: "agent", by: "loop:z" }, "post");
    expect([w.read(waits).before, w.read(other).before]).toEqual([undefined, undefined]);
    does = lost;
    const first = await w.approved({ text: "hello" });
    expect(w.read(waits)).toMatchObject({ why: null, before: expect.stringContaining(`(${first.id}): look before you approve it.`) });
    expect(w.read(making).before).toBe(w.read(waits).before!);
    expect([w.read(other).before, w.read(first.id).before]).toEqual([undefined, undefined]);
    // Where an order of yours would answer it now, any call of the tool's.
    order(w);
    expect(w.read(other).before).toContain("A call of the same tool was sent");
    w.service.decide(waits, false, null);
    expect(w.read(waits).before).toBeUndefined();
    w.pass(25 * HOUR);
    expect([w.read(making).before, w.read(other).before]).toEqual([undefined, undefined]);
  });

  test("as another node holds it too: what came of it is in the log every node replays", async () => {
    const w = world();
    does = lost;
    const action = await w.approved();
    const other = newNodeIdentity();
    const replica = new LedgerStore(":memory:", new HlcClock(() => START + HOUR));
    replica.expectFleet(w.store.fleet!);
    replica.ingest(w.store.eventsSince({}, 10_000).events);
    const elsewhere = new ConnectorService({ store: replica, vault: new Vault(replica, other), identity: other, local: new Database(":memory:"), ledger: () => {}, log: () => {}, now: () => START + HOUR });
    expect(elsewhere.actions().find((a) => a.id === action.id)).toMatchObject({ outcome: "unknown", state: "failed" });
    // (The event is the one every node knows: an older one reads it as failed, with those words.)
    expect(w.store.eventsSince({}, 10_000).events.filter((e) => e.kind === "action.done").map((e) => Object.keys(e.body as object).sort())).toEqual([["id", "ok", "receipt"]]);
  });
});

describe("a call that runs at once", () => {
  test("your own, and an agent's that needs no yes: its answer lost, it says that it may have gone through, and the ledger says so", async () => {
    const w = world();
    does = lost;
    for (const [tool, by] of [["post", { kind: "owner", device: "c_phone" }], ["create", primary]] as const) {
      const error = await thrown(w.service.call({ connector: "forge", tool, args: { text: "hello" } }, by));
      expect([tool, error.status, error.unknown, error.message]).toEqual([tool, 502, true, "Forge: the connection was lost before an answer came, so it may have gone through. Look before you send it again."]);
      expect([tool, w.ledger.at(-1)?.reason?.endsWith("what came of it is unknown")]).toEqual([tool, true]);
    }
    expect((await thrown(w.service.call({ connector: "forge", tool: "read" }, primary))).unknown).toBe(false);
    expect(w.notices()).toEqual([]);
  });
});

/** (Only so that the manifest above is held to its type.) */
void (forge() as unknown as ConnectorManifest);
