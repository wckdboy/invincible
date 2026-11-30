import Foundation
import Testing
@testable import Invincible

/// Receipts (the PWA's lib/receipt.ts), against the vectors' `receipts`: every shipped task's (prices known, none,
/// uncounted, unpriced; a pull request or a branch), every ship mark said the same in the receipt, the given card's row
/// and the proof summary, and every decided approval's (from a device, by a standing order, by your agent itself, asked
/// by an agent, a loop or a run, failed, approved and on its way, declined, its outcome unknown).
struct ReceiptsTests {
    private final class Token {}

    struct Receipt: Decodable, Equatable {
        struct Row: Decodable, Equatable { let label: String; let value: String; let tech: Bool }
        struct Link: Decodable, Equatable { let url: String; let text: String }
        let title: String
        let passed: Bool
        let line: String?
        let rows: [Row]
        let link: Link?
    }

    struct Ship: Decodable {
        let task: TeamTask
        let agent: String
        let prices: Spend.Prices?
        let receipt: Receipt?
    }

    struct Mark: Decodable {
        struct Summary: Decodable { let next: String?; let shipped: ProofSummaryTests.Summary.Shipped? }
        let receipt: Receipt?
        let row: String?
        let summary: Summary
    }

    struct Action: Decodable {
        let action: ActionView
        let receipt: Receipt?
    }

    struct Vectors: Decodable {
        let ships: [Ship]
        let marks: [Mark]
        let actions: [Action]
    }

    static let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!

    static let vectors: Vectors = {
        struct Root: Decodable { let receipts: Vectors }
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).receipts
    }()

    static func shown(_ r: Receipts.Receipt?) -> Receipt? {
        r.map { r in Receipt(title: r.title, passed: r.passed, line: r.line, rows: r.rows.map { .init(label: $0.label, value: $0.value, tech: $0.tech) }, link: r.link.map { .init(url: $0.url, text: $0.text) }) }
    }

    @Test func everyShipsReceiptIsTheWebs() {
        #expect(Self.vectors.ships.count == 7)
        for (n, ship) in Self.vectors.ships.enumerated() {
            #expect(Self.shown(Receipts.ship(ship.task, agent: ship.agent, prices: ship.prices)) == ship.receipt, "ship \(n) (\(ship.task.id))")
        }
    }

    /// On an iPad the thread's line says its proof, or its details beside it do (its cost too), and the receipt says neither
    /// again; where the work went, whose it was and its link stay. An iPhone's is the web's, whole.
    @Test func inAThreadTheReceiptRepeatsNoProof() throws {
        var told = 0
        for ship in Self.vectors.ships {
            guard let receipt = Receipts.ship(ship.task, agent: ship.agent, prices: ship.prices) else { continue }
            #expect(Receipts.inThread(receipt, wide: false, beside: false) == receipt)
            let closed = Receipts.inThread(receipt, wide: true, beside: false), open = Receipts.inThread(receipt, wide: true, beside: true)
            #expect(closed.rows == receipt.rows.filter { $0.label != "Proof" }, "\(ship.task.id)")
            #expect(open.rows == receipt.rows.filter { $0.label != "Proof" && $0.label != "Cost" }, "\(ship.task.id)")
            for shown in [closed, open] { #expect(shown.title == receipt.title && shown.line == receipt.line && shown.link == receipt.link && shown.passed == receipt.passed) }
            if receipt.rows.contains(where: { $0.label == "Proof" }), receipt.rows.contains(where: { $0.label == "Cost" }) { told += 1 }
        }
        #expect(told > 0)
    }

    /// Each mark as the node writes it (none, a pull request's, one from before, a branch sent), on the first ship's
    /// task: the same words in its receipt, on the given card's row and in its proof summary.
    @Test func whereShippedWorkWentIsSaidTheSameEverywhere() throws {
        let raw = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: Self.url)) as? [String: Any])
        let receipts = try #require(raw["receipts"] as? [String: Any])
        let base = try #require((receipts["ships"] as? [[String: Any]])?.first?["task"] as? [String: Any])
        let marks = try #require(receipts["marks"] as? [[String: Any]])
        #expect(marks.count == 4 && Self.vectors.marks.count == 4)
        for (n, (mark, want)) in zip(marks, Self.vectors.marks).enumerated() {
            var task = base
            task["id"] = "m"
            task["title"] = "Restore the last workspace"
            task["gates"] = [String]()
            task["shipped"] = mark["shipped"] is NSNull ? nil : mark["shipped"]
            let made = try JSONDecoder().decode(TeamTask.self, from: JSONSerialization.data(withJSONObject: task))
            #expect(Self.shown(Receipts.ship(made, agent: "Ada", prices: nil)) == want.receipt, "mark \(n): receipt")
            let row = TasksGiven.rows(["m"], tasks: [made], agents: [.init(id: "ada", name: "Ada")]).first
            #expect(row?.shipped == want.row, "mark \(n): the given card's row")
            let summary = ProofSummary.of(made, proof: Steps.proof(status: made.status, gates: [], []))
            #expect(summary.next?.rawValue == want.summary.next, "mark \(n): the summary's next step")
            #expect(summary.shipped.map { ProofSummaryTests.Summary.Shipped(text: $0.text, url: $0.url) } == want.summary.shipped, "mark \(n): the summary's shipped")
        }
    }

    /// The device an approval was answered from, named as the fleet names it once its names are known, whichever device it
    /// is; before that, this one as what it is and another not at all; an id the fleet doesn't list, or one with no name
    /// there, never as an empty word.
    @Test func anApprovalsReceiptNamesTheDeviceItWasAnsweredFrom() throws {
        let fleet = try JSONDecoder().decode(Receipts.Devices.self, from: Data(#"{"fleet":"f","name":"homelab","self":"n_1","devices":[{"id":"c_phone","name":"Ada's iPhone","kind":"client"},{"id":"c_mac","name":"Studio","kind":"client"},{"id":"c_blank","name":"","kind":"client"}],"peers":[],"events":0,"digest":""}"#.utf8))
        let names = fleet.names
        func said(_ id: String, _ names: [String: String]) -> String? { Receipts.device(id, names: names, own: "c_phone", kind: "iPhone") }
        #expect(said("c_mac", names) == "Studio")
        #expect(said("c_phone", names) == "Ada's iPhone")
        #expect(said("c_phone", [:]) == "this iPhone" && said("c_mac", [:]) == nil)
        #expect(said("c_gone", names) == nil && said("c_blank", names) == nil)
        // In the receipt itself: the vectors' approval from a phone, read on another device that knows the fleet's names.
        let action = try #require(Self.vectors.actions.first { $0.action.decidedVia == "c_phone" }).action
        let read = { (names: [String: String]) in Receipts.action(action, device: { Receipts.device($0, names: names, own: "c_mac", kind: "iPad") }, agent: { _ in nil })?.rows.first { $0.label == "Approved" }?.value }
        #expect(read(names) == "by you, from Ada's iPhone" && read([:]) == "by you")
    }

    @Test func everyDecidedApprovalsReceiptIsTheWebs() {
        #expect(Self.vectors.actions.count == 10)
        for (n, item) in Self.vectors.actions.enumerated() {
            let got = Receipts.action(item.action, device: { $0 == "c_phone" ? "Ada's iPhone" : nil }, agent: { $0 == "ada" ? "Ada" : nil })
            #expect(Self.shown(got) == item.receipt, "action \(n) (\(item.action.state))")
        }
    }
}
