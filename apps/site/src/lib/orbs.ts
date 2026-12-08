/*
 * The agents the site shows, each by its part in a run of Wrangler's team workflow (fork/workflows/TEAM.md in
 * amiriteorg/invincible): the planner, the parts of an example task, the integrator and the reviewer. Each is drawn with
 * an agent's glass, the faces Invincible's agents have worn (core's glass.ts), as files:
 * /orbs/<role>-<size>-<light|ink>-<hash>.svg, written by src/pages/orbs/[file].ts and named by their content, so a
 * browser keeps each for good. A page shows the one for its theme (Orb.astro), and downloads only that one. Each role's
 * glass is given in the order they are listed (core's assignGlass): no two share a colour or a shape.
 */
import { createHash } from "node:crypto";
import { assignGlass, type Glass } from "../../../../packages/core/src/glass.ts";
import { agentMarkSvg } from "./mark-svg.ts";

/** The roles the site shows, in a team run's order: the planner, an example task's three parts, the integrator, the reviewer. */
export const AGENTS = ["planner", "api", "client", "docs", "integrator", "reviewer"] as const;
export type Job = (typeof AGENTS)[number];

/** Each role's glass, given in the order the roles are listed, as a node gave agents theirs. */
export const MARKS: Readonly<Record<Job, Glass>> = (() => {
  const given: Glass[] = [];
  for (const job of AGENTS) given.push(assignGlass(job, given));
  return Object.fromEntries(AGENTS.map((job, n) => [job, given[n]!])) as Record<Job, Glass>;
})();

/** The sizes the page draws them at, in CSS pixels. */
export const ORB_SIZES = [72] as const;
export type OrbSize = (typeof ORB_SIZES)[number];

export interface OrbFiles {
  size: number;
  /** For a dark page and for a light one (its colour's forms): each file's address, and its SVG. */
  dark: { href: string; svg: string };
  light: { href: string; svg: string };
}

const made = new Map<string, OrbFiles>();

/** An agent's orb at a size, as its two files. */
export function agentOrb(job: Job, size: OrbSize): OrbFiles {
  const key = `${job}-${size}`;
  let files = made.get(key);
  if (!files) {
    const svg = agentMarkSvg(MARKS[job], size);
    const file = (variant: "light" | "ink", text: string) => ({ href: `/orbs/${key}-${variant}-${createHash("sha256").update(text).digest("hex").slice(0, 10)}.svg`, svg: text });
    files = { size, dark: file("light", svg.dark), light: file("ink", svg.light) };
    made.set(key, files);
  }
  return files;
}

/** Every orb file the site serves. */
export function orbFiles(): { href: string; svg: string }[] {
  return AGENTS.flatMap((job) => ORB_SIZES.flatMap((size) => {
    const files = agentOrb(job, size);
    return [files.dark, files.light];
  }));
}
