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

/** A server's words as its own, quoted: one line of them, no longer than `max`, so that none reads as Invincible's. */
export const quoted = (words: string, secrets: string[], max: number): string => `“${cleanLine(words, secrets, max).replace(/[“”]/g, '"')}”`;

/** A server's words, their lines kept. */
export const cleanText = (words: string, secrets: string[]): string => redact(plainText(words), secrets);

/** Whether a name or an address a server gave may be used as it is: nothing hidden in it, and no key of ours. */
export const usable = (name: string, secrets: string[]): boolean => plainLine(name) === name && !secrets.some((secret) => name.includes(secret));

/** How many pieces of one value (its strings, names, lists, objects) are cleaned one by one; past it, none of it is. */
export const CLEANED_PIECES = 20_000;
/**
 * As much of a name as a rule reads it by: its end, which is what stands beside its value (no spaces, which the rule passes
 * over, and begun at a word of it, as the rule begins).
 */
const NAME_END = 64;
const endOf = (name: string): string => (name.length <= NAME_END ? name : name.trimEnd().slice(-NAME_END).replace(/^[_-]+/, ""));
/** What any name of a credential makes a credential of. */
const SURELY = "Tr0ub4dor3x";
/** Whether a name and its value read as a credential together (`"password": "…"`), which the value alone doesn't say. */
const assigned = (name: string, value: string): boolean => findSecrets(`${name}="${value.replace(/["\n]/g, "x")}"`).some((f) => f.kind === "password assignment");

/**
 * A value with each of its strings cleaned, its names too, nothing hidden in either; one its name says is a credential is gone whole. A name is read
 * once, by its end, however many values are under it: the time it takes is in step with how much there is, and there is
 * so much (CLEANED_PIECES). Null: there is more, and none of it is cleaned so.
 */
export function cleanValue(value: unknown, secrets: string[]): { value: unknown } | null {
  let left = CLEANED_PIECES;
  const credentials = new Map<string, boolean>();
  const names = (name: string): boolean => {
    const known = credentials.get(name);
    if (known !== undefined) return known;
    const said = assigned(name, SURELY);
    credentials.set(name, said);
    return said;
  };
  // (The name of a credential its value is under; "": none.)
  const clean = (part: unknown, under: string): unknown => {
    if (typeof part !== "string" && (part === null || typeof part !== "object")) return part;
    if (--left < 0) throw new TooMuch();
    if (typeof part === "string") {
      const plain = plainText(part);
      const said = redact(plain, secrets);
      return said === plain && under && plain.length >= 8 && assigned(under, plain) ? "[redacted password assignment]" : said;
    }
    if (Array.isArray(part)) return part.map((item) => clean(item, under));
    return Object.fromEntries(
      Object.entries(part).map(([named, item]) => {
        if (--left < 0) throw new TooMuch();
        const name = plainText(named);
        const end = endOf(name);
        return [redact(name, secrets), clean(item, end && names(end) ? end : "")];
      }),
    );
  };
  try {
    return { value: clean(value, "") };
  } catch (error) {
    if (error instanceof TooMuch) return null;
    throw error;
  }
}
class TooMuch extends Error {}
