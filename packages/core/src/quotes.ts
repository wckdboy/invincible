/*
 * A name from elsewhere (an outside agent's, a connected app's) as it is put in quotes, wherever one is. A file of its own,
 * with no imports, so the bundles that quote a name carry nothing else.
 */

/** What is a quotation mark, or looks like one or a half of one: accents that stand alone, primes, the marks of other
 * scripts' letters, dingbats. Several together are one. */
const QUOTES = new RegExp(
  "[\\p{Quotation_Mark}`\\u00b4\\u02b9-\\u02bd\\u02ca\\u02cb\\u02dd\\u02ee\\u02f6\\u0374\\u0384\\u055a\\u05f3\\u05f4\\u07f4\\u07f5\\u1fbd\\u1fbf\\u1fef\\u1ffd\\u1ffe\\u2032-\\u2037\\u2057\\u275b-\\u2760\\u276e\\u276f\\u3003\\ua78b\\ua78c\\u{1f676}-\\u{1f678}]+",
  "gu",
);

/** A name from elsewhere as it is put in quotes: it never closes them, whatever in it looks like one. */
export const inQuotes = (name: string): string => name.replace(QUOTES, "'");
