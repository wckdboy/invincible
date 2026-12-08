/*
 * /install.sh: the notice that the one-line installer is retired (src/install-retired.sh), written into the site when
 * it is built. The Worker hands it to `curl -fsSL https://invincible.sh | bash` and to /install (src/worker.ts): it
 * installs nothing, says where Invincible went, and exits 1.
 */
import notice from "../install-retired.sh?raw";

export const prerender = true;

export function GET(): Response {
  return new Response(notice, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
