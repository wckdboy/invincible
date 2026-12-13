/*
 * Invincible's mark on invincible.sh: the owner's glass I-beam, as the apps carry it. Its rules are the fork's
 * fork/brand/brand.mjs (github.com/amiriteorg/invincible, read at 057ad818d1, 13 December 2026), and this is the one
 * place the site writes them down:
 *  - the glass I (fork/brand/glass-i-mark.png) wherever it is drawn larger than SILHOUETTE_MAX px: the bar on a screen of
 *    2x and up, and the first screen's centrepiece. Its files are made by scripts/brand.ts and committed (public/brand/);
 *  - at SILHOUETTE_MAX px and below, the I's silhouette (MARK_PATH) instead, as the glass turns to mush there: a tab's
 *    icon, the bar on a 1x screen, the server in the map;
 *  - the touch icon is the glass on the matte tile (public/apple-touch-icon.png, also by scripts/brand.ts).
 */

/** At this many device pixels and below, the silhouette stands in for the glass (brand.mjs SILHOUETTE_MAX). */
export const SILHOUETTE_MAX = 48;

/** The I's silhouette, traced from the glass (brand.mjs MARK_PATH), in the 100-unit box the I sits in, 72 tall. */
export const MARK_PATH =
  "M23.3 14L76.7 14L77.8 14.5L78.1 15.4L78.1 31.8L77.8 32.5L74.3 35.1L60.8 35.1L59.5 35.5L58.7 36.2L58.7 60.6L58.8 64.5L59.3 65.1L60.1 65.5L74.3 65.6L77.9 67.8L78.2 75.4L78 85.3L76.8 86L63.1 86.1L23.2 86L22.2 85.5L21.9 84.9L21.9 68.3L22.2 67.6L25.7 65.6L39.6 65.5L41 64.8L41.3 63.8L41.2 36L39.3 35.1L25.7 35.1L22.1 32.5L21.9 15.3L22.5 14.3L23.2 14Z";
/** MARK_PATH's box: x, y, width, height (brand.mjs MARK_VIEWBOX). */
export const MARK_BOX = [21.5, 13.5, 57, 73] as const;

/** The silhouette's colour, a cool light silver (brand.mjs ICE, [233, 238, 245]). */
export const ICE = "#e9eef5";
/** The page's graphite, and the silhouette's ink in a light browser tab, where ice would vanish. */
export const GRAPHITE = "#141619";

/**
 * The glass I's files (scripts/brand.ts): each 4:5, the I 94% of its height, so the silhouette drawn in the same box
 * (GLASS_BOX) lines up with it.
 */
export const GLASS = { ratio: 0.8, scale: 0.94 } as const;
/** The first screen's I: its widths, 240, 420 and 540 px tall on a phone, a tablet and a desktop, at 1x to 3x. */
export const HERO_WIDTHS = [192, 336, 432, 576, 672, 864] as const;
/** The bar's I, 40 px tall: glass at 2x and 3x (64 and 96 px wide); a 1x screen shows the silhouette. */
export const NAV_WIDTHS = [64, 96] as const;

/** The box the silhouette sits in, centred and scaled as the glass I sits in its file: x, y, width, height. */
export const GLASS_BOX = (() => {
  const height = 72 / GLASS.scale, width = height * GLASS.ratio;
  return [50 - width / 2, 50 - height / 2, width, height].map((n) => +n.toFixed(2)) as [number, number, number, number];
})();

/** The silhouette alone as an SVG in a box (`x y w h`), filled `light`, or `dark` where the page asks for it. */
function silhouetteSvg(box: readonly number[], light: string, dark?: string): string {
  const style = dark ? `<style>path{fill:${light}}@media (prefers-color-scheme:dark){path{fill:${dark}}}</style>` : "";
  const fill = dark ? "" : ` fill="${light}"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.join(" ")}">${style}<path${fill} d="${MARK_PATH}"/></svg>`;
}

/**
 * A browser tab's icon: the bare silhouette, no ground (the owner's word, 28 November 2026: "light/dark mode, preferred
 * bare I-beam logo/no background"), ice in a dark tab and graphite in a light one, in a square box.
 */
export const FAVICON_SVG = (() => {
  const [x, y, w, h] = MARK_BOX, side = Math.max(w, h);
  return silhouetteSvg([x + w / 2 - side / 2, y + h / 2 - side / 2, side, side], GRAPHITE, ICE);
})();

/** The bar's I on a 1x screen: the silhouette in ice, in the glass files' box. */
export const NAV_SILHOUETTE_SVG = silhouetteSvg(GLASS_BOX, ICE);

/** A `srcset` of a glass file at its widths. */
export const srcset = (name: string, widths: readonly number[], ext: "avif" | "webp"): string => widths.map((w) => `/brand/${name}-${w}.${ext} ${w}w`).join(", ");
/** The same, by pixel density: the first width at 2x, the next at 3x. */
export const densities = (name: string, widths: readonly number[], ext: "avif" | "webp"): string => widths.map((w, n) => `/brand/${name}-${w}.${ext} ${n + 2}x`).join(", ");
