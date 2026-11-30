import { describe, expect, test } from "bun:test";
import { type RouteName, type TeamChangesView, type TeamTask, taskBranch } from "@invincible/core";
import type { NodeClient } from "../../src/inv/client.ts";
import type { Connection } from "../../src/inv/connect.ts";
import { CliError, EXIT } from "../../src/inv/exit.ts";
import type { Flags, Io } from "../../src/inv/io.ts";
import { run } from "../../src/inv/run.ts";
import { showCommand } from "../../src/inv/show.ts";
import { agent, gated, reviewed, snapshot, T0, task, testIo, trail, worked } from "./fixtures.ts";

/*
 * inv show <task> (docs/CLI.md, "The views"): piped, or with --json, it prints once and opens nothing; in a terminal, a
 * key for each view ([r] [p] [d] [a]), y on approve to open its pull request, and q, Esc or Ctrl-C to leave, the screen as
 * it was. Read from the node's own routes, against a node scripted here.
 */

const flags = (over: Partial<Flags> = {}): Flags => ({ json: false, stream: false, wait: false, noAsk: false, gate: [], forTask: false, needsYou: false, working: false, done: false, week: false, forget: false, help: false, ...over });
const ID = "task-a1b2c3d4e5f6";
const URL_128 = "https://github.com/example-owner/invincible/pull/128";
const lines = trail([...worked([1]), ...gated([0]), ...reviewed("pass")]);
const changes: TeamChangesView = {
  id: "ada",
  task: ID,
  path: null,
  base: "b".repeat(40),
  head: null,
  files: [
    { path: "packages/link/src/sync.ts", status: "M", added: 2, removed: 1 },
    { path: "packages/link/test/sync.test.ts", status: "A", added: 1, removed: 0 },
  ],
  untracked: [],
  diff: ["diff --git a/packages/link/src/sync.ts b/packages/link/src/sync.ts", "@@ -10,2 +10,3 @@", "-  return retry(run);", "+  const done = await retry(run);", "+  return done;"].join("\n"),
  cut: false,
};

/** A node with one task, done and verified unless `over` says otherwise; what it is asked, kept. */
function node(over: { task?: Partial<TeamTask>; ship?: (task: TeamTask) => unknown } = {}) {
  const asked: { name: RouteName; input: unknown }[] = [];
  const one = task({
    status: "done",
    verified: true,
    output: "Fixed the race in retry().",
    record: { startedAt: T0 + 500, endedAt: T0 + 14_000, ended: "done", commands: 2, revisions: 0, spent: [] },
    changes: { artifact: `art_${"a".repeat(22)}`, files: 2, base: "b".repeat(40) },
    ...over.task,
  });
  const client: NodeClient = {
    label: "a node of its own",
    async call<T>(name: RouteName, input?: unknown): Promise<T> {
      asked.push({ name, input });
      switch (name) {
        case "team":
          return snapshot([one]) as T;
        case "teamTrail":
          return { entries: lines.filter((entry) => entry.n > (input as { after: number }).after), more: false } as T;
        case "actions":
          return { actions: [] } as T;
        case "whoami":
          return { device: "d", kind: "client", scopes: [], node: "n_keep", nodeName: "keep", fleet: null, fleetName: null, primaryName: "Ink" } as T;
        case "usage":
          return { node: "keep", since: "", rows: [], prices: {} } as T;
        case "fleet":
          return { fleet: "f", name: "home", self: "n_keep", devices: [{ id: agent().workspace!.node, name: "ultra", kind: "node" }], peers: [], events: 0, digest: "" } as T;
        case "projects":
          return { projects: [] } as T;
        case "teamChanges":
          return changes as T;
        case "shipTeamTask": {
          const said = over.ship?.(one);
          if (said instanceof Error) throw said;
          return (said ?? { receipt: `Opened pull request #128: ${URL_128}`, url: URL_128, pr: 128 }) as T;
        }
        default:
          return {} as T;
      }
    },
    async *events(): AsyncGenerator<string> {},
  };
  return { conn: async (): Promise<Connection> => ({ client, how: "paired", pairing: null }), asked, names: () => asked.map((one) => one.name) };
}

