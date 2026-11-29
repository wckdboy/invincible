import Foundation
import Observation

/// What came of Ship it (POST /api/team/ship), and whether a task's Ship it is offered on this device.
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

    /// (Nothing is said of what came of it.)
    static func outcome(_ answer: Answer) -> Outcome { Outcome(shipped: nil, said: "") }

    /// Refused: the node's words, as they come.
    static func refused(_ message: String) -> String { message }
}

/// The tasks whose Ship it is under way on this device, or was answered here. (Nothing is kept: offered always.)
@MainActor @Observable final class ShipHold {
    static let shared = ShipHold()
    private(set) var held: Set<String> = []

    func offered(_ task: String) -> Bool { true }
    func underWay(_ task: String) {}
    func answered(_ task: String, sent: Bool) {}
}
