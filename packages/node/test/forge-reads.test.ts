import { expect, test } from "bun:test";
import { ForgeError, repositoriesOf, whoAmI } from "../src/forge-accounts.ts";
import { renewGitHub } from "../src/forge-sign-ins.ts";

/*
 * What the node reads of a forge, bounded as it comes (the security review of 29 November 2026, F1): a forge's answer is
 * read with a running count and cut the byte it passes the node's bound, never read whole first; a forge that stops
 * answering in time, or breaks off, is said as the forge's, never thrown raw. Stand-ins answer; the token is fake.
 */

const MB = 1024 * 1024;
const TOKEN = "FAKE-forge-reads-token-0000";

/** A forge answering with `chunk` bytes as often as they're read, up to `total`, chunked (no length said): what it sent. */
function endless(total: number, chunk = 1 * MB) {
  const sent = { bytes: 0 };
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent.bytes >= total) return c.close();
          sent.bytes += chunk;
          c.enqueue(new Uint8Array(chunk).fill(0x20));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  return { fetchFn, sent };
}

test("a forge's answer past 4 MiB is cut as it comes: refused, and little more than the bound is ever read", async () => {
  const { fetchFn, sent } = endless(1536 * MB);
  const refused = await whoAmI(fetchFn, "forgejo", "https://forge.example", TOKEN).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(ForgeError);
  expect((refused as Error).message).toBe("Forgejo answered more than this node reads");
  expect(sent.bytes).toBeLessThan(8 * MB);
  // (A repository list's the same.)
  const list = endless(64 * MB);
  expect(await repositoriesOf(list.fetchFn, "github", "https://github.com", TOKEN, {}).catch((e: unknown) => e)).toBeInstanceOf(ForgeError);
  expect(list.sent.bytes).toBeLessThan(8 * MB);
});

test("a forge that stops in time, or breaks off its answer, is said as the forge's: never a raw error", async () => {
  const stalled = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      }),
      { status: 200 },
    )) as unknown as typeof fetch;
  const timedOut = await whoAmI(stalled, "github", "https://github.com", TOKEN).catch((e: unknown) => e);
  expect(timedOut).toBeInstanceOf(ForgeError);
  expect((timedOut as Error).message).toBe("GitHub didn't finish its answer in time");
  const broken = (async () => new Response(new ReadableStream<Uint8Array>({ pull: () => Promise.reject(new Error("socket closed")) }), { status: 200 })) as unknown as typeof fetch;
  expect(((await whoAmI(broken, "forgejo", "https://forge.example", TOKEN).catch((e: unknown) => e)) as Error).message).toBe("Forgejo broke off its answer");
});

test("GitHub's sign-in reads at most 64 KiB of an answer, cut as it comes", async () => {
  const { fetchFn, sent } = endless(1536 * MB, 64 * 1024);
  const refused = await renewGitHub(fetchFn, "Iv23liFAKEclient00", "FAKE-renewal-0000", Date.now()).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(ForgeError);
  expect((refused as Error).message).toBe("GitHub's sign-in answered more than this node reads");
  expect(sent.bytes).toBeLessThan(1 * MB);
});
