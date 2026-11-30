/*
 * Where an app may return after your answer (docs/CONNECTED-APPS.md), zod-free so the web app's page holds to it too.
 * Three forms and no more: https; this computer's own address over http (a native app's, at the port it listens on); and
 * one of a short list of apps' own schemes, in one strict form. No scheme is refused by name where it counts: whatever
 * isn't on the list isn't one. (MCP 2026-07-28's own rule is the first two.)
 */

/**
 * The apps' own schemes a redirect may have: none yet. One is added in a reviewed change, with the app's documentation
 * naming it: VS Code's and Zed's client documents, and Cursor's documentation, name https and this computer alone
 * (checked 30 November 2026).
 */
export const APP_SCHEMES: readonly string[] = [];

/** Schemes that are no app's own: a client that names one has its whole registration refused, as a malformed address does. */
const NOT_AN_APP = new Set([
  "javascript", "data", "file", "blob", "about", "vbscript", "ftp", "ws", "wss", "mailto", "tel", "sms", "filesystem",
  "view-source", "intent", "chrome", "chrome-extension", "edge", "moz-extension", "ms-browser-extension", "jar",
  "content", "resource", "res", "http", "https",
]);

/** A loopback redirect, apart from its port: its host as written (no other spelling of it), then everything after the port. */
const LOOPBACK_REDIRECT = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?(\/[^#]*)?$/;

/** Where a redirect returns: a site (https), this computer (http at a loopback address), or an app's own scheme. */
export type Returns = "web" | "this-computer" | "app";

const parsed = (raw: string): URL | null => {
  if (raw.length > 2048 || /[\s\p{Cc}\p{Cf}\\]/u.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
};
const schemeOf = (url: URL): string => url.protocol.slice(0, -1);

/**
 * An https address as a browser writes it back, so what is read of it, checked of it and opened is one place: no slashes but
 * two before its host, its host in no other spelling, no dot segments. (Its host alone may leave out its last slash.)
 */
const asWritten = (raw: string, url: URL): boolean => url.href === raw || url.origin === raw;

/** What is said of an https address a browser would write another way. */
const NOT_AS_WRITTEN = "it isn't written as a browser writes it (https://host/path)";

/** An app's own scheme in its one form: `scheme://host/path`, and a query it may have, exactly as they are written back. */
function strictApp(raw: string, url: URL): boolean {
  if (url.href !== raw || url.port || raw.endsWith("?")) return false;
  const label = (l: string) => /^[a-z0-9-]{1,63}$/.test(l) && !l.startsWith("-") && !l.endsWith("-");
  if (!url.hostname.split(".").every(label)) return false;
  // (Its dot segments are gone from what is written back, so one that had any isn't that; an empty host has no label.)
  const segments = url.pathname.split("/").slice(1);
  if (!segments.length || !segments.every((s) => /^[A-Za-z0-9._~-]+$/.test(s))) return false;
  return /^(\?[A-Za-z0-9._~=&-]+)?$/.test(url.search);
}

/** Whether a client may name this redirect: why not, or null. No fragment, no credentials, no relative form, no wildcard. */
export function redirectProblem(raw: string, schemes: readonly string[] = APP_SCHEMES): string | null {
  const url = parsed(raw);
  if (!url) return "it isn't a whole, plain address";
  const scheme = schemeOf(url);
  if (scheme !== "https" && scheme !== "http" && !schemes.includes(scheme)) return `its scheme (${scheme}:) isn't one this node returns to: an app uses https, or an address on this computer (http://127.0.0.1 with its port)`;
  if (url.hash || raw.includes("#")) return "it has a fragment";
  if (url.username || url.password || /^[a-z]+[a-z0-9+.-]*:\/\/[^/?]*@/i.test(raw)) return "it carries credentials";
  if (raw.includes("*")) return "it has a wildcard";
  if (scheme === "https") return asWritten(raw, url) ? null : NOT_AS_WRITTEN;
  if (scheme === "http") return LOOPBACK_REDIRECT.test(raw) ? null : "plain http is taken only at this computer's own address (localhost, 127.0.0.1, [::1])";
  return strictApp(raw, url) ? null : `an app's own address is ${scheme}://host/path, exactly as it is written back`;
}

/** Whether an authorization may return here: a redirect a client may name, and this computer's at the port it names. */
export function returnProblem(raw: string, schemes: readonly string[] = APP_SCHEMES): string | null {
  const problem = redirectProblem(raw, schemes);
  if (problem) return problem;
  const loopback = LOOPBACK_REDIRECT.exec(raw);
  return loopback && loopback[2] === undefined ? "it names no port on this computer: an app returns to the port it listens on" : null;
}

/**
 * What a client's redirects come to (a registration's, a metadata document's). One with an app's own scheme that isn't
 * on the list, and an https one written another way than a browser does, is left out, named and never used (RFC 7591
 * §3.2.1: what a server registers, its answer says); anything else that can't be one, or nothing left, refuses them all.
 */
export function redirectsKept(uris: readonly string[], schemes: readonly string[] = APP_SCHEMES): { kept: string[]; left: string[]; problem: string | null } {
  const kept: string[] = [];
  const left: string[] = [];
  let why: string | null = null;
  for (const uri of uris) {
    const problem = redirectProblem(uri, schemes);
    if (problem === null) {
      kept.push(uri);
      continue;
    }
    const url = parsed(uri);
    if (!url || (problem !== NOT_AS_WRITTEN && (NOT_AN_APP.has(schemeOf(url)) || schemes.includes(schemeOf(url))))) return { kept: [], left: [], problem };
    left.push(uri);
    why ??= problem;
  }
  return { kept, left, problem: kept.length ? null : (why ?? "it names none") };
}

/** Whether a page may open this at the end (a redirect with the code or the refusal in its query). */
export function mayOpen(to: string, schemes: readonly string[] = APP_SCHEMES): boolean {
  const url = parsed(to);
  if (!url || url.username || url.password) return false;
  const scheme = schemeOf(url);
  if (scheme === "https") return asWritten(to, url);
  if (scheme === "http") return LOOPBACK_REDIRECT.test(to);
  return schemes.includes(scheme) && to.startsWith(`${scheme}://`) && url.hostname !== "";
}

/**
 * Whether an authorization may return to `asked`: one of the redirects its client registered, exactly; or, for a native
 * app's loopback redirect, that same one at another port, which the app takes from its system as it signs in (OAuth 2.1
 * requires any port there: §4.1.2.1 and RFC 8252 §7.3). Its host and everything after the port stay exact, and nothing
 * else of a redirect is loosened.
 */
export function redirectRegistered(registered: readonly string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const at = LOOPBACK_REDIRECT.exec(asked);
  return at !== null && registered.some((uri) => {
    const one = LOOPBACK_REDIRECT.exec(uri);
    return one !== null && one[1] === at[1] && one[3] === at[3];
  });
}

export function returnsOf(raw: string): Returns {
  const url = new URL(raw);
  return url.protocol === "https:" ? "web" : url.protocol === "http:" ? "this-computer" : "app";
}

/** A redirect's place, in short: the host (and port) of a site, or an app's scheme and host. */
export function placeOf(raw: string): string {
  const url = new URL(raw);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : `${url.protocol}//${url.host}`;
}