/** A terminal: its keys pressed in turn, 92 columns and 60 rows, colour off (so its frames read plainly). */
function terminal(keys: string[], over: Partial<Io> = {}) {
  const io = testIo({});
  return Object.assign(io, {
    style: { color: false, width: 92 },
    rows: 60,
    keys: async function* () {
      for (const key of keys) yield key;
    },
    ...over,
  });
}
/** What a terminal was last shown: the frame after the last clear. */
const lastFrame = (out: string): string => out.split("\x1b[H\x1b[2J").at(-1)!;
/** The view a frame shows, by the title its body starts with. */
const viewOf = (frame: string): string | undefined => /^ ?(RUN|PROOF|DIFF|APPROVE|RECEIPT)\b/m.exec(frame)?.[1];

describe("inv show, printed once", () => {
  test("piped: the run as its timeline, read from the node's routes, and nothing opened or asked of its VM", async () => {
    const n = node();
    const io = testIo({});
    expect(await showCommand(n.conn, ["a1b2c3d4e5f6"], flags(), io)).toBe(EXIT.ok);
    const out = io.stdout();
    expect(out).toContain("RUN · took 14s");
    expect(out).toContain("Ink          ");
    expect(out).toContain("ultra");
    expect(out).not.toContain("\x1b");
    expect(n.names()).toEqual(expect.arrayContaining(["team", "teamTrail", "actions", "whoami"]));
    expect(n.names().filter((name) => name === "shipTeamTask" || name === "teamChanges")).toEqual([]);
  });

  test("--view diff reads its changes from its agent's VM (teamChanges, its agent's and its task's); --view proof shows its proof", async () => {
    const n = node();
    const io = testIo({});
    expect(await showCommand(n.conn, [ID], flags({ view: "diff" }), io)).toBe(EXIT.ok);
    expect(n.asked.find((one) => one.name === "teamChanges")?.input).toEqual({ id: "ada", task: ID });
    expect(io.stdout()).toContain("DIFF · 2 files · +3 −1");
    expect(io.stdout()).toContain("+  return done;");
    const proof = testIo({});
    expect(await showCommand(node().conn, [ID], flags({ view: "proof" }), proof)).toBe(EXIT.ok);
    expect(proof.stdout()).toContain("PROOF · 2 of 2 checks passed");
    expect(proof.stdout()).toContain("by      ada on ultra");
    // Its changes not read (its VM stopped): the view says so, and inv still shows it.
    const stopped = node();
    const bad: NodeClient = { ...(await stopped.conn()).client, call: async <T>(name: RouteName, input?: unknown): Promise<T> => (name === "teamChanges" ? Promise.reject(new CliError("its VM isn't running")) : (await stopped.conn()).client.call<T>(name, input)) };
    const said = testIo({});
    expect(await showCommand(async () => ({ client: bad, how: "paired", pairing: null }), [ID], flags({ view: "diff" }), said)).toBe(EXIT.ok);
    expect(said.stdout()).toContain("Its changes can't be read now: its VM isn't running.");
  });

  test("--json: one object, its timeline, its proof, its changes and its pull request, and nothing else on stdout", async () => {
    const io = testIo({});
    expect(await showCommand(node({ task: { shipped: { url: URL_128, pr: 128 } } }).conn, [ID], flags({ json: true }), io)).toBe(EXIT.ok);
    const said = JSON.parse(io.stdout());
    expect(Object.keys(said)).toEqual(["task", "title", "word", "state", "timeline", "proof", "changes", "shipped"]);
    expect(said.timeline.rows.map((row: { name: string }) => row.name)).toEqual(["Ink", "Ada", "Gates", "Reviewer"]);
    expect(said.proof.exit).toBe(EXIT.ok);
    expect(said.changes.files).toHaveLength(2);
    expect([said.changes.additions, said.changes.deletions]).toEqual([3, 1]);
    expect(said.shipped).toEqual({ url: URL_128, pr: 128 });
    // Sent with no pull request named (the node's mark, pull false): said so; a pull request's mark is as it was. Besides
    // url, pr and pull, each of what the node kept of it (when it went, by whom, from which device, its receipt), and
    // only those it kept: additive.
    const branch = "https://github.com/example-owner/invincible/tree/invincible/fix-it-c3d4e5f6";
    const sentIo = testIo({});
    expect(await showCommand(node({ task: { shipped: { url: branch, pr: null, pull: false, at: T0, by: "you" } } }).conn, [ID], flags({ json: true }), sentIo)).toBe(EXIT.ok);
    expect(JSON.parse(sentIo.stdout()).shipped).toEqual({ url: branch, pr: null, pull: false, at: T0, by: "you" });
    // A pull request's mark with all the node keeps: each as kept (a pull request's, no pull), its receipt plain text.
    const fullIo = testIo({});
    const mark = { url: URL_128, pr: 128, pull: true, at: T0 + 1000, by: "primary" as const, device: "d_phone", receipt: `Opened pull request #128:\n${URL_128}\x1b[2J` };
    expect(await showCommand(node({ task: { shipped: mark } }).conn, [ID], flags({ json: true }), fullIo)).toBe(EXIT.ok);
    expect(JSON.parse(fullIo.stdout()).shipped).toEqual({ url: URL_128, pr: 128, at: T0 + 1000, by: "primary", device: "d_phone", receipt: `Opened pull request #128:\n${URL_128}[2J` });
  });

  test("what it takes: --view run, proof, diff, approve or receipt; --width 32 at least; its words beside the others' in help", async () => {
    for (const [over, words] of [
      [{ view: "graph" }, "--view takes run, proof, diff, approve or receipt"],
      [{ width: "12" }, "--width takes a terminal's columns, 32 at least"],
      [{ width: "wide" }, "--width takes a terminal's columns, 32 at least"],
    ] as const) {
      let thrown: unknown;
      try {
        await showCommand(node().conn, [ID], flags(over), testIo({}));
      } catch (error) {
        thrown = error;
      }
      expect([String((thrown as Error)?.message), (thrown as CliError)?.exit]).toEqual([words, EXIT.usage]);
    }
    const help = testIo({});
    expect(await run(["help"], help)).toBe(EXIT.ok);
    expect(help.stdout()).toContain("inv show <task>");
    const stray = testIo({});
    expect(await run(["show", ID, "--wait"], stray)).toBe(EXIT.usage);
    expect(stray.stderr()).toContain("inv show takes no --wait");
  });
});

