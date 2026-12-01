# Connected apps: your node as a connector

You add your node to Claude, ChatGPT, Grok, Cursor or VS Code as a remote MCP server, and ask from there: read the
ledger and your memory, see what needs you, ask your agents for work. Invincible's own permissions and asks stay as they
are: an app is one more agent of yours, with less than an agent has, and what is yours to decide still waits for you.

How to connect one is first; the design is after it. The boundary in full, and what was tested, is in
[SECURITY.md](SECURITY.md), under Connected apps.

## Connect one

On the node (its proxied port is its port and one more: 7401 for 7400):

```sh
invincible expose                                      # 1. https on your tailnet: enough for Claude Code, Cursor and VS Code on your machines
tailscale funnel --bg --https=443 http://127.0.0.1:7401  #    or on the internet, for claude.ai, ChatGPT and Grok (read "What that opens" first)
invincible connect origin https://node.example.test  # 2. that address (your own in its place): every app is told it
invincible apps on                                     # 3. off until now; prints the address to add: …/mcp
invincible invite --client                             # 4. open this link in your browser, at that address, unless it is a device of yours there
claude mcp add --transport http invincible https://node.example.test/mcp   # 5. Claude Code; the others, in the table
claude mcp login invincible                            # 6. your browser opens the node's page: choose what it may do, then Allow
invincible apps                                        # 7. what is connected, what it holds, waits for, and spends
invincible apps revoke <id>                            # 8. ends one now; claude mcp logout invincible does too
invincible apps off                                    # 9. closes the apps' door, keeping what you allowed for when you open it again
tailscale funnel reset && invincible expose            # 10. takes the node off the internet, and puts it back on your tailnet
```

| App | Where it is added | What it needs |
|---|---|---|
| Claude Code | `claude mcp add`, `claude mcp login` (above) | to reach the address from that machine, and a browser there (`--no-browser` over SSH: paste the return address back) |
| claude.ai, Claude Desktop and mobile | Customize → Connectors → Add → Add custom connector; on Team and Enterprise an owner does, in Organization settings → Connectors | the address on the internet, at port 443; the Free plan has one custom connector |
| ChatGPT | Settings → Apps & Connectors → Advanced settings → Developer mode, then add the server | the address on the internet; which plans have it, and the menu's names, change: follow OpenAI's page |
| Grok | grok.com/connectors → New Connector → Custom; on a business plan an admin first | the address on the internet |

None of them is given a client id, a secret or a key: leave those fields empty. Claude's and Grok's menus are as
their own pages said on 1 December 2026, ChatGPT's as other people's guides did. The node itself must reach the internet: it reads each app's public document of who it is.

**What that opens.** On the tailnet, nothing new: your devices reach the node there already. On the internet, anyone can
reach what your phone reaches, and is let in no further than this (each asked of a dev node with no credential):

| Anyone on the internet gets | |
|---|---|
| the web app's page and files | there is nothing of yours in them |
| `/api/*`, `/link/sync` | 401: only a request signed by a device or node of your fleet |
| pairing, and Easy Connect's sign-in where you set it up | only with an invite of yours and your approval, or as an account you named |
| a loop's webhook, a Google sign-in's return | 401 without the loop's secret, 400 without a sign-in you started |
| with apps on: OAuth's metadata, `/oauth/authorize`, `/token`, `/register`, `/revoke`, and `/mcp` | rate limited; nothing is granted until you allow it on the node's page, and `/mcp` is 401 without a grant's token |
| with apps off: those | 404 |

Never there: your admin token and your agents' own (401 there, whoever holds one), the model gateway and the sandboxes' (404),
the node's loopback and tailnet ports, its sandboxes, its vault. `invincible apps off` closes the apps' door alone: the rest is
open as long as the address is, which step 10 closes. Where a proxy of yours is in front on the same machine, `INVINCIBLE_TRUSTED_PROXIES=127.0.0.1`
in the node's environment counts each caller's limits by its own address; else all of them share one.

