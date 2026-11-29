/*
 * What a model was seen to do when it was checked (packages/agents/src/checks.ts): whether it follows the run
 * loop's command format, reads a screen, and points at the right place on one. Evidence, not a label: the
 * Agents' rule (the best suited takes the task) applies to models too. Recorded in the mind (LWW by model,
 * `model.checked`) and read leniently: a newer node that checks more never makes an older one lose what it knows.
 * Zod-free, so the app reads it as the node does.
 */

export interface ModelCheck {
  /** When it was checked (ms). */
  at: number;
  /** Invincible's revision that checked it. */
  version?: string;
  /** The run loop: of the replies it sent, how many held a command to run (or said DONE or GIVE UP). */
  format?: { replies: number; good: number };
  /** A screenshot's largest heading, read back: right or not, and what it said. */
  reads?: { ok: boolean; said: string };
  /**
   * Places on that screenshot: how many it was asked for, how many of its answers land on them, how far off on average
   * (px), in the space its answers were measured to be in (C1 step 7): the picture's pixels, its own 0 to 1000
   * (per-mille), or a frame of its own (scaled: its places times `scale` are the screen's). None said: pixels, as a
   * check from before spaces were measured asked for them. `picture`: the width and height of the picture they were
   * asked on (a look's, LOOK_PICTURE, since 29 November 2026); none said: the screen's 1280 by 800, as before.
   */
  places?: { targets: number; landed: number; meanErrorPx: number | null; space?: PlaceSpace; scale?: number; picture?: [number, number] };
  /** Each part that could not be done, and why. */
  errors?: string[];
}

/**
 * The picture a look sends its eyes, its width and height (deskd's LOOK, a test holds them the same): the screen at
 * three quarters. A model is checked on one that size (agents' checks.ts), as a frame of its own is its for one size.
 */
export const LOOK_PICTURE = [960, 600] as const;

/** The spaces a model may answer places in. */
export type PlaceSpace = "pixels" | "per-mille" | "scaled";
const SPACES: readonly string[] = ["pixels", "per-mille", "scaled"];
/** The factors a frame of a model's own may be from the screen's pixels. */
const SCALE = { least: 0.25, most: 4 } as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1_000_000;
/** A picture's width and height, each a whole number of pixels. */
const sized = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 100_000);

