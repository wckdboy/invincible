/*
 * JSON read from a stranger, bounded before anything reads what it holds (the A2A client's security review, 30 November
 * 2026): text nested 20,000 deep is 40 KB, and becomes 800 M characters through JSON.stringify with an indent, or a
 * RangeError from canonical() and every other recursive reader. So the nesting is counted first, over the text, with no
 * recursion and in one pass, and text deeper than `maxDepth` containers is refused before JSON.parse makes anything of
 * it. Its size is the reader's to bound (readBoundedText) before this. A refusal is a SyntaxError, which every door
 * answers as a 400.
 */

/** Whether a JSON text nests no deeper than `maxDepth` arrays and objects (strings' brackets aside). */
export function nestsWithin(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < text.length; at++) {
    const c = text.charCodeAt(at);
    if (inString) {
      if (c === 92) at++; // a backslash: the next character is escaped
      else if (c === 34) inString = false;
      continue;
    }
    if (c === 34) inString = true;
    else if (c === 91 || c === 123) {
      if (++depth > maxDepth) return false;
    } else if (c === 93 || c === 125) depth--;
  }
  return true;
}

/** JSON.parse, once the text is known to nest no deeper than `maxDepth`: else a SyntaxError that says so. */
export function parseBoundedJson(text: string, maxDepth: number): unknown {
  if (!nestsWithin(text, maxDepth)) throw new SyntaxError(`JSON nested deeper than ${maxDepth} levels is refused`);
  return JSON.parse(text);
}