**Less of it.** A tunnel that can tell paths apart (Cloudflare's, with Access) needs to let in without your login only what an
app's own servers ask for: `/mcp`, `/oauth/token`, `/oauth/register`, `/oauth/revoke` and `/.well-known/oauth-*`. Everything else
is your browser's, `/oauth/authorize` and the page you allow it on among it, and can stay behind your login. A hostname of its
own is another address: pair your browser there.

## Who can connect

- **Any MCP client can ask; only you allow it.** A client starts OAuth 2.1's authorization code flow at the node's
  public origin. Nothing is granted until you allow it, on the node's own page, from a device of yours.
- **Off until you turn it on.** `invincible apps on`, or Settings → Permissions → Connected apps (`fleet:admin`). Off, every route
  below answers 404. On, it needs the node's public origin (https; plain http only on loopback, for testing), the one
  Easy Connect uses: every address the node names (issuer, endpoints, the MCP endpoint) is that origin, never a
  request's Host.
- **A client is known by its Client ID Metadata Document** (preferred): its `client_id` is an https URL, the node
  fetches it (https only, no redirects, a size and time limit, never a private or loopback address), and takes it only
  if its `client_id` is that URL exactly and its `redirect_uris` hold the one asked. **Dynamic registration** (RFC 7591)
  is the fallback, rate limited, for clients that don't publish one. Every client is public: PKCE is its proof.

## What a grant is

One app's permission, on this node alone (node-local, like an arm; nothing of it replicates but its ledger lines and
notices). You choose each part on the consent page:

- **Scopes**, from five: `mind:read` and `chat` at once; `mind:write`, `connect` and `sandbox` wait for your approval
  (below). Never `vault:read`, `vault:write`, `fleet:admin`, `brain:write` or `gateway:mint`, whatever is asked. The
  page says each in plain words: `mind:read` reads your agent's memory and its ledger, anything private already noted
  there included (a mail's first lines can reach the ledger), and what it reads goes to the app's company; `chat` asks
  the agents you name for tasks, which wait for you.
- **What it reads**: your memory and the ledger, or the ledger alone (the ledger, what needs you, and nothing of your
  memory, the archive, skills or kept work). An app's only door is its tools, so this is a cut of the tools it is
  offered.
- **Which agents** it may ask for work: none unless you name them.
- **A spend limit**, in dollars a day: what it asks for that spends counts, each task's budget as it is asked. (What an
    agent passes on waits for your approval, and what you give again is on your word: neither is in its day.)
  $0 unless you say, and then nothing that spends works; the page and the refusal say how to raise it (Settings →
  Connected apps, `invincible apps limit`). Only a device that holds `fleet:admin` sets one above $0. What spends:
  the tasks it asks for, and, where a paid model indexes your archive, what it writes there (refused at $0). Its archive
  searches go by words alone, its sandboxes have no network and no models, `decide` is held back, and it runs no chat
  turns.
- **An expiry**: 1, 7, 30 or 90 days (30 unless you say). Its tokens never outlive it. It ends with the device that
  allowed it, too: revoke that device, and its apps are refused at their next call.

**Where its tasks run.** In a VM of the task's own, as another node's task does, so only for an agent whose VM is on this
node, and on a Linux node with Docker (a Mac makes none): an ask that couldn't run is refused as it is asked. It works on
the native loop and your roster's models, whatever coding tool its agent uses for you.

Its tools are the primary's own (`tools.ts`, as stdio's), cut to its scopes, run in the node as the agent
`app.<grant>` through the same routes, scope checks and input validation as every agent's. Two tools are its own:
asking one of the agents it was given for a task, and reading the tasks it asked for. Held back: `decide`, which spends
model money outside any budget, and what puts an ask beside your agent's own (`request_secret`, `loop_draft`,
`connector_request`, `skill_write`).

## How you consent

1. The client sends your browser to `/oauth/authorize` on the node's public origin. The node checks the client, its
   redirect URI (exact, but for a native app's loopback port), PKCE (`S256` only: none, or `plain`, is refused), and the resource (this node's MCP endpoint,
   RFC 8707). A bad client or redirect gets a page of the node's, never a redirect.
2. The node sends your browser to its own web app's consent page at the same origin. You are signed in there already,
   or you sign in as Easy Connect has it (a provider of yours, or an invite).
