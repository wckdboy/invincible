/*
 * JSON read strictly: as JSON.parse reads it, except that an object with a key twice (compared once its escapes are read,
 * by its UTF-16 code units, as JavaScript compares strings) is no JSON, and nor is a lone surrogate in a string, nesting
 * past 512 deep, or a number past what a double holds (which JSON.parse would make Infinity). JSON.parse takes a key twice
 * at its last value and Swift's JSONDecoder at its first, so what a signed answer says must be one thing to both (the Mac
 * shell's sixth check, I1: web-bundle.ts's verifyWebBundleText, the app's JSONValue.strict); its seventh, I3, made the two
 * readers agree on the rest. The keys are found here; the grammar is JSON.parse's own.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function parseStrictJson(text: string): unknown {
  let at = 0;
  const fail = (why: string): never => {
    throw new SyntaxError(`not strict JSON: ${why} at ${at}`);
  };
  const skip = (): void => {
    while (at < text.length && (text[at] === " " || text[at] === "\t" || text[at] === "\n" || text[at] === "\r")) at++;
  };
  const string = (): string => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    if (at >= text.length) fail("an unended string");
    at++;
    const read = JSON.parse(text.slice(start, at)) as string;
    if (LONE_SURROGATE.test(read)) fail("a lone surrogate");
    return read;
  };
  const value = (depth: number): void => {
    // (At most 512 deep, as the app reads it: 512 containers, and nothing inside the 512th but containers' ends.)
    if (depth >= 512) fail("too deep");
    skip();
    const c = text[at];
    if (c === "{" || c === "[") {
      const close = c === "{" ? "}" : "]";
      const keys = c === "{" ? new Set<string>() : null;
      at++;
      skip();
      if (text[at] === close) {
        at++;
        return;
      }
      for (;;) {
        skip();
        if (keys) {
          if (text[at] !== '"') fail("a key that isn't a string");
          const key = string();
          if (keys.has(key)) fail("a key twice");
          keys.add(key);
          skip();
          if (text[at] !== ":") fail("no colon after a key");
          at++;
        }
        value(depth + 1);
        skip();
        if (text[at] === ",") {
          at++;
          continue;
        }
        if (text[at] === close) {
          at++;
          return;
        }
        fail(`no ${close}`);
      }
    }
    if (c === '"') {
      string();
      return;
    }
    // A number or a word, up to what ends it: its grammar is JSON.parse's. A number past what a double holds is none.
    const start = at;
    while (at < text.length && !",]} \t\n\r".includes(text[at]!)) at++;
    if (start === at) fail("no value");
    const token = text.slice(start, at);
    if (/^-?[0-9]/.test(token) && !Number.isFinite(Number(token))) fail("a number past what a double holds");
  };
  value(0);
  skip();
  if (at !== text.length) fail("more after the value");
  return JSON.parse(text);
}
