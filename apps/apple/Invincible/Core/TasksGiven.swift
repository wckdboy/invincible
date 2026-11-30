import Foundation

/// A task a chat gave, and when (core's `GivenTask`: `POST /api/conversations/get`'s `given`, and the under-way answer's).
struct GivenTask: Decodable, Sendable, Equatable {
    let task: String
    let at: Double
}

/// The tasks your agent gave the agents from a chat, as one compact card under the answer that gave them (the PWA's
/// lib/given.ts; the owner's mockups as inspiration, 29 November 2026: "delegation reads as one compact card"): each
/// agent's face and name, what it did in a line, and how long it took, or how it stands while in hand. Pure, held to the
/// vectors' `given` (TasksGivenTests).
enum TasksGiven {
    /// How far a device's clock may be from its node's: an answer begun this much after a task was given still gave it.
    static let skewMs = 30_000.0

    /// An agent as the card draws it: its handle, its name and its saved avatar (its glass).
    struct Face: Equatable, Sendable, Decodable {
        let id: String
        let name: String
        var avatar: JSONValue? = nil

        init(id: String, name: String, avatar: JSONValue? = nil) {
            (self.id, self.name, self.avatar) = (id, name, avatar)
        }

        init(_ agent: Agent) { self.init(id: agent.id, name: agent.name, avatar: agent.avatar) }
    }

    /// passed: ended and verified; failed: ended otherwise; work: at work; waiting: queued, proposed, or cut off.
    enum Tone: String, Sendable { case passed, failed, work, waiting }

    /// A chat's turn as the card places tasks under it: an answer's own time, from its start to its end (nil: still
    /// answering).
    struct Turn: Equatable, Sendable {
        let id: Int
        let assistant: Bool
        let startedAt: Double
        var endedAt: Double? = nil
    }

    struct Row: Equatable, Sendable, Identifiable {
        let id: String
        let assignee: String
        let name: String
        let avatar: JSONValue?
        /// Where its work went, once shipped, in the ship mark's own words ("Pull request #128", "Sent: its branch").
        let shipped: String?
        /// What it did, in a line: the first sentence of what it said once it ended, its marks gone; else its title.
        let line: String
        /// How long its run took once it ended ("42s"), or how it stands while in hand ("Working", "Queued").
        let end: String
        let tone: Tone
        /// Its verdict where it didn't pass ("Failed · gate 2", "Gave up", "Stopped"); nil where it passed or is in hand.
        let verdict: String?
        /// What its row ends with: where its work went once shipped, then how long its run took or how it stands.
        var ends: String { [shipped, end].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: " · ") }
    }

    /// Which answer gave each task: the latest answer whose own time holds the moment it was given, else the latest one
    /// begun before it (allowing `skewMs` for this device's clock). A task given before the chat's turns on screen is left
    /// out. Each answer's tasks, in the order they were given; the answers in the order they first gave one.
    static func toTurns(_ turns: [Turn], given: [GivenTask]) -> [(turn: Int, tasks: [String])] {
        let answers = turns.filter(\.assistant)
        var placed: [(turn: Int, tasks: [String])] = []
        // (A stable sort, as JavaScript's is.)
        for one in given.enumerated().sorted(by: { $0.element.at != $1.element.at ? $0.element.at < $1.element.at : $0.offset < $1.offset }).map(\.element) {
            let within = answers.last { $0.startedAt <= one.at && one.at <= ($0.endedAt ?? .infinity) }
            guard let target = within ?? answers.last(where: { $0.startedAt <= one.at + skewMs }) else { continue }
            if let at = placed.firstIndex(where: { $0.turn == target.id }) { placed[at].tasks.append(one.task) } else { placed.append((target.id, [one.task])) }
        }
        return placed
    }

    private static func inHand(_ status: String) -> (end: String, tone: Tone)? {
        switch status {
        case "running": ("Working", .work)
        case "queued": ("Queued", .waiting)
        case "proposed": ("Asks you", .waiting)
        default: nil
        }
    }

    /// The card's rows: each task still there, in the order given.
    static func rows(_ ids: [String], tasks: [TeamTask], agents: [Face], removed: [TeamSnapshot.Removed] = []) -> [Row] {
        ids.compactMap { id in
            guard let task = tasks.first(where: { $0.id == id }) else { return nil }
            let agent = agents.first { $0.id == task.assignee }
            let name = agent?.name ?? removed.first { $0.id == task.assignee }?.name ?? task.assignee
            let shipped = TaskCard.shipped(task)?.text
            if let hand = inHand(task.status) {
                return Row(id: id, assignee: task.assignee, name: name, avatar: agent?.avatar, shipped: shipped, line: task.title, end: hand.end, tone: hand.tone, verdict: nil)
            }
            let said = TaskCard.end(task)?.said
            let passed = task.status == "done" && task.verified
            let verdict: String? = passed ? nil : task.status == "interrupted" ? "Cut off"
                : Steps.verdict(status: task.status, verified: task.verified, error: task.error, record: task.record, facts: Steps.facts(record: task.record))?.word ?? "Not verified"
            let ran = task.record.map { $0.endedAt - $0.startedAt }
            let line = said.map { $0.isEmpty ? task.title : ResultWords.firstSentence($0) } ?? task.title
            let tone: Tone = passed ? .passed : task.status == "interrupted" ? .waiting : .failed
            return Row(id: id, assignee: task.assignee, name: name, avatar: agent?.avatar, shipped: shipped, line: line, end: ran.map { $0 >= 500 ? Steps.workedFor($0) : "" } ?? "", tone: tone, verdict: verdict)
        }
    }

    /// The card's head: how many tasks it gave, and how they stand ("Gave 3 tasks · 1 done · 2 in hand").
    static func head(_ tones: [Tone]) -> String {
        let n = tones.count
        let done = tones.filter { $0 == .passed }.count
        let failed = tones.filter { $0 == .failed }.count
        let hand = n - done - failed
        let gave = "Gave \(n) \(n == 1 ? "task" : "tasks")"
        if done == n { return "\(gave) · \(n == 1 ? "done" : "all done")" }
        let parts: [String?] = [gave, done > 0 ? "\(done) done" : nil, hand > 0 ? "\(hand) in hand" : nil, failed > 0 ? "\(failed) didn't pass" : nil]
        return parts.compactMap(\.self).joined(separator: " · ")
    }
}
