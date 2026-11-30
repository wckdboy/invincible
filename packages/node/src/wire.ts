/*
 * Bytes as they were sent (the A2A re-review, 30 November 2026). Bun's fetch decodes gzip and brotli before any byte cap
 * counts: 317 bytes of brotli are 400 MB in memory, past a reader that stops at 16 KB. So what is read from a stranger is
 * asked for unencoded, taken as it was sent, and refused if it says it is encoded; then a byte cap counts what came over
 * the wire. Bun.serve doesn't decode a request's body (measured, Bun 1.4.2): refused the same way, so it stays so.
 */

/** What a fetch from elsewhere asks for and does: nothing encoded, and nothing decoded. */
export const AS_SENT = { decompress: false } as const;
export const IDENTITY = { "accept-encoding": "identity" } as const;

/** Whether a body says it is encoded (gzip, br, anything but identity). */
export function encoded(headers: Headers): boolean {
  const said = headers.get("content-encoding");
  return said !== null && said.trim() !== "" && said.trim().toLowerCase() !== "identity";
}
