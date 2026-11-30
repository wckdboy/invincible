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
- Exactly the task's words are sent, as one text part, and nothing else of yours. Words that look like a key are refused,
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

## Not yet

- The iPhone, iPad, Mac and Android apps don't show outside agents yet; their parity vectors don't hold these rows.
- Push notifications to this node (a webhook it would serve) aren't asked for: it follows a task by its stream or by
  looking.
- An outside agent's files are named, never fetched; an extended card isn't asked for.
- When a task an outside agent was given ends, your agent doesn't write first in the chat it was given from (as it does
  for your agents' tasks); the chat's card shows it.
