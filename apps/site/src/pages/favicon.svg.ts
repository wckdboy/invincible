/* /favicon.svg: the bare silhouette of the glass I, its ink following the tab's mode (src/lib/brand.ts). */
import { FAVICON_SVG } from "../lib/brand.ts";

export const prerender = true;

export function GET(): Response {
  return new Response(FAVICON_SVG, { headers: { "content-type": "image/svg+xml; charset=utf-8" } });
}
