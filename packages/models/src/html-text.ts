/*
 * HTML taken apart in time in step with its length, whatever it says: a page or a message is whoever wrote it's words, and a
 * pattern that looked for each tag's end again from each `<` took seconds on sixty thousand of them, on the node's own
 * thread. What ends a thing is looked for once from each place, and never again before where it was found, or not.
 */

/** The most characters of a page or a message read; what comes after isn't. (An answer is cut far shorter before.) */
export const HTML_READ = 1024 * 1024;

/** Where `ends` next matches from a place on (null: nowhere), asked from places that only go forward. */
function ahead(text: string, ends: RegExp): (from: number) => { at: number; to: number } | null {
  const looking = new RegExp(ends, "gi");
  let found: { at: number; to: number } | null | undefined;
  return (from) => {
    if (found === undefined || (found && found.at < from)) {
      looking.lastIndex = from;
      const match = looking.exec(text);
      found = match ? { at: match.index, to: match.index + match[0].length } : null;
    }
    return found;
  };
}

/**
 * `html` (as much of it as is read) with each script, style and head, up to its own end, as a space. One never closed stays;
 * in a page that isn't read to its end, one whose end wasn't read goes, with all after it, and so does a tag cut there.
 */
export function withoutScripts(html: string): string {
  const text = html.slice(0, HTML_READ);
  const whole = text.length === html.length;
  const closing = new Map(["script", "style", "head"].map((name) => [name, ahead(text, new RegExp(`</${name}>`))]));
  const opening = /<(script|style|head)\b/gi;
  let out = "";
  let at = 0;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const close = closing.get(match[1]!.toLowerCase())!(opening.lastIndex);
    if (!close && whole) continue;
    out += `${text.slice(at, match.index)} `;
    if (!close) return out;
    at = opening.lastIndex = close.to;
  }
  out += text.slice(at);
  const tag = out.lastIndexOf("<");
  return whole || tag <= out.lastIndexOf(">") ? out : out.slice(0, tag);
}

/** `html` with each tag, from its `<` to the next `>`, as a space. A `<` with none after it stays. */
export function withoutTags(html: string): string {
  let out = "";
  let at = 0;
  for (let from = html.indexOf("<"); from >= 0; from = html.indexOf("<", at)) {
    const end = html.indexOf(">", from);
    if (end < 0) break;
    out += `${html.slice(at, from)} `;
    at = end + 1;
  }
  return out + html.slice(at);
}
