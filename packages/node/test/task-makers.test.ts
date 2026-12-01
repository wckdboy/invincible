import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * Every place that makes a task among the agents says whose words it is made of (TaskWords), because that decides whether
 * it is a connected app's: its fence, its keys, its VM, and whose yes it waits for hang on that mark (TeamTask.app). The
 * re-review of 30 November found five places that carried it by hand and dropped it. One door makes a task now
 * (TeamStore.createTask, which takes none without its words), and every call to a maker is listed here with what it says,
 * as APP_OFFERED and APP_HELD_BACK list the tools: a new one fails until it has decided.
 */
const MAKERS = ["createTask", "proposeTask", "giveOwn", "giveTask"] as const;

/** Each call's decision, in the order its file makes them: `maker ← words`. */
const DECIDED: Record<string, string[]> = {
  // The next step of a repository's own plan: the primary's words.
  "packages/node/src/backlog.ts": [`proposeTask ← { of: "primary", after: null }`],
  // A fix of shipped work is that work's: a connected app's, when the work was (N2).
  "packages/node/src/ci-back.ts": [`giveOwn ← { of: "primary", after: work.id }`, `createTask ← { of: "primary", after: work.id }`],
  // An outcome's step, planned by the primary.
  "packages/node/src/outcomes.ts": [`createTask ← { of: "primary", after: null }`],
  "packages/node/src/server.ts": [
    // A connected app's ask, over MCP or A2A (appAsk).
    `proposeTask ← { of: "app", app: { id: grant.id, name: grant.client.name, ...(answered ? { answered } : {}) } }`,
    // giveTask, whose own callers say (below): as a proposal, on the primary's own word, or given.
    `proposeTask ← words`,
    `giveOwn ← words`,
    `createTask ← words`,
    // Another node's, handed over: beyond your grant a proposal, else given.
    `proposeTask ← words`,
    `createTask ← words`,
    `giveTask ← { of: "node", node: how.by, after: null }`,
    // Yours: anew, or what you give again, which is what it was (N1).
    `createTask ← { of: "you", after: null }`,
    `giveTask ← { of: "you", after: null }`,
    // From a device or an agent that may only talk to the agents and give them work (TEAM_SCOPE): on your agent's own word,
    // as if it had been asked to, so within what that may commit, and never in words that wait for you (whyYours).
    `giveTask ← { of: "primary", after: null }`,
    `giveTask ← { of: "primary", after: null }`,
  ],
  "packages/node/src/team.ts": [
    // Each maker of the service's, as its caller said.
    `createTask ← by.words`,
    `createTask ← by.words`,
    // Work the primary gives again is what it was.
    `giveOwn ← { of: "primary", after: before.id }`,
    `createTask ← { of: "you", after: before.id }`,
    `createTask ← by.words`,
    // An agent's, passed on in a conversation: the conversation's, whoever's words began it.
    `createTask ← { of: "agent", agent: job.agent, chainId: job.chainId }`,
  ],
};

const root = join(import.meta.dir, "../../..");
const sources = (): string[] =>
  readdirSync(join(root, "packages")).flatMap((name) => {
    const dir = join(root, "packages", name, "src");
    return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts")).map((file) => join(dir, file)) : [];
  });
/** The text between a call's parentheses, strings and templates passed over. */
function argsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    if (c === ")" || c === "}" || c === "]") depth--;
    if (depth === 0) return text.slice(open + 1, i);
  }
  throw new Error("a call that doesn't close");
}
/** What follows `words` in a call's arguments: an object, an expression, or its own name; undecided when it has none. */
function wordsOf(args: string): string {
  const found = /\bwords(\s*:\s*)?/.exec(args);
  if (!found) return "undecided";
  if (!found[1]) return "words";
  const from = found.index + found[0].length;
  if (args[from] === "{") return `{${argsAt(args, from)}}`;
  return /^[\w.?]+/.exec(args.slice(from))?.[0] ?? "undecided";
}
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, (said) => said.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, (said, before: string) => before + " ".repeat(said.length - before.length));

/**
 * Every place a maker is named in code: called, declared, or any other way (`store["createTask"]`, `store.createTask?.(…)`,
 * `.bind`, taken out of an object, passed on), which would make a task this list never sees. (A name put together as it runs
 * is beyond a reading of the source.)
 */
