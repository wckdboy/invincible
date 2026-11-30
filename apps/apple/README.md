# Invincible for iPhone, iPad and Mac

A SwiftUI client for an Invincible node: Apple's own components, with Invincible's look. It pairs the way the web app
does and signs every request the way `packages/core` verifies it. The Mac's app is the same sources built for macOS
(`InvincibleMac`). They came from the system Invincible succeeds as it was redesigned on 26 November 2026
(docs/ARCHITECTURE.md §10), and are Invincible's own: every word of the old theme is gone, and the vocabulary check
reads these sources too.

On an iPhone it opens on Home, a chat app's list (the owner's word of 28 November 2026: "use grok bot as the app
look/UX. like a chat app, with the primary at the top, the other agents, and a settings menu"; `UI/HomeList.swift`,
`Core/Home.swift`): your agent pinned first, then the agents and the rooms by their latest work, each row its face with
its state, its name, one line of what it is doing or last did, when, and how much waits on you there (an ink count).
Its bar: Settings (the gear), the app's name, and + for a new chat or a new agent; pulled down, a search that finds them
and your chats by their words. A tap pushes that one's chat over the list, and the screen's left edge goes back: your
agent's (its bar its face and name, its menu a new chat, your past chats and its computer; under an answer that gave
the agents work, one compact card of it, `UI/GivenCard.swift`: a row for each task with its agent's face, what it did in a
line and how long it took, a ⋯ to stop one in hand, and its run's timeline folded under it; the strip at the chat's foot
leaves out what a card shows), an agent's (its tasks
compact: their title and state, one muted line of who and how you stepped in, one line of the latest step, and their
answers, Approve, Ship it, Give again, each a tap), a room's. What waits on you sits at the foot of the chat it waits in
(`UI/NeedsCard.swift`), its first decision answered in place and "N more" a tap from Needs you: an agent's approvals in
its chat, everything that is no agent's (a device asking to join, a key it asked for) in your agent's. The message box is
Grok Bot's pill (`UI/ComposerBox.swift`): + beside it (attach, and in an agent's chat Give a task…), then the words and
send, growing into a big box as you write; while it works, Steer, Queue and Stop take a line of their own under the
words. Settings (`UI/SettingsList.swift`) is one list of eight pages: Connectors, Keys, Providers (your providers, coding
plans and seats, and the usage meter; read-only for now), Permissions (what always asks you, your rules on the commands
the work runs, the hand-offs one node may make without asking; read-only for now), Notifications, Appearance (System,
Light or Dark, and your agent's mark), This device (and forgetting it) and About. A task opens as a thread of its own
(`UI/TaskView.swift`: a slim bar with its title, where it is and who has it; the brief, the work folded, what its agent
said ending on a headline (its first sentence, a line of detail, the rest under More; `Core/ResultWords.swift`), then the
proof as one line with its verdict, its answers under it, which opens its summary (`UI/ProofSummaryView.swift`, the
vectors' `proofSummaries`: its verdict, what it rests on, a segment for each check, each check's result word, its files
and Inspect diff, its cost and its one next step in the ink) in a sheet on an iPhone and in its details beside it on an
iPad; once shipped, its receipt under it (`UI/ReceiptCard.swift`); its details in a sheet). A notification, or an
`invincible://` link (`task/<id>`, `agent/<handle>`, `approval/<id>`, `chat/<id>`), opens its place over the chat; one
about what the screen shows is told only in the list, and a task's Ship it asks Face ID first. Every screen is held to
the bar Home was held to (I10): its title in SF Pro Display bold on one type scale (`UI/Page.swift`, `Typeset`), sections
named in small capitals over rows split by hairlines (no cards but a proof's), a state as a still dot with its word,
the verdict said once (the agent's bare "Verified." is never shown beside its proof), and Dynamic Type to the largest
accessibility size without clipping. Needs you is the work's decisions in full, with what was noticed below them,
counted nowhere, and the approvals sent or failed lately, each its receipt. While the primary answers, its chat's message box stays open: Steer and Queue beside Stop under its
words (Return does the one a Mac's Settings → Chat chose), what you queued above the box with Send now,
Edit and Remove, a held queue saying why with Resume, and a side question asked apart from its menu or with `/btw …`
(`UI/ChatQueue.swift`, the web's words through the vectors' `composer`). While an agent's task runs, its thread's box
steers it: Steer this task and Queue for after it under its words, what you
said on its way to it above the box until its run takes it, then in its trail as yours where it was taken, what an
ended task never took, and its proof saying what its review judged against (`Core/Steer.swift`, the vectors' `steer`;
`TaskSteerTests` taps it against the dev node). An iPad's window is Home's list as its sidebar, always there, and the chat it chose beside it, your agent's first;
Settings opens as a sheet from the list's gear. A Mac's window keeps its own places (`UI/Places.swift`, `UI/HomeView.swift`, `UI/EverythingView.swift`) until its own
redesign. A tap anywhere but a field closes the keyboard
(`KeyboardCloser`).

The app keeps up with its node over its live stream (`Node/LiveLink.swift`, the web app's lib/live-link.ts ported and
held to its cases): nothing is asked while nothing changes, a change is read within a moment of the node saying so, a
link silent for three of the node's beats is taken for dead and opened again, and a change of network opens a fresh one
at once (`Node/PathWatch.swift`). Each is opened from where the last left off, so a renewal reads only what changed
meanwhile, and a read that got no answer is owed until it does: a stall costs the stream's one request
(`PerfTests.testRequestsThroughAStall`). Home says "Reconnecting" in one line while it is down: a link up a moment ago
is down only if it isn't up again within three seconds of going, so a fresh one that fails at once between networks
says nothing (the vectors' `live.links`, which the web app, this app and Android's play alike).

**An agent's screen** (`UI/AgentScreenView.swift`; its menu's Its screen) is live where its VM's desktop streams (C1):
the node's stream of it (`POST /api/team/desktop/stream`, read whole as its bytes come by `Core/DesktopStream.swift`,
at most 20 frames waiting to be decoded: past that it is watched again from a keyframe, as the web app's is, and after
three such in a row, each within 30 s of the last, it is a picture every two seconds, saying this device can't keep up),
each frame decoded as it comes by VideoToolbox off the main actor (`Core/DesktopVideo.swift`'s DesktopDecoding) and
shown as its own IOSurface, with no copy (`UI/DesktopLive.swift`), while it is on screen and the app is in front. A stream that ends is watched again a little
later each time (0.5, 1, 2 and 4 s), its last frame kept meanwhile; after four ends in a row, or a refusal (an older
node, a VM with no stream; never a node that didn't answer), it is a picture every two seconds, as before
(`Core/DesktopWatch.swift`, tested on stand-in streams). A tap clicks there at once and brings back no
picture: the stream shows it. Take over and Give back sit under it from its first frame; your input takes it over too
if no one has it, and the row says until when by the clock, never counting down. It reads the stream as the web app
does (the vectors' `desktopStream`), and `DesktopVideoTests` decodes the glass page's recording
(`InvincibleTests/Fixtures/desktop-glass.frames`) and reads its pixel clock back from each frame.

**The primary's name** is the node's to say: "Invincible" until you name it (`Core/Primary.swift`, from `GET
/api/whoami`'s `primaryName` when a node sends one). Its handle on the wire is `primary`. Where a line is the web app's
own (a room's speaker, "Given to the agents by your agent", a coding plan's line), it says what the web says, held to it
by the parity vectors. The app's words about itself (macOS's permissions, a device's name, notifications) say
"Invincible", whatever the primary is called.

**The look** is monochrome (the owner's word, 26 November 2026): black, white and greys, bold type, the system's own
surfaces; colour is kept for the agents, so they are told apart at a glance, and red for what went wrong, nothing else.
The primary is shown by the I-beam (`UI/Mark.swift`, a shape held to `scripts/mark.ts` by `MarkTests`), bare, in one
ink, or in pearl glass where the device is set so (More, Appearance: `UI/GlassView.swift`' `GuardianMark`), on nothing on
any page (on a light one the pearl inked, at core's light stops), never an agent's glass and never moving. Each agent is its glass (27 November 2026): one of 22 shapes in one of eight
colour ramps, as its node gave it, or, from a node before the glass, its mark's colour or the one chosen for its orb,
snapped to the eight, with its handle's shape (`Core/Glass.swift`, its numbers in `Core/GlassData.swift`, drawn by
`UI/GlassView.swift`: each shape, ramp, size and page drawn once and kept, with its finish from one light: a sheen, and
from 20 pt a lit edge and a depth behind it; your agent's pearl stays flat); held to core's `glass.ts` by the vectors'
`glass` (`GlassTests`). Its state is a dot cut out of its corner: working, needs you, failed, and a grey ring for the
rest, its word beside it. Only a working agent's light moves, breathing, while the app is in front and never where the
device asks for reduced motion; nothing is drawn at rest. A state is a still dot beside its word; a task's verdict says what its
proof allows (Proven, Reviewed, not proven, Failed · gate 2), never "Verified" above a warning that its gates proved nothing.

Needs Xcode 27 (Swift 6, the iOS 27 and macOS 27 SDKs) and [XcodeGen](https://github.com/yonaskolb/XcodeGen). It runs on
iOS 26 and later, and on macOS 27.

```sh
cd apps/apple
xcodegen generate                      # writes Invincible.xcodeproj and each app's Info.plist from project.yml (none is committed)
xcodebuild -project Invincible.xcodeproj -scheme Invincible \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' -derivedDataPath build test -skip-testing:InvincibleTests/MacShotsTests
xcodebuild -project Invincible.xcodeproj -scheme InvincibleMac -destination 'platform=macOS' -derivedDataPath build build
```

CI runs the first on a simulator made for the run and deleted after, then builds the Mac app without launching it, and
unregisters every app it built from Launch Services (`.github/workflows/ci.yml`, the `apple` job). Don't launch a Mac
build on a Mac whose own device key it would load.

## Beside the app it succeeds

The apps of the system Invincible succeeds stay installed until the cutover, so nothing of these may be theirs:

| | Invincible |
|---|---|
| Bundle IDs | `sh.invincible.bot` (iPhone and iPad; App Store Connect's "Invincible Bot"), its widgets' `sh.invincible.bot.widgets` (the Live Activity), `sh.invincible.bot.mac` (Developer ID, outside the App Store), the tests' `….tests` |
| Push topic | `sh.invincible.bot` (core's `ApplePushKeyInput`), the payload's own part under `invincible`; a Live Activity's `sh.invincible.bot.push-type.liveactivity` |
| Keychain | the device key's tag `sh.invincible.bot.device-key`, the phone's copies of keys under the service `sh.invincible.bot.keys`, a Mac's wrapped key labelled "Invincible: …" |
| Defaults | `sh.invincible.bot.paired-node`, `sh.invincible.bot.mac.place`, `sh.invincible.bot.mac.first-run`, `invincible.awaySeen` (each app's own suite, by its bundle ID) |
| Links | the `invincible:` scheme (`invincible://pair#pair=…`) |
| Notifications | the categories `approval` and `approval-decline`, the node's `APPLE_CATEGORY` (each app registers its own) |
| The Mac | its node's launchd label `sh.invincible.node`, its home `~/.invincible`, its updates from `https://invincible.sh/mac/appcast.xml` |
| App Groups | none |

## Running it against a throwaway node

`scripts/dev-node.ts` starts this repository's node the way `apps/web/measure/first-load.ts` does: a temp home, the file
keystore, a stand-in Docker and stand-in models, on loopback only (never `~/.invincible`). It adds agents named by their
jobs in every state the app shows (Builder at work, Researcher thinking, Writer verified, Coder failed, Reviewer paused,
Operator with a desktop, which proposes a task for your approval), has an agent ask your approval for an outward call,
the primary ask for a key and a rule of yours tell you of a command it ran, and prints a client invite. The simulator
reaches it on 127.0.0.1.

```sh
bun apps/apple/scripts/dev-node.ts --dir /tmp/invincible-dev    # from the repository's root; prints the invite link
```

Paste the link into the app and press Ask to join (on a Mac, opening an `invincible:` link that carries it fills it in
too). The node prints the code the request shows; compare it with the app's, then approve as the node's owner would:
`echo 482913 > /tmp/invincible-dev/approve` (the code, its digits only).

Ask the primary anything with "show" in it, and the stand-in answers with everything an answer can hold: headings, a
list, a quote, a table, code, a chart, figures, a plan's steps, a page and choices to tap. A message with "Take your
time" is never answered, so a turn stays running to leave and come back to. Writer and Coder share a room and answer you
there; Operator's VM has a desktop (its screen shows a browser's blank tab until you open an address, then a page:
`scripts/fixtures/screen-*.jpg`) and a stand-in terminal in the node, never one on this machine. Ask an agent to
"propose" something and its stand-in proposes a task, so its card comes up to approve.

The node lets one app in: give each app a node of its own.

With `--heavy` it holds what a busy fleet does, to use the app hard: ten agents, a hundred more tasks (proven, reviewed
but not proven, failed, queued), long chats with the primary and more approvals waiting. With `--auto-approve` the first
device that asks is let in without a code (the UI tests pair that way). With `--desktop-frames <file>` Operator's screen
is live: a recording of a desktop's stream (core's `desktop-frames.ts`) replayed as its VM's encoder while it is
watched, deskd's sessions stood in for (`bench/desktop/glass-stand-in.ts`), so Take over holds as on a real VM; a
picture of it is its blank tab. The app comes in through a front of the dev
node's own, which counts every request the app sends and, under `/__dev/`, answers the UI tests: the invite, the
requests since a moment, a dead link on demand (nothing goes through either way, as a half-open connection), a poke
(a device asking to join, at once), the fixture's tasks by what they show, and a demo task stepped through for the Live
Activity's pictures (held at its start and at its review until asked on). Easy Connect is on there with GitHub, through a
stand-in of GitHub's own on loopback (as `packages/node/test/sso.test.ts` mocks one): it signs you in at once, and the
node's own confirmation page follows, so Join's "Continue with GitHub" runs end to end; `/__dev/sso/ask` has a device of
its own sign in, so its ask waits in Needs you, and `/__dev/sso/tidy` rejects those asks again.

## Joining: an invite, a QR code, or signing in

Join your fleet (`UI/JoinView.swift`, `App/PairingModel.swift`) has one field: an invite link, a QR code read into it
(`UI/QRScanner.swift`: VisionKit's scanner, on an iPhone and an iPad that can, never the Mac), a link opened in the app,
or the node's address. An invite is paired as the web app pairs it, Ask to join at the foot (never one whose address
holds a user, `keep.example.test@evil.example.test`). A node's address typed or pasted is asked what it offers
(`GET /connect/methods`); one a link opened or a code scanned put there is asked nothing until you tap Continue, since a
link can name any address. Where it offers Google, GitHub or Cloudflare, the foot holds "Continue with …" instead, the
first in the ink, under "Sign in to <host>", the node's host in full. Signing in is Easy Connect as the web's `connect.ts` does it
(docs/SECURITY.md, "Easy Connect"; `Core/Connect.swift`, `Node/SignIn.swift`): the start and the finish signed with this
device's Secure Enclave key over core's bytes, a verifier committed to at the start and shown at the finish, the node's
proof of its id checked both times, and the provider and the node's confirmation page in the system's web session
(ASWebAuthenticationSession, Safari's own, returning to `invincible://sso-callback`), whose answer is taken only where
the node's own address in it (`origin`) is the address the app asked, so a relay at another address can't connect it
to your fleet through itself (docs/SECURITY.md). Its page is checked before it opens, right after the start: Google's
and GitHub's on their own host (`accounts.google.com`, `github.com`; a Debug build also takes the dev node's stand-ins
on this machine), returning to the address asked, and Cloudflare's at the address asked, so a relay passing your node's
answers on is refused before you sign in anywhere; it opens over https, or plain http only to this machine. Signed in, the app is paired as a
pairing leaves it; where fleet:admin, vault:write or brain:write wait, it shows the code another device of yours approves
them by first. That ask reads in Needs you in core's words (`signInAsk`, ported in `Core/SignInAsk.swift` and held to the
vectors' `signInAsks`): "<name> signed in with GitHub" over "Asks for: …", Approve only where this device holds every
scope it asks for. Every link is read as core's `parseConnectLink` reads it, held to its vectors
(`ConnectTests`); its hosts are a strict part of what core takes (ASCII names, IPv4 as written, `[::1]`).

## Measured: the performance suite

`InvincibleUITests` uses the app as you would against a dev node with a busy fleet, and holds each number to its budget
in `InvincibleUITests/Budgets.json` (a number over its limit fails the test; where X2's target isn't met yet, its miss is
recorded in every run as an expected failure until it is):

| | Limit | X2's target | Measured, 26 Nov (before → after) |
|---|---|---|---|
| From the app's first line to Home's first frame with what it shows (median of five; the whole launch is reported beside it) | 1.5 s | 0.4 s | the whole: 3.3–3.7 s → 2.0 s launched plainly; the app's part 0.42–0.45 s plainly, 0.83–1.0 s under XCUITest (I9); from its first line as it is now counted, 0.27 s plainly on a quiet Mac and 0.52 s under XCUITest, main and I10 alike (I10) |
| What it asks the node in a minute at rest | 2 | 2 | 144 → 0; 0 (I10) |
| From something needing you on the node to Home counting it (95th percentile) | 0.5 s | 1 s | 4.0–4.3 s → 0.18 s; 0.16–0.21 s (I10) |
| The first such event after opening, on its own (it takes the path cold; each event's PERF line says when the app's read reached the node, how long the node took, and when the screen counted it) | 1 s | | 0.14–0.18 s alone on the Mac mini at loads of 51–115, main and the fabric's stack alike; 0.55 s once on CI's loaded Mac, which failed the row above until the first event was held apart (27 Nov) |
| A dead link (the node gone silent) noticed / back once it can be reached | 5 s / 1.5 s | 5 s / 2 s | 63 s / 5.3–6.8 s → 4.0–4.5 s / 0.8 s; 4.2 s / 0.94–1.02 s (I10) |
| CPU at rest on Home | 5 % | 1 % | 14–23 % → 0.0–3.7 %; 0.1 % (I10) |
| Memory at rest on Home | 80 MB | 150 MB | 101–104 MB → 40–41 MB; 42–43 MB (I10) |
| Frames that came late scrolling Home's long list (the limit holds the best of three rounds, the target their median) | 15 ms a second | 5 | 137–145 → 8.8 |

On a simulator Apple's launch metric reports nothing and its scroll metric only a duration, so the app measures those
itself, and only when the suite launches it to be measured (`-InvincibleMeasure YES`; `App/PerfProbe.swift`). Launch is
held from the app's own first line, its `init`, before it reads its key and its kept agents (until I10 those reads were
counted as the platform's): before it, a simulator spends 1.1–1.6 s starting the process (more under XCUITest, whose
libraries go into the app, and on a simulator a device panel's tooling puts its own into), which says nothing of a
device. Launched plainly by the simulator (`scripts/launch-plain.sh <simulator> [launches]`, which prints each launch's
marks), the app's own part is 265–282 ms on the Mac mini's iOS 27.2 simulator while the Mac is quiet (I10: its key +3
ms, its kept agents +11, its root view +87, Home's first body +115, Home on screen +177, usable +272), within X2's 400
ms. While other work holds the Mac's cores every part of it takes about twice as long, the keychain read included, so a
launch is only ever said beside the Mac's load. Under XCUITest it is 0.52 s, so the suite still records the target as
missed. Run it as CI does:

```sh
bun apps/apple/scripts/dev-node.ts --dir /tmp/invincible-dev --heavy --auto-approve &   # writes /tmp/invincible-dev/front.txt
TEST_RUNNER_INVINCIBLE_DEV_NODE=$(cat /tmp/invincible-dev/front.txt) xcodebuild -project Invincible.xcodeproj \
  -scheme Invincible -destination 'platform=iOS Simulator,id=<a simulator of its own>' -derivedDataPath build \
  test -only-testing:InvincibleUITests
```

Without a dev node each UI test says it was skipped, unverified.

## A task's proof on the Lock Screen

A Live Activity and the Dynamic Island (I10; core's `live-activity.ts`): one for the team, for the task you gave from the
phone or opened in hand last (`App/LiveActivities.swift`; another task's ends the one before at once, as one for each task
stacked up), and it shows the agent's mark, still, how the task stands in its shape, the task's title (given on the phone:
it never goes to Apple), each gate's state, the reviewer when it answers, then the verdict, kept a quarter of an hour once
the task ends, and how many of the team's other tasks are at work ("2 more at work"). While the app is in front it updates the activity itself from the task's trail
(`TaskActivityState.of`, held to the web lib's `activityOf` by the vectors' `liveActivities`); otherwise the node does,
through Apple's push service: the app hands it the activity's own push token (`POST /api/notify/activity`, `mind:read`, a
paired device's own), and the node sends a `liveactivity` push whenever the team moves and the state changed
(`packages/node/src/apns-send.ts`, `notify.ts`). What it sends is read strictly before it goes: fixed words and counts,
never a title, a goal or an agent's words. A node without the route refuses the token, and the activity is still kept up
from the phone while the app is open; an app without it never asks. The widgets are their own target
(`InvincibleWidgets`, bundle `sh.invincible.bot.widgets`), with the state's type shared from `Core/TaskActivity.swift`.

## Every screen, pictured

`ShotsTests` pictures every iPhone screen against a dev node, in light and dark, at the default text size and at the
largest accessibility size, each an attachment of the run's result bundle (`shot-<n>-<screen>-<look>`); and a task's Live
Activity as it goes, at work and under review in the Dynamic Island (compact and opened) and on the Lock Screen, then
proven, and in a run of its own a gate that failed (`live-<state>-<where>`; an activity that has ended leaves the island).
It runs only when asked, each test alone on a simulator of its own: a fresh one opens on Join, pictured before it pairs,
and a task at work opened in one test starts an activity that would stand in front of the one another pictures. Set the
simulator's appearance first and ask for that one's looks (`TEST_RUNNER_INVINCIBLE_SHOTS=light` or `dark`): XCUITest's
own setting doesn't reach an iOS 27 simulator, whose "dark" pictures came out light.

```sh
xcrun simctl ui <a simulator of its own> appearance dark
TEST_RUNNER_INVINCIBLE_SHOTS=dark TEST_RUNNER_INVINCIBLE_DEV_NODE=$(cat /tmp/invincible-dev/front.txt) xcodebuild \
  -project Invincible.xcodeproj -scheme Invincible -destination 'platform=iOS Simulator,id=<a simulator of its own>' \
  -derivedDataPath build -resultBundlePath shots.xcresult test -only-testing:InvincibleUITests/ShotsTests/testEveryScreen
xcrun xcresulttool export attachments --path shots.xcresult --output-path shots
```

## The iPad and the Mac

The places in a sidebar (`Invincible/UI/Places.swift`, shared by both), the place chosen beside it, and a task's details
in a third pane. Each window keeps its own place across launches; an agent, a room or one of the primary's chats opens in
a window of its own; ⌘N a new chat, ⌥⌘N a new window (iPad), ⌘K a task for the agents, ⌘1 to ⌘4 the places, ⌘, Settings
(Mac), and the agents in the Mac's menu bar. What only one platform has is marked `#if os(iOS)` or `#if os(macOS)`; the
Mac's own views are in `Invincible/Mac` (left out of the iOS target).

A Mac's key is made in the Secure Enclave and kept, wrapped by it, in the login keychain (`Core/DeviceKey.swift`). The
app is also the node: its first run makes a Mac with no `~/.invincible` a node (start a fleet, join yours, or just the
app), and its binary is the node's launcher. An everyday build carries no node, and says so;
`scripts/mac-node-bundle.sh` puts it into a built app and signs it (with the Developer ID for a release).
`scripts/mac-release.sh` makes a release: built, its node bundled, notarized and stapled, the zip signed with the
owner's Sparkle key (the login keychain's account `invincible`), and `apps/site/public/mac/appcast.xml` written for it.
**Invincible's Sparkle key** was made on 26 November 2026 (Sparkle's `generate_keys --account invincible`): its private
half is in the owner's login keychain, its public half in `project.yml`'s `INVINCIBLE_SPARKLE_PUBLIC_KEY`. A build
without that key leaves its updater off.

The Mac's notifications are its own (`Invincible/Mac/MacNotices.swift`): no Apple push service, no entitlement. Turned
on in Settings, the node keeps for the Mac what it would send it, by the rules every device is told by, and the app
collects it over its own signed connection when the live stream says `notify` changed (as the Android app collects),
while it runs, its window or only the agents in the menu bar; coming to the front, it takes what was kept and lets it go,
as the window shows it all. Each is read as strictly as core reads it (`Core/NotifyPayload.swift`, held to the vectors'
`notifyPayload`) and shown as the iPhone is sent it (`App/NoticeAnswers.swift`, shared with the iPhone): its buttons,
thread and sound. Approve… opens its card in the main window, its yes behind Touch ID or the Mac's password; Decline is
answered from the notification, signed by the Mac's key; the Dock's badge is what needs you. Quit, the Mac is told
nothing: the iPhone and the web still are.

`MacShotsTests` pictures the Mac app against a dev node; it launches the Mac app, so it runs only on a Mac set aside for
it, never in CI or on a laptop whose own key the app would load.

## TestFlight

`scripts/testflight.sh` archives the app for devices, signs it for your team (Xcode's automatic signing makes the
distribution certificate and profile with the key, the first time) and uploads it to App Store Connect, where TestFlight
offers it to your testers once Apple has processed it. It needs an App Store Connect API team key with the Admin role
(its `.p8` file, key ID and issuer ID; the script keeps nothing of it), your team id (given when you run it, never
committed), and the app in App Store Connect: "Invincible Bot", bundle ID `sh.invincible.bot`.

```sh
TEAM_ID=… ASC_KEY_ID=… ASC_ISSUER_ID=… ASC_KEY_PATH=/path/to/AuthKey.p8 apps/apple/scripts/testflight.sh
```

Each upload is a new build, numbered by the time (UTC, `yyyymmddHHMM`). `Invincible/PrivacyInfo.xcprivacy` says what the
App Store asks: the app tracks no one and collects nothing, and the one "required reason" API it uses is UserDefaults.

## What the tests are held to

The Swift tests (on iOS and, the same ones, on macOS) read `InvincibleTests/Fixtures/core-vectors.json`: vectors made by
this repository's own `packages/core` and `apps/web/src/lib`, each checked against them before it is written. The
Android app's tests read the same file. After a change to either, write them again; CI checks them:

```sh
bun apps/apple/scripts/vectors.ts           # from the repository's root
bun apps/apple/scripts/vectors.ts --check   # exits 1 if the file isn't what this repository's code makes now
```

## The brand

`bun apps/apple/scripts/brand.ts` writes the app's colours (the ink: black on light, white on dark; what is written on
it; the red of what went wrong) and its icon, the I-beam, from `scripts/mark.ts`, the mark of the web app's and Android's
icons: iOS's tile edge to edge (iOS rounds it), its dark form the mark alone on nothing (iOS backs it itself), its tinted
form that mark in grey; and the Mac's, an Icon Composer icon (`Invincible/Mac/MacIcon.icon`): the I-beam as one layer, near
black on white, white on near black in the dark, and white for macOS to tint, which draws its tinted and clear forms from
it. Xcode compiles it into the Mac app's `Assets.car` (light, dark and tintable), with a flat `MacIcon.icns` beside it.
macOS shows the form the Mac's Appearance settings ask for ("Icon & widget style"): Dark, Clear or Tinted can follow light
and dark, while Default keeps the light one. The app's mark inside the app (Settings' About, joining, a Mac's
first run) is the I-beam alone in the page's ink (`AppMark`), beside
the INVINCIBLE wordmark (`Wordmark`) where a sidebar begins.
