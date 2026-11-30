import Foundation

/// How a task another node handed over is said to you (core's handoff-words.ts, held to the vectors' `handoffs`): which node,
/// as your fleet names it ("another node of yours" where it doesn't, never its id), and whether it came under your grant for
/// that pair or beyond it.
enum Handed {
    private static let by = "node:"

    /// The node a task was handed over from, by its id, as its task records who gave it (or proposed it); nil: it wasn't.
    static func from(_ who: String?) -> String? {
        guard let who, who.hasPrefix(by) else { return nil }
        return String(who.dropFirst(by.count))
    }

    /// Where it stands with you: taken at once under your grant; beyond it, waiting for you, approved, declined, or ended
    /// before it was either, as far as its task says.
    enum State: String, Sendable { case under, waits, approved, declined, beyond }

    /// What is read of a task here.
    struct Task: Decodable, Sendable {
        var givenBy: String? = nil
        var proposedBy: String? = nil
        let status: String
        var error: String? = nil
        /// Whether its run has a record.
        var ran = false

        private enum Keys: String, CodingKey { case givenBy, proposedBy, status, error, record }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            givenBy = try c.decodeIfPresent(String.self, forKey: .givenBy)
            proposedBy = try c.decodeIfPresent(String.self, forKey: .proposedBy)
            status = try c.decode(String.self, forKey: .status)
            error = try c.decodeIfPresent(String.self, forKey: .error)
            ran = try c.contains(.record) && !c.decodeNil(forKey: .record)
        }

        init(_ task: TeamTask) { (givenBy, proposedBy, status, error, ran) = (task.givenBy, task.proposedBy, task.status, task.error, task.record != nil) }
    }

    /// Nil: no other node handed it over.
    static func state(_ task: TeamTask) -> State? { state(Task(task)) }
    static func state(_ task: Task) -> State? {
        guard from(task.proposedBy) != nil else { return from(task.givenBy) == nil ? nil : .under }
        if task.status == "proposed" { return .waits }
        // (A run has a record once it ended in its agent's hands; a stopped task with none may never have been approved.)
        if task.status != "stopped" || task.ran { return .approved }
        return task.error?.hasPrefix("Declined by you") == true ? .declined : .beyond
    }

    /// The name of the node that handed it over, of your fleet's (`nodes`, by their ids); nil: it isn't in it.
    static func node(_ task: TeamTask, nodes: [String: String]) -> String? { from(task.givenBy).flatMap { nodes[$0] } }

    /// A node as a sentence begins with it.
    private static func beginning(_ node: String?) -> String { node ?? "Another node of yours" }

    /// In a line on its card; nil: it wasn't handed over.
    static func line(_ task: TeamTask, node: String?) -> String? { line(Task(task), node: node) }
    static func line(_ task: Task, node: String?) -> String? {
        guard let state = state(task) else { return nil }
        if state == .waits { return "\(beginning(node)) handed this over beyond your grant: it starts when you approve it" }
        return "Handed over by \(node ?? "another node of yours")\(state == .under ? "" : ", beyond your grant")"
    }

    /// At its thread's head, who gave it and how (no full stop: its time follows it); nil: it wasn't handed over.
    static func dispatch(_ task: TeamTask, agent: String, node: String?) -> String? { dispatch(Task(task), agent: agent, node: node) }
    static func dispatch(_ task: Task, agent: String, node: String?) -> String? {
        switch state(task) {
        case nil: nil
        case .under: "\(beginning(node)) handed it over under your grant, and \(agent) took it"
        case .waits: "\(beginning(node)) handed it over beyond your grant: it starts when you approve it"
        case .approved: "\(beginning(node)) handed it over beyond your grant, and you approved it"
        case .declined: "\(beginning(node)) handed it over beyond your grant, and you declined it"
        case .beyond: "\(beginning(node)) handed it over beyond your grant"
        }
    }

    /// Over its Approve and Decline in its thread.
    static func ask(_ node: String?) -> String { "\(beginning(node)) handed this over beyond your grant. Nothing runs until you approve it." }

    /// Who asks, over its title, where what waits for you is listed.
    static func proposal(agent: String, node: String?) -> String { "\(beginning(node)) hands over to \(agent)" }

    /// Its agent's or its room's row in the list while it waits for you, its title as `titled` quotes it.
    static func row(_ titled: String, node: String?) -> String { "\(beginning(node)) hands over \(titled)" }
}
