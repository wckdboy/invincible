# `inv`: the command line

`inv` is a client of a node, as the apps are. It gives work, shows it and shows its proof. It never owns work: every
task runs on a node, in its agent's VM, and closing the terminal stops nothing. `inv stop` stops a task. Ctrl-C only
leaves.

This page is the contract: the commands, their output and their exit codes are promises. A script may rely on what is
written here. Anything not written here (the text for people, its spacing, its colours) may change.

`invincible`, the node's own command line, is a separate program and keeps its own commands, output and exit codes.
The installers put both in place: `curl -fsSL https://invincible.sh | bash` writes `inv` beside `invincible` in your
`~/.local/bin`, and a server's deploy (`scripts/deploy.sh`) as root writes `/usr/local/bin/inv`, run as the node's
service user. A deploy as the node's own user (a Mac, or Linux with `systemd --user`) writes both to `~/.local/bin`, as
the installer does, and says so where that folder isn't on your PATH.
From a checkout, `bun run inv`.

## Reaching a node

**Paired.** `inv pair <invite>` makes `inv` a client of a node on another machine, as a phone or a browser is.
- The node makes the invite: `invincible invite --client` there, or Settings → Devices in an app.
- `inv` shows a code of six digits. The node shows the same code for this device. Compare them before you approve.
- The owner approves it on the node, with `invincible approve <invite> <device>` (`invincible pairings` lists both), or
  in the waiting `invincible invite`, or in an app, in Needs you.
- Once approved, `inv` signs every request with its own P-256 key, over (method, path, time, nonce, the body's hash),
  as the apps do (`packages/core/src/request-auth.ts`). It holds the scopes the invite gave it: by default, everything a
  phone may do.
- The key never leaves this machine:
  - on a Mac, it is kept in the login keychain (service `dev.invincible.cli`);
  - elsewhere, it is kept in `key.json`, mode 0600, beside the pairing;
  - `INVINCIBLE_KEYSTORE=file` keeps it in the file on a Mac too, which the tests use.
- The pairing is kept in `cli.json` under `$INVINCIBLE_CLI_HOME`, else `$XDG_CONFIG_HOME/invincible`, else
  `~/.config/invincible`. It holds the node's address, the fleet, this device's id and its name. It holds no secret.
- It holds the node's id too, as the node proved it when `inv` paired: the node signs a challenge of `inv`'s with the
  key its id is. Every request `inv` signs names that node, so another node at that address refuses it (exit 30). A
  pairing made before this is proven, and the id kept, at its next command. A proof that fails gets nothing more
  (exit 30).
- `inv pair` with no invite says what `inv` is paired with. `inv pair --forget` forgets the pairing and the key here.
  The node still lists the device until you revoke it there (`invincible revoke <device>`).

**Signed in (Easy Connect).** `inv connect <origin or link> [--google | --cloudflare | --github] [--manual]` makes `inv`
a client by signing in with a provider the node's owner turned on (docs/SECURITY.md, "Easy Connect"), where `inv pair`
uses an invite; an invite or a `#pair=` link given to it is passed to `inv pair`.
- It makes a new P-256 key, signs the start and the finish with it, and checks the node's proof of its id on both.
  In a terminal it waits on `127.0.0.1` for the browser's return; over SSH, piped, or with `--manual`, it prints the
  sign-in link and you paste the completion code back.
- Before you sign in anywhere, it checks the sign-in's page the node named: Google's and GitHub's on their own host,
  returning to the address `inv connect` was given, and Cloudflare's at that address; anything else is refused (exit
  30) before the browser opens or a link is printed.
- It takes the browser's return only where it names the address `inv connect` was given (the node's own, as its page
  writes it): one that names another, or none, is refused (exit 30) and nothing is connected, so an address that
  forwards to your node can't connect `inv` to your fleet through itself (docs/SECURITY.md, "a relay"). Give it your
  node's own public address. A pasted completion code (`--manual`) names the address its page was at (`ic2.…`, which
  the node's own page writes), and is taken only where that is the address `inv connect` was given: one that names
  another is refused the same way, and an older node's code, which names none, is refused saying to update the node.
- Signed in, it may do the everyday things at once. What a sign-in never grants by itself (`fleet:admin`,
  `vault:write`, `brain:write`) waits for your approval on a device that already holds `fleet:admin`, as a pairing
  does: `inv connect` prints a code of six digits, and the request waits in Needs you and in `invincible pairings`
  beside the same code (`invincible approve <invite> <device>`).
