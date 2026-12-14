# invincible.sh

The project's site: what Invincible is now (Invincible Wrangler, the orchestrator, and Invincible-Agent, the harness),
what each can be had as today, and the pages the apps' store listings link to. Astro's static pages and one small
Cloudflare Worker. It is its own project with its own lockfile, so an install of Invincible never brings its tools.

```sh
bun install
bun run check        # built (dist/), what it would serve checked (scripts/check.ts), then its tests
bun run preview      # built, and served by wrangler dev at http://127.0.0.1:8787, as Cloudflare would serve it
bun scripts/measure.ts --shots <dir>   # against the preview: first load, weight, and screenshots at 390 and 1440 px
```

## What it serves

| Path | What |
|---|---|
| `/` | The page, to a browser: Wrangler, its workflows and bots, Invincible-Agent, its Terminal-Bench results, how to set it up, and the downloads that exist. To `curl` and `wget`, `/install.sh` (`src/worker.ts`, the one path besides `/install` that runs the Worker) |
| `/privacy` | The iPhone and iPad app's privacy policy, from `src/content/privacy.md`: static HTML with no script, as the app's in-app viewer runs none. A draft for the owner while its front matter says `draft: true` |
| `/support` | Where to get help, from `src/content/support.md` |
| `/install`, `/install.sh` | The notice that the one-line installer of the first Invincible is retired (`src/install-retired.sh`): it installs nothing, says where Invincible went, and exits 1 |
| `/mac/appcast.xml` | The first Invincible's Mac app's update feed, as its release script last wrote it |
| `/android/latest.json` | The first Invincible's Android app's newest build, read by that app for updates |
| `/orbs/*.svg` | The agents' glass, as the faces of a team run's roles, named by their content |
| `/favicon.svg`, `/icon-64.png`, `/apple-touch-icon.png`, `/og.png` | The mark, as a tab, a Home Screen and a link's preview show it |
| `/brand/*` | The glass I-beam, at each width the page draws it (`scripts/brand.ts`) |
| `/fonts/OFL.txt` | Archivo's licence |

## Where what it says comes from

Invincible's two projects live in repositories of their own (github.com/amiriteorg/invincible and
github.com/amiriteorg/invincible-agent), which this one doesn't hold, so what the pages say of them is written once, in
`src/lib/facts.ts`, each fact beside the public file it was read from: the fork's README and FORK.md, its workflows'
TEAM.md and pr-loop.ts, Invincible-Agent's README and its `bench/results`, and the releases. A fact that changes there (a
new Android build, a public TestFlight link in `IPHONE.testflight`, a Mac release in `MAC.download`, a new benchmark run)
changes there, with its source. The privacy policy and support page are Markdown in `src/content/`, so their words can be
swapped whole; a `<mark class="todo">` in them is a part the owner has yet to fill in, and shows as one.

## The look

Graphite and glass, after tetragon.sh: a near-black graphite page, frosted glass where something is framed or pressed
(the floating bar, the panels, the commands), cool ice-grey type, large tight Archivo for display, quiet small-caps labels,
corner ticks, and one pale glacier tint for focus. The owner's glass I-beam, lit, stands on the first screen. The agents'
glass is the only colour, each its own; red is kept for a real failure. One theme, dark. Nothing moves at rest, and with
reduced motion not even a hover fades.

- **The mark** is the owner's glass I-beam, by the rules of the fork's `fork/brand/brand.mjs`, written down once in
  `src/lib/brand.ts`: the glass wherever it is drawn larger than 48 device pixels (the first screen, the bar on a screen
  of 2x and up), its silhouette at 48 and below (a tab's icon, the bar on a 1x screen, the map's server), the glass on
  the matte tile as iOS's touch icon. The glass I's files (`public/brand/`, `public/apple-touch-icon.png`,
  `public/icon-64.png`, `public/og.png`) are made by hand from the fork's `glass-i-mark.png` with `scripts/brand.ts` and
  committed: AVIF, WebP and a PNG for a browser that takes neither, at each width the page draws them, 1x to 3x. A test
  holds each file to the size the page declares.
- **The agents' glass** is core's (`packages/core/src/glass.ts`), drawn when the site is built as SVG
  (`src/lib/mark-svg.ts`); the page shows the form drawn for a dark page.
- **Type** is Archivo (SIL Open Font License, served beside it as `/fonts/OFL.txt`), cut to the characters the pages use,
  its weight from 400 to 820 and its width from 100% to 125% (`src/fonts/archivo.woff2`), `font-display: optional`,
  preloaded, with fallbacks sized to its text and to its wide display cut.
- **Its weight** is held to a budget by the check: what a first visit fetches, as brotli, the largest image each picture
  can fetch included (`BUDGET` in `scripts/check.ts`). The check also fails on an image without its width and height.

## Safety

A strict Content-Security-Policy (`public/_headers`): no inline script or style, nothing from elsewhere. The orbs are
the one exception, and a narrow one: a dark page's orb adds its light with one inline style (`mix-blend-mode`, which SVG
has no attribute for), so `/orbs/*` is served with a policy that allows inline style and nothing else; the check fails
on an orb that could run or fetch anything. It fails on an `/install.sh` that does more than say the installer is retired
and exit 1, and on a missing `/privacy` or `/support`. It also fails on anything private in what the site serves (a
tailnet's name or address, a private address, an email address, a path on the machine that built it); the owner's own
list is the forge's secret sweep, in CI.

## Deploying

Nothing deploys from a checkout. CI's `deploy-site` job does, on GitHub alone, on a push to main, after every job that
runs there has passed, and only with the `CLOUDFLARE_API_TOKEN` secret set (scoped to this Worker; its account in
`CLOUDFLARE_ACCOUNT_ID` beside it). Without the token it says so and does nothing. Until that secret is set, a release
of the site is deployed by hand from a clean checkout of main (`bun run deploy` here, with the owner's `wrangler` login),
as it first was on 26 November 2026, on the owner's word ("Also update the webpage invincible.sh", then "Yes deploy").
The Worker is `invincible-site`, on `invincible.sh` alone: `www.invincible.sh` belongs to the account's www-redirect
Worker, which sends it on here (301). Cloudflare keeps each version, so `wrangler rollback` puts the last one back.
