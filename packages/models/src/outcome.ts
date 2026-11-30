/*
 * What is known of a request that changes something, once its answer is lost. It didn't leave, and only where that is sure
 * (NEVER_LEFT); or the service said what came of it; or nobody knows, and it may have gone through. Bun says the same of a
 * connection that closed before the service read the request as after it did, so a lost connection is never "not sent".
 */

/** A request that changes something may have gone through: its answer was lost, for `message`'s reason. */
export class OutcomeUnknown extends Error {
  constructor(why: string) {
    super(why);
  }
}

/**
 * How a request that changes something is sent: on a connection of its own, closed after it. On one kept from a request
 * before it, Bun sends a PUT or a DELETE again, by itself, once the connection closes with no answer (1.4.2 and 1.4.4, as
 * measured): twice on the wire for one call, and the second's refusal all that is heard of it.
 */
export const SENT_ONCE = { keepalive: false } as const;

/** What is said of a request that never left this machine: no name by it, nothing listening, no way there, no certificate to trust. */
const NEVER_LEFT = new Set([
  "ConnectionRefused",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "FailedToOpenSocket",
  "ERR_INVALID_URL",
  "ERR_INVALID_ARG_VALUE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);
export const neverLeft = (error: unknown): boolean => NEVER_LEFT.has(String((error as { code?: unknown } | null)?.code ?? ""));

/** How an answer was lost, in words of its own: never the service's. */
export function lostWords(error: unknown): string {
  const name = (error as Error | null)?.name;
  if (name === "TimeoutError") return "no answer came in time";
  return name === "AbortError" ? "it was called off before an answer came" : "the connection was lost before an answer came";
}

/** Whether a status is the service's own no: it was asked, and did nothing. (408: it gave up waiting, whatever it had read.) */
export const refusedIt = (status: number): boolean => status >= 400 && status < 500 && status !== 408;

/** Whether an answer is a proxy's, for a service that didn't give one: a gateway's status (Cloudflare's 52x too), not JSON. */
export const byProxy = (status: number, contentType: string | null): boolean => (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530)) && !contentType?.includes("json");