function namedIn(text: string): { calls: string[]; others: string[] } {
  const calls: string[] = [];
  const others: string[] = [];
  for (const named of text.matchAll(new RegExp(`(?<![\\w$])(${MAKERS.join("|")})(?![\\w$])`, "g"))) {
    const before = text.slice(text.lastIndexOf("\n", named.index) + 1, named.index);
    const after = text.slice(named.index + named[0].length);
    if (!after.startsWith("(")) others.push(`${before.trim().slice(-30)}${named[0]}${after.slice(0, 12).split("\n")[0]}`);
    // (Not where one is declared: a method or a function.)
    else if (!/(function\s+|^\s*(?:private |async )*)$/.test(before)) calls.push(`${named[0]} ← ${wordsOf(argsAt(text, named.index + named[0].length))}`);
  }
  return { calls, others };
}

describe("whose words a task is made of", () => {
  test("every call that makes a task has decided, and is listed here with what it says", () => {
    const found: Record<string, string[]> = {};
    const others: string[] = [];
    for (const file of sources()) {
      const named = namedIn(code(readFileSync(file, "utf8")));
      if (named.calls.length) found[relative(root, file)] = named.calls;
      others.push(...named.others.map((one) => `${relative(root, file)}: ${one}`));
    }
    expect(others).toEqual([]);
    expect(found).toEqual(DECIDED);
  });

  // The third review's L2: the list saw a call by its name and a parenthesis alone.
  test("a maker reached any other way is seen, and has no place here", () => {
    for (const way of ['store["createTask"](input)', "store.createTask?.(input)", "store.createTask.bind(store)", "const { giveOwn } = service", "run(service.proposeTask)", "const make = giveTask;", "store['createTask'](input)", "store?.createTask?.call(store, input)"]) {
      const { calls, others } = namedIn(code(`async function f() {\n  ${way};\n}`));
      expect([way, calls, others.length]).toEqual([way, [], 1]);
    }
    expect(namedIn(code("  // store.createTask.bind\n  store.createTask(input, { words: how });\n  recreateTask(x); createTasks();"))).toEqual({ calls: ["createTask ← how"], others: [] });
    expect(namedIn("  const t = store.createTask(input);").calls).toEqual(["createTask ← undecided"]);
  });

  /** What rewrites a task's record, by the method it is in (repliedWith: a reply's alone): none may put another app, or none, on it. */
  const REWRITES = ["markApp", "endInterrupted", "markShipped", "repliedWith", "progress", "intervene", "steer", "takeSteers", "finish", "rest", "interruptForRestart", "keepAccount", "acted", "resumeRestarted", "holdRestarts", "resume"];
  test("a task's record is rewritten only where this says, and only markApp touches whose it is", () => {
    const text = code(readFileSync(join(root, "packages/node/src/team-store.ts"), "utf8"));
    const methods = [...text.matchAll(/^ {2}(?:private |async )*(\w+)(?:<[^>]*>)?\(/gm)].map((m) => ({ name: m[1]!, at: m.index }));
    const within = (at: number) => methods.findLast((m) => m.at < at)!.name;
    const rewrites = [...text.matchAll(/UPDATE team_jobs SET [^"]*\bdata=/g)].map((m) => within(m.index));
    expect([...new Set(rewrites)]).toEqual(REWRITES);
    // (Where `app` is a key: written by createTask, as madeOf decides, and by markApp, which marks it approved or begun; of a
    // conversation, kept with it and gone on with (chain, madeOfChain, anew); and for what the primary reads of a room.)
    const apps = [...text.matchAll(/[{,(] *app\b *[:}]|\.app = /g)].map((m) => within(m.index));
    expect([...new Set(apps)]).toEqual(["madeOfChain", "markApp", "anew", "madeOf", "createTask", "overview"]);
    const elsewhere = sources().filter((file) => !file.endsWith("/team-store.ts") && /team_jobs/.test(code(readFileSync(file, "utf8")))).map((file) => relative(root, file));
    expect(elsewhere).toEqual([]);
  });

  test("one door writes a task: TeamStore.createTask", () => {
    const writers = sources().flatMap((file) => {
      const text = code(readFileSync(file, "utf8"));
      return [...text.matchAll(/insertJob\(\s*"task"|INSERT (?:OR \w+ )?INTO team_jobs/g)].map((hit) => `${relative(root, file)}: ${hit[0]}`);
    });
    expect(writers).toEqual(["packages/node/src/team-store.ts: INSERT INTO team_jobs", `packages/node/src/team-store.ts: insertJob("task"`]);
  });
});
