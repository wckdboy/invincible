/* /brand/glass-i-ice.svg: the bar's I on a 1x screen, the silhouette in ice in the glass files' box (src/lib/brand.ts). */
import { NAV_SILHOUETTE_SVG } from "../../lib/brand.ts";

export const prerender = true;

export function GET(): Response {
  return new Response(NAV_SILHOUETTE_SVG, { headers: { "content-type": "image/svg+xml; charset=utf-8" } });
}
