import Foundation
import Testing
@testable import Invincible

/// The tasks a chat gave, as one card under the answer that gave them (the PWA's lib/given.ts), against the vectors'
/// `given`: the clock's allowance, which answer each task goes under, the card's rows and its head.
struct TasksGivenTests {
    private final class Token {}

    struct Given: Decodable {
        struct Turn: Decodable { let id: Int; let role: String; let startedAt: Double; let endedAt: Double? }
        struct Placement: Decodable { let given: [GivenTask]; let placed: [JSONValue] }
        struct Team: Decodable { let tasks: [TeamTask]; let agents: [TasksGiven.Face]; let removed: [TeamSnapshot.Removed]? }
        struct Row: Decodable, Equatable {
            let id: String
            let assignee: String
            let name: String
            let avatar: JSONValue?
            let shipped: String?
            let line: String
            let end: String
            let tone: String
            let verdict: String?
        }
        struct Rows: Decodable { let ids: [String]; let rows: [Row]; let head: String }
        let skewMs: Double
        let turns: [Turn]
        let placements: [Placement]
        let team: Team
        let rows: [Rows]
    }

    struct Root: Decodable {
        let given: Given
    }

    static let vectors: Root = {
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url))
    }()

    @Test func eachTaskGoesUnderTheAnswerThatGaveIt() {
        let g = Self.vectors.given
        #expect(TasksGiven.skewMs == g.skewMs)
        let turns = g.turns.map { TasksGiven.Turn(id: $0.id, assistant: $0.role == "assistant", startedAt: $0.startedAt, endedAt: $0.endedAt) }
        #expect(!g.placements.isEmpty)
        for placement in g.placements {
            let want: [(Int, [String])] = placement.placed.compactMap { pair in
                guard let parts = pair.array, parts.count == 2, case .number(let id) = parts[0] else { return nil }
                return (Int(id), (parts[1].array ?? []).compactMap(\.string))
            }
            let got = TasksGiven.toTurns(turns, given: placement.given)
            #expect(got.map(\.turn) == want.map(\.0) && got.map(\.tasks) == want.map(\.1), "\(placement.given): \(got) against \(want)")
        }
    }

    @Test func theCardsRowsAndHeadAreTheWebs() {
        let g = Self.vectors.given
        #expect(g.rows.count == 3)
        for item in g.rows {
            let rows = TasksGiven.rows(item.ids, tasks: g.team.tasks, agents: g.team.agents, removed: g.team.removed ?? [])
            let got = rows.map { Given.Row(id: $0.id, assignee: $0.assignee, name: $0.name, avatar: $0.avatar, shipped: $0.shipped, line: $0.line, end: $0.end, tone: $0.tone.rawValue, verdict: $0.verdict) }
            #expect(got == item.rows, "\(item.ids)")
            #expect(TasksGiven.head(rows.map(\.tone)) == item.head, "\(item.ids)")
        }
    }
}
