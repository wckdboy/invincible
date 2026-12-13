#!/usr/bin/env bun
/*
 * The glass I-beam's files for invincible.sh, made from the owner's mark as the apps take it: the fork's
 * fork/brand/glass-i-mark.png (2000 px RGBA) and fork/brand/brand.mjs (its tile, MARK_SCALE, the silhouette and the rule
 * that at SILHOUETTE_MAX px and below the silhouette stands in for the glass), in github.com/amiriteorg/invincible. Run by
 * hand when the mark changes, never by the build; what it writes is committed (public/brand/, and the icons in public/).
 *
 *   bun scripts/brand.ts --brand <a folder holding brand.mjs and glass-i-mark.png>
 *
 * e.g. `git -C <fork> show <commit>:fork/brand/brand.mjs > <dir>/brand.mjs`, and the same for glass-i-mark.png. Needs
 * ImageMagick 7 with AVIF and WebP (`magick`) and pngquant.
 *
 * Writes:
 *  - public/brand/glass-i-<w>.{avif,webp}, the hero's I at each width it is drawn at, 1x to 3x, and glass-i-432.png
 *    for a browser that takes neither; each 4:5, the I 94% of its height (HERO in src/lib/brand.ts says the same);
 *  - public/brand/glass-i-nav-<w>.{avif,webp,png}, the bar's I at 2x and 3x (1x screens show the silhouette, as the
 *    rule says: 40 px of glass is mush);
 *  - public/apple-touch-icon.png, the glass I on the matte tile, square (iOS rounds it);
 *  - public/icon-64.png, the ice silhouette on the tile, rounded, for a browser that takes no SVG icon;
 *  - public/og.png, a link's preview: the glass I lit on graphite, 1200 × 630.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawned } from "../../../bench/spawned.ts";

const at = Bun.argv.indexOf("--brand");
const from = at > 0 ? Bun.argv[at + 1] : undefined;
if (!from) throw new Error("usage: bun scripts/brand.ts --brand <folder with brand.mjs and glass-i-mark.png>");
const brand = await import(resolve(from, "brand.mjs"));
const SITE = resolve(import.meta.dir, "..");
const OUT = join(SITE, "public/brand");
mkdirSync(OUT, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "site-brand-"));

/** The image's width over its height, and the I's height in it (src/lib/brand.ts's HERO has the same numbers). */
const RATIO = 0.8, SCALE = 0.94;
/** The hero's widths: 240, 420 and 540 px tall on a phone, a tablet and a desktop, at 1x to 3x (the browser picks). */
const HERO_WIDTHS = [192, 336, 432, 576, 672, 864];
/** The bar's I: 40 px tall, at 2x and 3x. */
const NAV_WIDTHS = [64, 96];

async function run(cmd: string[]): Promise<void> {
  const done = await spawned(cmd, { timeout: 120_000 });
  if (!done.success) throw new Error(`${cmd.join(" ")}: ${done.stderr.toString()}`);
}

/** The glass I alone on nothing, `width` wide and width/RATIO tall, as a PNG file in the work folder. */
async function glass(width: number): Promise<string> {
  const side = Math.round(width / RATIO);
  const square = join(work, `square-${side}.png`), cut = join(work, `glass-${width}.png`);
  writeFileSync(square, brand.png(side, brand.drawIcon(side, { ground: "none", mark: "glass", scale: SCALE })));
  await run(["magick", square, "-gravity", "center", "-crop", `${width}x${side}+0+0`, "+repage", "-strip", cut]);
  return cut;
}

async function encode(png: string, name: string, { avif = 42, webp = 70 } = {}): Promise<void> {
  await run(["magick", png, "-quality", String(avif), "-define", "heic:speed=2", join(OUT, `${name}.avif`)]);
  await run(["cwebp", "-quiet", "-q", String(webp), "-alpha_q", "70", "-m", "6", png, "-o", join(OUT, `${name}.webp`)]);
}

async function pngOut(png: string, file: string): Promise<void> {
  await run(["pngquant", "--force", "--quality=70-95", "--speed=1", "--strip", "--output", file, png]);
}

try {
  for (const width of HERO_WIDTHS) {
    const png = await glass(width);
    await encode(png, `glass-i-${width}`);
    if (width === 432) await pngOut(png, join(OUT, "glass-i-432.png"));
  }
  for (const width of NAV_WIDTHS) {
    const png = await glass(width);
    await encode(png, `glass-i-nav-${width}`, { avif: 60, webp: 82 });
    if (width === 64) await pngOut(png, join(OUT, "glass-i-nav-64.png"));
  }

  // The touch icon: the glass on the matte tile, its full square (iOS cuts its own corners), as the apps' icon is drawn.
  const touch = join(work, "touch.png");
  writeFileSync(touch, brand.png(180, brand.drawIcon(180, { ground: "tile", mark: "glass" })));
  await pngOut(touch, join(SITE, "public/apple-touch-icon.png"));

  // A tab's raster icon: at this size the silhouette, in ice, on the tile with the apps' corner.
  const small = join(work, "icon-64.png");
  writeFileSync(small, brand.png(64, brand.drawIcon(64, { shape: { inset: 0, radius: brand.RADIUS }, ground: "tile", mark: "silhouette" })));
  await pngOut(small, join(SITE, "public/icon-64.png"));

  // A link's preview: graphite lit from above, the glass I in the middle, 62% of the height.
  const mark = join(work, "og-mark.png");
  writeFileSync(mark, brand.png(630, brand.drawIcon(630, { ground: "none", mark: "glass", scale: 0.62 })));
  // Not quantized: a palette bands the graphite's long gradient. A shared link fetches it, never the page.
  await run([
    "magick", "-size", "1200x630", "gradient:#2a2e33-#0e0f12",
    "(", "-size", "1200x630", "radial-gradient:#6b737c-#000000", "-evaluate", "multiply", "0.55", ")",
    "-compose", "screen", "-composite",
    mark, "-gravity", "center", "-compose", "over", "-composite",
    "-strip", "-alpha", "off", "-depth", "8", "-define", "png:compression-level=9", `PNG24:${join(SITE, "public/og.png")}`,
  ]);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`brand: written to ${OUT} and public/ (apple-touch-icon.png, icon-64.png, og.png)`);