- `--cloudflare` needs the node's connect path (`/connect/sso/cloudflare/*`, on its hostname) to have its own Access
  application, with Session Duration "No duration, expires immediately": otherwise Access keeps one token for its whole
  session, and a sign-in after its first five minutes is refused as too old (`invincible connect sso set cloudflare`
  says so, as docs/SECURITY.md does).
- A node behind Cloudflare Access's strict edge needs a service token on every request:
  `INVINCIBLE_CF_ACCESS_CLIENT_ID`, `INVINCIBLE_CF_ACCESS_CLIENT_SECRET` and `INVINCIBLE_CF_ACCESS_ORIGIN`, the one
  origin it is for. It is sent there alone: a link or a QR code naming another origin never gets it, and without the
  origin it is sent nowhere. Once `inv connect` has connected there, it keeps the token in `cf-edge.json` (0600, with
  that origin) for `inv`'s later calls. `inv pair --forget` and a failed connect leave `cf-edge.json` alone: delete it
  yourself when you're done with it.

**On a node's own machine, unpaired,** `inv` talks to that node as `invincible` does: through its home (`--home <dir>`,
else `INVINCIBLE_HOME`, else `~/.invincible`) and its admin token, over the node's admin socket in its home (`admin.sock`),
never over TCP. A node from before its admin socket isn't reached so: start it again.

**Which one.** A pairing wins over the local node. `--node local` uses the local node even when paired.

## Commands

Every command that prints a list or a result takes `--json`.

