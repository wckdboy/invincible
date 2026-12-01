import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/*
 * Where words are shown. The second independent check of 1 December 2026 found that such words (core's outsideWords) were held
 * wherever they were sent, and shown where nobody had looked at whose they were: a title in an agent's prompt, a search, a
 * snapshot. No look at one kind was wrong there (outside-notion.test.ts); there was none. So every place that reads what a
 * task, a room or a chat holds, out of the team's store or the chats', is listed here with what it does with it, and a new
 * one fails until it has decided: a conversation is shown what is of its own words (core's shownIn) and no more, the owner
 * is shown all of it, saying whose, and anywhere else no word of it leaves.
 */
const HERE = import.meta.dir;
const SRC = join(HERE, "../src");
const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((one) => (one.isDirectory() ? walk(join(folder, one.name)) : one.name.endsWith(".ts") ? [join(folder, one.name)] : []));
/** The stores themselves are what is read. */
const FILES = [...walk(SRC).filter((file) => !["team-store.ts", "chats.ts"].includes(relative(SRC, file))), join(HERE, "../../agents/src/team-runtime.ts")];

const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|[ \t])\/\/ .*$/gm, "$1");
const TEAM = /(?:teamOf\(\)|ctx\.team|\bteam|this\.team|service(?:\(\))?|\bstore|\bdeps)[!?]?\.(?:store[!?]?\.|service[!?]?\.)?(task|tasks|tasksIn|snapshot|overview|rooms|room|roomView|messages|search|searchMessages|story|trail|checkpoints|runningTaskOf|deliveries|repliesTo|fixesOf|taskOfWork|appsTasks|appsOpen|appsUnapproved|throughTasks|yoursEnded|handedUnrun|asked|work|dependencies)[!?]?(?:\.)?\(/g;
const CHATS = /\bchats[!?]?\.(list|get|told|history|summary|unread|queue)\(/g;

function reads(text: string): Map<string, number> {
  const found = new Map<string, number>();
  let within = "";
  for (const line of code(text).split("\n")) {
    const method = /^ {0,2}(?:export |private |public |static |async |default )*(?:(?:function\*?|const|let|class) +(\w+)|([a-z]\w*)\((?=$|.*\{[^}]*$|.*\{ .*\}$))/.exec(line);
    const route = /^ {4}([a-z]\w*): (?:async )?\(/.exec(line);
    const name = method?.[1] ?? method?.[2] ?? route?.[1];
    if (name && !["if", "for", "while", "switch", "return"].includes(name)) within = name;
    const n = [...line.matchAll(TEAM), ...line.matchAll(CHATS)].length;
    if (n) found.set(within, (found.get(within) ?? 0) + n);
  }
  return found;
}


/**
 * Each place, how many reads it takes, and what becomes of them: `own`, put into a conversation and so only of its own words
 * (it asks shownIn, or reads one room or chat for that one); `you`, shown to the owner alone, whole, saying whose; `its`, told
 * the device, the app or the node whose it is, and no more than that; `none`, no word of it leaves: a check, a count, an id,
 * a change made to it.
 */
type Where = "own" | "you" | "its" | "none";
const READS: Record<string, Record<string, [number, Where, string]>> = {
  "../../agents/src/team-runtime.ts": {
    toldOf: [1, "own", "what a task waited for, of its own words (the server's dependencies)"],
    story: [5, "own", "the room it speaks in; its search and its own work, by shownIn; and how its work was routed, no words"],
  },
  "team.ts": {
    search: [2, "own", "an agent's search, of the words it asks in"],
    overview: [1, "own", "what the owner's agent reads of the agents, in the owner's conversations alone"],
    story: [1, "own", "the room's own"],
    answerIn: [1, "own", "the room it answers in; why it couldn't, on the owner's word"],
    run: [3, "own", "the room it answers in, or the task it does"],
    whyYours: [2, "none", "why work isn't the primary's own to give; told no words but the owner's (giveOwn)"],
    whyTheirs: [5, "none", "the same"],
    giveOwn: [1, "none", "whose room it is"],
    appsWords: [1, "none", "whose words an outside agent would be given"],
    snapshot: [1, "you", "the owner's routes; a device others speak through, by itsTeam"],
    room: [1, "you", "the same, by itsRoomView"],
    messages: [1, "you", "the owner's"],
    task: [1, "you", "the owner's; a device's, by itsTasks"],
    tasksIn: [1, "none", "which of them move"],
    trail: [2, "you", "the owner's, and a hand-off's to the node it came from"],
    watchReplies: [1, "its", "the answers to a message, to whoever may read its room"],
    stopReplies: [1, "none", "which are under way"],
    steppedIn: [1, "none", "counted"],
    steer: [3, "none", "which task takes the owner's words"],
    control: [4, "none", "which of them move; answered as the snapshot is"],
    pump: [1, "none", "whether it is charged"],
    mayStart: [1, "none", "whether it may start"],
    launch: [1, "none", "how it ended"],
    stopTask: [1, "none", "a change"],
    cancelByApp: [1, "none", "a change"],
    proposal: [1, "none", "a change"],
    declineOwn: [1, "none", "a change, refused of words that aren't the owner's"],
    stopOwn: [2, "none", "the same"],
    resumeOwn: [3, "none", "the same"],
    againOwn: [2, "none", "the same"],
    withdrawProposal: [1, "none", "a change"],
  },
  "backlog.ts": {
    idle: [2, "none", "who is idle"],
    look: [4, "own", "the agent's work of the owner's own words, its gates and titles; and the one just proposed"],
  },
  "outcomes.ts": {
    prompt: [4, "own", "the outcome's own work and its agents', of the owner's own words"],
    look: [2, "own", "which have ended, and the owner's own room"],
    unread: [1, "own", "the owner's own words in the outcome's own room"],
    view: [1, "you", "counts, and what it spent"],
    reason: [1, "none", "whether something ended"],
    control: [1, "none", "which of them stop"],
    act: [1, "none", "how many it gave today"],
  },
  "write-first.ts": { set: [2, "own", "a task in the chat that gave it, where both are of the same words"] },
  "ci-back.ts": {
    agent: [1, "none", "whether a room is paused"],
    ended: [1, "none", "whether a fix of it was stopped"],
    work: [5, "none", "the task its fix follows, whose words go with it (madeOf)"],
    fixes: [3, "none", "how many there are; a notice names an agent and a task's id"],
  },
  "daemon.ts": {
    proven: [1, "none", "whether a merge may land it: no words but the owner's"],
    notify: [5, "you", "counts, verdicts and costs in fixed words; and a task's card on the owner's own phone, whose thread says whose"],
  },
  "notify.ts": { turnEnded: [1, "you", "that an answer of theirs ended, in fixed words"] },
  "turns.ts": {
    enqueue: [2, "none", "how many wait"],
    sendNow: [1, "none", "whether it waits"],
    pump: [1, "none", "what is next in its own chat"],
    finish: [2, "none", "how many wait in its own chat"],
  },
  "archive/adapters.ts": { now: [1, "you", "a chat kept in the archive, untrusted where its words aren't the owner's: found there as any stranger's, fenced as data and marked so"] },
  "a2a/serve.ts": { view: [1, "its", "the app's own ask, to that app"] },
  "fabric/handoff.ts": {
    followResumed: [2, "its", "the node it came from"],
    runHanded: [5, "its", "the same"],
  },
  "server.ts": {
    itsTeam: [1, "its", "the rooms and the work of the words that ask, as teamGiven reads them"],
    itsRoomView: [1, "its", "the same, of one room (itsRoom)"],
    itsRoom: [1, "none", "whether it may read it"],
    teamGiven: [1, "its", "what it gave, and what its agent said of it"],
    KEPT: [6, "its", "what a repeated change is answered with: the message it posted, the task it made; given by such words, as they read it"],
    teamAsked: [1, "its", "an app's own asks, by their titles"],
    appAsk: [1, "its", "the same, counted"],
    conversations: [1, "its", "the chats begun there (itsChat); the owner's, all"],
    conversation: [1, "its", "the same"],
    keptChat: [1, "none", "whether it may read it"],
    queueView: [1, "its", "a chat's own queue"],
    turns: [2, "its", "the chats begun there; the owner's, all"],
    knowsTurn: [1, "none", "whether it may read it"],
    askAside: [1, "own", "the chat it is asked in"],
    prepareAnswer: [3, "own", "the chat it answers in"],
    foldLater: [1, "own", "the chat it folds"],
    foldChat: [3, "own", "the chat it folds"],
    turnSpec: [1, "own", "the chat's own worktree"],
    askerNow: [3, "own", "the chat a look or a queued message is in"],
    answerInRoom: [1, "own", "the agents, their jobs only on the owner's word; never a room or a task"],
    routesReady: [9, "own", "an agent's work, search and story, asked of the words it speaks in (the runtime's shownIn); a task's predecessors of its own words; the rest, checks"],
    teamOverview: [1, "own", "what the owner's agent reads, of the owner's own words alone"],
    team: [2, "you", "the owner's; a device's, by itsTeam; and a hand-off's, by its id"],
    teamRoom: [1, "you", "the owner's; a device's, by itsRoomView"],
    teamTrail: [1, "you", "the owner's"],
    teamSteps: [1, "you", "the owner's"],
    createTeamTask: [2, "you", "the owner's, as they give it"],
    controlTeam: [3, "you", "the owner's"],
    away: [1, "you", "what ended while they were away, saying whose"],
    underway: [2, "you", "what a chat of theirs gave (not a route a device others speak through may call)"],
    looks: [1, "you", "the owner's"],
    lookLater: [1, "none", "whether there is such a chat"],
    cancelLook: [1, "none", "the same"],
    chatPullRequests: [1, "none", "the same"],
    giveOutside: [1, "none", "the same"],
    makeWorktree: [1, "none", "a chat's worktree"],
    projectCheckout: [2, "none", "the same"],
    teamKeyUses: [1, "none", "which VM an agent's is"],
    teamChanges: [1, "none", "which of an agent's tasks is looked into, by the owner"],
    teamWorkspace: [1, "none", "whether it is busy"],
    remakeTeamVm: [1, "none", "whether it is busy"],
    seats: [1, "none", "counted"],
    giveTask: [1, "none", "who may take it; told no words but the owner's why another couldn't"],
    giveTeamTask: [1, "none", "which agents there are"],
    workOf: [1, "none", "whose work a ship or a merge is of"],
    shipTask: [1, "you", "a pull request of its work, which waits for the owner in such words"],
    mergeTask: [1, "you", "the same"],
    notItsWork: [1, "none", "whether it may read it"],
    withdrawEndedApps: [1, "none", "a change"],
    sweepHanded: [3, "none", "whose leftovers are swept"],
  },
};
const NOT_THESE = new Set(["archive/service.ts"]); // (Its store is the archive's: what is found there is fenced as data, with whom it is trusted as.)

test("each place that reads what a task, a room or a chat holds is listed with where it goes, and no other", () => {
  const found = Object.fromEntries(FILES.map((file) => [relative(SRC, file), Object.fromEntries(reads(readFileSync(file, "utf8")))] as const).filter(([file, its]) => Object.keys(its).length && !NOT_THESE.has(file)));
  expect(found).toEqual(Object.fromEntries(Object.entries(READS).map(([file, its]) => [file, Object.fromEntries(Object.entries(its).map(([where, [n]]) => [where, n]))])));
});

test("what puts such words into a conversation asks the one function, where it reads more than that conversation itself", () => {
  const asks = (file: string) => (code(readFileSync(join(SRC, file), "utf8")).match(/\bshownIn\(/g) ?? []).length;
  expect(Object.fromEntries(["../../agents/src/team-runtime.ts", "team.ts", "team-store.ts", "backlog.ts", "outcomes.ts", "write-first.ts", "server.ts"].map((file) => [file, asks(file)]))).toEqual({
    "../../agents/src/team-runtime.ts": 1, // an agent's own work
    "team.ts": 1, // its search
    "team-store.ts": 3, // the owner's agent's view: the room it asks for, the rooms, the work in one
    "backlog.ts": 1,
    "outcomes.ts": 1,
    "write-first.ts": 1,
    "server.ts": 4, // a task's predecessors; a device's rooms, its tasks, and whether a room is its
  });
});

test("it sees a read, however it is written, and none in what is said of it", () => {
  const seen = (line: string): number => [...reads(`const here = () => {\n  ${line}\n};`).values()].reduce((sum, n) => sum + n, 0);
  for (const line of ["return teamOf().snapshot();", "const t = ctx.team?.store.task(id);", "return ctx.team!.store!.rooms();", "for (const c of ctx.chats.list()) say(c);", "deps.work?.(agent.id);", "this.o.store.messages(room);"]) expect([line, seen(line)]).toEqual([line, 1]);
  for (const line of ["// teamOf().snapshot()", "const snapshot = 1;", "store.emit(x);"]) expect([line, seen(line)]).toEqual([line, 0]);
});
