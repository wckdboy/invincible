/**
 * A stream's bytes, read as they come up to `max` bytes (the security review of 29 November 2026, F1): the byte it passes
 * `max` the read is cancelled, none of the rest is read, and null is said. `said` is the length its sender gave, where it
 * gave one: more than `max` is refused before a byte is read. What its sender does wrong meanwhile (a timeout, a broken
 * connection) is thrown as it came, for the caller to say in its own words.
 */
export async function bytesWithin(stream: ReadableStream<Uint8Array> | null, said: string | null, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(said ?? 0) > max) {
    await stream?.cancel().catch(() => {});
    return null;
  }
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}
