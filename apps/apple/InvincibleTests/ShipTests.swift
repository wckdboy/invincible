import Foundation
import Testing
@testable import Invincible

/// What came of Ship it against the vectors' `ship` section (the PWA's lib/ship.ts), and its offer held once on this
/// device. The speed agent's find (29 November 2026, inv's ce0b86a8): the app said nothing of what the node answered, and
/// offered Ship it again while one was under way and after a receipt that named no pull request (the node keeps the task
/// unshipped then), so a second tap would send the work twice.
@MainActor struct ShipTests {
    private struct Cases: Decodable {
        struct Outcome: Decodable {
            struct Shipped: Decodable { let url: String; let pr: Int? }
            let answer: Ship.Answer
            let shipped: Shipped?
            let said: String
        }
        struct Refused: Decodable { let message: String; let said: String }
        let outcomes: [Outcome]
        let refused: [Refused]
    }

    private struct File: Decodable { let ship: Cases }
    private final class Token {}

    private let cases: Cases = {
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(File.self, from: Data(contentsOf: url)).ship
    }()

    @Test func whatCameOfShipItIsThePWAs() {
        #expect(cases.outcomes.count == 5)
        for c in cases.outcomes {
            let got = Ship.outcome(c.answer)
            #expect(got.shipped == c.shipped.map { Ship.Shipped(url: $0.url, pr: $0.pr) }, "\(c.answer)")
            #expect(got.said == c.said, "\(c.answer)")
        }
        #expect(!cases.refused.isEmpty)
        for c in cases.refused { #expect(Ship.refused(c.message) == c.said) }
    }

    @Test func shipItIsOfferedOnceOnThisDevice() {
        let hold = ShipHold()
        #expect(hold.offered("task-a"))
        hold.underWay("task-a")
        #expect(!hold.offered("task-a"), "under way")
        hold.answered("task-a", sent: false)
        #expect(hold.offered("task-a"), "refused: nothing went")
        hold.underWay("task-a")
        hold.answered("task-a", sent: true)
        #expect(!hold.offered("task-a"), "answered")
        #expect(hold.offered("task-b"))
        #expect(hold.held == ["task-a"])
    }
}
