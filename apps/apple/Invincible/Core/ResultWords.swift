import Foundation

/// A task's result, as it ends its thread (the PWA's lib/result.ts; the owner's mockups as inspiration, 29 November 2026:
/// "results end with a headline, a line of detail and one action, not a wall of text"): what the agent said, its first
/// sentence the headline, its second the line of detail, and the rest a tap away (More). Pure, held to the web's own
/// splits by the vectors' `results` (ResultWordsTests). Lengths are counted as JavaScript counts them (UTF-16), and its
/// patterns are JavaScript's: `\s` its whitespace, `\w` and `\d` ASCII, `$` the end of the text alone.
enum ResultWords {
    struct Result: Equatable, Sendable {
        /// Its first sentence, plainly (nil: it said nothing, or nothing a headline can be: left as said, under `rest`).
        let headline: String?
        /// Its second sentence, plainly: one line of detail (nil: none, or too long for one).
        let detail: String?
        /// The rest of what it said, as it said it (Markdown), a tap away (nil: nothing more).
        let rest: String?
    }

    /// The longest a headline may be, and a line of detail: past these it is a paragraph, and left as said.
    static let headlineMax = 160
    static let detailMax = 240

    /// JavaScript's `\s`, as a class's contents.
    private static let space = #"\t\n\u000B\f\r    -     　﻿"#
    private static let word = "A-Za-z0-9_"

    private static func pattern(_ source: String, caseInsensitive: Bool = false) -> NSRegularExpression {
        // swiftlint:disable:next force_try
        try! NSRegularExpression(pattern: source, options: caseInsensitive ? [.caseInsensitive] : [])
    }

    private static let code = pattern("`([^`]*)`")
    private static let bold = pattern(#"\*\*([^*]+)\*\*|__([^_]+)__"#)
    private static let italic = pattern("(^|[^\(word)*])[*_]([^*_\(space)][^*_]*?)[*_](?=[^\(word)*]|\\z)")
    private static let link = pattern(#"\[([^\]]+)\]\([^)]*\)"#)
    private static let spaces = pattern("[\(space)]+")
    /// Words whose stop never ends a sentence.
    private static let abbreviated = pattern("(?:^|[\(space)(])(?:e\\.g|i\\.e|etc|vs|cf|incl|approx|no|fig)\\z", caseInsensitive: true)
    /// A stop (. ! ? …), perhaps a closing quote or bracket, then space and a capital or an opening quote or bracket.
    private static let stop = pattern("[.!?…][\"”’)\\]]?(?=[\(space)]+[\"“‘(\\[]?\\p{Lu})")
    /// A line that starts what is not a sentence: a heading, a list's item, a fence, a quote.
    private static let block = pattern("^[\(space)]*(#{1,6}[\(space)]|[-*+][\(space)]|[0-9]+[.)][\(space)]|```|~~~|>)")
    private static let paragraphs = pattern("\n[\(space)]*\n")

    private static func replacing(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: template)
    }

    private static func test(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
    }

    /// A line of Markdown, plainly: its inline marks gone (code, emphasis, links), its spaces one each.
    static func plainLine(_ text: String) -> String {
        var line = replacing(code, in: text, with: "$1")
        line = replacing(bold, in: line, with: "$1$2")
        line = replacing(italic, in: line, with: "$1$2")
        line = replacing(link, in: line, with: "$1")
        line = replacing(spaces, in: line, with: " ")
        return Markdown.trim(line)
    }

    /// A paragraph's sentences, as written. A version, a file's name or a date never ends one; nor does a short
    /// abbreviation.
    private static func sentences(_ paragraph: String) -> [String] {
        let ns = paragraph as NSString
        var out: [String] = []
        var from = 0
        for found in stop.matches(in: paragraph, range: NSRange(location: 0, length: ns.length)) {
            let end = found.range.location + found.range.length
            if ns.substring(with: found.range).hasPrefix("."), test(abbreviated, ns.substring(with: NSRange(location: from, length: found.range.location - from))) { continue }
            out.append(Markdown.trim(ns.substring(with: NSRange(location: from, length: end - from))))
            from = end
        }
        let last = Markdown.trim(ns.substring(from: from))
        if !last.isEmpty { out.append(last) }
        return out
    }

    /// JavaScript's `split` by a pattern: the parts between its matches.
    private static func split(_ text: String, by regex: NSRegularExpression) -> [String] {
        let ns = text as NSString
        var parts: [String] = []
        var from = 0
        for found in regex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            parts.append(ns.substring(with: NSRange(location: from, length: found.range.location - from)))
            from = found.range.location + found.range.length
        }
        parts.append(ns.substring(from: from))
        return parts
    }

    /// The first sentence of what was said, plainly (the given card's line: TasksGiven).
    static func firstSentence(_ text: String) -> String {
        let first = split(Markdown.trim(text), by: paragraphs)[0]
        return plainLine(sentences(first).first ?? first)
    }

    static func of(_ said: String?) -> Result {
        let text = Markdown.trim(said ?? "")
        guard !text.isEmpty else { return Result(headline: nil, detail: nil, rest: nil) }
        let lines = text.components(separatedBy: "\n")
        // Its first paragraph, up to a blank line or to a line that starts a list, a heading, a fence or a quote.
        var cut = lines.indices.first { i in (i > 0 && Markdown.trim(lines[i]).isEmpty) || test(block, lines[i]) } ?? lines.count
        if cut == 0 { return Result(headline: nil, detail: nil, rest: text) }
        cut = min(cut, lines.count)
        let parts = sentences(lines[..<cut].joined(separator: "\n"))
        let after = Markdown.trim(lines[cut...].joined(separator: "\n"))
        let headline = plainLine(parts.first ?? "")
        if headline.isEmpty || headline.utf16.count > headlineMax { return Result(headline: nil, detail: nil, rest: text) }
        let second = parts.count > 1 ? plainLine(parts[1]) : nil
        let detail = second.flatMap { !$0.isEmpty && $0.utf16.count <= detailMax ? $0 : nil }
        let rest = [Markdown.trim(parts.dropFirst(detail != nil ? 2 : 1).joined(separator: " ")), after].filter { !$0.isEmpty }.joined(separator: "\n\n")
        return Result(headline: headline, detail: detail, rest: rest.isEmpty ? nil : rest)
    }
}
