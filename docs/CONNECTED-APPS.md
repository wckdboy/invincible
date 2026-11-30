# Connected apps: your node as a connector

You add your node to claude.ai, ChatGPT, Grok, Cursor or VS Code as a remote MCP server, and ask from there: read the
ledger and your memory, see what needs you, ask your agents for work. Invincible's own permissions and asks stay as they
are: an app is one more agent of yours, with less than an agent has, and what is yours to decide still waits for you.

This is the design. The boundary in full, and what was tested, is in [SECURITY.md](SECURITY.md), under Connected apps.

## Who can connect

- **Any MCP client can ask; only you allow it.** A client starts OAuth 2.1's authorization code flow at the node's
  public origin. Nothing is granted until you allow it, on the node's own page, from a device of yours.
- **Off until you turn it on.** `invincible clients on`, or Settings → Connected apps (`fleet:admin`). Off, every route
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
  (below). Never `vault:read`, `vault:write`, `fleet:admin`, `brain:write` or `gateway:mint`, whatever is asked.
- **Which agents** it may ask for work: none unless you name them.
- **A spend limit**, in dollars a day: what the work it asks for may commit, each task's budget counted as it is
  asked. $0 unless you say.
- **An expiry**: 1, 7, 30 or 90 days (30 unless you say). Its tokens never outlive it.

Its tools are the primary's own (`tools.ts`, as stdio's), cut to its scopes, run in the node as the agent
`app.<grant>` through the same routes, scope checks and input validation as every agent's. Two tools are its own:
asking one of the agents it was given for a task, and reading the tasks it asked for. One is held back: `decide`,
which spends model money outside any budget.

## How you consent

1. The client sends your browser to `/oauth/authorize` on the node's public origin. The node checks the client, its
   redirect URI (exact), PKCE (`S256` only: none, or `plain`, is refused), and the resource (this node's MCP endpoint,
   RFC 8707). A bad client or redirect gets a page of the node's, never a redirect.
2. The node sends your browser to its own web app's consent page at the same origin. You are signed in there already,
   or you sign in as Easy Connect has it (a provider of yours, or an invite).
3. The page shows the client's name (its claim, quoted), its `client_id` and where it returns, each host in full,
   warning when it returns to this computer or to an app's own scheme. You choose the scopes, agents, spend and expiry.
4. Your device signs the consent, from a page at the node's public origin (its `Origin`). It grants only what that
   device holds itself. The client gets a code (single use, two minutes, bound to it, its redirect, its PKCE challenge
   and the resource), with `iss` (RFC 9207).
5. Its tokens: an access token for 15 minutes, bound to this node's MCP endpoint; a refresh token that rotates at each
   use, and whose reuse ends every token of the grant. Tokens are kept as hashes.
6. A new connection is a notice to every device of yours, and a ledger line.

**Wider scopes go to Needs you.** `mind:write` (the shared mind every agent reads), `connect` (your services) and
`sandbox` (code on your machines) are never granted on the page a link brought you to. They wait as the grant's ask,
approved or declined in Settings → Connected apps or `invincible clients approve`, from a device that holds
`fleet:admin` and each scope it approves, as Easy Connect's wider scopes wait. The app works with its everyday scopes
meanwhile, and gets the others at its next call once you approve.

## How you revoke

Settings → Connected apps (any device of yours), `invincible clients revoke <id>`, or the app's own revocation (RFC
7009). Revoked, or expired, its tokens are gone and its next call is refused (401). Each app shows its grant, its last
use, its calls and what it committed today.

## The remote MCP endpoint

`POST /mcp` at the public origin, Streamable HTTP, stateless: 2026-07-28's requests (each carrying its version in
`_meta`, with `server/discover`) are answered as they are; a 2025-06-18 or 2025-11-25 client's `initialize` selects
the older era, served without a session. GET and DELETE answer 405. An `Origin` that isn't the node's public origin
is refused with 403. A missing, expired, revoked or wrong-resource token gets 401 with the protected resource
metadata's address (RFC 9728).

Every call is the app's: its own principal (`arm:app.<grant>`, a name no arm can be minted under), its own sandboxes, a
ledger line per call naming the app and the tool (never its arguments), and rate limits per grant.

## What an outside app can never do

- approve or decline anything: an outward or destructive action it starts, a task it asks for, a pairing, or its own
  wider scopes. Those wait for you on a device of yours, and the primary never approves one for it;
- hold or reach a key: the vault, a device, a provider, the roster, loops' settings, the gateway;
- use its token anywhere but the MCP endpoint: never `/api/*`, another listener or another resource;
- use the primary's own tools (giving tasks on its word, its computer, a Mac's screen), your conversations or the
  archived chats;
- read a private connector (mail, Drive, Home Assistant, your books): refused to apps in this version;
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
| `POST /api/clients/request` | your devices | `mind:read` |
| `POST /api/clients/consent` | your devices, at the public origin | `mind:read`, and each scope granted held |
| `GET /api/clients` | your devices | `mind:read` |
| `POST /api/clients/revoke` | your devices | `mind:read` |
| `POST /api/clients/approve` | your devices | `fleet:admin`, and each scope approved held |
| `POST /api/clients/switch` | your devices | `fleet:admin` |
| `POST /api/team/ask` | a connected app alone | `chat` |

## For A2A

The authorization server (`packages/node/src/auth-server.ts`, its contract `packages/core/src/oauth.ts`) knows
nothing of MCP: it serves protected resources registered with it, each a path, the scopes it may grant and which of
them wait for you. An A2A endpoint registers itself as another resource and asks the server whether a bearer is a
grant's for it; a token for one resource is refused at the other.
