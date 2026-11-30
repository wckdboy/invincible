import Foundation
import Testing
@testable import Invincible

/// A task's proof, summarised (the PWA's lib/proof.ts), against every case of the vectors' `proofSummaries` (proven,
/// passed before the work, a gate failed, a gate running, the reviewer reading, not checked yet, no gates, sent back, the
/// same model reviewed it, shipped, stopped, sent as a branch): each field as the web has it.
struct ProofSummaryTests {
    private final class Token {}

    struct Summary: Decodable, Equatable {
        struct Check: Decodable, Equatable { let kind: String; let title: String; let facts: String; let word: String; let state: String }
        struct Files: Decodable, Equatable { let files: Int; let added: Int?; let removed: Int? }
        struct Shipped: Decodable, Equatable { let text: String; let url: String }
        let headline: String
        let passed: Bool?
        let by: String?
        let line: String
        let `where`: String?
        let segments: [String]
        let done: Int
        let of: Int
        let checks: [Check]
        let caveats: [String]
        let files: Files?
        let shipped: Shipped?
        let next: String?
    }

    struct Case: Decodable {
        struct Known: Decodable { let `where`: String?; let files: Summary.Files? }
        let name: String
        /// The task's fields a summary reads (lib/proof.ts ProofSummaryTask): the rest of a TeamTask is filled in here.
        let task: JSONValue
        let lines: [String]
        let known: Known
        let summary: Summary
    }

    /// A team's task from the fields a summary reads, the others neutral.
    static func teamTask(_ fields: JSONValue) throws -> TeamTask {
        var task = fields.object ?? [:]
        let neutral: [String: JSONValue] = ["id": .string("t"), "room": .string("room-t"), "assignee": .string("ada"), "title": .string("A task"), "goal": .string(""), "dependsOn": .array([]), "progress": .string(""), "updatedAt": .number(1_764_000_000_000)]
        for (key, value) in neutral where task[key] == nil { task[key] = value }
        return try JSONDecoder().decode(TeamTask.self, from: JSONEncoder().encode(JSONValue.object(task)))
    }

    static let cases: [Case] = {
        struct Root: Decodable { let proofSummaries: [Case] }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).proofSummaries
    }()

    /// Its trail's lines, ten seconds apart (as the vectors' proofTrail makes them).
    static func trail(_ lines: [String]) -> [TrailEntry] {
        lines.enumerated().map { TrailEntry(n: $0.offset + 1, at: 1_764_000_000_000 + Double($0.offset) * 10_000, text: $0.element) }
    }

    static func shown(_ s: ProofSummary) -> Summary {
        Summary(
            headline: s.headline,
            passed: s.passed,
            by: s.by,
            line: s.line,
            where: s.where,
            segments: s.segments.map(\.rawValue),
            done: s.done,
            of: s.of,
            checks: s.checks.map { .init(kind: $0.kind.rawValue, title: $0.title, facts: $0.facts, word: $0.word, state: $0.state.rawValue) },
            caveats: s.caveats,
            files: s.files.map { .init(files: $0.files, added: $0.added, removed: $0.removed) },
            shipped: s.shipped.map { .init(text: $0.text, url: $0.url) },
            next: s.next?.rawValue
        )
    }

    @Test func everyProofIsSummarisedAsTheWebSummarisesIt() throws {
        #expect(Self.cases.count == 12)
        for item in Self.cases {
            let task = try Self.teamTask(item.task)
            let proof = Steps.proof(status: task.status, gates: task.gates ?? [], Self.trail(item.lines))
            let files = item.known.files.map { ProofSummary.Files(files: $0.files, added: $0.added, removed: $0.removed) }
            let got = Self.shown(ProofSummary.of(task, proof: proof, where: item.known.where, files: files))
            #expect(got == item.summary, "\(item.name): \(got)")
        }
    }

    /// An iPad's details say each thing once: with the summary in them, its cost and where its work went (or that there is
    /// work to ship) are the summary's alone; what the summary never says stays the details'.
    @Test func detailsSayWhatTheirSummaryDoesnt() throws {
        func task(_ status: String, verified: Bool = false, _ more: [String: JSONValue] = [:]) throws -> TeamTask {
            try Self.teamTask(.object(more.merging(["status": .string(status), "verified": .bool(verified)]) { $1 }))
        }
        let changes: JSONValue = .object(["files": .number(2), "artifact": .string("a")])
        let shipped: JSONValue = .object(["url": .string("https://github.com/o/r/pull/1"), "pr": .number(1)])
        let cases: [(String, TeamTask, Bool)] = [
            ("shipped", try task("done", verified: true, ["changes": changes, "shipped": shipped]), false),
            ("to ship", try task("done", verified: true, ["changes": changes]), false),
            ("a fix, onto its own branch", try task("done", verified: true, ["changes": changes, "fix": .object(["branch": .string("fix/dates")])]), true),
            ("nothing kept", try task("done", verified: true), true),
            ("failed", try task("failed"), true),
        ]
        for (name, one, ship) in cases {
            #expect(ProofSummary.detailsSay(one, summarised: true) == (cost: false, ship: ship), "\(name)")
            #expect(ProofSummary.detailsSay(one, summarised: false) == (cost: true, ship: true), "\(name), alone")
        }
        // A device that may not ship it is offered nothing there: the details still say it is ready.
        #expect(ProofSummary.detailsSay(cases[1].1, summarised: true, canAct: false) == (cost: false, ship: true))
    }

    /// Its durations as lib/time.ts says them (the gates' times in its checks): "340 ms", "1.3 s" (a half up, as
    /// JavaScript's toFixed), "10 s", "2 min 5 s", "1 h 3 min".
    @Test func itsDurationsAreTheWebs() {
        #expect(ProofSummary.duration(340) == "340 ms")
        #expect(ProofSummary.duration(1_250) == "1.3 s")
        #expect(ProofSummary.duration(9_960) == "10.0 s")
        #expect(ProofSummary.duration(10_000) == "10 s")
        #expect(ProofSummary.duration(125_000) == "2 min 5 s")
        #expect(ProofSummary.duration(120_000) == "2 min")
        #expect(ProofSummary.duration(3_780_000) == "1 h 3 min")
        #expect(ProofSummary.duration(3_600_000) == "1 h")
    }
}
