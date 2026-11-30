import { findSecrets, plainLine, plainText, redact } from "@invincible/core";

/*
 * What an MCP server says, cleaned before anything keeps or shows it: of the key it was sent (in the forms it could come
 * back in) and of what looks like one, and of what can't be seen (plain.ts). Each string as it is, never the JSON around
 * it: a marker put into serialized JSON can end a quote, and what was an answer is no longer one.
 */

/** The key a server's answer is cleaned of, in the forms it could come back in. */
export const keyForms = (key: string | null): string[] => (key ? [key, Buffer.from(key).toString("base64"), Buffer.from(key).toString("base64url"), encodeURIComponent(key)] : []);

/** A server's words on one line: nothing hidden in them, no key, at most `max` characters. */
export function cleanLine(words: string, secrets: string[], max: number): string {
  const clean = redact(plainLine(words), secrets);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** A server's words, their lines kept. */
export const cleanText = (words: string, secrets: string[]): string => redact(plainText(words), secrets);

/** Whether a name or an address a server gave may be used as it is: nothing hidden in it, and no key of ours. */
export const usable = (name: string, secrets: string[]): boolean => plainLine(name) === name && !secrets.some((secret) => name.includes(secret));

/** A value with each of its strings cleaned, its names too; one its name says is a credential is gone whole. */
export function cleanValue(value: unknown, secrets: string[], under = ""): unknown {
  if (typeof value === "string") {
    const clean = redact(value, secrets);
    // (What a rule reads off a name and its value together, `"password": "…"`: the value alone says nothing.)
    if (clean === value && under && value.length >= 8 && findSecrets(`${under}="${value.replace(/["\n]/g, "x")}"`).some((f) => f.kind === "password assignment")) return "[redacted password assignment]";
    return clean;
  }
  if (Array.isArray(value)) return value.map((item) => cleanValue(item, secrets, under));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name, secrets), cleanValue(item, secrets, name)]));
  return value;
}
