import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { GLASS_FINISH, GLASS_RAMPS, GLASS_SHAPES, glassFinish } from "../../../packages/core/src/glass.ts";
import { agentMarkSvg } from "../src/lib/mark-svg.ts";
import { FAVICON_SVG, GLASS, GLASS_BOX, GRAPHITE, HERO_WIDTHS, ICE, MARK_BOX, MARK_PATH, NAV_SILHOUETTE_SVG, NAV_WIDTHS } from "../src/lib/brand.ts";
import { AGENTS, agentOrb, MARKS, orbFiles } from "../src/lib/orbs.ts";

/*
 * What invincible.sh draws when it is built: the agents' marks (their glass, from core's numbers, written as SVG), and
 * the glass I-beam's silhouette (src/lib/brand.ts); and the glass I's files, made by scripts/brand.ts and committed, each
 * the size the page says it is.
 */

const SITE = resolve(import.meta.dir, "..");

const PUBLIC = join(SITE, "public");

/** A PNG's width and height (its IHDR). */
function pngSize(bytes: Uint8Array): [number, number] {
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return [view.getUint32(16), view.getUint32(20)];
}

/** An AVIF's width and height (its first `ispe` box). */
function avifSize(bytes: Uint8Array): [number, number] {
  const at = Buffer.from(bytes).indexOf("ispe");
  expect(at).toBeGreaterThan(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return [view.getUint32(at + 8), view.getUint32(at + 12)];
}

/** A WebP's canvas (its VP8X chunk, which a WebP with alpha has). */
function webpSize(bytes: Uint8Array): [number, number] {
  expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe("VP8X");
  const u24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
  return [u24(24) + 1, u24(27) + 1];
}

const read = (path: string) => new Uint8Array(readFileSync(join(PUBLIC, path)));

describe("the agents' marks: their glass, as SVG", () => {
  test("each job's, the same every time, drawn for a dark page and a light one: core's shape in its ramp, with its blur", () => {
    for (const job of AGENTS) {
      const a = agentMarkSvg(MARKS[job], 72), b = agentMarkSvg(MARKS[job], 72);
      expect(a).toEqual(b);
      expect(a.dark).not.toBe(a.light);
      const shape = GLASS_SHAPES[MARKS[job].shape]!, ramp = GLASS_RAMPS[MARKS[job].color]!;
      for (const [svg, theme] of [[a.dark, "dark"], [a.light, "light"]] as const) {
        expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="72" height="72">');
        // It refers to nothing outside itself: no script, no style, no link, and a paint only of its own.
        expect(svg).not.toMatch(/NaN|Infinity|undefined|<script|<foreignObject|<style|href=/);
        for (const ref of svg.match(/url\([^)]*\)/g) ?? []) expect(ref).toMatch(/^url\(#[a-z]\)$/);
        // Its shape four times at 72 (its blur, its lit edge and its depth, and itself), in its ramp's colours for that page.
        expect(svg.split(`d="${shape.d}"`).length - 1).toBe(4);
        for (const colour of Object.values(ramp[theme])) expect(svg).toContain(colour);
        // Its finish as the app draws it (core's GLASS_FINISH): its edge and depth along the one light, at the page's
        // opacity, and its sheen across it.
        const finish = glassFinish(ramp);
        expect(svg).toContain(`transform="translate(${finish.edge.offset.join(" ")})" opacity="${finish.edge.opacity[theme]}"`);
        expect(svg).toContain(`transform="translate(${finish.depth.offset.join(" ")})" opacity="${finish.depth.opacity[theme]}"`);
        expect(svg).toContain(`<linearGradient id="s" x1="${finish.sheen.from[0] / 100}" y1="${finish.sheen.from[1] / 100}" x2="${finish.sheen.to[0] / 100}" y2="${finish.sheen.to[1] / 100}">`);
        for (const [offset, weight] of GLASS_FINISH.sheen.stops) expect(svg).toContain(`<stop offset="${offset}" stop-color="${finish.sheen.color[theme]}" stop-opacity="${+(weight * finish.sheen.opacity[theme]).toFixed(4)}"/>`);
      }
    }
  });

  test("each in its own colour and shape, as a node gives them: no two jobs' marks are the same drawing", () => {
    expect(new Set(AGENTS.map((job) => MARKS[job].color)).size).toBe(AGENTS.length);
    expect(new Set(AGENTS.map((job) => MARKS[job].shape)).size).toBe(AGENTS.length);
    const drawings = AGENTS.map((job) => agentMarkSvg(MARKS[job], 72).light);
    expect(new Set(drawings).size).toBe(AGENTS.length);
  });

  test("their files are named by what is in them, so a browser may keep each for good", () => {
    const files = orbFiles();
    expect(files).toHaveLength(AGENTS.length * 2);
    for (const { href, svg } of files) {
      expect(href).toMatch(/^\/orbs\/[a-z]+-72-(light|ink)-[0-9a-f]{10}\.svg$/);
      const job = href.split("/")[2]!.split("-")[0]! as (typeof AGENTS)[number];
      expect(svg).toBe(href.includes("-light-") ? agentMarkSvg(MARKS[job], 72).dark : agentMarkSvg(MARKS[job], 72).light);
    }
    expect(agentOrb(AGENTS[0], 72)).toBe(agentOrb(AGENTS[0], 72));
  });
});

describe("the glass I-beam, its silhouette and the icons", () => {
  test("the silhouette is written once, in src/lib/brand.ts: nothing else on the site spells it out", () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
    const text = (path: string) => (/\.(avif|webp|png|woff2)$/.test(path) ? "" : readFileSync(path, "utf8"));
    const spelled = [...walk(join(SITE, "src")), ...walk(PUBLIC), ...walk(join(SITE, "scripts"))].filter((path) => text(path).includes(MARK_PATH.slice(0, 40)));
    expect(spelled.map((path) => relative(SITE, path))).toEqual(["src/lib/brand.ts"]);
  });

  // The owner's word (28 November 2026): "what ever makes it look the best, light/dark mode, preferred bare I-beam
  // logo/no background". A tab's icon can follow the mode, so it does: ice where the tab is dark, graphite where light.
  test("a tab's icon: the bare silhouette in a square, graphite in a light tab and ice in a dark one", () => {
    expect(FAVICON_SVG).toContain(`<path d="${MARK_PATH}"/>`);
    expect(FAVICON_SVG).toContain(`path{fill:${GRAPHITE}}`);
    expect(FAVICON_SVG).toContain(`@media (prefers-color-scheme:dark){path{fill:${ICE}}}`);
    expect(FAVICON_SVG).not.toMatch(/<rect|background/);
    const [, , w, h] = /viewBox="([^"]+)"/.exec(FAVICON_SVG)![1]!.split(" ").map(Number);
    expect(w).toBe(h);
    expect(w).toBe(Math.max(MARK_BOX[2], MARK_BOX[3]));
  });

  test("the bar's I on a 1x screen: the silhouette in ice, in the glass files' own box, so the two line up", () => {
    expect(NAV_SILHOUETTE_SVG).toContain(`<path fill="${ICE}" d="${MARK_PATH}"/>`);
    expect(NAV_SILHOUETTE_SVG).toContain(`viewBox="${GLASS_BOX.join(" ")}"`);
    // The I is 72 of the box's 100 units, and its file's I is GLASS.scale of the file's height, in a GLASS.ratio box.
    expect(GLASS_BOX[3]).toBeCloseTo(72 / GLASS.scale, 1);
    expect(GLASS_BOX[2] / GLASS_BOX[3]).toBeCloseTo(GLASS.ratio, 2);
  });

  test("the glass I's files: every width the page asks for, in AVIF and WebP, each the 4:5 box its <img> declares", () => {
    for (const [name, widths] of [["glass-i", HERO_WIDTHS], ["glass-i-nav", NAV_WIDTHS]] as const) {
      for (const width of widths) {
        const box: [number, number] = [width, Math.round(width / GLASS.ratio)];
        expect(avifSize(read(`brand/${name}-${width}.avif`))).toEqual(box);
        expect(webpSize(read(`brand/${name}-${width}.webp`))).toEqual(box);
      }
    }
    // The fallbacks, for a browser that takes neither: the sizes GlassI.astro's <img> elements name, at 1x and 2x.
    expect(pngSize(read("brand/glass-i-432.png"))).toEqual([432, 540]);
    expect(pngSize(read("brand/glass-i-nav-64.png"))).toEqual([64, 80]);
    // Light enough for a first screen: the largest the page can fetch, as AVIF, under 40 KB; no PNG of the glass over 100 KB.
    expect(read(`brand/glass-i-${HERO_WIDTHS.at(-1)}.avif`).length).toBeLessThan(40 * 1024);
    for (const name of readdirSync(join(PUBLIC, "brand")).filter((n) => n.endsWith(".png"))) expect(read(`brand/${name}`).length).toBeLessThan(100 * 1024);
  });

  test("the icons: a tab's for a browser that takes no SVG, iOS's touch icon, a link's preview, at their sizes", () => {
    expect(pngSize(read("icon-64.png"))).toEqual([64, 64]);
    expect(pngSize(read("apple-touch-icon.png"))).toEqual([180, 180]);
    expect(pngSize(read("og.png"))).toEqual([1200, 630]);
  });
});
