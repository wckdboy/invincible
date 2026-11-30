import Foundation
import Testing
@testable import Invincible

/// A chat on screen is the PWA's, turn for turn (`apps/web/src/lib/turns.ts`): a kept chat as it stands, a turn's stream
/// applied event by event, a turn attached to while it runs and rebuilt from the node's replay, and a watch cut short.
struct ThreadTests {
    let vectors = Vectors.shared

    @Test(arguments: Vectors.shared.threads.map(\.name))
    func aChatReadsAsThePWAShowsIt(_ name: String) throws {
        let scenario = try #require(vectors.threads.first { $0.name == name })
        var thread = ChatThread(kept: scenario.messages, role: scenario.role)
        if let question = scenario.question { thread.begin(question: question, role: scenario.role) }
        for event in scenario.events {
            switch event {
            case .null: thread.end()
            case .string(let cut): thread.fail(cut)
            default: thread.apply(try #require(ChatEvent(json: event.text), "\(name): \(event.text)"))
            }
        }
        let shown = thread.turns.map { turn in
            Vectors.Thread.Turn(
                role: turn.role.rawValue,
                content: turn.content,
                status: turn.status.rawValue,
                error: turn.error,
                sid: turn.sid,
                steps: turn.steps.map { .init(text: $0.text, detail: $0.detail, state: $0.state.rawValue, tool: $0.tool) },
                look: turn.look
            )
        }
        #expect(shown == scenario.turns)
    }

    @Test func aWatchThatWasLeftEndsNothing() {
        // Nothing is being written: ending or failing changes nothing on screen.
        var thread = ChatThread(kept: vectors.threads[0].messages, role: "planner")
        let before = thread
        thread.end()
        thread.fail("gone")
        #expect(thread == before)
    }

    /// Each turn keeps its own time, as the web's turns do, for the card of the tasks an answer gave to be placed under
    /// it (TasksGiven.toTurns): a kept message's from when it was said to when it ended; yours from when you sent it; an
    /// answer from when it began here to when it ended, none while it writes. The chat's time marks keep theirs (`at`).
    @Test func eachTurnKeepsItsOwnStartAndEnd() throws {
        let kept = try JSONDecoder().decode([StoredMessage].self, from: Data(#"""
        [{"id": 1, "role": "user", "content": "Have the agents restore it.", "attachments": null, "look": null, "model": null, "steps": [], "status": "done", "error": null, "createdAt": 1764000000000},
         {"id": 2, "role": "assistant", "content": "Two of the agents have it.", "attachments": null, "look": null, "model": "stand-in/planner", "steps": [], "status": "done", "error": null, "createdAt": 1764000001000, "endedAt": 1764000060000}]
        """#.utf8))
        var thread = ChatThread(kept: kept, role: "planner")
        #expect(thread.turns.map(\.startedAt) == [1_764_000_000_000, 1_764_000_001_000])
        #expect(thread.turns.map(\.endedAt) == [nil, 1_764_000_060_000])
        #expect(thread.turns.map(\.at) == [1_764_000_000_000, 1_764_000_001_000])
        let before = Date.now.timeIntervalSince1970 * 1000
        thread.begin(question: "And check the missing-file case.", role: "planner")
        let answer = try #require(thread.turns.last)
        #expect(answer.role == .assistant && answer.endedAt == nil)
        #expect((answer.startedAt ?? 0) >= before && (thread.turns[2].startedAt ?? 0) >= before)
        thread.apply(.text("On it."))
        thread.end()
        let ended = try #require(thread.turns.last?.endedAt)
        #expect(ended >= (answer.startedAt ?? .infinity))
        // Placed by them: a task given while the answer wrote goes under it.
        let turns = thread.turns.compactMap { turn in turn.startedAt.map { TasksGiven.Turn(id: turn.id, assistant: turn.role == .assistant, startedAt: $0, endedAt: turn.endedAt) } }
        let placed = TasksGiven.toTurns(turns, given: [GivenTask(task: "a", at: 1_764_000_030_000), GivenTask(task: "b", at: ended - 1)])
        #expect(placed.map(\.turn) == [thread.turns[1].id, answer.id] && placed.map(\.tasks) == [["a"], ["b"]])
    }
}

/// A tool's step as the work log shows it: its command and what came back, from the step's detail (lib/turns.ts' form).
struct WorkLogTests {
    @Test func aCommandAndWhatCameBack() {
        let ran = WorkLog.parts(#"{"command":"bun test test/auth","timeoutSec":120} → 14 pass, 0 fail"#)
        #expect(ran.command == "bun test test/auth")
        #expect(ran.answer == "14 pass, 0 fail")
        // A command of several lines shows its first; a step still running has no answer yet.
        #expect(WorkLog.parts(#"{"command":"cd /work\ngit status"}"#).command == "cd /work")
        #expect(WorkLog.parts(#"{"command":"ls"}"#).answer == nil)
    }

    @Test func aToolWithoutACommandShowsNone() {
        #expect(WorkLog.parts(#"{"query":"redirects"} → 3 results"#).command == nil)
        #expect(WorkLog.parts(nil).command == nil)
        #expect(WorkLog.parts("not json").command == nil)
    }
}
