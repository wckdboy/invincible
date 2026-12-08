/** The files the site reads as text when it is built (Vite's `?raw`: src/pages/install.sh.ts), for the repository's
 * typecheck. (By its own pattern, so Astro's own `*?raw` stands beside it in the site's.) */
declare module "*.sh?raw" {
  const text: string;
  export default text;
}
