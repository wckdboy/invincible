/*
 * A server's answers, taken plain. Bun unpacks a compressed answer before anything here sees a byte of it, so a cap on
 * what is read counts too late: 172 bytes of brotli are 100 MB by the time the first chunk is handed over, and 317 bytes
 * once took a process from 43 MB to 1 GB. A server that isn't your own is asked for plain answers (`accept-encoding:
 * identity`), nothing it sends is ever unpacked, and one that packs its answer all the same is refused before a byte of
 * it is read: a cap then counts what came over the wire. (The services in the catalog were asked both ways on 30 November
 * 2026: every one that packs its answers sends them plain when asked to.)
 */

/** The headers of a request, as they were given, asking for nothing but a plain answer. */
function askedPlain(input: Parameters<typeof fetch>[0], init?: RequestInit): RequestInit["headers"] {
  const given = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (given instanceof Headers || Array.isArray(given)) {
    const headers = new Headers(given);
    headers.set("accept-encoding", "identity");
    return headers;
  }
  return { ...Object.fromEntries(Object.entries(given ?? {}).filter(([name]) => name.toLowerCase() !== "accept-encoding")), "accept-encoding": "identity" };
}

/** An answer that came packed all the same: how it was answered (its status, its headers), and its body dropped unread. */
export class PackedAnswer extends Error {
  constructor(readonly response: Response) {
    super("the answer came compressed, which it was asked not to: refused before it was read");
  }
}

/** `base`, taking plain answers alone (see above): one that comes packed is dropped, and thrown (as `refused` makes it). */
export const plainly = (base: typeof fetch = fetch, refused?: (why: string) => Error): typeof fetch =>
  (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await base(input, { ...init, headers: askedPlain(input, init), decompress: false } as RequestInit);
    const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
    if (!response.body || !encoding || encoding === "identity") return response;
    await response.body.cancel().catch(() => {});
    const packed = new PackedAnswer(response);
    throw refused ? refused(packed.message) : packed;
  }) as typeof fetch;

/** What a model provider is asked with: one on your own machine (or your fleet's, viaFleet) as ever, any other plainly. */
export const askedOf = (provider: { local: boolean }, base: typeof fetch = fetch): typeof fetch => (provider.local ? base : plainly(base));