3. The page shows the client's name (its claim, quoted), its whole `client_id` and the whole of where it returns, warning
   when that isn't https (this computer, or an app's own scheme, were one on the list: none is), and says to allow it only
   if you started it yourself just now. You choose the scopes, agents, spend and expiry, none that reads or writes memory
   chosen for you; Allow answers a second after the page comes into view. It says the grant ends if this device is removed.
4. Your device signs the consent, from a page at the node's public origin (its `Origin`). It grants only what that
   device holds itself. The client gets a code (single use, five minutes, bound to it, its redirect, its PKCE challenge
   and the resource), with `iss` (RFC 9207).
5. Its tokens: an access token for 15 minutes, bound to this node's MCP endpoint; a refresh token that rotates at each
   use, and whose reuse ends the grant. Tokens are kept as hashes.
6. A new connection is a notice to every device of yours, and a ledger line. So are a refresh token used twice (every
   token of the grant ends) and an app reaching its spend or rate limit.

**Wider scopes wait for your approval.** `mind:write` (the shared mind every agent reads), `connect` (your services)
and `sandbox` (code on your machines) are never granted by the consent itself. They wait as the grant's ask, approved
or declined from a device that holds `fleet:admin` and each scope it approves, as Easy Connect's wider scopes wait:
in Settings → Permissions → Connected apps, Needs you, or `invincible apps approve`. Where the consenting device holds them, the
consent page offers that approval right after, as a step of its own: the same approve route, its own signature, each
scope named in plain words, none checked until you check it. The app works with its everyday scopes meanwhile, and gets
the others at its next call once you approve.

## How you revoke

Settings → Permissions → Connected apps (any device of yours), `invincible apps revoke <id>`, or the app's own revocation (RFC
7009). Revoked, expired, or with the device that allowed it removed, its tokens are gone, its next call is refused (401),
and what it has open is withdrawn: its proposals, its calls waiting for you, its words waiting to go to an outside agent, its notices. Each app shows its grant, its last
use, its calls and what it committed today.

## The remote MCP endpoint

`POST /mcp` at the public origin, Streamable HTTP, stateless: 2026-07-28's requests (each carrying its version in
`_meta`, with `server/discover`) are answered as they are; a 2025-06-18 or 2025-11-25 client's `initialize` selects
the older era, served without a session. GET and DELETE answer 405. An `Origin` that isn't the node's public origin
is refused with 403. A missing, expired, revoked or wrong-resource token gets 401 with the protected resource
metadata's address (RFC 9728).

Every call is the app's: its own principal (`arm:app.<grant>`, a name no arm can be minted under), its own sandboxes, a
ledger line per call naming the app, the tool, the agent it asked and what it committed (never its arguments), and rate
limits per grant.

One word for it everywhere: apps (`invincible apps`, `/api/apps/*`, Connected apps, `app` in the code). "Client" is
said only inside the OAuth layer, where it is the specification's word.

## What a connected app can never do

- approve or decline anything: a connector call that isn't a read, a task it asks for, a pairing, or its own wider
  scopes. Those wait for you on a device of yours, shown whole and as the app's, and the primary never answers one for it,
  nor gets one run some other way: in an agent's proposal, its own, work taken up or given again, or a fix of it;
- have its words sent to an outside agent (A2A) on anyone's word but yours: your agent giving one a task in them asks you
  each time, as the app's, though you let that agent be sent tasks without asking and approved the app's task;
- ask you anything in the middle of a call, through a service's own question: it is declined, and the app is told;
- leave anything in an agent: its task runs in a VM of its own beside its agent's, gone as it ends, and in a conversation
  its words began an agent runs no command, keeps no note and makes no agent;
- pose as your agent, or overwrite what it or you made;
- reach through a task you approved what you keep private: your keys, your private connectors, other work you keep;
- hold or reach a key: the vault, a device, a provider, the roster, loops' settings, the gateway;
- use its token anywhere but the MCP endpoint: never `/api/*`, another listener or another resource;
- use the primary's own tools (giving tasks on its word, its computer, a Mac's screen), your conversations or the
  archived chats;
