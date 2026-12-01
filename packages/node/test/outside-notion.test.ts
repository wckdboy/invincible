import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/*
 * Words are the owner's own, or they are not: a connected app's, or what came through a device others speak through or an
 * agent the owner connected. One notion (core's outsideWords) is what everything held back from such words asks. The
 * independent check of 1 December 2026 found seventeen places with one cause: where the app's kind was looked at, the other
 * wasn't put beside it. So every place in the team's files, the server, the connectors and the runtime that looks at one
 * kind alone (`app`, `through`, whose arm or caller an app is) is listed here with why, and how many times it does; a new
 * one fails until it has decided. whoseWords, outsideWords, outsideOfChain, inOutsideWords and goesBack are not listed:
 * they are the notion.
 */
const HERE = import.meta.dir;
const SRC = join(HERE, "../src");
const FILES = [
  ...readdirSync(SRC).filter((name) => /^team.*\.ts$/.test(name)).map((name) => join(SRC, name)),
  ...["server.ts", "connectors.ts"].map((name) => join(SRC, name)),
  join(HERE, "../../agents/src/team-runtime.ts"),
];

/** The text without its comments, its lines as they were. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|[ \t])\/\/ .*$/gm, "$1");
/** A look at one kind: a field read of it, taken out of a record, or in what is asked of the database; or whether a caller or an arm is an app's. */
const LOOKS = [/(?:[\w)\]])[?!]?\.(?:app|through)\b(?! *\()/g, /[{,] *(?:app|through) *(?=[,}])/g, /\$\.(?:app|through)\b/g, /\b(?:appOfCaller|isApp|grantOfArm)\(/g];
/** Whose it is said back, not whose words are made of: your own `app` in what you sent. A story's `through` is a message's id. */
const NOT_IT = /(?:input|story|told|row)\??\.(?:app|through)$/;

function looks(text: string, file = ""): Map<string, number> {
  const lines = code(text).split("\n");
  // (The command line's functions are the file's own: what is declared in one is its.)
  const depth = file.endsWith("-cli.ts") ? /^\S/ : /^/;
  const found = new Map<string, number>();
  let within = "";
  for (const line of lines) {
    const method = /^ {0,2}(?:export |private |public |static |async |default )*(?:(?:function\*?|const|let|class) +(\w+)|([a-z]\w*)\((?=$|.*\{[^}]*$|.*\{ .*\}$))/.exec(line);
    const route = /^ {4}([a-z]\w*): (?:async )?\(/.exec(line);
    const name = (depth.test(line) ? (method?.[1] ?? method?.[2]) : undefined) ?? route?.[1];
    if (name && !["if", "for", "while", "switch", "return"].includes(name)) within = name;
    const n = LOOKS.flatMap((look) => [...line.matchAll(look)].filter((m) => !NOT_IT.test(m[0]!) && !NOT_IT.test(line.slice(Math.max(0, m.index - 8), m.index + m[0]!.length)))).length;
    if (n) found.set(within, (found.get(within) ?? 0) + n);
  }
  return found;
}

/** Each place, how many looks it takes, and why one kind alone is right there. */
const ALONE: Record<string, Record<string, [number, string]>> = {
  "team-store.ts": {
    giverOf: [1, "what an app's ask is said to be given by"],
    wentThrough: [2, "which device's work it is, for stopping that one's"],
    interruptedThrough: [1, "the same"],
    appsUnapproved: [2, "what an app asked for waits for your yes; a device's work never does (throughTasks is read beside it: whyTheirs)"],
    throughTasks: [1, "the other kind's, read beside it"],
    markApp: [3, "an app's approved, begun or canceled: a device's work has none of these"],
    neverBegan: [2, "what an app's day is given back"],
    appsOpen: [1, "withdrawn as an app's access ends; a device's work is stopped by wentThrough"],
    appsTasks: [1, "an app's words given to an outside agent are the app's to ask; a device's are refused (whyTheirs)"],
    story: [1, "a story's, a message's id"],
    keepStory: [3, "a story's, a message's id"],
    chain: [5, "both, kept with a conversation"],
    anew: [4, "both, of work going on in one"],
    madeOf: [7, "both, of a new task"],
    createTask: [6, "both, written with it"],
    taskOf: [2, "a device's name as it is said, beside its id"],
    resume: [1, "an app's answered work is taken up by its id alone, its app named; a device's is yours to take up as any"],
  },
  "team.ts": {
    whyOutsideYours: [2, "a task can be both: its device's is asked whichever it is said as; and an app's has a yes of yours to look for"],
    yesToApp: [1, "a yes to an app's work says its app back"],
    giveAgain: [1, "an app's work keeps the app's budget"],
    control: [2, "a yes to an app's work marks it"],
    pump: [3, "an answered app's run is charged to the app's day"],
    mayStart: [1, "an answered app's work starts only while the app's access stands; a device's is stopped as its word is taken back"],
  },
  "team-cli.ts": {
    teamCommand: [11, "an app's work is named as the app's, and its yes says it back; a device's says whose words it is, where it is listed and as it is approved"],
  },
  "server.ts": {
    whoseWords: [1, "the notion"],
    noticesAsRead: [1, "an app reads only its own calls' notices; an agent in your own hears them as yours, on your word"],
    itsChat: [1, "a chat is a device's, never an app's"],
    repositoryWhy: [6, "what a device reads back, whatever else the task is; an app's own is its grant's and its yes's to say"],
    archiveHidden: [1, "an app is shown ideas and teachings alone; any other's words all but your chats"],
    withdrawEndedApps: [2, "what an app has open goes as its access ends; a device's, by stopIts"],
    wordsEnded: [2, "the same, of words waiting to go to an outside agent"],
    isApp: [1, "what it is for"],
    notItsWork: [2, "an app reads its own kept work alone; an agent of yours, on your word, what is kept"],
    withItsApp: [1, "an app's call is shown as the app's; a device's says whose in its why"],
    appGrantOf: [1, "the routes an app alone asks by"],
    stopWatching: [1, "itsWords, which asks the notion"],
    routesReady: [2, "an answered app's run is charged to the app's day"],
    turns: [1, "a chat is a device's, never an app's"],
    ledger: [1, "an app reads its own calls' lines alone"],
    artifactFile: [1, "an app reads its own kept work alone"],
    revokeArm: [1, "an outside node's grant, no app's"],
    createTeamTask: [1, "your own, said back as you give an app's work again"],
    giveOutside: [4, "an app's words are the app's to ask; a device's are refused by whyTheirs just before"],
    decideOutside: [1, "the same, as an app's access ends"],
    archiveSearch: [1, "an app's search makes no embedding"],
  },
  "connectors.ts": {
    inOutsideWords: [2, "the notion, of a call"],
    notTheirs: [2, "which of two refusals it is told"],
    inItsWords: [2, "a call already in such words stays in them"],
    callNow: [4, "an order that names an app may answer that app's; none answers another's; and its why says whose"],
    mayHaveGone: [1, "a notice names the app"],
    send: [1, "an approved call's, where its caller is all that is kept of it: an app's"],
    namesItsApp: [1, "a yes to an app's call says it back"],
    sendApproved: [2, "an app's call is approved on its own node; and a call whose reason says its words came through a device (saysCameThrough, beside it) has no question of a server's reach you, as an app's hasn't"],
    covering: [1, "an order that names an app is one signed here"],
    sign: [1, "the same, as it is signed"],
  },
};

test("no place looks at one kind of such words alone, but those listed with why", () => {
  const found = Object.fromEntries(FILES.map((file) => [basename(file), Object.fromEntries(looks(readFileSync(file, "utf8"), file))]).filter(([, its]) => Object.keys(its as object).length));
  expect(found).toEqual(Object.fromEntries(Object.entries(ALONE).map(([file, its]) => [file, Object.fromEntries(Object.entries(its).map(([where, [n]]) => [where, n]))])));
});

test("it sees a look at either, however it is taken, and none in what is said of it", () => {
  const seen = (line: string): number => [...looks(`const here = () => {\n  ${line}\n};`).values()].reduce((sum, n) => sum + n, 0);
  for (const line of ["if (task.app) return;", "return ctx.through !== undefined;", "const one = this.store.task(id)?.app;", "list.map(({ id, through }) => id);", "const { app, ...rest } = task;", `db.query("... json_extract(data, '$.through')");`, "if (isApp(p)) return;", "grantOfArm(p.label);", "appOfCaller(action.by);"]) expect([line, seen(line)]).toEqual([line, 1]);
  for (const line of ["// if (task.app) return;", "const through = outsideWords(task);", "teamOf().steer(input.app);", "app(req);", "goes(through, the);"]) expect([line, seen(line)]).toEqual([line, 0]);
});
