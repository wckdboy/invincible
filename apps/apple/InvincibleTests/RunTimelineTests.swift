import Foundation
import Testing
@testable import Invincible

/// A run's timeline (the PWA's lib/run-timeline.ts), against the vectors' `runTimelines`: each case's span, its marks,
/// its bars (fractions of the run, exactly) and its events with their clock times in the vectors' zone; and the lengths
/// in words.
struct RunTimelineTests {
    private final class Token {}

    struct Timeline: Decodable, Equatable {
        struct Tick: Decodable, Equatable { let x: Double; let label: String }
        struct Bar: Decodable, Equatable { let id: String; let assignee: String; let name: String; let x0: Double; let x1: Double; let label: String; let tone: String }
        struct Event: Decodable, Equatable { let at: Double; let time: String; let who: String; let text: String; let tone: String }
        let from: Double
        let to: Double
        let span: String
        let ticks: [Tick]
        let bars: [Bar]
        let events: [Event]
    }

    struct Vectors: Decodable {
        struct Team: Decodable { let tasks: [TeamTask]; let agents: [TasksGiven.Face] }
        struct Case: Decodable { let ids: [String]; let now: Double; let timeline: Timeline }
        struct Span: Decodable { let ms: Double; let words: String }
        let team: Team
        let zone: String
        let cases: [Case]
        let spans: [Span]
    }

    static let vectors: Vectors = {
        struct Root: Decodable { let runTimelines: Vectors }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).runTimelines
    }()

    @Test func itsLengthsAreSaidAsTheWebSaysThem() {
        #expect(Self.vectors.spans.count == 8)
        for span in Self.vectors.spans { #expect(RunTimeline.spanWords(span.ms) == span.words, "\(span.ms)") }
    }

    @Test func everyRunIsDrawnFromTheWebsNumbers() throws {
        let v = Self.vectors
        let zone = try #require(TimeZone(identifier: v.zone))
        #expect(v.cases.count == 4)
        for item in v.cases {
            let t = RunTimeline.of(item.ids, tasks: v.team.tasks, agents: v.team.agents, now: item.now, zone: zone)
            let got = Timeline(
                from: t.from,
                to: t.to,
                span: t.span,
                ticks: t.ticks.map { .init(x: $0.x, label: $0.label) },
                bars: t.bars.map { .init(id: $0.id, assignee: $0.assignee, name: $0.name, x0: $0.x0, x1: $0.x1, label: $0.label, tone: $0.tone.rawValue) },
                events: t.events.map { .init(at: $0.at, time: $0.time, who: $0.who, text: $0.text, tone: $0.tone.rawValue) }
            )
            #expect(got == item.timeline, "\(item.ids): \(got)")
        }
    }

    /// A steer is said as its speaker's: you, or your agent by its name. (The vectors' are all yours: the same, as your
    /// agent's.)
    @Test func yourAgentsSteersAreSaidByItsName() throws {
        let v = Self.vectors
        let item = try #require(v.cases.first { $0.timeline.events.contains { $0.text.hasPrefix("You: ") } })
        let tasks = v.team.tasks.map { task in
            var task = task
            task.steers = task.steers?.map { TeamTask.Steer(by: "primary", text: $0.text, at: $0.at, taken: $0.taken) }
            return task
        }
        for name in ["Your agent", "Argus"] {
            let t = RunTimeline.of(item.ids, tasks: tasks, agents: v.team.agents, now: item.now, zone: try #require(TimeZone(identifier: v.zone)), primary: name)
            let want = item.timeline.events.map { $0.text.hasPrefix("You: ") ? name + $0.text.dropFirst("You".count) : $0.text }
            #expect(t.events.map(\.text) == want, "\(name)")
        }
    }
}
