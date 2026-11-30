import Foundation
import Testing
@testable import Invincible

/// A task another node handed over, in core's words (handoff-words.ts): held to the vectors' `handoffs`, and said so wherever
/// it shows: its card, its thread's head and answers, who asks, its row in the list, and what is kept for the next start.
struct HandedTests {
    struct Vectors: Decodable {
        struct From: Decodable { let by: String; let from: String? }
        struct Case: Decodable { let name: String; let task: Handed.Task; let agent: String; let node: String?; let state: String?; let line: String?; let dispatch: String? }
        struct Waits: Decodable { let node: String?; let agent: String; let titled: String; let ask: String; let who: String; let row: String }
        struct Rows: Decodable {
            struct Row: Decodable { let id: String; let kind: String; let line: String; let plain: String }
            let name: String
            let nodes: [String: String]
            let snapshot: TeamSnapshot
            let rows: [Row]
        }
        let from: [From]
        let cases: [Case]
        let waits: [Waits]
        let rows: [Rows]
    }

    private final class Token {}
    static let vectors: Vectors = {
        struct Root: Decodable { let handoffs: Vectors }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).handoffs
    }()

    @Test func whichNodeHandedItOverIsReadAsCoreReadsIt() {
        #expect(!Self.vectors.from.isEmpty)
        for one in Self.vectors.from { #expect(Handed.from(one.by) == one.from, "\(one.by)") }
        #expect(Handed.from(nil) == nil)
    }

    @Test func whereItStandsAndItsLinesAreCores() {
        #expect(!Self.vectors.cases.isEmpty)
        for one in Self.vectors.cases {
            #expect(Handed.state(one.task)?.rawValue == one.state, "\(one.name)")
            #expect(Handed.line(one.task, node: one.node) == one.line, "\(one.name)")
            #expect(Handed.dispatch(one.task, agent: one.agent, node: one.node) == one.dispatch, "\(one.name)")
        }
        for one in Self.vectors.waits {
            #expect(Handed.ask(one.node) == one.ask && Handed.proposal(agent: one.agent, node: one.node) == one.who && Handed.row(one.titled, node: one.node) == one.row)
        }
    }

    @Test func itsRowInTheListSaysTheNode() {
        #expect(!Self.vectors.rows.isEmpty)
        for one in Self.vectors.rows {
            let agents = Roster.rows(snapshot: one.snapshot, asks: [], nodes: one.nodes), rooms = Roster.roomRows(snapshot: one.snapshot, nodes: one.nodes)
            let home = Home.rows(snapshot: one.snapshot, asks: [], nodes: one.nodes, now: 1_763_200_000_000)
            for want in one.rows {
                let got = want.kind == "room" ? rooms.first { $0.id == want.id }.map { ($0.line, $0.plain) } : agents.first { $0.id == want.id }.map { ($0.line, $0.plain) }
                #expect(got?.0 == want.line && got?.1 == want.plain, "\(one.name), \(want.id): \(String(describing: got))")
                #expect(home.first { $0.id == want.id }?.line == want.plain, "\(one.name), \(want.id) in the list")
            }
        }
    }

    private func task(_ fields: String) throws -> TeamTask {
        try JSONDecoder().decode(TeamTask.self, from: Data(#"{"id":"t","room":"r","assignee":"ada","title":"Sync the wiki","goal":"","dependsOn":[],"gates":[],"verified":false,"progress":"","output":"","error":null,"createdAt":1,"updatedAt":1,\#(fields)}"#.utf8))
    }

    private static let by = "node:n_" + String(repeating: "b", count: 43)

    /// Its card and its thread say it once, in place of who gave it and who proposed it, and never an id; anyone else's is as it was.
    @Test func itsCardAndItsThreadSayItAndNeverAnId() throws {
        let under = try task(#""status":"running","givenBy":"\#(Self.by)""#), beyond = try task(#""status":"proposed","givenBy":"\#(Self.by)","proposedBy":"\#(Self.by)""#)
        for node in ["laptop", nil] {
            for one in [under, beyond] {
                #expect(TaskCard.who(one, node: node, proposer: nil) == Handed.line(one, node: node))
                #expect(TaskCard.dispatch(one, agent: "Ada", node: node, proposer: nil) == Handed.dispatch(one, agent: "Ada", node: node))
                for said in [TaskCard.who(one, node: node, proposer: nil), TaskCard.dispatch(one, agent: "Ada", node: node, proposer: nil), TaskCard.ask(one, agent: "Ada", node: node, proposer: nil), TaskCard.asker(one, agent: "Ada", node: node)] {
                    #expect(said?.contains("n_b") == false, "\(said ?? "nothing")")
                }
            }
            #expect(TaskCard.ask(beyond, agent: "Ada", node: node, proposer: nil) == Handed.ask(node))
            #expect(TaskCard.asker(beyond, agent: "Ada", node: node) == Handed.proposal(agent: "Ada", node: node))
        }
        #expect(Handed.node(beyond, nodes: [String(Self.by.dropFirst(5)): "laptop"]) == "laptop" && Handed.node(beyond, nodes: [:]) == nil)
        let bea = try task(#""status":"proposed","proposedBy":"bea""#), given = try task(#""status":"running","givenBy":"owner""#), named = try task(#""status":"running""#)
        #expect(TaskCard.who(bea, node: nil, proposer: "Bea") == "Bea proposes this: it starts when you approve it")
        #expect(TaskCard.dispatch(bea, agent: "Ada", node: nil, proposer: "Bea") == "Bea proposes it: it starts when you approve it")
        #expect(TaskCard.ask(bea, agent: "Ada", node: nil, proposer: "Bea") == "Bea proposes this. Nothing runs until you approve it.")
        #expect(TaskCard.asker(bea, agent: "Ada", node: nil) == "Ada proposes" && TaskCard.asker(nil, agent: "Ada", node: nil) == "Ada proposes")
        #expect(TaskCard.who(given, node: nil, proposer: nil) == "Given to the agents by you" && TaskCard.who(named, node: nil, proposer: nil) == nil)
        #expect(TaskCard.dispatch(given, agent: "Ada", node: nil, proposer: nil) == "You gave it to the agents, and Ada took it as best suited")
        #expect(TaskCard.dispatch(named, agent: "Ada", node: nil, proposer: nil) == "Given to Ada by name")
    }

    /// What is kept for the next start keeps who gave it, so it says the same before the node has answered.
    @Test func whatIsKeptSaysItToo() throws {
        let node = PairedNode(origin: URL(string: "https://keep.example.test")!, device: "d", name: "tests", fleet: "f_tests", nodeId: nil)
        let team = Data(#"{"agents":[],"rooms":[],"deliveries":[],"tasks":[{"id":"t","room":"r","assignee":"ada","title":"Sync the wiki","goal":"","dependsOn":[],"gates":[],"status":"running","verified":false,"progress":"","output":"","error":null,"createdAt":1,"updatedAt":1,"givenBy":"\#(Self.by)"}]}"#.utf8)
        let record = try #require(KeptTable.record(for: node, team: team, turns: [], unread: [], asks: [], waiting: 0, at: 1))
        let kept = try #require(KeptTable.read(record, for: node)?.team.tasks.first)
        #expect(Handed.state(kept) == .under)
    }
}