- use your mail, Drive, Home Assistant or books (the private connectors): refused to apps in this version, and the
  consent page and Connected apps say so;
- use an MCP server you run from a package (`mcp-packages.ts`), whatever its tools' classes: refused to apps in this version, and the
  consent page and Connected apps say so;
- reach the network or a model from a sandbox of its own: its sandboxes are isolated;
- spend past its limit, outlive its expiry, or widen its own grant;
- become a device or a node.

## Routes

| Route | Who | Scope |
|---|---|---|
| `GET /.well-known/oauth-protected-resource/mcp` and `…-resource` | anyone | none (metadata) |
| `GET /.well-known/oauth-authorization-server` | anyone | none (metadata) |
| `GET /oauth/authorize` | anyone, rate limited | none: sends your browser to consent |
| `POST /oauth/token`, `/oauth/register`, `/oauth/revoke` | anyone, rate limited | none: PKCE, a code, a token |
| `POST /mcp` | an app's access token | its grant's scopes |
| `POST /api/apps/request` | your devices | `mind:read` |
| `POST /api/apps/consent` | your devices, at the public origin | `mind:read`, and each scope granted held (a spend limit above $0: `fleet:admin` held) |
| `GET /api/apps` | your devices | `mind:read` |
| `POST /api/apps/revoke` | your devices | `mind:read` |
| `POST /api/apps/approve` | your devices | `fleet:admin`, and each scope approved held |
| `POST /api/apps/limit` | your devices | `fleet:admin` |
| `POST /api/apps/switch` | your devices | `fleet:admin` |
| `POST /api/team/ask` | a connected app alone | `chat` |

## For A2A

The authorization server (`packages/node/src/auth-server.ts`, its contract `packages/core/src/oauth.ts`) knows
nothing of MCP. What it gives a resource, the same for every one, so A2A forks nothing:

- **Registration.** `A2A_RESOURCE`: `{ path: "/a2a", scopes: ["chat"], waiting: [], answered: true }`, with `on`, which says
  whether it is served now: not, it is in no metadata, and no app is authorized or allowed for it. The resource gets its own protected
  resource metadata (`/.well-known/oauth-protected-resource/a2a`); the authorization server's metadata and endpoints
  (issuer, authorize, token, register, revoke) are one for all. A consent is split as the resource says: its `waiting`
  scopes wait for your approval, the rest are granted at once.
- **One resource a grant.** A grant is for the resource its authorization named (RFC 8707), and its tokens work there
  alone: an MCP grant's token is refused at `/a2a`, and an A2A grant's at `/mcp`.
- **The grant itself.** `verify(bearer, "/a2a")` returns it: its `scopes` (and those `waiting`), the `agents` it may ask,
  `dailyUsd`, `expiresAt`, the app as you consented to it (`client.id`, its client_id; `client.name`, its own name;
  `client.redirect`), and its `principal` (`app.<grant>`, the name it acts under in the node). The MCP endpoint keeps
  one term of its own in `terms` (what it reads).
- **One day's money.** `charge(grant, usd, what, make)` takes a commitment before it is spent, only if it fits what is
  left (a task's budget as it is asked; `make` runs only then, and the charge is kept under the key it returns, given
  back if you decline that task); `spent(grant, usd, what)` keeps what was spent after the fact (a turn's model calls);
  `committed` and `left` read the day. Every resource charges here, so whatever a grant causes counts against one day,
  and reaching it is an event the apps layer says as a notice.
- **What is said back.** A resource that answers (`answered`) says so on its consent page, and a task an app asked for there
  says so beside your answer and to its agent (`TeamTaskApp.answered`): what the agent says at the end goes back to the app.
  Such a task is told nothing of your memory, notes, skills, archive or other work, goes on only on your word naming the
  app, and is charged each time it runs again (SECURITY.md, "Your agents over A2A").
  The MCP endpoint doesn't: an app there reads how its task ended.
- **Your control.** Connected apps lists every grant, whatever its resource, and says which (MCP, A2A); revoking,
  approving and the limit are the same for all.
