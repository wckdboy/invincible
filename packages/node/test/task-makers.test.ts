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
    // giveTask, whose own callers say (below): as a proposal, on the primary's own word, or given.
    `proposeTask ← words`,
    `giveOwn ← words`,
    `createTask ← words`,
    // Another node's, handed over: beyond your grant a proposal, else given.
    `proposeTask ← words`,
    `createTask ← words`,
    `giveTask ← { of: "node", node: how.by, after: null }`,
    // A connected app's ask.
    `proposeTask ← { of: "app", app: { id: grant.id, name: grant.client.name } }`,
    // Yours: anew, or what you give again, which is what it was (N1).
    `createTask ← { of: "you", after: null }`,
    `giveTask ← { of: "you", after: null }`,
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

describe("whose words a task is made of", () => {
  test("every call that makes a task has decided, and is listed here with what it says", () => {
    const found: Record<string, string[]> = {};
    for (const file of sources()) {
      const text = code(readFileSync(file, "utf8"));
      const calls = [...text.matchAll(new RegExp(`(?<![\\w$])(${MAKERS.join("|")})\\(`, "g"))]
        // (Not where one is declared: a method, a function, a property of a type.)
        .filter((call) => !/(function\s+|^\s*(?:private |async )*)$/.test(text.slice(text.lastIndexOf("\n", call.index) + 1, call.index)))
        .map((call) => `${call[1]} ← ${wordsOf(argsAt(text, call.index + call[0].length - 1))}`);
      if (calls.length) found[relative(root, file)] = calls;
    }
    expect(found).toEqual(DECIDED);
  });

  test("one door writes a task: TeamStore.createTask", () => {
    const writers = sources().flatMap((file) => {
      const text = code(readFileSync(file, "utf8"));
      return [...text.matchAll(/insertJob\(\s*"task"|INSERT (?:OR \w+ )?INTO team_jobs/g)].map((hit) => `${relative(root, file)}: ${hit[0]}`);
    });
    expect(writers).toEqual(["packages/node/src/team-store.ts: INSERT INTO team_jobs", `packages/node/src/team-store.ts: insertJob("task"`]);
  });
});
