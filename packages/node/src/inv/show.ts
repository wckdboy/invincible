import { githubRepo, plainLine, plainText, type TeamChangesView, type TeamSnapshot, type TeamTask } from "@invincible/core";
import { EXIT, usageError } from "./exit.ts";
import { type Command, type Io, resolveTask } from "./io.ts";
import { faint } from "./render.ts";
import { primaryName, type Whoami } from "./view.ts";
import { cantOpen, type Look, type Shown, screenLines, shippedOf, timelineOf, VIEW_KEYS, VIEWS, type ViewName, viewScreen } from "./views.ts";
import { actionsOf, around, proofNow, trailOf, whereOf } from "./work.ts";

/*
 * inv show <task> (docs/CLI.md, "The views"): a task's run, its proof, its changes, opening its pull request and the
 * receipt, from the node's own routes. Piped, or with --json, it prints once and opens nothing. In a terminal it is a
 * screen of its own, until you leave it: [r] [p] [d] [a] for the views, y on approve to open the pull request (the
 * node's shipTeamTask, as Ship it in the apps), ↑ ↓ (and j k, space b) to scroll a view taller than the terminal, and q,
 * Esc or Ctrl-C to leave, the screen as it was.
 */

const USAGE = "usage: inv show <task> [--view run|proof|diff|approve|receipt] [--ascii] [--width <columns>] [--json]";

/** A terminal's keys as it sends them: one escape sequence (an arrow), or one character. */
const KEY = /\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|[\s\S]/gu;