| Command | What it does |
|---|---|
| `inv` | The board: your agent's line, then NEEDS YOU, ACTIVE, WORKING and DONE, the nodes, and the cost today. In a terminal it is redrawn in place when the node's live stream says something changed, until Ctrl-C. Piped, it prints plain lines once. |
| `inv "…"` | Asks your agent, in a new chat kept in your history, and streams its answer. `--chat <id>` goes on in a chat. `--json` prints one answer object when it has finished. Ctrl-C stops the answer, as Stop does in the apps. |
| `inv give "…"` | Gives a task. It returns at once with the task's id, and the work goes on without the terminal. |
| `inv tasks` | Every task as a row, by attention. `--needs-you`, `--working` or `--done` shows one section (`--done` shows ACTIVE and DONE). `--project <p>` shows one project. |
| `inv watch <task>` | Attaches to a task: its steps fold as they finish, and one line says what it is doing now. Ctrl-C leaves and never stops the task. When the task ends, its proof is shown and `watch` exits with the verdict. |
| `inv peek <task>` | The task's last lines, or the approval it waits on. |
| `inv proof <task>` | The gates and the reviewer's verdict, framed apart from the agent's own words. The exit code is the verdict. |
| `inv show <task>` | The task's run timeline, its proof, its changes and its pull request, a view each. In a terminal each view has a key (`r` `p` `d` `a`), `y` on Approve opens its pull request, and `q` leaves; piped, it prints one view once (below, "The views"). |
| `inv stop <task>` | Stops a task. |
| `inv steer <task> "…"` | Tells a task that is running something it must take up now. Its run takes your words at its next safe point (a command that's running finishes first; a coding tool takes them in its own session), its trail says them where it took them, and its reviewer judges the work against its goal and every steer, in order. Where its answer goes back to an app you connected, it says so first (on stderr). It returns once the node has them. |
| `inv steer --chat <id> "…"` | Tells your agent, as it answers in that chat: it reads your words at its next safe point, as Steer does in the apps. |
| `inv again <task> [--from <step>] ["…"]` | Gives a task again, as a new task: from its start, or from one of its steps (`--from`), its workspace as it stood then. New words replace its goal. What a connected app asked, which you haven't approved, is printed whole first, so `--json` and `--stream` don't give it. |
| `inv desktop <agent> [--out <file>]` | An agent's screen, looked at and never touched: its size, and whether you have it (until when, by the node's word, in UTC). A look is no input, so it never takes the desktop over, and the ledger doesn't record it. `--out` writes its picture, as the node sends it (a JPEG), to the file, readable by you alone (0600), replacing whole a file there before. `--json` prints `{"agent", "width", "height", "mediaType", "held", "out"}`, `held` the node's own, null when no one has it. The agent is named by its id or its name. Watching it live, and taking it over, are the apps'. |
| `inv asks` | What waits for your approval: each operation exactly, in mono, with any character you can't see made visible. |
| `inv allow <id> [--for-task]` | Allows one. `--for-task` also answers that agent's same call, exactly, without asking again, for a day (below). A task that an agent proposed is allowed to start. What a connected app asks is printed whole first, so `--json` doesn't allow it. |
| `inv deny <id> ["why"]` | Denies one, with your reason. A task an agent proposed is declined. |
| `inv cost` | What the work cost, at your prices, against its budgets: today's and this node's model calls, and the tasks. `--task <id>`, `--agent <id>` or `--project <p>` narrows it. `--week` takes the last seven days. With `--task`, beneath its row, its calls as its record kept them: a line each role and model, with its tokens, its calls (those counted at their most among them) and its money. |
| `inv pair [<invite>] [--name <name>] [--forget]` | Pairs with a node, says what it is paired with, or forgets the pairing. |
| `inv seats` | Your seats: the accounts you hold with Claude, ChatGPT, Google and others, where each stands, and whom it serves (after its id: "Serves ada", "Shared by ada and bo: one trust domain", "Serves no agent yet", or "Serves no agent now" once the one it served was removed). Under a seat, its meter: each window still open ("Five hours: 42% used, resets 14:00 UTC") and its use lately ("3 tasks this week · 1.20M tokens · 1 running now"); under a ChatGPT plan, where ChatGPT counts its use (Settings → Usage). After them, a seat of a kind this version doesn't know, a later release's: its name, "A kind this version doesn't know (update this node to see how it stands)", and its id. |
| `inv seat add <claude\|chatgpt\|gemini> ["label"] [--email <address>] [--agent <agent>]` | Adds one, named as you say or after those you have ("Claude 2"), and signs it in on its vendor's own page. ChatGPT's: its page to open and the code to enter there. Claude's: its page to open, then the code that page shows, pasted here (in a terminal; never with `--no-ask`), which goes to its sign-in once. A Gemini plan's (Google AI Pro or Ultra, through Antigravity): first the risk Google's terms put on your account, then Google's page to open, and the code the page after it shows, pasted here the same way. `--email` is the account Claude's sign-in starts on, sealed in the vault. `--agent` is the agent of its node's it serves; without one, it serves none until you choose. It waits until the sign-in has ended. |
| `inv seat serve <seat> <agent>` | The seat serves that agent, one of its node's (in place of another, what that means is said: it runs with what the last one's runs left in the seat's home). |
| `inv seat share <seat> <agent> <agent>…` | Those agents share the seat, said as a share: what it means is said too (what one's runs leave in its home the next runs with: they are one trust domain). |
| `inv seat sign-in <seat>` | Signs a seat in again (by its label or its id), as `add` does. |
| `inv seat remove <seat>` | Removes a seat, and the sign-in its tool kept on its node. |
| `inv acp` | Your agent, for an app of your own that speaks the Agent Client Protocol: the app runs it, and its stdin and stdout are the protocol's (below, "An app that speaks ACP"). |
| `inv who` | Whom you can talk to here, by the names you gave them (an app that runs `inv acp` offers them). `--json` prints `{"node", "scopes", "who": [{"id", "name", "about"}]}`, `scopes` what this device may there. |
| `inv relay` | For an app's server that stands between your devices and your node: passes on what they sign, and says what waits (below, "An app's server"). |
| `inv help` | This list, briefly. |

**An app that speaks ACP.** `inv acp` is the Agent Client Protocol (version 1, JSON-RPC a line) for an app of yours that
talks to agents so. It is this device, with the scopes it was paired with, as every other command is.
- A session is a chat kept on your node, and its id is the chat's: the same words, memory and record as in any of your
  apps. A new one is begun by its first prompt. `session/load` and `session/resume` take one up by its id, and
  `session/list` lists them. A chat you deleted is gone: it isn't taken up, and it isn't begun over.
- A prompt is a message of yours: its words, its pictures (PNG, JPEG, WebP, GIF) and text files as your attachments. Its
  answer streams, with the steps it takes as tool calls. `session/cancel` stops it, as Stop does in the apps. A second
  prompt while one is answered steers it: the first ends and the turn goes on under the second.
- A turn is the node's. Closing the app, or losing the way there, stops nothing, and what was missed is told once the way
  is back.
- Who answers is chosen before a thread's first words (its `who` option): your agent, or an agent of yours, where this
  device may talk to them (`invincible invite --client --scopes team`, on the node). An agent's thread is its conversation through this
  device, apart from yours with it; its answer is told as it writes it, a prompt while it answers is your next message, and
  `session/cancel` stops what it answers to you and nothing else of its.
- It answers no approval, and asks the app nothing: what waits is shown whole, and it waits in Needs you, whatever mode the
  app is in.
- What the app is given to read or write on its own machine, and the MCP servers it names, are not used: your agent works
  on its node.

**An app's server, between your devices and your node.** `inv relay` is for an app whose server reaches your node for your
devices. Your device signs what it asks of the node, with its own key; the relay passes it on as it was signed and hands
the answer back, a line of JSON each way on stdin and stdout: in, `{"id", "to", "search"?, "headers"?, "body"?}`; out,
`{"id", "status", "body"}` or `{"id", "error"}`.
- `to` is `whoami` (with `search`, `?challenge=…`), `actions` or `decideAction`, signed; or `pairRequest` or `pairStatus`,
  which the invite proves. Nothing else is passed on, whoever signed it. Of the headers, only a signature's.
- It can make no yes of yours: an answer is the device's that signed it. A device says what it was shown with its answer
  (`decideAction`'s `shown`: a digest of the whole ask), and the node refuses an answer to anything else.
- Others may run as that server's user, and a paired device is you to your node: with `connect` it sends and deletes
  through your connections without asking, with `mind:write` what it keeps is kept as yours, and an invite carries those
  and `fleet:admin` unless you name what it may. Pair it as a device others speak through: `invincible invite --client
  --scopes team`, then `inv pair` there. It holds no scope of its own, so to another node of yours, to an older one, or were
  your word lost, it is a device that may do nothing; on this node it reaches chats and rooms of its own and nothing else of
  yours, and what your agents would approve alone waits for you there (docs/SECURITY.md). It gives work to agents that hold no
  repository. `invincible grant <device> answers`: your agents use their memory and connections in what they answer there, and
  the work it gives may be done in the repositories they hold, and is read back there.
- By itself it says what waits for you, by its ids alone (`{"waiting": [ids]}`, as that changes, as this machine's own
  device may read it), and `{"reached": false}` while the node isn't there. That device hears it with `mind:read`; without
  it the relay says `{"waiting": null}`, and passes on all the same.

`invincible acp` is another program: the same protocol for a client that others may read, which may only chat, keeps
nothing and is told nothing of yours.

**`inv give "…"` takes:**
- `--project <p>`: a project of yours. An agent that works in its repository takes it.
- `--agent <id>`: that agent takes it. Without `--agent`, the agent best suited to it takes it, and `inv` says who and
  why.
- `--gate "<command>"`, repeatable: done means this command passes in the agent's VM. Gates run before the work too, so
  a gate that already passes shows nothing about the work, and the proof says so.
- `--budget <usd>`: what its model calls may spend, at your prices. Past four fifths it wraps up, and at the budget it
  stops.
- `--on <node>`: only an agent whose VM is on that node takes it.
- `--wait`: blocks until the task ends, shows the proof, and exits with the verdict.
- `--stream`: prints the task's events as NDJSON until it ends, then exits with the verdict. Implies `--wait`.
- `--json`: prints one object: at once, `{"task", "agent", "room", "why"}`; with `--wait`, the proof.
- `--no-ask`: if the task comes to need you (an approval, a proposal, work cut short), `inv` stops it and exits 20, so
  nothing waits forever for a person. It implies `--wait`.
- `--timeout <duration>` (`90s`, `20m`, `2h`): leaves when it runs out and exits 21, and the task goes on. It implies
  `--wait`.
- `--title "…"`: the task's title (its goal's start, otherwise).

**`--for-task`, as the node keeps it today:** besides allowing this call, `inv` signs a standing order for it. The order
covers the asking agent alone and this tool with these exact arguments, and it lasts one day, the shortest the node
keeps. It shows in `invincible order ls`, and `invincible order revoke <id>` ends it. An order bound to the task itself
comes with grants ("What comes later").

## The words

The rows, their words and the proof are the apps' own pure logic, imported from `apps/web/src/lib` (`work.ts`,
`steps.ts`, `now.ts`), never ported. So `inv` says exactly what the apps say:
- **A row's word:** Allow?, Approve?, Interrupted, Agent paused, Working · 4m, Queued; once it has ended, its verdict
  as its proof allows: Proven, Reviewed, not proven, Reviewed, Not verified, Failed · gate 2, Sent back, Gave up,
  Failed, Stopped (never "Verified" beside a verdict that may say it wasn't proven; since 27 November 2026).
- **The sections:** Needs you, Active (a result new to you), Working, Done.
- **Your agent's name:** the node's to say (`whoami`'s `primaryName` when a node sends one), else "Invincible".

A terminal acts on what it is sent. So every name, title, command and line a model or a device wrote is printed as plain
text (`packages/core/src/plain.ts`). In `inv asks` and `inv peek`, a character that can't be seen is shown as
`⟨U+202E⟩`, and the count of them is said.

## Output

There are three layers:
1. **Text, for people.**
   - In a terminal: the state words in their colours (amber needs you, red failed, blue at work, green proven, grey
     queued or stopped), and the board redrawn in place.
   - Piped, or with `NO_COLOR`: plain lines, no escape codes, printed once.
   - Nothing moves at rest, there is no bell, and nothing blinks.
2. **`--json`:** one JSON object on stdout, and nothing else there. A list is an object holding an array
   (`{"tasks": […]}`).
3. **`--stream`:** NDJSON events on stdout, one object a line (below).

Errors go to stderr as `inv: <what went wrong>`. With `--json` or `--stream`, stdout also gets one object:
`{"error": "<what went wrong>", "exit": <code>}`.

**The objects `--json` prints:**
- **A row** (in `inv tasks` and the board): `{"id", "title", "section", "state", "word", "agent", "project", "detail",
  "age", "at"}`.
  - `section` is `needs`, `active`, `working` or `done`.
  - `state` is the row's state as the apps colour it (`needs`, `working`, `queued`, `failed`, `verified`, `paused`,
    `resting`).
  - `age` is how long since it last moved (`"12m"`), or null while it is at work.
- **`inv`:** `{"primary": {"name", "line"}, "needs": [rows], "active": [rows], "working": [rows], "done": [rows],
  "nodes": [{"name", "online", "self"}], "cost": {"todayUsd", "complete", "atMost"}}`.
- **`inv tasks`:** `{"tasks": [rows]}`.
- **`inv asks`:** `{"asks": [{"id", "kind", "op", "inputs", "class", "by", "task", "why", "expires", "hidden"}]}`, with `"before"`
  where a call like it may have gone through: what Invincible says over it (an agent's `why` begins with it too).
  - `kind` is `approval` (an operation waiting for your answer) or `proposal` (a task an agent proposed).
  - `hidden` counts the characters in it that can't be seen.
- **`inv give`:** `{"task", "agent", "room", "why"}`, or with `--wait` the proof.
- **`inv watch`, `inv proof`:** the proof.
- **`inv show`:** `{"task", "title", "word", "state", "timeline", "proof", "changes", "shipped"}` (below, "The views").
  `shipped` is the task's mark, `{"url", "pr"}`, with `"pull": false` where its ship named no pull request (its `url`
  then its branch's), or null.
- **`inv peek`:** `{"task", "state", "word", "lines": [{"n", "at", "text"}], "asks": [asks]}`.
- **`inv stop`, `inv again`, `inv allow`, `inv deny`:** `{"task"}`, or `{"id", "state"}` for an approval.
- **`inv steer`:** `{"task", "waiting"}`, `waiting` being how many of its steers its run hasn't taken yet, this one
  included; with `--chat`, `{"chat", "turn", "waiting"}`.
- **`inv seats`:** `{"seats": [seat], "use": {…}}`, each seat as the node says it (core's SeatView, `serves` among it),
  and its seats' use lately by id (core's SeatUse; `use` absent from a node from before the meter); `"unknown": [seat]`
  where there are seats of a kind this version doesn't know (core's UnknownSeat: its id, the kind's word, its name, its
  node, when it was added). **`inv
  seat add`, `inv seat sign-in`:** `{"card"}` (the sign-in's card), then `{"seat", "state"}` once it has ended. **`inv
  seat serve`, `inv seat share`:** `{"seat"}`. **`inv seat remove`:** `{"removed"}`.
- **`inv cost`:** `{"since", "today": {"usd", "complete", "atMost"}, "calls": {"usd", "complete", "atMost"}, "tasks":
  [{"id", "title", "agent", "project", "usd", "complete", "atMost", "budgetUsd", "spent"}], "total": {"usd", "complete",
  "atMost"}}`. `atMost`: some call was counted at its most (a handed task's, its provider silent in time), so `usd` is
  an upper bound for it; `complete` false, a lower bound; both, neither. `spent`: the task's lines as its record kept
  them (`[{"role", "model", "calls", "unknown", "input", "output", "cached", "reasoning", "atMost"?}]`, `atMost` how
  many of `calls` were counted at their most, absent where none), or null where it has no record yet.
- **`inv "…"`:** `{"chat", "turn", "model", "text", "stopped"}`.
- **`inv pair`:** `{"node", "fleet", "device", "name", "paired"}`.

## Exit codes

A promise: a code keeps its meaning, and a new one is added only with a new meaning.

| Code | Meaning |
|---|---|
| 0 | **Proven:** every gate passed, at least one of them failed before the work (so it shows the work was done), and a reviewer that didn't write it passed it. Work that acted on a desktop is proven only by a gate: with none, it is not proven, whatever the reviewer says. For a command that gives no verdict, it succeeded. |
| 1 | **An error:** the command couldn't be done (the node refused it, or no such task). Or a task ended in a way none of the codes below names: its agent gave up before any gate or review, or its run broke. |
| 2 | **Bad usage:** an unknown command or flag, or a missing or malformed argument. |
| 10 | **A gate failed:** the task ended with a gate that didn't pass. |
| 11 | **Sent back:** every gate passed, and the reviewer sent it back until its revisions ran out. |
| 12 | **Reviewed, not proven:** the reviewer passed it, but no gate shows the work (it had no gate, or only gates that already passed before the work), or the only review was by the model that did the work. |
| 13 | **Stopped:** by you, by its budget, or by a rule of yours. For `inv "…"`, you stopped the answer with Ctrl-C. |
| 20 | **Needs you:** with `--no-ask`, it came to need you, and `inv` stopped it. For `inv proof`, it waits on you now. |
| 21 | **Still running:** `--timeout` ran out, or you left with Ctrl-C, and the task goes on. For `inv proof`, it has no verdict yet. |
| 30 | **Refused:** the pairing was refused, or this device's key is no longer enrolled (revoked), or it lacks the scope the command needs. |
| 31 | **The node is unreachable:** nothing answered at its address, or what answered wasn't the node (a proxy whose node is down). |

`inv watch`, `inv proof`, `inv give --wait` and `inv again --wait` exit with the task's verdict. Every other command
exits 0 when it did what it says, or with 1, 2, 30 or 31. So `inv steer` exits 0 once the node has your words, and 1
when it refuses them: a task that isn't running (its words say what to do instead), one that has taken all the steers
it takes, or a chat with nothing running in it. `inv desktop` exits 1 when there is no such agent, or its VM has no desktop (the node's words say so).
`inv show` exits 0 once it has shown the task, whatever its verdict (that is `inv proof`'s), and 1 when there is no
such task; a pull request it couldn't open is said on its screen and changes nothing.
`inv seat add` and `inv seat sign-in` exit 0 once the seat is signed
in, and 1 when its sign-in ended otherwise (in its words: cancelled, lapsed, failed, another account). Ctrl-C pressed twice leaves at once, whatever is under way,
with 1.

## The proof

`inv proof <task> --json`, and the end of `inv give --wait --json`, print the proof:

```json
{
  "v": 1,
  "task": "task-8f2c0a91d3e4",
  "title": "Fix the flaky link sync test",
  "state": "verified",
  "exit": 0,
  "word": "Proven",
  "agent": "coder",
  "node": "ultra",
  "project": "invincible",
  "gates": [
    { "cmd": "bun test packages/link", "exit": 0, "ms": 41200, "before": 1, "failedBefore": true, "said": "38 pass" },
    { "cmd": "bun run typecheck", "exit": 0, "ms": 18900, "before": 0, "failedBefore": false, "said": "" }
  ],
  "review": { "verdict": "pass", "sameModel": false, "notes": 2, "steers": 1 },
  "changes": { "files": 2, "artifact": "art_3hVZ0iW2kq6mJx0sY1aB4c" },
  "costUsd": 0.31,
  "costComplete": true,
  "costAtMost": false,
  "budgetUsd": 2,
  "ms": 372000,
  "said": "Fixed the race in retry(); all tests pass.",
  "steers": [{ "by": "owner", "text": "Use the new retry helper.", "step": 9 }]
}
```

- **`state`** is one of `verified` (0), `failed` (10), `rejected` (11), `unproven` (12), `stopped` (13), `needs-you`
  (20), `working` or `queued` (21), and `error` (1). `exit` is its code, and always the code `inv` exits with: when it
  leaves before the task ends, `exit` is 21 (or 20 for `--no-ask`), whatever the state.
- **`word`** is the apps' word for the task, as its row says it.
- **Its text** heads the proof with its verdict and why, in the apps' word for it (27 November 2026: one verdict, one
  word). Its `state` and its code are unchanged:
  - exit 0 says **Proven · by its gates and a reviewer that didn't do the work**; it said "Verified · …";
  - exit 11 says **Sent back · …**; it said "Not verified · …";
  - exit 12 says **Reviewed, not proven · …**; it said "Finished without proof · …".
- **`gates`** are as the latest round left them, from the runner's own lines on the task's trail, never the agent's
  account.
  - `exit` is null when a gate didn't run in that round.
  - `ms` is the time from the line before its result to its result.
  - `before` is how it exited before any work; `failedBefore` is whether that exit was non-zero.
- **`review`** is null when there was no review. `verdict` is `pass` or `revise`. `sameModel` says that no other model
  could review it, so the model that did the work reviewed it. `notes` is how many lines of notes it wrote. `steers` is
  how many steers it judged the work against: every one its run had taken by then, in order.
- **`steers`** is what you (`owner`) and your agent (`primary`) said to it as it ran, in order: `text` is the words,
  and `step` the commands its run had run when it took them, or null when it never did (it ended first). Empty when
  nothing was said. A steer changes what is wanted, never what proves it: the verdict follows the gates and the review
  as ever.
- **`node`, `project`, `changes`, `costUsd`, `budgetUsd` and `ms`** are null when not known.
  - `costUsd` is at your prices. It is a lower bound when `costComplete` is false, an upper bound when `costAtMost` is
    true (a call of a handed task's counted at its most, its provider silent in time), and neither when both.
  - It is known once the task has ended: the runner records its spend then.
- **`said`** is the first line of the agent's own report: its words, not proof.

Fields may be added; a field never changes its meaning or its type.

## The views (`inv show`)

`inv show <task>` shows one task five ways, from the node's own routes: `team`, `teamTrail`, `actions` and `whoami`, and
`teamChanges` once its changes are shown. They are drawn as the rest of `inv` is: every view starts with the board's kind
of line (the task's title and its word in its colour; its agent, node, project and id), then the view's title (RUN,
PROOF, DIFF, APPROVE, RECEIPT), and in a terminal its keys at the foot, as `inv`'s hints are.

| Key | View | What it shows |
|---|---|---|
| `r` | **Run** (where it opens) | How long it took and its repository; a bar each for your agent, its agent, its gates and its reviewer across the task's time, and how long each worked; then its steps as `inv watch` draws them (✓, ✗, ! or ·), from its being given to its verdict, each at its time. |
| `p` | **Proof** | How many of its checks (its gates and its review) passed, then its proof exactly as `inv proof` shows it. |
| `d` | **Diff** | Its changes as its agent's VM holds them (`teamChanges`, read once, when the view first opens): how many files, additions and deletions, then each file's unified diff, and the files not yet added. Where they can't be read (its VM stopped), it says why. |
| `a` | **Approve** | Its pull request before it is opened, framed as `inv asks` frames what waits for you: the repository, the branch, into its default branch, and its proof. Where one can't be opened, why: the task must be done, verified, with changes, not a fix, and not shipped already. |
| after `y` | **Receipt** | The pull request opened, framed: its address, its branch, its proof and its cost. Work sent with no pull request named is framed as "Sent: its branch", by its branch's address. As its node marked it, where it did: when it went (UTC), who sent it (you, from which of your devices, this one "this terminal"; or your agent, on its own word), and what its connector said. |

- **`y`, on Approve:** opens its pull request, as Ship it does in the apps (`shipTeamTask`, your word). It is opened for
  review: nothing is merged. Once it went, the receipt shows it as its node marked it, read again after `y`; from a node
  that keeps no mark, as its answer said (where that named no pull request, its receipt beneath). Where the node asks you
  first, it says where (Needs you); either way `y` isn't offered again. Where it refuses, its words are said beneath, and
  the view stays. On any other view, or where one can't be opened, `y` does nothing.
- **A task's work ships once:** a second ship of it, by `y`, an app's Ship it, your agent or an agent of yours, is
  refused (409) once one went, and while one waits for your word or is being sent. Where `y`'s is refused because another
  went first (another device's, or your agent's), its receipt shows what went, as its node marked it, and says `y` sent
  nothing. The node's own `invincible ship <artifact>` is your explicit command on its own branch: it doesn't count as the
  task's ship.
- **Leaving:** `q`, Esc or Ctrl-C, with 0, and the terminal as it was (the views use its alternate screen). A view
  taller than the terminal scrolls, its head and its keys staying put: ↑ and ↓ (or `k` and `j`) a line, space and `b`
  a page.
- **Colour:** `inv`'s own (above, "Output"): its agent's work blue, what passed or was added green, what failed or was
  removed red, what needs a look amber, your agent's whole run and the quiet steps grey; titles strong, times and hints
  faint. None with `NO_COLOR` or `TERM=dumb`, or piped. Nothing moves.
- **`--view <run|proof|diff|approve|receipt>`:** the view it opens on. Piped, or with `--json`, it prints that view
  once, reads no key, and never opens a pull request.
- **`--ascii`:** each of `inv`'s own marks in ASCII, in the one column it took, so every frame and bar holds (`+` and
  `x` for ✓ and ✗, `#` for the bars, `-`, `|` and `+` for the rules and frames, `~` where a line is cut); a task's own
  words keep their letters.
- **`--width <columns>`:** lays it out in that many columns, 32 at least, as a terminal of that width (a terminal's
  own width otherwise). Under 68 it is compact: a shorter bar, a narrower first column, and its keys on two lines.
  `--ascii --width 42` is the compact form, for a narrow or a plain terminal.
- **`--json`:** one object, `{"task", "title", "word", "state", "timeline", "proof", "changes", "shipped"}`:
  - `timeline`: `{"start", "end", "rows": [{"name", "role", "spans": [[from, to]], "ms"}], "events": [{"at", "text",
    "tone"}]}`, its times in ms since the epoch. `role` is `primary`, `agent`, `gates` or `reviewer`; `tone` is
    `neutral`, `ok`, `failed` or `warn`.
  - `proof`: the proof (above).
  - `changes`: null where it has no repository and no changes; `{"error"}` where they can't be read now; otherwise
    `{"files": [{"path", "status", "added", "removed"}], "untracked", "additions", "deletions", "cut"}`.
  - `shipped`: `{"url", "pr"}` once a ship of its work went with a pull request (its address and number), or `{"url",
    "pr", "pull": false}` where it was sent with none named (its branch's address); otherwise null. After them, each only
    where its node kept it (a ship from 29 November 2026 on): `"at"` (when it went, ms since the epoch), `"by"` (`you`, or
    `primary`: your agent, on its own word), `"device"` (the id of the device of yours that sent it or said yes to it) and
    `"receipt"` (what its connector said, as plain text).

## Events (`--stream`)

One JSON object a line, each with `v` (1), `type`, `task` and `at` (ms). A reader ignores fields and types it doesn't
know. Fields and types may be added; none changes its meaning.

| `type` | Carries |
|---|---|
| `task.started` | `title`, `agent`, `room`, `node`, `project`, `budgetUsd`, `gates` (commands), `why` (why that agent took it, when `inv` gave it). The first event. |
| `task.state` | `state` (queued, running, needs-you, …), `word` (the apps' word) |
| `step.started` | `n` (its line on the trail), `kind` (plan, read, edit, run, submitted, note), `text` |
| `step.completed` | `n`, `kind`, `text`, `exit` (a command's exit, or null) |
| `gate.result` | `phase` (`before` or `after`), `index` and `of` (from 1), `cmd`, `exit`, `ms` (null for `before`) |
| `review.verdict` | `verdict` (`pass` or `revise`), `sameModel`, `notes`, `steers` (how many it judged the work against) |
| `task.steered` | `n` (its line on the trail), `by` (`owner` or `primary`), `text`: your words, or your agent's, where its run took them |
| `approval.requested` | `id`, `op` (`connector.tool`), `inputs` (its arguments), `class`, `by` |
| `approval.decided` | `id`, `state` (approved, denied, expired, done, failed, lapsed) |
| `cost.update` | `usd`, `budgetUsd`, `complete` |
| `task.verified`, `task.unproven`, `task.failed`, `task.stopped` | `exit`, and `proof` (the object above). The last event when the task ends. |
| `left` | `reason` (`timeout`, `needs-you`, or `interrupted` for Ctrl-C), `exit`. The last event when `inv` leaves first. |

## What comes later

The first slice talks HTTPS with signed requests, as the browser does. Later:
- **Q-AMP as the transport,** with the CLI's key in the Secure Enclave on a Mac, signing by callback so it never leaves
  its chip.
- **Grants and peers:** `inv grants`, `inv grant`, `inv revoke` and `inv peers`, and `--for-task` as a grant bound to
  the task.
- **The diff pager:** `inv review` (←/→ files, ↑/↓ hunks, `i` a note back to the agent), and `inv ship` for a
  script. Today `inv show`'s Diff view shows the changes whole, and its Approve view opens the pull request.
- **A draft pull request:** the node opens one for review today; a draft would be a new input to `TeamShipInput` in
  core first, then the apps', and `inv show`'s.
- **Keys in the board:** ↵ open, space peek, `a` allow, `d` deny, `g` give, and `inv watch`'s approvals inline.
- **The rest of §5 of the study:** `inv logs`, `inv agents`, `inv projects`, `inv nodes`, `inv doctor`, and `--schema`
  for answers in a shape you give.
