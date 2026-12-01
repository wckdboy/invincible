# Release notes

What a release has to say beyond its commits: what you must do, and by when. The newest first.

## Next

- **Your chat answers at once.**
  - **What changes:** your message is answered first by a quick model that doesn't think (the swift role's, until you
    hire models for the role `chat`), with a third of the prompt there was; it hands over by itself to your planner's
    model when the answer plans, codes, gives work or needs thought, saying first what it will do. A chat's call carries
    nine tools whole and finds the rest as it needs them; a long chat is folded after its answer, never before; calls that
    only look run together, each from the moment it is asked for. While a model has nothing to show, the answer says for
    how long it has been at work. A project chat's own worktree is made while it answers: only what works on your agent's
    computer waits for it. `invincible doctor --chat` prints how your last 20 answers felt.
  - **What you do:** nothing. To choose who answers first: `invincible roster set chat <provider/model>`; with your
    planner's own first model there, it answers everything itself, as before. A model or an effort chosen with a message
    stands.
  - **What you may see:** the model beside an answer may be the swift role's. Your words, this chat, what is recalled for
    it and what its tools read go to that provider too. It isn't given what a private connector (your mail) answers; but
    what earlier answers said of it, in this chat or in archived ones that bear on your question, goes with them. Where
    your planner's model is on your own machine, no quick model elsewhere is given anything, to answer or to fold, unless
    you hire one for `chat` or `fold`. Of something you ask to be done it says nothing itself: you read a line of the
    node's own, then your planner's answer.
  - **Where it is said:** docs/ARCHITECTURE.md §7; docs/BENCHMARKS.md, "chat-feel"; docs/SECURITY.md, "A quick model
    answers first".
- **Connected apps: your node as a remote MCP server for claude.ai, ChatGPT, Grok, Cursor and VS Code.**
  - **What changes:** off until you turn it on (`invincible apps on`, or Settings ▸ Permissions ▸ Connected apps, with a
    public origin set). An app you allow reads what you choose, asks the agents you name for tasks and calls your
    connectors; everything but a read waits for you, shown as "Connected app “…”", and nothing of its spends past the limit
    you set. Its tasks run in VMs of their own, on a Linux node with Docker, for agents whose VMs are on that node.
  - **What you may see:** an agent's token minted under a name that begins `app.` (`app.mine`) stops working: those names
    are a connected app's now, and none is minted. Connect that agent again under another name (`invincible mcp install <tool> --label <name>`). An approval, a
    resume or a Give again of an app's task from an app or CLI of yours from before this release is refused, saying to
    update. In a fleet with a node older than this, a yes or a standing order it records for an app's call changes nothing
    (docs/SECURITY.md). A resume of an agent or a room gives each piece of its work a turn budget of its own, where all of
    it shared one.
  - **Where it is said:** docs/CONNECTED-APPS.md; docs/SECURITY.md, "Connected apps".
- **MCP servers shipped as packages, and the MCP Registry.**
  - **What changes:** Add a connector (and `invincible connector search`) shows the library's hosted servers first and
    searches the official MCP Registry, with who publishes each and how it runs. A hosted one connects as before. A
    package (npm, PyPI, an OCI image) is prepared for your review on a Linux node (`invincible connector add <id>
    --package|--registry`): installed in a sandbox whose only way out is its registry, held to its digest, and listed
    there with no way out at all. Only your yes to that review (`invincible connector review <id> --approve <review>`)
    makes it a connector; it then runs in a sandbox of its own when called, and stops when idle. A review is given no
    secret and no data of yours, shows each tool's whole definition (`--tool <name>`), and asks you for every tool you
    haven't classed (`--claims` takes what each claims). An update is a review of its own (`invincible connector update
    <id>`), which names everything that changed and keeps your arguments and env. `invincible connector disallow <id>
    '*'` keeps one for your agent alone.
  - **What you do:** nothing to keep what you have. To run a package's server, a Linux node with Docker and the workshop
    image (`invincible sandbox build`, as its sandboxes have); its env's values go in the vault for it (`invincible
    secret set <secret> --connector <id>`).
  - **What you may see:** a Mac's node refuses to run one (424) and says why. A node older than this one shows a
    package's connector as one it can't read, and calls none. A package whose tools' definitions, or whose dependencies
    installed on another node, aren't the ones you reviewed isn't called until you review it again, and a notice says so.
    A server that lists its tools only with a real key can't be reviewed, nor an image that declares a volume. After an update, standing orders over its tools
    and actions that wait are asked again.
  - **Where it is said:** docs/MCP.md (how to add one), docs/SECURITY.md, "MCP servers shipped as packages".
- **Projects as T3 Code holds them, your forge accounts, and Settings in ten groups.**
  - **What changes:** a project has its remotes, the one that stands for it, and how its chats work: where it has a
    remote, each chat works in a worktree of its own, on its own branch (`invincible/<tag>`), unless you choose one
    checkout. Add your GitHub account (a token, or GitHub's own sign-in once you give the client id of a GitHub App of
    yours) and a Forgejo's (a token): your agents then clone, and see the pull requests of, the repositories they hold,
    through the node, which keeps each token sealed. A chat says its pull request: found from its branch, or linked by
    you (⋯ ▸ Pull requests…, `invincible chat link`). Settings has ten groups, Projects, Accounts and connectors and
    Environments first; the desk groups your chats by project.
  - **What you do:** for GitHub's own sign-in, register a GitHub App (Settings, Developer settings, GitHub Apps), turn
    on its device flow, give it Contents and Pull requests to read and write and Metadata to read, then give its client
    id in Settings ▸ Accounts or `invincible account app github <client-id>`. A token works meanwhile.
  - **What you may see:** a project's remote is cloned through your account only where a device that may use your
    accounts (one with vault:write, as yours paired with everything are) set it. A project from before this release, or
    one a device with brain:write alone set, says "cloned without your account" in Settings ▸ Projects and
    `invincible projects`: save it once from one of yours, and it clones through your account again. A pull request
    you link is read the same way: through your account only where its repository is one of the chat's project's
    remotes set so, any other as anyone reads it, so one in a private repository elsewhere is refused, and read again
    every 15 minutes until it's closed.
  - **Also:** a token from `invincible token mint` or `invincible run` with no `--providers` reaches every model
    provider as before, but no repository (git:…) and no search: name them in `--providers` where a tool needs them.
  - **Where it is said:** docs/ARCHITECTURE.md, "Projects"; docs/SECURITY.md, "Your forge accounts" and "A project's
    checkout through your account".
- **A project's repository address must be a real remote.**
  - **What changes:** a project is set with its remotes, as T3 Code holds them, and the address an older app sets
    (`repo`) must be one too. Refused, and said why, never said back: a password or token in it, plain http, a query or
    a fragment, a path that climbs, or no repository in its path. An import leaves such a project behind and says why.
    A repository at its host's root (`https://host/name.git`, as cgit serves one) is one.
  - **What you may see:** a project whose address an older app or node wrote that no remote can be shows it as it was
    written, any password or token taken out, and nothing clones it or works in it: give it its plain address. If its
    address carried a password or token, `invincible doctor` says a secret sits in the log. Every node keeps the log, so
    rotate that token on its forge.
  - **Where it is said:** docs/SECURITY.md, "A project's repository address".
