import Foundation
import Observation

/// What came of Ship it (POST /api/team/ship: the node's shipTeamTask), said as the node says it (the PWA's lib/ship.ts,
/// held to the vectors' ship; inv's ce0b86a8): its pull request, with its link, only where the receipt names one's
/// address; otherwise sent, with its receipt (the node marks the task sent onto its branch: TeamTask.Shipped, pull
/// false), or waiting on your word in Needs you; refused, in the node's own words. (The speed agent's find, 29
/// November 2026: the app said nothing of what came of it, and offered it again.)
enum Ship {
    /// The node's answer: its receipt (with the pull request's address and number where it names them), or the action
    /// that waits on your word.
    struct Answer: Decodable, Sendable, Equatable {
        let receipt: String?
        let url: String?
        let pr: Int?
        let asked: String?
    }

    /// The pull request it opened: its address, and its number where the receipt gives it.
    struct Shipped: Sendable, Equatable {
        let url: String
        let pr: Int?
    }

    struct Outcome: Sendable, Equatable {
        let shipped: Shipped?
        let said: String
    }

    static func outcome(_ answer: Answer) -> Outcome {
        if answer.asked != nil { return Outcome(shipped: nil, said: "It waits for your word in Needs you.") }
        if let url = answer.url, !url.isEmpty {
            return Outcome(shipped: Shipped(url: url, pr: answer.pr), said: answer.pr.map { "Pull request #\($0) opened" } ?? "Pull request opened")
        }
        let receipt = (answer.receipt ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return Outcome(shipped: nil, said: receipt.isEmpty ? "Sent. Its receipt names no pull request." : "Sent. Its receipt: \(receipt)")
    }

    /// Refused, in the node's own words: nothing was sent; or where they say that it may have been, as they say it.
    static func refused(_ message: String) -> String {
        message.hasPrefix("it may have been shipped") ? "I" + message.dropFirst() : "Not opened: \(message)"
    }
}

/// Whether a task's Ship it is offered on this device: never while one is under way, nor again once it was answered, as a
/// second would send the work twice; refused, nothing went, so it may be asked again. One for the app (`shared`).
@MainActor @Observable final class ShipHold {
    static let shared = ShipHold()
    private(set) var held: Set<String> = []

    func offered(_ task: String) -> Bool { !held.contains(task) }

    /// Its Ship it sent: not offered again while it is under way.
    func underWay(_ task: String) { held.insert(task) }

    /// Its Ship it answered: `sent`, it went (offered no more); refused, nothing went (offered again).
    func answered(_ task: String, sent: Bool) {
        if !sent { held.remove(task) }
    }
}

extension TaskCard {
    /// Its answers as this device offers them: `answers`, without Ship it while its ship is under way or answered here.
    @MainActor static func offered(_ task: TeamTask) -> (prominent: Action?, rest: [Action]) {
        let all = answers(task)
        guard !ShipHold.shared.offered(task.id) else { return all }
        return (all.prominent == .ship ? nil : all.prominent, all.rest.filter { $0 != .ship })
    }
}