describe("inv show, in a terminal", () => {
  test("a key for each view, and y on approve opens its pull request once, then shows the receipt; q leaves the screen as it was", async () => {
    const n = node();
    const io = terminal(["p", "d", "a", "y", "q"]);
    expect(await showCommand(n.conn, [ID], flags(), io)).toBe(EXIT.ok);
    const out = io.stdout();
    expect(out.startsWith("\x1b[?1049h\x1b[?25l")).toBe(true);
    expect(out.endsWith("\x1b[?25h\x1b[?1049l")).toBe(true);
    const frames = out.split("\x1b[H\x1b[2J").slice(1);
    expect(frames.map(viewOf)).toEqual(["RUN", "PROOF", "DIFF", "APPROVE", "RECEIPT"]);
    expect(n.asked.filter((one) => one.name === "shipTeamTask").map((one) => one.input)).toEqual([{ task: ID }]);
    expect(lastFrame(out)).toContain("Pull request #128 opened");
    expect(lastFrame(out)).toContain(`url     ${URL_128}`);
  });

  test("y opens nothing where the work can't be opened, nor on another view; [a] on work already open shows its receipt", async () => {
    const running = node({ task: { status: "running", verified: false, record: undefined } });
    const io = terminal(["y", "a", "y", "r", "q"]);
    expect(await showCommand(running.conn, [ID], flags(), io)).toBe(EXIT.ok);
    expect(running.names()).not.toContain("shipTeamTask");
    expect(io.stdout()).toContain("Nothing to open yet: it hasn't finished.");
    const open = node({ task: { shipped: { url: "https://github.com/example-owner/invincible/pull/77", pr: 77 } } });
    const again = terminal(["a", "y", "q"]);
    expect(await showCommand(open.conn, [ID], flags(), again)).toBe(EXIT.ok);
    expect(open.names()).not.toContain("shipTeamTask");
    expect(lastFrame(again.stdout())).toContain("Pull request #77 opened");
  });

  test("its node not knowing whether it went: said as that, never as not opened", async () => {
    const lost = node({ ship: () => new CliError("it may have been shipped: outcome unknown: no answer came in time") });
    const io = terminal(["a", "y", "q"]);
    expect(await showCommand(lost.conn, [ID], flags(), io)).toBe(EXIT.ok);
    expect(lastFrame(io.stdout())).toContain("It may have been shipped: outcome unknown: no answer came in time");
    expect(lastFrame(io.stdout())).not.toContain("Not opened");
  });

  test("its node refusing to open it: said beneath the view, and nothing else happens", async () => {
    const refused = node({ ship: () => new CliError("not shipped: no GitHub connector for example-owner") });
    const io = terminal(["a", "y", "q"]);
    expect(await showCommand(refused.conn, [ID], flags(), io)).toBe(EXIT.ok);
    expect(lastFrame(io.stdout())).toContain("Not opened: not shipped: no GitHub connector for example-owner");
    expect(viewOf(lastFrame(io.stdout()))).toBe("APPROVE");
  });

  test("sent with no pull request named (its node marks it sent onto its branch), or waiting on your word: said as it is, and sent once", async () => {
    const cases = [
      [{ receipt: "pushed invincible/fix-it-c3d4e5f6; no pull request", url: null, pr: null }, "Sent. Its receipt: pushed invincible/fix-it-c3d4e5f6; no pull request"],
      [{ asked: "act_0123456789" }, "It waits for your word in Needs you (action act_0123456789)."],
    ] as const;
    for (const [said, words] of cases) {
      const n = node({ ship: () => said });
      // (y twice, then away and back: still said, never sent again.)
      const io = terminal(["a", "y", "y", "r", "a", "q"]);
      expect(await showCommand(n.conn, [ID], flags(), io)).toBe(EXIT.ok);
      const last = lastFrame(io.stdout());
      expect([words, viewOf(last)]).toEqual([words, "APPROVE"]);
      expect(last).toContain(words);
      expect(last).not.toContain("y opens it");
      expect(last).not.toMatch(/Pull request( #\d+)? opened/);
      expect(n.names().filter((name) => name === "shipTeamTask")).toHaveLength(1);
    }
  });

  // The node marks the task as its ship goes (core's TeamTaskShipped): inv reads the receipt from that mark, as it is kept.
  test("after y, the receipt is what its node marked: when it went, by you from this terminal, and what its connector said", async () => {
    const branch = `https://github.com/example-owner/invincible/tree/${taskBranch("Fix the flaky link sync test", ID)}`;
    for (const mark of [
      { url: URL_128, pr: 128, pull: true, at: T0 + 90_000, by: "you" as const, device: "d", receipt: `Opened pull request #128: ${URL_128}` },
      { url: branch, pr: null, pull: false, at: T0 + 90_000, by: "you" as const, device: "d", receipt: "pushed its branch" },
    ]) {
      const n = node({
        ship: (one) => {
          one.shipped = mark;
          return mark.pull ? undefined : { receipt: mark.receipt, url: null, pr: null };
        },
      });
      const io = terminal(["a", "y", "q"]);
      expect(await showCommand(n.conn, [ID], flags(), io)).toBe(EXIT.ok);
      const last = lastFrame(io.stdout());
      expect([mark.url, viewOf(last)]).toEqual([mark.url, "RECEIPT"]);
      expect(last).toContain(mark.pull ? "Pull request #128 opened" : "Sent: its branch");
      expect(last).toContain("by      you, from this terminal");
      expect(last).toContain(`when    ${new Date(T0 + 90_000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
      expect(last).toContain(`receipt ${mark.receipt}`);
      expect(n.names().filter((name) => name === "shipTeamTask")).toHaveLength(1);
    }
  });

  test("a second ship refused, another device's having gone first: what went, as its node marked it, and that y sent nothing", async () => {
    const mark = { url: URL_128, pr: 128, pull: true, at: T0 + 60_000, by: "you" as const, device: "d_phone", receipt: "Opened pull request #128" };
    const n = node({
      ship: (one) => {
        one.shipped = mark;
        return new CliError(`it was sent already on 2026-11-26 12:01 UTC, by you: ${URL_128}`);
      },
    });
    const io = terminal(["a", "y", "q"]);
    expect(await showCommand(n.conn, [ID], flags(), io)).toBe(EXIT.ok);
    const last = lastFrame(io.stdout());
    expect(viewOf(last)).toBe("RECEIPT");
    expect(last).toContain("Pull request #128 opened");
    expect(last).toContain("by      you, from device d_phone");
    expect(last).toContain("Not sent again: it was sent already");
  });

  test("q, Esc and Ctrl-C each leave at once, with 0, the screen as it was", async () => {
    for (const key of ["q", "\x1b", "\x03"]) {
      const io = terminal([key, "y"]);
      expect([JSON.stringify(key), await showCommand(node().conn, [ID], flags(), io)]).toEqual([JSON.stringify(key), EXIT.ok]);
      expect(io.stdout().endsWith("\x1b[?25h\x1b[?1049l")).toBe(true);
      expect(io.stdout().split("\x1b[H\x1b[2J")).toHaveLength(2);
    }
  });

  test("the terminal is raw before its first frame is drawn: a key pressed as the frame appears is read, never echoed onto it", async () => {
    let shownWhenRaw = null as string | null;
    const io = terminal([], {
      keys: async function* () {
        // (Where a terminal is made raw: as its keys are first read.)
        shownWhenRaw = io.stdout();
        yield "q";
      },
    });
    expect(await showCommand(node().conn, [ID], flags(), io)).toBe(EXIT.ok);
    expect(shownWhenRaw).toBe("\x1b[?1049h\x1b[?25l");
    expect(io.stdout()).toContain("\x1b[H\x1b[2J");
  });

  test("an interrupt from elsewhere (a signal: raw, the terminal sends Ctrl-C as a key) leaves as q does, waiting on no key", async () => {
    let interrupt = null as (() => void) | null;
    let waiting!: () => void;
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    const io = terminal([], {
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => void (interrupt = null);
      },
      keys: async function* () {
        yield "p";
        waiting();
        await new Promise(() => {});
      },
    });
    const shown = showCommand(node().conn, [ID], flags(), io);
    await reached;
    expect(viewOf(lastFrame(io.stdout()))).toBe("PROOF");
    interrupt!();
    expect(await shown).toBe(EXIT.ok);
    expect(io.stdout().endsWith("\x1b[?25h\x1b[?1049l")).toBe(true);
    expect(interrupt).toBeNull();
  });

  test("a view taller than the terminal scrolls with the arrows and j and k, its head and its keys staying put", async () => {
    const tall = node({ task: { title: "Fix it" } });
    // The view whole, in a terminal tall enough for it: its head (2 lines), its body, its keys (2).
    const whole = terminal(["q"], { rows: 200 });
    expect(await showCommand(tall.conn, [ID], flags(), whole)).toBe(EXIT.ok);
    const body = lastFrame(whole.stdout()).replace(/\x1b\[\?25h\x1b\[\?1049l$/, "").split("\n").slice(2, -2);
    const rows = 12;
    const most = body.length - (rows - 4);
    expect(most).toBeGreaterThan(2);
    const downs = most + 2;
    const io = terminal([...Array<string>(downs - 1).fill("j"), "\x1b[B", "k", "q"], { rows });
    expect(await showCommand(tall.conn, [ID], flags(), io)).toBe(EXIT.ok);
    const frames = io.stdout().split("\x1b[H\x1b[2J").slice(1).map((frame) => frame.replace(/\x1b\[\?25h\x1b\[\?1049l$/, "").split("\n"));
    for (const frame of frames) {
      expect(frame.length).toBeLessThanOrEqual(rows);
      expect(frame[0]).toContain("Fix it");
      expect(frame.at(-1)).toContain("q leaves · ↑↓ more");
    }
    // Its body's first line shown, frame by frame: down a line at a time as far as it goes, then no further, and up one.
    const at = Array.from({ length: downs + 1 }, (_, line) => Math.min(line, most));
    expect(frames.map((frame) => frame[2])).toEqual([...at, most - 1].map((line) => body[line]));
    // At its end, its last line sits just above its keys.
    expect(frames[downs]!.at(-3)).toBe(body.at(-1));
  });
});