- **A task's work is shipped once.**
  - **What changes:** the node marks a task as a ship of its work goes: when, by whom, from which device, its receipt,
    and whether a pull request was named. A second ship of it is refused, saying what went. The apps say a ship that
    named no pull request as "Sent: its branch".
  - **What you may see:** an app from before this release shows such a ship as its pull request, and its link opens the
    branch.
  - **Where it is said:** docs/ARCHITECTURE.md, "Shipping".
- **A Gemini plan as a seat: Google AI Pro or Ultra, signed in with Google's Antigravity CLI (agy), as T3 Code drives it.**
  - **What changes:** a seat of a new kind, `google-antigravity` (the web's "Add a Gemini plan", `inv seat add gemini`),
    and a harness, Antigravity, that an agent may be given. Its card opens Google's own sign-in page; the code the page
    that follows shows is pasted back once, to agy in the seat's own VM. agy 1.5.18 is pinned in the tools' image, its
    updates off. It runs on its Google sign-in alone: no model of the gateway's speaks its API. Your agent can direct
    it, but it works only on your own repositories, never on another node's task. Its sign-in is a key to your Google
    Cloud, in its VM, readable by what it runs. It is sealed when the sign-in takes, and each run starts from that sealed
    copy, in the seat's VM cleared of what an earlier run of its task left there, so whatever a run does to its own copy,
    another account's sign-in among it, ends with that run, within its task too.
  - **What you may see:** revoking agy's access in your Google Account ends the seat's use at its next run; sign it in
    again on its card.
  - **The risk, yours (27 November 2026):** Google's Antigravity terms call reaching it through another tool a breach
    that may get your Antigravity and Gemini CLI accounts suspended. You chose to run it so, as T3 Code does. The same
    terms let Google use what the seat sends (your code, your words, what its tools print) to improve its products and
    models, and let its staff read it.
  - **Where it is said:** docs/ARCHITECTURE.md, "Seats"; docs/SECURITY.md, "A seat is signed in by its owner".
- **Every device signs for the node it speaks to, by 14 December 2026.**
  - **What changes:** a request's signature now names the node it is for, so one sent to another node is refused
    there. A node learns which node a peer is from the signed log. A device learns it from whoami, which the node
    proves by signing the device's challenge with its key.
  - **What stops working, from 14 December 2026:** a node refuses a request that names no node, but for whoami's.
  - **Before then:** the iPhone, iPad and Mac apps must be on a build that signs this way (TestFlight, and the Mac's
    Sparkle feed), and so must the Android app. Builds from this release on do: each pins its node from the pairing,
    or at the first proof a node gives. The web app, `inv` and the node's Slack and Telegram bridges come with the node,
    and sign this way now.
  - **What you may see:** a page, or an app, that says the node at its address proved to be another means it isn't the
    node that device paired with, and it sends that node nothing more. `inv` there says the node doesn't know it
    (exit 30). If you set your node up anew at that address, pair again.
  - **Where it is said:** docs/SECURITY.md, "Signed requests".
- **From 14 December 2026, a node's signature on the log and on link calls holds Ed25519's strict rule.**
  - **What changes:** an event stamped from then, or a link call made from then, whose key or signature fails the rule
    (a small-order or mixed-order point, or a point not in its one canonical encoding) is refused. What an honest node
    signs always holds it.
  - **What you must do: run this release on every node before 14 December 2026.** A node still on an older release past
    that day checks signatures the old way: it takes a forgery the others refuse, and keeps it, and serves it, after it
    upgrades, so its log no longer agrees with theirs. Then run `invincible doctor` on one of them: it names every
    device whose key fails the rule, and every device enrolled through one, since whoever signed as it may hold those
    (`mind.keys`). Revoke each (`invincible revoke <id>`): from then nothing signed as it counts, and what it signed
    before stays as it was applied. Pair any device of yours among them again. What a log holds from before is judged
    as it always was.
  - **Where it is said:** docs/SECURITY.md, "Held to Ed25519's strict rule".
