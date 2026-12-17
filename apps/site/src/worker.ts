/*
 * invincible.sh's one piece of code. `curl -fsSL https://invincible.sh | bash` asks for the page itself, so the root
 * answers a command-line fetch (curl, wget) with /install.sh and a browser with the page; /install is /install.sh for
 * anyone, as text. /install.sh was the installer of the first Invincible; it is now the notice that the installer is
 * retired (src/install-retired.sh), which installs nothing and exits 1, so a shell that runs the old line is told where
 * Invincible went and stops, never handed a page to run. Every other path never reaches this: Cloudflare serves it from
 * dist/ (wrangler.jsonc).
 */

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** What a shell fetches with. A browser, a link preview or a crawler gets the page. */
const SHELL = /^(curl|wget)\//i;

const TEXT = {
  "content-type": "text/plain; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "public, max-age=300",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const shell = SHELL.test(request.headers.get("user-agent") ?? "");
    if (url.pathname !== "/install" && !shell) return vary(await env.ASSETS.fetch(request));

    const script = await env.ASSETS.fetch(new Request(new URL("/install.sh", url), { method: "GET" }));
    if (!script.ok) {
      // `bash` would run whatever came back, so say so in words it shows and stops at.
      return new Response("echo 'invincible.sh: this one-line installer is retired, and nothing was installed. See https://invincible.sh' >&2; exit 1\n", { status: 503, headers: { ...TEXT, "cache-control": "no-store" } });
    }
    const headers = new Headers(TEXT);
    if (url.pathname === "/") headers.set("vary", "user-agent");
    return new Response(request.method === "HEAD" ? null : script.body, { status: 200, headers });
  },
};

/** The root's page differs by who asks, so no cache keeps one answer for everyone. */
function vary(response: Response): Response {
  const page = new Response(response.body, response);
  page.headers.append("vary", "user-agent");
  return page;
}
