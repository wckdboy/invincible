import { type NetConnectOpts, connect } from "node:net";

/*
 * Bytes to a listener as they are, for what no HTTP client sends: a request whose Host is no host. What it answered comes
 * back whole, its head and its body.
 */

export interface RawAnswer {
  status: number;
  /** Its head, each line of it. */
  head: string;
  body: string;
}

/** What `at` answers to `bytes`, once it closes (each request here asks it to). */
export function raw(at: NetConnectOpts, bytes: string): Promise<RawAnswer> {
  return new Promise((done, failed) => {
    let got = "";
    const socket = connect(at, () => socket.write(bytes, "latin1"));
    socket.setTimeout(5_000, () => {
      socket.destroy();
      failed(new Error(`no whole answer to ${JSON.stringify(bytes.slice(0, 80))} in 5 s`));
    });
    socket.on("data", (part) => (got += part.toString("latin1")));
    socket.on("error", failed);
    socket.on("close", () => {
      const end = got.indexOf("\r\n\r\n");
      done({ status: Number(got.match(/^HTTP\/1\.[01] (\d{3})/)?.[1] ?? 0), head: end < 0 ? got : got.slice(0, end), body: end < 0 ? "" : got.slice(end + 4) });
    });
  });
}

/** A request whose Host is `host`, asked to close. */
export const hosted = (host: string, line = "GET /x"): string => `${line} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;

/** Requests no address can be read from, by what each is: what Bun makes of each (its req.url) doesn't parse. */
export const NO_ADDRESS: [string, string][] = [
  ["no Host, HTTP/1.0", "GET /x HTTP/1.0\r\n\r\n"],
  ["no Host, HTTP/1.0, a change", "POST /api/team HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}"],
  ...["", "[", "%", "x:99999", "a b", "//x", "x/y", "x?y", "a@b", "[::1", "ÿ"].map((host): [string, string] => [`Host ${JSON.stringify(host)}`, hosted(host)]),
  ["Host \"[\", a change", hosted("[", "POST /link/pair/request")],
  ["Host \"[\", the gateway", hosted("[", "POST /gw/anthropic/v1/messages")],
  ["Host \"[\", a sign-in's return", hosted("[", "GET /sso-callback?tx=a&ticket=b")],
];
