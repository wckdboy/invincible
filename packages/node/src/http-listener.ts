/*
 * Every HTTP listener of the product's: the node's ports, its admin socket and its sandboxes' gateway, and inv's own for a
 * sign-in's return. This is the one place that calls Bun.serve (bench/http-listeners.test.ts holds that), since what Bun
 * does of itself is no listener's of a node's to do: it is in development unless told otherwise, and answers a request
 * that failed with its development page, the failure's words, the lines of source around it and the paths of the files,
 * to anyone who can connect (the final review of A2A's server, M3, 30 November 2026: a request with no Host did it).
 */

/** What serves a listener's requests, as Bun's own server is. */
export type HttpServer = ReturnType<typeof Bun.serve>;

/** A listener, at an address and port of this machine's or at a Unix socket. */
export type HttpListener = ({ hostname: string; port: number; idleTimeout?: number } | { unix: string }) & {
  maxRequestBodySize?: number;
  fetch(req: Request, server: HttpServer): Response | Promise<Response>;
};

/** The longest a failure's own words are said. */
const SAID_MOST = 300;

/** A failure in one line of its own words, if it has any. */
function inOneLine(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error).replace(/[\s\p{C}]+/gu, " ").slice(0, SAID_MOST);
  } catch {
    return "a failure with no words";
  }
}

/**
 * Serve `listener`. A request no address can be read from (a Host that is none, or none at all under HTTP/1.0: Bun's
 * `req.url` is then no URL) is a 400 before its `fetch` is asked anything. One its `fetch` failed on is a 500 with nothing
 * in it, whatever failed, and is `said` once, in a line.
 */
export function serveHttp(listener: HttpListener, said: (line: string) => void): HttpServer {
  const server: HttpServer = Bun.serve({
    ...(listener as { hostname: string; port: number }),
    development: false,
    // (Out of development Bun lets any listener that asks to share the port share it, unless told not to: the port is this
    // listener's alone, or it doesn't listen.)
    reusePort: false,
    fetch: (req, server) =>
      URL.canParse(req.url)
        ? listener.fetch(req, server)
        : Response.json({ error: "bad request" }, { status: 400, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } }),
    error(error) {
      try {
        said(`error: a request to ${"unix" in listener ? listener.unix : `${listener.hostname}:${server.port}`} failed, and was answered 500: ${inOneLine(error)}`);
      } catch {
        // (It can't be said: it is answered all the same.)
      }
      return new Response(null, { status: 500 });
    },
  });
  return server;
}