/** A check as the mind holds it; null when it isn't one. What is malformed in it is dropped, what is extra is kept. */
export function readModelCheck(raw: unknown): ModelCheck | null {
  if (!isObj(raw) || typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  const check: ModelCheck = { ...raw, at: raw.at } as ModelCheck;
  delete check.format;
  delete check.reads;
  delete check.places;
  delete check.errors;
  const { format, reads, places, errors } = raw;
  if (isObj(format) && count(format.replies) && count(format.good) && format.good <= format.replies) check.format = { replies: format.replies, good: format.good };
  if (isObj(reads) && typeof reads.ok === "boolean" && typeof reads.said === "string") check.reads = { ok: reads.ok, said: reads.said.slice(0, 200) };
  if (isObj(places) && count(places.targets) && count(places.landed) && places.landed <= places.targets) {
    // (Places judged in a space that isn't one, or a frame with no factor it could be, measure nothing.)
    const scaled = places.space === "scaled";
    const scale = places.scale;
    const spaced = places.space === undefined || (typeof places.space === "string" && SPACES.includes(places.space));
    const factored = scaled ? typeof scale === "number" && Number.isFinite(scale) && scale >= SCALE.least && scale <= SCALE.most : scale === undefined;
    if (spaced && factored) {
      check.places = {
        targets: places.targets,
        landed: places.landed,
        meanErrorPx: typeof places.meanErrorPx === "number" && Number.isFinite(places.meanErrorPx) ? places.meanErrorPx : null,
        ...(places.space !== undefined ? { space: places.space as PlaceSpace } : {}),
        ...(scaled ? { scale: scale as number } : {}),
        ...(sized(places.picture) ? { picture: [places.picture[0], places.picture[1]] as [number, number] } : {}),
      };
    }
  }
  if (Array.isArray(errors)) {
    const said = errors.filter((e): e is string => typeof e === "string").map((e) => e.slice(0, 300));
    if (said.length) check.errors = said.slice(0, 8);
  }
  if (typeof raw.version !== "string") delete check.version;
  return check;
}

/** It follows the run loop's format: at least four replies in five held a command. null: not checked. */
export const followsFormat = (check: ModelCheck | null): boolean | null =>
  check?.format && check.format.replies ? check.format.good / check.format.replies >= 0.8 : null;

/**
 * The space an agent's eyes answer places in, as `desktop look` is told it (--space), to put them in the screen's
 * pixels: per-mille, or scaled:<factor>; null for the picture's own pixels, which deskd gives back from the picture's
 * size. A frame of its own is the model's for the size it was seen on: one seen on another than a look's (every check
 * before 29 November 2026 was on the screen's 1280 by 800) says nothing of a look, which is given none (checkFacts
 * says to check it again).
 */
export function eyesSpaceOf(check: ModelCheck | null): string | null {
  if (check?.places?.space === "per-mille") return "per-mille";
  if (check?.places?.space === "scaled" && check.places.scale && onALook(check)) return `scaled:${check.places.scale}`;
  return null;
}

/** Its places were asked on a picture of a look's size. */
const onALook = (check: ModelCheck): boolean => check.places?.picture?.[0] === LOOK_PICTURE[0] && check.places?.picture?.[1] === LOOK_PICTURE[1];

/** It read the screen's heading right. null: not checked. */
export const readsScreens = (check: ModelCheck | null): boolean | null => (check?.reads ? check.reads.ok : null);

/** Every place it was asked for, it answered on its target: a click there would land. null: not checked. */
export const placesClicks = (check: ModelCheck | null): boolean | null =>
  check?.places && check.places.targets ? check.places.landed === check.places.targets : null;

/** What a check found, a phrase each, in the words the terminal and the app use. */
export function checkFacts(check: ModelCheck): string[] {
  const facts: string[] = [];
  if (check.format) facts.push(`commands in ${check.format.good} of ${check.format.replies} replies`);
  if (check.reads) facts.push(check.reads.ok ? "reads a screen" : `misreads a screen (said: ${check.reads.said.slice(0, 60)})`);
  if (check.places) {
    const seen = check.places.picture ?? [1280, 800];
    const stale = onALook(check) ? "" : ` on a ${seen[0]} by ${seen[1]} picture: a look's is ${LOOK_PICTURE[0]} by ${LOOK_PICTURE[1]}, so check it again`;
    const space = check.places.space === "per-mille" ? ", its places in 0 to 1000" : check.places.space === "scaled" ? `, its places in a frame of its own (×${check.places.scale} to the screen's)${stale}` : "";
    facts.push(`${check.places.landed} of ${check.places.targets} clicks land${check.places.meanErrorPx === null ? "" : ` (${Math.round(check.places.meanErrorPx)} px off on average)`}${space}`);
  }
  for (const error of check.errors ?? []) {
    const at = error.indexOf(":");
    facts.push(at > 0 ? `could not check ${error.slice(0, at)}:${error.slice(at + 1)}` : `could not check: ${error}`);
  }
  return facts;
}

/**
 * The model that looks at an agent's screen: the first one named for the role (`eyes`) that can be used there; with
 * none named, the checked model that reads the screen and whose clicks all land, nearest the mark. Evidence chooses.
 */
export function chooseEyes(named: readonly string[], checks: readonly { ref: string; check: ModelCheck }[], usable: (ref: string) => boolean): string | null {
  if (named.length) return named.find(usable) ?? null;
  const seeing = checks.filter(({ ref, check }) => placesClicks(check) === true && readsScreens(check) !== false && usable(ref));
  seeing.sort((a, b) => (a.check.places!.meanErrorPx ?? 0) - (b.check.places!.meanErrorPx ?? 0) || a.ref.localeCompare(b.ref));
  return seeing[0]?.ref ?? null;
}