export const showCommand: Command = async (conn, args, flags, io) => {
  if (args.length !== 1) throw usageError(USAGE);
  const first = flags.view ?? "run";
  if (!(VIEWS as readonly string[]).includes(first)) throw usageError("--view takes run, proof, diff, approve or receipt");
  let width: number | null = null;
  if (flags.width !== undefined) {
    width = /^\d{1,4}$/.test(flags.width) ? Number(flags.width) : Number.NaN;
    if (!(width >= 32)) throw usageError("--width takes a terminal's columns, 32 at least");
  }
  const { client } = await conn();
  const snapshot = await client.call<TeamSnapshot>("team");
  const task = resolveTask(snapshot, args[0], USAGE);
  const [entries, actions, facts, whoami] = await Promise.all([trailOf(client, task.id), actionsOf(client), around(client), client.call<Whoami>("whoami").catch(() => null)]);
  const proof = proofNow({ task, snapshot, entries, actions }, facts, io.now());
  const member = snapshot.agents.find((one) => one.id === task.assignee);
  const agent = member?.name ?? task.assignee;
  const primary = primaryName(whoami);
  const where = whereOf(task, snapshot, facts);
  const interactive = !flags.json && io.keys !== undefined && io.style.width !== null;
  const shown: Shown = {
    task,
    proof,
    timeline: timelineOf(task, entries, { primary, agent }, { word: proof.word, state: proof.state }, io.now()),
    agent,
    primary,
    node: where.node,
    project: where.project,
    repository: member?.repository ? githubRepo(member.repository) : null,
    changes: null,
    shipped: shippedOf(task),
    note: null,
    interactive,
    // (Your devices by name, as the fleet names them; this one, this terminal.)
    devices: { ...Object.fromEntries((facts.fleet?.devices ?? []).map((one) => [one.id, one.name])), ...(whoami?.device ? { [whoami.device]: "this terminal" } : {}) },
  };
  /** Its changes, read from its agent's VM once, as the apps' Changes view reads them; or why they couldn't be. */
  const readChanges = async () => {
    if (shown.changes || (!shown.repository && !task.changes)) return;
    shown.changes = await client.call<TeamChangesView>("teamChanges", { id: task.assignee, task: task.id }).catch((error: Error) => ({ error: String(error?.message ?? error) }));
  };

  if (flags.json) {
    await readChanges();
    const changes = shown.changes;
    io.out(
      `${JSON.stringify({
        task: task.id,
        title: plainLine(task.title),
        word: proof.word,
        state: proof.state,
        timeline: shown.timeline,
        proof,
        changes: !changes ? null : "error" in changes ? { error: changes.error } : { files: changes.files, untracked: changes.untracked, additions: changes.files.reduce((sum, file) => sum + (file.added ?? 0), 0), deletions: changes.files.reduce((sum, file) => sum + (file.removed ?? 0), 0), cut: changes.cut },
        shipped: shippedJson(shown.shipped, task.shipped),
      })}\n`,
    );
    return EXIT.ok;
  }
  let view = first as ViewName;
  if (view === "diff") await readChanges();
  if (!interactive) {
    // Piped: laid out at --width (else 92 columns), and cut to it only where it is given or stdout is a terminal.
    const look: Look = { color: io.style.color, width: width ?? io.style.width ?? 92, ascii: flags.ascii === true, cut: width !== null || io.style.width !== null };
    io.out(`${screenLines(viewScreen(view, shown, look)).join("\n")}\n`);
    return EXIT.ok;
  }

  /** The task as its node keeps it now (after y: its mark), or null where it can't be read. */
  const reread = async (): Promise<TeamTask | null> => (await client.call<TeamSnapshot>("team").catch(() => null))?.tasks.find((one) => one.id === task.id) ?? null;
  /**
   * y, on approve: the node opens its pull request (shipTeamTask, your word), and the receipt shows what went as its node
   * marked it. Otherwise what came of it, beneath: waiting on your word; or, from a node that keeps no mark, sent with a
   * receipt that names no pull request. Once answered, it isn't sent again. Refused: why, and y may be pressed again;
   * refused as a second, another's having gone first, what went.
   */
  const ship = async () => {
    try {
      const done = await client.call<{ receipt: string; url: string | null; pr: number | null } | { asked: string }>("shipTeamTask", { task: task.id });
      shown.sent = true;
      if ("asked" in done) {
        shown.note = { tone: "ok", text: `It waits for your word in Needs you (action ${done.asked}).` };
        return;
      }
      // What went, as its node marked it (when, by whom, from which device of yours); where a node keeps no mark (one
      // from before 29 November 2026), as its answer says.
      const now = await reread();
      if (now?.shipped) {
        shown.task = now;
        shown.shipped = shippedOf(now);
        shown.note = null;
        view = "receipt";
        return;
      }
      if (!done.url) {
        shown.note = { tone: "ok", text: `Sent. Its receipt: ${done.receipt}` };
        return;
      }
      shown.shipped = { url: done.url, pr: done.pr };
      shown.note = null;
      view = "receipt";
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      // A second ship refused, another's having gone first (another device's, or your agent's): what went, as its node
      // marked it, and that y sent nothing.
      const now = await reread();
      if (now?.shipped) {
        shown.task = now;
        shown.shipped = shippedOf(now);
        shown.sent = true;
        shown.note = { tone: "ok", text: `Not sent again: ${message}` };
        view = "receipt";
        return;
      }
      // (Its node not knowing whether it went says that, as it is: never that it wasn't opened.)
      shown.note = { tone: "failed", text: message.startsWith("it may have been shipped") ? `I${message.slice(1)}` : `Not opened: ${message}` };
    }
  };
  return await screenOf(io, { shown, ascii: flags.ascii === true, width, ship, readChanges, at: (to) => (view = to), view: () => view });
};

/**
 * --json's shipped: where its work went (url and pr, and pull false for a branch's, as they were), then, each only where its
 * node kept it, when it went (at, ms), by whom (by), from which device of yours (device), and what its connector said
 * (receipt, plain text): additive.
 */
function shippedJson(shipped: Shown["shipped"], mark: TeamTask["shipped"]): Record<string, unknown> | null {
  if (!shipped || mark?.url !== shipped.url) return shipped;
  return {
    ...shipped,
    ...(mark.at !== undefined ? { at: mark.at } : {}),
    ...(mark.by ? { by: mark.by } : {}),
    ...(mark.device ? { device: mark.device } : {}),
    ...(mark.receipt ? { receipt: plainText(mark.receipt) } : {}),
  };
}

