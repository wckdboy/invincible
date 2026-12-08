/*
 * What invincible.sh says as fact, in one place, each with the public source it was read from. Invincible is now two
 * projects in repositories of their own (amiriteorg/invincible, amiriteorg/invincible-agent), which this one doesn't
 * hold, so their facts are written here by hand rather than read when the site is built: a fact that changes there
 * (a new Android build, a public TestFlight link, a Mac release, a new benchmark run) changes here, with its source.
 * The pages take every such fact from this file, so swapping one is one edit.
 */
import { execFileSync } from "node:child_process";

/** The site's own address. */
export const SITE = "https://invincible.sh";

const GITHUB = "https://github.com";
/** Invincible Wrangler: the orchestrator, a public fork of T3 Code (MIT, as upstream). */
export const WRANGLER_REPO = `${GITHUB}/amiriteorg/invincible`;
/** Invincible-Agent: the coding-agent harness (Apache-2.0). */
export const AGENT_REPO = `${GITHUB}/amiriteorg/invincible-agent`;
/** Upstream: T3 Code, which Wrangler is derived from. */
export const UPSTREAM_REPO = `${GITHUB}/pingdotgg/t3code`;
/** This site's own source: apps/site of the repository the first Invincible was built in. */
export const SITE_REPO = `${GITHUB}/wckdboy/invincible`;

/** A file on a repository's main branch, as GitHub shows it. */
export const blob = (repo: string, path: string): string => `${repo}/blob/main/${path}`;

/** The sources the pages cite, each a public file. */
export const SOURCE = {
  wranglerReadme: blob(WRANGLER_REPO, ".github/README.md"),
  fork: blob(WRANGLER_REPO, "FORK.md"),
  upstreamReadme: blob(WRANGLER_REPO, "README.md"),
  team: blob(WRANGLER_REPO, "fork/workflows/TEAM.md"),
  prLoop: blob(WRANGLER_REPO, "fork/workflows/pr-loop.ts"),
  macBuild: blob(WRANGLER_REPO, "fork/mac/build.sh"),
  zones: blob(WRANGLER_REPO, "fork/ultra/zone.sh"),
  wranglerLicense: blob(WRANGLER_REPO, "LICENSE"),
  agentReadme: blob(AGENT_REPO, "README.md"),
  agentLicense: blob(AGENT_REPO, "LICENSE"),
  bench: blob(AGENT_REPO, "bench/README.md"),
  tb2Run: blob(AGENT_REPO, "bench/results/tb2-full-20261206.md"),
  benchIndex: blob(AGENT_REPO, "bench/results/index.md"),
  failureMining: blob(AGENT_REPO, "docs/tb2-failure-mining.md"),
  crossModel: blob(AGENT_REPO, "docs/cross-model.md"),
} as const;

/** Where to ask for help: each project's GitHub issues. */
export const ISSUES = {
  wrangler: `${WRANGLER_REPO}/issues`,
  wranglerNew: `${WRANGLER_REPO}/issues/new`,
  agent: `${AGENT_REPO}/issues`,
  agentNew: `${AGENT_REPO}/issues/new`,
} as const;

/** The licences, as each repository's LICENSE says. */
export const LICENSES = { wrangler: "MIT", agent: "Apache-2.0" } as const;

/**
 * The Android app: the newest pre-release of amiriteorg/invincible (`gh release list -R amiriteorg/invincible`, read 8
 * December 2026; its release notes give the version, build, size, ABI and minimum SDK). A newer build goes here.
 */
export const ANDROID = {
  version: "0.2.0",
  build: "202612050355",
  day: "5 December 2026",
  url: `${WRANGLER_REPO}/releases/download/android-202612050355/Invincible-202612050355.apk`,
  notes: `${WRANGLER_REPO}/releases/tag/android-202612050355`,
  /** 106,689,109 bytes. */
  size: "106.7 MB",
  /** minSdk 24. */
  android: "7.0",
  abi: "64-bit ARM (arm64-v8a)",
} as const;
export const RELEASES = `${WRANGLER_REPO}/releases`;

/**
 * The iPhone and iPad app: in TestFlight, for the team's internal testers only (FORK.md, "The phone apps"); iOS 18 or
 * later (apps/mobile's deployment target). When Apple has reviewed a build for outside testers, its public link
 * (https://testflight.apple.com/join/…) goes in `testflight`, and the page offers it.
 */
export const IPHONE = { iOS: "18", testflight: null as string | null } as const;

/**
 * The Mac app: no public release yet. A `v*` tag builds it (.github/workflows/release-mac.yml), signed and notarized,
 * as the run's artifact, not a release anyone can download. When one is published, its address goes in `download`.
 */
export const MAC = { download: null as string | null } as const;

/** Invincible-Agent's install line, and what it needs (its README, "Install"). */
export const AGENT_INSTALL = { command: "npm install -g github:amiriteorg/invincible-agent", needs: "Node.js 22.18 or later, and git" } as const;

/** One harness's result in Terminal-Bench 2.0's 6 December run. */
export interface Tb2Result {
  harness: string;
  /** Passed of 89, a pass after fetching the benchmark's own sources counted as a fail. */
  passed: number;
  /** The same with its infrastructure re-runs swapped in, where it had any. */
  withReruns?: number;
  ours?: true;
}

/**
 * Terminal-Bench 2.0, all 89 tasks, one run per harness, every harness on DeepSeek Flash (deepseek/deepseek-flash):
 * the "Adjusted: any fetch counts as a fail" column of bench/results/tb2-full-20261206.md in amiriteorg/invincible-agent.
 * Terminus 2's first run wasn't valid (the model account ran dry), so its re-run of 7 December stands in for it.
 */
export const TB2 = {
  tasks: 89,
  day: "6 December 2026",
  model: "DeepSeek Flash",
  /** Before the adjustment, Invincible-Agent and Claude Code both passed 73. */
  rawTie: 73,
  results: [
    { harness: "Invincible-Agent", passed: 67, ours: true },
    { harness: "Terminus 2", passed: 66 },
    { harness: "Goose", passed: 65 },
    { harness: "Droid", passed: 64, withReruns: 69 },
    { harness: "Claude Code", passed: 63 },
    { harness: "OpenCode", passed: 59, withReruns: 66 },
    { harness: "dsh", passed: 59 },
  ] satisfies Tb2Result[] as Tb2Result[],
} as const;

/** The commit the site was built from, for its foot; nothing when it isn't built from a checkout. */
export const COMMIT = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
})();
