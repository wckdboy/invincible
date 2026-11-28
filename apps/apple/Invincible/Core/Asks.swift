import Foundation

/// An approval in plain words, as its ask says it in a chat (lib/asks.ts, held to the vectors' `asks`; I10's phone-gaps,
/// the lead's word of 28 November 2026): "Post to Forge: “Sync survives a dropped connection…”", never "Outward ·
/// forge.post POST /posts". The call itself (its connector and tool, its target, every argument) is behind More, in its
/// card.
enum Asks {
    /// What sends takes "to" ("Post to Forge"); anything else is done "on" its service ("Merge on GitHub").
    private static let sends: Set<String> = ["post", "send", "publish", "upload", "push", "write", "comment", "reply", "message", "email", "share"]
    /// Where an ask's words are: the first of these an argument has in words.
    private static let wordsAt = ["text", "title", "subject", "message", "body", "content", "name", "summary"]
    /// As many characters of its words as a line shows, its last an ellipsis where it was cut.
    private static let shown = 60

    private static func capital(_ words: String) -> String { words.prefix(1).uppercased() + words.dropFirst() }

    /// The first line of its words, cut on a character (never inside one) at `shown`; nil where it has none.
    private static func firstWords(_ args: [String: JSONValue]) -> String? {
        for key in wordsAt {
            guard case .string(let value)? = args[key] else { continue }
            let line = (value.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n").first ?? "").trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }
            // (Characters as JavaScript's Array.from counts them: by code point, so an emoji is one.)
            let points = Array(line.unicodeScalars)
            guard points.count > shown else { return line }
            var kept = String(String.UnicodeScalarView(points.prefix(shown - 1)))
            while kept.last?.isWhitespace == true { kept.removeLast() }
            return "\(kept)…"
        }
        return nil
    }

    /// An approval as its ask says it: what it would do (its tool's name in words, a capital first), to or on which
    /// service (`label`: the connector's own name where the app knows it, else its id with a capital), and the first
    /// words it would send, in quotes.
    static func plain(connector: String, tool: String, args: [String: JSONValue], label: String? = nil) -> String {
        let named = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let service = named.isEmpty ? capital(connector) : named
        let words = tool.replacingOccurrences(of: "[._-]+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        let verb = (words.components(separatedBy: " ").first ?? "").lowercased()
        let head = "\(capital(words)) \(sends.contains(verb) ? "to" : "on") \(service)"
        return firstWords(args).map { "\(head): “\($0)”" } ?? head
    }

    /// The connectors' own names by their ids, from the node's list (GET /api/connectors), as an ask names its service:
    /// each as written, its spaces at either end aside; a blank one is none (its id with a capital, then).
    static func labels(_ connectors: [(id: String, label: String)]) -> [String: String] {
        var out: [String: String] = [:]
        for connector in connectors {
            let label = connector.label.trimmingCharacters(in: .whitespacesAndNewlines)
            if !label.isEmpty { out[connector.id] = label }
        }
        return out
    }
}