interface Screenful {
  shown: Shown;
  ascii: boolean;
  width: number | null;
  ship: () => Promise<void>;
  readChanges: () => Promise<void>;
  at: (view: ViewName) => void;
  view: () => ViewName;
}

/** The views in a terminal of their own (its alternate screen, the cursor hidden) until you leave them. */
async function screenOf(io: Io, s: Screenful): Promise<number> {
  let scroll = 0;
  let size = { columns: io.style.width ?? 92, rows: io.rows ?? 24 };
  let room = 0;
  const draw = () => {
    const screen = viewScreen(s.view(), s.shown, { color: io.style.color, width: s.width ?? size.columns, ascii: s.ascii, cut: true });
    room = Math.max(1, size.rows - screen.head.length - screen.foot.length);
    const most = Math.max(0, screen.body.length - room);
    scroll = Math.max(0, Math.min(scroll, most));
    // (A view taller than the terminal shows its frame and its keys, and as much of it as fits, from where it is scrolled.)
    const foot = most ? [...screen.foot.slice(0, -1), `${screen.foot.at(-1)}${faint({ color: io.style.color, width: null }, s.ascii ? " - up/down: more" : " · ↑↓ more")}`] : screen.foot;
    io.out(`\x1b[H\x1b[2J${[...screen.head, ...screen.body.slice(scroll, scroll + room), ...foot].join("\n")}`);
  };
  const keys = io.keys!()[Symbol.asyncIterator]();
  // (Raw, the terminal sends Ctrl-C as a key. An interrupt from elsewhere, a signal, leaves as q does, and waits on no key.)
  let leave!: () => void;
  const left = new Promise<null>((resolve) => (leave = () => resolve(null)));
  io.out("\x1b[?1049h\x1b[?25l");
  // (Its keys read, so the terminal raw, before its first frame: a key pressed as it appears is read, never echoed onto it.)
  let pulled = keys.next();
  /** Whether a read of a key is still out (the reader can't be stopped until it ends). */
  let reading = true;
  const unhook = io.onInterrupt(() => leave());
  const release = io.onResize((now) => {
    size = now;
    draw();
  });
  try {
    draw();
    for (;;) {
      const next = await Promise.race([pulled, left]);
      if (!next || next.done) return EXIT.ok;
      reading = false;
      for (const key of next.value.match(KEY) ?? []) {
        if (key === "q" || key === "Q" || key === "\x03" || key === "\x1b") return EXIT.ok;
        const to = VIEW_KEYS[key.toLowerCase()];
        if (to) {
          if (to !== s.view()) {
            s.at(to);
            scroll = 0;
            // (What came of y stays said once it was sent; why it was refused goes with the view it was said on.)
            if (!s.shown.sent) s.shown.note = null;
            if (to === "diff") await s.readChanges();
          }
          draw();
        } else if ((key === "y" || key === "Y") && s.view() === "approve" && !s.shown.shipped && !s.shown.sent && !cantOpen(s.shown.task, s.shown.repository)) {
          await s.ship();
          scroll = 0;
          draw();
        } else if (key === "j" || key === "\x1b[B" || key === "\x1bOB") {
          scroll += 1;
          draw();
        } else if (key === "k" || key === "\x1b[A" || key === "\x1bOA") {
          scroll = Math.max(0, scroll - 1);
          draw();
        } else if (key === " " || key === "\x1b[6~") {
          scroll += room;
          draw();
        } else if (key === "b" || key === "\x1b[5~") {
          scroll = Math.max(0, scroll - room);
          draw();
        }
      }
      pulled = keys.next();
      reading = true;
    }
  } finally {
    unhook();
    release();
    // The keys' reader stops (the terminal back from raw) before the screen is put back; one still waiting on a key, a
    // signal's, is left to the end of inv.
    const stopping = keys.return?.(undefined);
    if (!reading) await stopping;
    io.out("\x1b[?25h\x1b[?1049l");
  }
}
