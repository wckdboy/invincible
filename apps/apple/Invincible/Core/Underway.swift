import Foundation

/// What is under way in a chat (core's `UnderwayView`, the PWA's lib/underway.ts): the tasks it gave agents from it that
/// haven't ended, and the looks it set itself there that wait.
struct UnderwayView: Decodable, Sendable, Equatable {
    struct Task: Decodable, Sendable, Equatable, Identifiable {
        let id: String
        let title: String
        /// The agent's handle, and its name.
        let assignee: String
        let name: String
        /// queued · running
        let status: String
        let progress: String
        /// The agent's own conversation with you, where it works.
        let room: String
    }

    struct Look: Decodable, Sendable, Equatable, Identifiable {
        let id: String
        /// When it looks again (ms since 1970).
        let at: Double
        let note: String
    }

    let tasks: [Task]
    let looks: [Look]
    /// Every task the chat gave and when (the latest fifty; absent from a node before them): the card under the answer
    /// that gave them (TasksGiven).
    var given: [GivenTask]? = nil

    static let none = UnderwayView(tasks: [], looks: [])
    var isEmpty: Bool { tasks.isEmpty && looks.isEmpty }
}

/// What is under way, in words: the PWA's lib/underway.ts, word for word.
enum UnderwayWords {
    /// A time as the row says it: "23:07" today, "Wed 25 Nov, 09:00" on another day.
    static func when(_ at: Date, now: Date = .now, zone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let time = format("HH:mm", zone).string(from: at)
        if calendar.isDate(at, inSameDayAs: now) { return time }
        return "\(format("EEE d MMM", zone).string(from: at)), \(time)"
    }

    private static func format(_ pattern: String, _ zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_GB")
        f.timeZone = zone
        f.dateFormat = pattern
        return f
    }

    /// The tasks the strip at a chat's foot shows: those under way that no card of the tasks the chat gave shows (the web's
    /// lib/underway.ts stripTasks, 5f4c4179): the card's row says how each stands, and its ⋯ stops it. A task given before
    /// the chat's answers on screen is in no card, and stays.
    static func strip(_ tasks: [UnderwayView.Task], carded: Set<String>) -> [UnderwayView.Task] {
        tasks.filter { !carded.contains($0.id) }
    }

    /// A task's line: its agent, how it stands (its first line of progress, or at work; waiting its turn while queued).
    static func state(of task: UnderwayView.Task) -> String {
        if task.status == "queued" { return "waiting its turn" }
        let first = task.progress.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        return first.isEmpty ? "at work" : String(first.prefix(80))
    }

    /// A look's line: when it looks again, and what at.
    static func look(_ look: UnderwayView.Look, now: Date = .now, zone: TimeZone = .current) -> String {
        "Looking again at \(when(Date(timeIntervalSince1970: look.at / 1000), now: now, zone: zone)): \(look.note)"
    }

    /// A look of its come back, as the chat shows its message: when it said it would, and what at.
    static func looked(_ look: StoredMessage.Look, now: Date = .now, zone: TimeZone = .current) -> String {
        lookedLine(look, when: when(Date(timeIntervalSince1970: look.set / 1000), now: now, zone: zone))
    }

    /// The first line of a look the node set for a task it gave that ended (the node's endedNote): its handle, its title,
    /// how it ended.
    // swiftlint:disable:next force_try
    private static let endedLook = try! NSRegularExpression(pattern: #"^When the task you gave @(\S+), “([\s\S]*?)” \(([^()\s]+)\), ended: (.+?)\.?\z"#)

    /// A look of its come back, as every surface says it (core's lookedLine, held to the vectors' `looked`): a task it
    /// gave that ended says which, and how, from your side, never the note the node gave your agent (the task's output
    /// fenced as data, and what to do next); a look of its own says when it said it would look, and its note.
    static func lookedLine(_ look: StoredMessage.Look, when: String) -> String {
        let first = Markdown.trim(look.note.components(separatedBy: "\n")[0])
        let ns = first as NSString
        if let ended = endedLook.firstMatch(in: first, range: NSRange(location: 0, length: ns.length)) {
            return "“\(ns.substring(with: ended.range(at: 2)))”, which it gave @\(ns.substring(with: ended.range(at: 1))), ended: \(ns.substring(with: ended.range(at: 4)))."
        }
        if first.hasPrefix("When the task you gave ") { return "A task it gave ended." }
        return "It looked again, as it said at \(when) it would: \(look.note)"
    }

    /// How soon to ask the node again (the PWA's nextLookMs): soon while a task is under way or it is answering; just
    /// after a look of its comes due, then soon until the node takes it (it is gone from the row then); else seldom.
    /// When to look again for a look of its coming due (the stream says nothing of the clock): just after the soonest,
    /// at most an hour on (and then again).
    static func nextLook(_ shown: UnderwayView, now: Date = .now) -> Duration {
        guard let soonest = shown.looks.map(\.at).min() else { return .seconds(3600) }
        let ms = soonest - now.timeIntervalSince1970 * 1000
        return .milliseconds(Int(max(1_000, min(3_600_000, ms + 1_000))))
    }

    /// A look of its came due: what is under way is asked again.
    static func lookDue(_ shown: UnderwayView, now: Date = .now) -> Bool {
        shown.looks.contains { $0.at <= now.timeIntervalSince1970 * 1000 }
    }

    static func nextAsk(_ shown: UnderwayView, answering: Bool, now: Date = .now) -> Duration {
        if !shown.tasks.isEmpty || answering { return .seconds(5) }
        guard let soonest = shown.looks.map(\.at).min() else { return .seconds(30) }
        let ms = soonest - now.timeIntervalSince1970 * 1000
        return ms <= 0 ? .seconds(5) : .milliseconds(Int(min(30_000, ms + 1_000)))
    }
}
