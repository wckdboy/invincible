import { describe, expect, test } from "bun:test";
import { excerpt, HTML_READ, withoutScripts, withoutTags } from "../src/index.ts";

/*
 * HTML is taken apart in time in step with its length, whatever it says, and as it was before: each rule is held to the
 * pattern it took the place of (written out here, for tests alone), on tens of thousands of pages, and on every short one.
 */

const scriptsBefore = (html: string): string => html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, " ");
const tagsBefore = (html: string): string => html.replace(/<[^>]*>/g, " ");
const PIECES = ["<", ">", "</", "/>", "<script", "<SCRIPT>", "</script>", "</Script>", "</script", "<style>", "</style>", "<head", "</head>", "<header>", "</ſcript>", "<ſtyle>", "İ", "K", "<b>", "</p>", "<br/>", " ", "\n", "x", '"', "&lt;", "é", "𝒳", "<!--", "-->", "\ud800"];
function* made(seed: number, texts: number): Generator<string> {
  let state = seed;
  const next = (n: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), Math.floor((state / 2 ** 32) * n));
  for (let i = 0; i < texts; i++) yield Array.from({ length: next(20) }, () => PIECES[next(PIECES.length)]).join("");
}
function same(html: string): void {
  const got = [withoutScripts(html), withoutTags(html), withoutTags(withoutScripts(html))];
  const was = [scriptsBefore(html), tagsBefore(html), tagsBefore(scriptsBefore(html))];
  if (got.join("\0") !== was.join("\0")) expect({ html, got }).toEqual({ html, got: was });
}
/** The processor's time a piece of work takes, in ms, whatever else the machine does. */
const cost = (work: () => unknown): number => {
  const from = process.cpuUsage();
  work();
  const spent = process.cpuUsage(from);
  return (spent.user + spent.system) / 1000;
};

describe("HTML without its scripts and its tags", () => {
  test("is what it was, on 60,000 made pages", () => {
    for (const html of made(20261130, 60_000)) same(html);
  });

  test("is what it was, on every page of up to four pieces", () => {
    const pieces = ["<script>", "</script>", "<style", "</STYLE>", "<head>", "</head>", "<", ">", "x", "\n", "<header>"];
    const each = (html: string, left: number): void => {
      same(html);
      if (left) for (const piece of pieces) each(html + piece, left - 1);
    };
    each("", 4);
  });

  test("takes time in step with its length, whatever it says", () => {
    const n = 250_000;
    const of = (unit: string, before = "", after = "") => before + unit.repeat(Math.ceil(n / unit.length)) + after;
    for (const html of [of("<"), of("<script>"), of("<head "), of("<style></head>"), of("</script>", "<script"), of("<script></style>"), of("<", "", ">"), of("<br "), of(" ", "<br"), of("<a><"), of("\n \r")]) {
      const page = { ok: true, status: 200, contentType: "text/html", body: html, truncated: false, durationMs: 1 };
      expect({ html: html.slice(0, 20), slow: cost(() => (withoutTags(withoutScripts(html)), excerpt(page))) > 800 }).toEqual({ html: html.slice(0, 20), slow: false });
    }
  }, 300_000);

  test("past a megabyte isn't read", () => {
    expect(withoutScripts(`${"a".repeat(HTML_READ)}b`)).toBe("a".repeat(HTML_READ));
    // What was begun before the cut and isn't ended there isn't read either: a script's code, a tag's insides, never words.
    expect(withoutScripts(`words <script>${"a".repeat(HTML_READ)}</script>`)).toBe("words  ");
    expect(withoutScripts(`<style>b</style>words <HEAD x>${"a".repeat(HTML_READ)}</head>`)).toBe(" words  ");
    const link = `words <a href="${"a".repeat(HTML_READ)}">`;
    expect(withoutTags(withoutScripts(link))).toBe("words ");
    expect(withoutTags(withoutScripts(`${"a".repeat(HTML_READ - 3)}a>b<i`))).toBe(`${"a".repeat(HTML_READ - 3)}a>b`.slice(0, HTML_READ));
    // (One that ends at the limit is read as ever: what isn't ended stays.)
    expect(withoutScripts(`<script>${"a".repeat(HTML_READ - 8)}`).length).toBe(HTML_READ);
  });
});
