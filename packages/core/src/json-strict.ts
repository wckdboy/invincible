/*
 * JSON read strictly: as JSON.parse reads it, except that an object with a key twice (compared once its escapes are read)
 * is no JSON, and nor is a lone surrogate in a string. JSON.parse takes such a key's last value and Swift's JSONDecoder its
 * first, so what a signed answer says must be one thing to both (the Mac shell's sixth check, I1: web-bundle.ts's
 * verifyWebBundleText, the app's JSONValue.strict). The keys are found here; the grammar is JSON.parse's own.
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
    if (depth > 512) fail("too deep");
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
    // A number or a word, up to what ends it: its grammar is JSON.parse's.
    const start = at;
    while (at < text.length && !",]} \t\n\r".includes(text[at]!)) at++;
    if (start === at) fail("no value");
  };
  value(0);
  skip();
  if (at !== text.length) fail("more after the value");
  return JSON.parse(text);
}
