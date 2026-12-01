# A2A: outside agents, and your agents for them

[A2A](https://a2a-protocol.org/latest/specification/) (Agent2Agent, version 1.0, now under the Agentic AI Foundation) is
how agents of different owners give each other work. Invincible speaks it in its own terms: a task, what proves it, its
receipt, and what it asks of you. The boundary in full, and what was tested, is in [SECURITY.md](SECURITY.md), under
Outside agents.

## Outside agents: someone else's agents as delegates

An outside agent is an agent of someone else's, at their own address. It sits beside your agents, always marked as
outside, its host in full, with a face of its own (a globe, never an agent's glass).

**Adding one** (yours alone: `invincible agents add <https://…>`, or Add an outside agent on the Agents page; the
`addOutsideAgent` route, `brain:write`):
- Its card is read from `/.well-known/agent-card.json` at the address you gave (or the card's own address, if you gave
  that), over https; plain http only on this machine. No redirect is followed; a card is 64 KB at most.
- Its address must resolve to the internet. One on your LAN or tailnet is added only when you say it is on a network of
  yours (`--private-network`), and a link-local address (a cloud's metadata service) never is.
- The card must be A2A 1.0's, and its service (the first interface Invincible speaks: JSON-RPC or HTTP+JSON at 1.0;
  never gRPC) must be at the card's own origin. A card that names its service anywhere else is refused.
- **Its signature** (§8.4: JWS over the card, canonical): checked with the key its `jku` names, only where that is the
  card's own origin (ES256, EdDSA or RS256). Checked, it is shown **Signed** and its key is pinned by its thumbprint: a
  later card signed by another key, or no longer signed, is refused until you remove it and add it again. A signature
  that doesn't match refuses the card. A card with none is shown **Unsigned**; one whose key couldn't be read there,
  **Signed, not checked**, with why.
- Its handle is its card's name made a slug (`trip-planner`).

**Giving it a task**: you (`invincible a2a give <agent> "…"`, or Give it a task on its page), or your agent in your
conversation with it (`outside_give`, its own tool, never another agent's or a loop's; the `giveOutside` route,
`mind:write`).
- **It is outward, so it asks you**, in Needs you, with exactly the words that would go, unless you allowed that agent
  to be sent tasks without asking (its switch, or `--without-asking`; `fleet:admin`, and never part of adding it).
  Words a connected app asked for, given by your agent, always ask, allowed or not and though you approved the app's task:
  as the app's ask, marked and named first, your yes saying its grant back (`app`), with no Always. Once the app's access
  has ended, what waits is withdrawn, and the goal it asked for is refused your agent (a title alone is anyone's words:
  [SECURITY.md](SECURITY.md), Connected apps). Yours are yours.
  Unanswered for a day, it is never sent. **Allowed means without asking, whoever drives**: your agent's turns that
  start on their own (it writes first, a look it set) carry `outside_give` too, so an allowed agent is sent what those
  turns write to it as well, within the same bounds below, each with its receipt and its ledger line.
- Exactly the task's words are sent, as one text part, and nothing else of yours. It may name one of the skills its card
  offers, by the card's id for it, which goes with them (and only one the card still offers as it goes): shown with the
  words wherever they are shown, in the receipt's digest and the ledger. Words, or a skill, that look like a key are refused,
  and words that hold characters that can't be seen (but an emoji's own): what is shown is what is sent, its line breaks
  newlines and its spaces plain ones. The same of your answers. (A joiner between letters is one of those characters.)
- It is sent over the binding its card offers: SendStreamingMessage where it streams, else SendMessage
  (`returnImmediately`). It is followed by GetTask, two seconds apart and slowing to a minute, and where it streams by
  SubscribeToTask while it works (never by that alone: to a task that ended, A2A refuses one); a week at most.
- **Its question** (`input-required`) waits for your answer in Needs you, quoted as its words; your answer goes to it as
  the task's next message (`answerOutside`, `fleet:admin`), at once, whatever look at it is under way. **Its sign-in** (`auth-required`) is yours to do at the
  address it gave, which the app shows in full and never opens for you; I've signed in looks at it again.
- **What comes back** is the task's result: each artifact's words (text, and data as JSON, without indentation), its
  files named (64 for all of a task's, never fetched), cut at 20,000 characters (100,000 for all of a task's), rendered
  once as it comes or changes. No answer in a coding (gzip, brotli) is asked for or read. An answer that nests deeper than 32 levels is refused before it is read, and its task is let go of. The list
  says each task in short (its files only in full), and each is read in full alone; the latest 500 that ended are kept. A chat's card of what it gave shows the task among your agents' (done is its own
  word, or its proof as it says, from an Invincible node).
- **Its receipt**: SHA-256 digests of what went (taken as it goes, before the call) and what came back (as it ended),
  each taken once and kept, its card's digest when it was sent, and its cost and
  its proof where it says them (an Invincible node does, in its task's metadata, under
  `https://invincible.sh/a2a/receipt/v1`). Every send, answer, cancel and end is a line in the ledger.
- Bounded: four tasks in hand with one agent, fifty sent its address a day, two hundred to all of them. A send counts from the
  moment it goes, whether or not its answer came back, and whatever becomes of the task. Nothing is sent twice: one cut
  off by the node stopping says so, and is yours to give again.
- **Its card read again** (`invincible a2a refresh`): the change is a ledger line; one of what it is or does (its name,
  what it says it is, who runs it, its service, its skills, how it is called, what it can do, its signature) turns off
  sending it tasks without asking, and waits in Needs you (Allow again, or Keep asking). Its version, links, examples,
  tags and modes alone don't. A card no longer signed by the key pinned is refused.
- **Forgetting a task** that ended (`invincible a2a forget <task>`, or Forget it on its page; `fleet:admin`) takes it off
  the node's list; its ledger lines stay.

**Its key**: `invincible a2a key <agent>`, typed into a hidden prompt: sealed in the vault as `a2a.<agent>`, pinned to
its origin and entered for it alone, as a connector's key is. It is put into a call at the moment it goes (in
Authorization as a bearer, or the header its card's API-key scheme names), only while it is still pinned there.

**Where it is kept**: `a2a.db` in the node's home, node-local and never replicated: the agents, their cards as read,
their tasks, what was sent and what came back.

| Route | Who | Scope |
|---|---|---|
| `GET /api/a2a/agents` | you, your agent | `mind:read` |
| `POST /api/a2a/agents` (add) | you | `brain:write` |
| `POST /api/a2a/agents/refresh` | you | `brain:write` |
| `POST /api/a2a/agents/set` (allow, its key) | you | `fleet:admin` |
| `POST /api/a2a/agents/remove` | you | `brain:write` |
| `GET /api/a2a/tasks`, `POST /api/a2a/task` | you, your agent | `mind:read` |
| `POST /api/a2a/give` | you, your agent in your conversation | `mind:write` |
| `POST /api/a2a/decide`, `/answer`, `/signed-in`, `/cancel`, `/forget` | you | `fleet:admin` |

## Your agents over A2A: the node as an A2A server

The node can offer agents of yours over A2A, to the apps you connect, at its public origin (Easy Connect's). It is
off until you turn it on, offers no agent until you choose one, and serves nothing unless connected apps are on too.

- **On, and whom it offers** (yours alone: `invincible a2a serve on|off`, `invincible a2a expose <agent> on|off [--online]
  "<what its skill says>"`, or Your agents over A2A on the Agents page; `fleet:admin`). An agent you gave keys to, or one
  in sensitive mode, is never offered, nor one that came to be: what it said goes to no app then, and what one asked of it
  isn't started. Its skill's words on the card are yours (the card is
  public), never its job's.
- **Its card**, at `/.well-known/agent-card.json`: signed by the node's own key (EdDSA, `jku` at `/a2a/jwks.json`), once
  for what it says (with an ETag), its interfaces JSON-RPC at `/a2a/rpc` and HTTP+JSON under `/a2a`, at version 1.0,
  streaming and push notifications, and Invincible's receipt extension. Its security scheme is OAuth 2.1 with PKCE at
  the node's own authorization server. Off, with none offered, or without connected apps, every address of it answers
  404. It answers on the listener the public origin reaches and nowhere else: never on loopback, which takes the admin
  token, nor over the tailnet or Q-AMP.
- **Who may call it**: a connected app (connected apps' own document): the node's authorization server gives its token
  for this resource alone (`/a2a`, RFC 8707; a token for MCP is refused here, and the other way), after you allowed it,
  with the agents it may ask and its dollars a day. Each call is authorized before anything of it is read: a missing,
  expired, revoked or another resource's token is a 401 that names where to learn how to get one (RFC 9728); a grant
  without `chat`, or a page of another site's, a 403. It is `app.<grant>` in the ledger, and held to every limit an app
  is: its calls a minute and a day, its asks, its day's money. None of it is counted here. The authorization server knows
  of A2A only while it is served: otherwise it is in no metadata, and no app is authorized or allowed for it.
- **What a message becomes**: a task asked of the agent it names (its skill's id in the message's metadata, `skill`; with
  none, the first you offer that its grant names), exactly as an app's tool asks over MCP: **a proposal that waits for
  you**, which only you approve, its budget ($1 unless it names one, $3 at most) charged against its grant's day. Past a
  limit ($0 a day unless you gave more), or where it can't be made, the task is rejected in the node's fixed words (why is
  in this node's log) and nothing is asked. An agent it may not
  reach, offered or not, is a 403 in the same words whether that agent exists or not. The same message sent again
  (`messageId`) is the task it was, and one this node stopped in the middle of asking is never asked again: it says that it
  may have been. The task's goal is the app's words alone, with nothing in them you can't see, so you approve what your
  agent is given, fenced as every app's, and the primary is held off them while you haven't; the task is called "Asked by
  Connected app “…”", never by their first line. Your yes names the app, as to any ask of an app's, and says, as the consent
  page did, that **what the agent says at the end goes back to the app**; so is the agent told. A
  message to a task already asked is refused: its agent works from what it was asked, and you alone steer it. Taking it up
  again, or steering it, names the app each time and says where its answer goes; the primary may do neither. One the app
  canceled is taken up by nobody; each run after the first is charged to the app's day.
- **What its run sees of yours**: what the app asked, its agent's name and instructions, the models it runs on, its VM, and its
  agent's repository as it is now, and nothing else: no memory, notes, skills, archive or other work's files, no word of your
  rules, and nothing of what it costs (SECURITY.md lists it all).
- **What it reaches**: its models, through the node's gateway, and no other network, whatever its agent's own VM is on. You may
  allow its agent's network for each agent you offer (`invincible a2a expose <agent> --online`, said each time; the Agents
  page): then it can reach the internet, and from this node's sandboxes your network, and the consent page says so.
- **Where it differs from the protocol**: SendMessage answers at once, whatever `returnImmediately` says, for what it
  asks waits for a person: its caller reads the task, streams it or is pushed to.
- **What it sees**: its own tasks alone (another grant's is one that doesn't exist, to it: `TaskNotFound`, as for an
  id that never was), as the protocol's states: proposed, queued or cut off is submitted, at work is working, done and
  proven is completed, anything else that ended is failed or canceled, each in the node's own fixed words. Once one
  ended: whether it was proven (how many of its gates passed, and its reviewer's verdict), and of one that was, what its
  agent said as it ended it, as artifacts (where that looks like it holds a key a fixed sentence goes in its place, and it is
  yours alone to read), and the receipt extension's proof. Never what it cost, its progress, its errors, its gates'
  commands, its files, its patch, its trail or its VM. It may cancel its own task.
- **Streams and pushes**: SendStreamingMessage and SubscribeToTask stream the task as it moves (a comment every five
  quiet seconds, ten minutes and four at once for an app at most, 32 in all), and end with its grant or as the node
  stops serving. A push notification, asked for with the message or apart, goes only to an https address that resolves
  to the internet, judged again at every send and made to the very address judged, with the caller's own credentials
  and `X-A2A-Notification-Token`, only while its grant stands (an ended grant's are let go of, served or not): three to a task, sixty to an app, eight told at once and two of any one app's, let
  go of after three failures in a row.
- **What it needs from connected apps**: the node attaches them (`a2aServer.attach`, server.ts): the authorization server
  (`verify`, `grant`, `alive`, `resourceMetadataUrl`, with `A2A_RESOURCE` among its resources while it is served) and their
  rules (`on`, `count`, `ask`, `record`). An ask is `appAsk`, as `team_ask`'s: bounded in a day and in what waits, charged to
  its grant's day, a proposal, run in a VM of its own on a Linux node with Docker, withdrawn with the app's access. Each call
  that asks, changes or is refused is a ledger line of connected apps' own. An A2A caller is listed among the connected apps.

| Route | Who | Scope |
|---|---|---|
| `GET /api/a2a/serving` | you | `mind:read` |
| `POST /api/a2a/serving` (on or off) | you | `fleet:admin` |
| `POST /api/a2a/expose` | you | `fleet:admin` |
| `GET /.well-known/agent-card.json`, `GET /a2a/jwks.json` | anyone, while served | none (public) |
| `POST /a2a/rpc`, `/a2a/message:send`, `/a2a/message:stream`, `/a2a/tasks…` | a connected app's token for `/a2a`, at the public origin | its grant's `chat` |

## Not yet

- The iPhone, iPad, Mac and Android apps don't show outside agents, or what you offer, yet; their parity vectors don't
  hold these rows.
- Served tasks don't ask their caller anything (`input-required`): your agents' tasks have no question for whoever gave
  them; what waits is your approval (a proposal), said as submitted.
- No extended card; a served task takes no second message.
- Push notifications to this node (a webhook it would serve) aren't asked for: it follows a task by its stream or by
  looking.
- An outside agent's files are named, never fetched; an extended card isn't asked for.
- When a task an outside agent was given ends, your agent doesn't write first in the chat it was given from (as it does
  for your agents' tasks); the chat's card shows it.
