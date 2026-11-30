import Foundation
import Testing
@testable import Invincible

/// What is under way in a chat, in words: the PWA's lib/underway.ts, word for word (apps/web/src/lib/underway.test.ts).
struct UnderwayTests {
    let copenhagen = TimeZone(identifier: "Europe/Copenhagen")!
    /// 24 November 2026, 20:07:31 UTC: 21:07 in Copenhagen.
    let now = Date(timeIntervalSince1970: 1_795_550_851)

    @Test func aTimeIsTheTimeOfDayTodayWithItsDayOnAnother() {
        #expect(UnderwayWords.when(now.addingTimeInterval(2 * 3600), now: now, zone: copenhagen) == "23:07")
        #expect(UnderwayWords.when(Date(timeIntervalSince1970: 1_795_593_600), now: now, zone: copenhagen) == "Wed 25 Nov, 09:00")
    }

    /// A chat shows a task it gave once (the web's lib/underway.test.ts, 5f4c4179): one a card shows isn't in the strip too.
    @Test func theStripLeavesOutWhatACardShows() {
        let tasks = ["rio-1", "ada-2", "lin-3"].map { UnderwayView.Task(id: $0, title: "T", assignee: "a", name: "A", status: "running", progress: "", room: "r") }
        // Rio's and Ada's under the answers that gave them; Lin's given before the chat's loaded answers, so in no card.
        #expect(UnderwayWords.strip(tasks, carded: ["rio-1", "ada-2"]).map(\.id) == ["lin-3"])
        #expect(UnderwayWords.strip(tasks, carded: []).map(\.id) == ["rio-1", "ada-2", "lin-3"])
        #expect(UnderwayWords.strip([], carded: ["rio-1"]).isEmpty)
    }

    @Test func aTaskSaysHowItStands() {
        let task = UnderwayView.Task(id: "task-1", title: "The importer's tests", assignee: "coder", name: "Coder", status: "running", progress: "", room: "r")
        #expect(UnderwayWords.state(of: task) == "at work")
        #expect(UnderwayWords.state(of: UnderwayView.Task(id: "t", title: "x", assignee: "g", name: "G", status: "running", progress: "12 commands · running bun test\nmore", room: "r")) == "12 commands · running bun test")
        #expect(UnderwayWords.state(of: UnderwayView.Task(id: "t", title: "x", assignee: "a", name: "Ada", status: "queued", progress: "", room: "r")) == "waiting its turn")
    }

    @Test func aLookSaysWhenAndWhatAtAndComeBackIsHisOwnNote() {
        let look = UnderwayView.Look(id: "lk_AAAAAAAAAAAAAAAA", at: (now.timeIntervalSince1970 + 2 * 3600) * 1000, note: "Is the site live?")
        #expect(UnderwayWords.look(look, now: now, zone: copenhagen) == "Looking again at 23:07: Is the site live?")
        let back = StoredMessage.Look(set: now.timeIntervalSince1970 * 1000, note: "Is the site live?")
        #expect(UnderwayWords.looked(back, now: now.addingTimeInterval(3600), zone: copenhagen) == "It looked again, as it said at 21:07 it would: Is the site live?")
    }

    /// A look the node set for a task your agent gave that ended (core's lookedLine, the vectors' `looked`): which task
    /// and how it ended, from your side, never the node's note to your agent (the task's output fenced as data, and what
    /// to do next); one that can't be read is said in a line; a look of its own is said as before.
    @Test func aTaskThatEndedIsSaidFromYourSideNeverAsTheNodesNote() throws {
        final class Token {}
        struct Looked: Decodable { let look: StoredMessage.Look; let when: String; let line: String }
        struct Root: Decodable { let looked: [Looked] }
        let url = try #require(Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json"))
        let cases = try JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).looked
        #expect(cases.count == 4)
        for item in cases {
            #expect(UnderwayWords.lookedLine(item.look, when: item.when) == item.line, "\(item.look.note)")
        }
    }

    @Test func askedAgainSoonWhileATaskIsUnderWayOrHeIsAnsweringElseEveryHalfMinute() {
        let task = UnderwayView.Task(id: "task-1", title: "T", assignee: "coder", name: "Coder", status: "running", progress: "", room: "r")
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [task], looks: []), answering: false, now: now) == .seconds(5))
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [], looks: [look(in: 3600)]), answering: true, now: now) == .seconds(5))
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [], looks: [look(in: 3600), look(in: 7200)]), answering: false, now: now) == .seconds(30))
        #expect(UnderwayWords.nextAsk(.none, answering: false, now: now) == .seconds(30))
    }

    /// Its turn starts within the node's tick of it coming due, and the look is gone from the row then: never half a
    /// minute of a Cancel on a look it has already taken.
    @Test func aLooksRowGoesWhenItComes() {
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [], looks: [look(in: 3600), look(in: 12)]), answering: false, now: now) == .seconds(13))
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [], looks: [look(in: 12)]), answering: false, now: now.addingTimeInterval(12)) == .seconds(5))
        #expect(UnderwayWords.nextAsk(UnderwayView(tasks: [], looks: [look(in: 12)]), answering: false, now: now.addingTimeInterval(20)) == .seconds(5))
    }

    private func look(in seconds: Double) -> UnderwayView.Look {
        UnderwayView.Look(id: "lk_AAAAAAAAAAAAAAAA", at: (now.timeIntervalSince1970 + seconds) * 1000, note: "N")
    }

    @Test func theNodesAnswerIsReadAsItComes() throws {
        let json = #"{"tasks":[{"id":"task-1","title":"T","assignee":"coder","name":"Coder","status":"running","progress":"","room":"room-1","createdAt":1,"updatedAt":2}],"looks":[{"id":"lk_AAAAAAAAAAAAAAAA","conversation":"cv_x","at":1795558051000,"note":"N","set":1795550851000,"zone":"Europe/Copenhagen","state":"waiting","why":null}]}"#
        let view = try JSONDecoder().decode(UnderwayView.self, from: Data(json.utf8))
        #expect(view.tasks.map(\.name) == ["Coder"])
        #expect(view.looks.map(\.note) == ["N"])
        #expect(!view.isEmpty)
    }
}
