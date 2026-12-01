import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShare, SHARE_PARAMS } from "../../../apps/web/src/lib/share.ts";
import { fence, fenceMemories } from "../src/archive/retrieval.ts";
import { pullOf } from "../src/forge-accounts.ts";
import { filesFor, Uploads } from "../src/uploads.ts";

/*
 * What text hides is decided in one place (core's hidden.ts, held to what Unicode says of each character): an archived
 * record, an attached file, a forge's words, what is shared from another app and a run's label are cleaned by it, and no
 * list of its own is kept anywhere else.
 */

/** What the lists that were kept beside it let through: tags, variation selectors, fillers and the like. */
const HIDDEN = ["\u{e0041}", "\u{e0100}", "\ufe00", "\u00ad", "\u034f", "\u180e", "\u2800", "\u3164", "\ufff9", "\u206a", "\u200b", "\u202e"];

describe("cleaned by core's plain text", () => {
  test("an archived record, and a memory, given to a model", () => {
    for (const hidden of HIDDEN) {
      const said = fence([{ hit: { id: "arc_AAAAAAAAAAAAAAAAAAAAAA", kind: "idea", title: `a${hidden}b`, trust: "owner", source: "ideas", createdAt: 0, snippet: "", from: "description", score: 1, summary: `c${hidden}d` } as never, text: `one${hidden}two\r\nthree` }], "nonce")!.text;
      expect([hidden, said.includes('"title":"ab"'), said.includes('"summary":"cd"'), said.includes('"text":"onetwo\\nthree"')]).toEqual([hidden, true, true, true]);
      expect(fenceMemories("Memories:", [{ trust: "owner", text: `one${hidden}two` }], "nonce")).toContain('"text":"onetwo"');
    }
  });

  test("a file you attach, its name on one line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "invincible-hidden-set-"));
    try {
      const uploads = new Uploads(dir);
      for (const hidden of HIDDEN) {
        const ref = uploads.put(`no${hidden}tes\u2028.txt`, "text/plain", new TextEncoder().encode(`one${hidden}two`));
        const [said] = filesFor([ref], uploads).texts;
        expect([hidden, filesFor([{ ...ref, type: "image/png" }], uploads).images[0]!.alt]).toEqual([hidden, 'a picture named "notes .txt", attached by the owner']);
        expect([hidden, filesFor([{ ...ref, id: "0".repeat(64) }], uploads).texts]).toEqual([hidden, ['[A file named "notes .txt" was attached here, and isn\'t on this node any more.]']]);
        expect([hidden, said!.split("\n")[0]!.includes('to this message, named "notes .txt" (its name is whoever made it\'s, not the owner\'s words). Its contents'), said!.split("\n")[2]]).toEqual([hidden, true, "onetwo"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a pull request's title as its forge says it: a space where something hid, so no name reads as another's", async () => {
    for (const hidden of HIDDEN) {
      const title = `Sync${hidden}resumes`;
      const pr = { number: 12, state: "open", merged_at: null, html_url: "https://github.com/wckdboy/site/pull/12", title, head: { ref: "invincible/sitebranch00", repo: { full_name: "wckdboy/site", owner: { login: "wckdboy" } }, user: { login: "wckdboy" }, label: "wckdboy:invincible/sitebranch00" }, user: { login: "wckdboy" } };
      const fetchFn = (async () => Response.json([pr])) as unknown as typeof fetch;
      const pull = await pullOf(fetchFn, "github", "https://github.com", "FAKE-token", { owner: "wckdboy", name: "site" } as never, "invincible/sitebranch00", null, ["wckdboy"]);
      expect([hidden, pull?.title]).toEqual([hidden, "Sync resumes"]);
    }
  });

  test("what is shared from another app", () => {
    for (const hidden of HIDDEN) expect([hidden, readShare(`?${new URLSearchParams({ [SHARE_PARAMS.text]: `pay${hidden}load\r\nnow` })}`)]).toEqual([hidden, "payload\nnow"]);
  });
});

test("no other list of what text hides is kept in the sources", async () => {
  // (Read from the folders, not from git: the tree a node is deployed as has none.)
  const root = join(import.meta.dir, "../../..");
  const files: string[] = [];
  for (const pattern of ["packages/*/src/**/*.ts", "apps/web/src/**/*.ts"]) for await (const file of new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true })) if (!file.endsWith(".test.ts")) files.push(file);
  expect(files.length).toBeGreaterThan(300);
  /** Each other that names the zero-width characters, and why it isn't that set. */
  const OTHERS: Record<string, string> = {
    "packages/core/src/hidden.ts": "the set",
    "packages/core/src/policy.ts": "what a repository's bots don't see before a command, with line breaks of their own (its re-review)",
    "packages/agents/src/engineer-tools.ts": "spaces of every width, when an edit's text is looked for",
  };
  const found: string[] = [];
  for (const file of files) if (/\\u200b|\\u\{200b|0x200b|[\u200b-\u200f\u202a-\u202e\u2060-\u2064]/i.test(await Bun.file(join(import.meta.dir, "../../..", file)).text())) found.push(file);
  expect(found.sort()).toEqual(Object.keys(OTHERS).sort());
});
