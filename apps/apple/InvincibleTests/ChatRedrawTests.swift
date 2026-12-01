#if os(iOS)
import CryptoKit
import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Invincible

/// What an event of a streamed answer draws again: the message it changes, and of that its last block, never the messages
/// before it. Until 1 December 2026 each drew every message of the chat and read all their Markdown again (a rich answer of
/// 107 words in a chat of twenty-five exchanges: 2,241 texts read).
@MainActor @Suite(.serialized) struct ChatRedrawTests {
    @Test func theSameWordsAreReadOnceAndOthersAreOthers() {
        let kept = MarkdownKept(most: 4_000)
        let words = "# A title\n\nSome words, and `code`.\n\n- one\n- two"
        #expect(kept.blocks(words) == Markdown.parse(words) && kept.parsed == 1)
        #expect(kept.blocks(words) == Markdown.parse(words) && kept.parsed == 1)
        #expect(kept.blocks(words + "!") == Markdown.parse(words + "!") && kept.parsed == 2)
        // The ones longest unread go once it holds enough: the one read last stays.
        for n in 0..<8 { _ = kept.blocks("\(n) " + String(repeating: "x", count: 900)) ; _ = kept.blocks(words) }
        let before = kept.parsed
        _ = kept.blocks(words)
        #expect(kept.parsed == before)
        _ = kept.blocks("0 " + String(repeating: "x", count: 900))
        #expect(kept.parsed == before + 1)
        // One too long to be worth its place is read each time.
        let long = String(repeating: "y", count: 1_001)
        _ = kept.blocks(long); _ = kept.blocks(long)
        #expect(kept.parsed == before + 3)
    }

    private func turn(_ id: Int, _ role: ChatThread.Turn.Role, _ content: String, _ status: ChatThread.Turn.Status = .done) -> ChatThread.Turn {
        ChatThread.Turn(id: id, role: role, content: content, steps: [], status: status)
    }

    @Test func aRowIsTheSameWhileItsTurnAndWhatItOffersAre() {
        let said = turn(1, .assistant, "Done.")
        let row = { (turn: ChatThread.Turn, edit: Bool, again: Bool) in MessageRow(turn: turn, reply: { _ in }, edit: edit ? { _ in } : nil, askAgain: again ? {} : nil) }
        #expect(row(said, false, false) == row(said, false, false))
        #expect(row(said, false, false) != row(said, false, true) && row(said, false, false) != row(said, true, false))
        var more = said
        more.content += " And more."
        #expect(row(said, false, false) != row(more, false, false))
        var ended = said
        ended.status = .error
        #expect(row(said, false, false) != row(ended, false, false))
        #expect(MessageRow(turn: said, retry: {}) != MessageRow(turn: said))
    }

    /// On screen: a long chat with an answer streaming into it. Each event reads the answer's own words and nothing else's.
    @Test func eachEventReadsTheAnswersOwnWordsAlone() async throws {
        let before = (0..<24).map { #"{"id":\#($0 + 1),"role":"\#($0 % 2 == 0 ? "user" : "assistant")","content":"Part \#($0) of it, \#(UUID().uuidString)\n\n- one\n- two","status":"done","createdAt":\#(1000 + $0),"steps":[]}"#.replacingOccurrences(of: "\n", with: "\\n") }.joined(separator: ",")
        let detail: TestNode.Answer = .json(#"{"conversation":{"id":"cv_1","title":"Logs","role":"planner","pinned":false,"messages":[\#(before)],"turn":null}}"#)
        let words = (0..<200).map { "word\($0) " }
        var parts: [(afterMs: Int, bytes: Data)] = [(0, Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk("data: {\"type\":\"turn\",\"id\":\"tn_1\",\"conversation\":\"cv_1\",\"answer\":null,\"role\":\"planner\",\"replay\":false}\n\n"))]
        parts += words.map { (60, TestNode.Answer.chunk("data: {\"type\":\"text\",\"text\":\"\($0)\"}\n\n")) }
        let node = try await TestNode(detail, TestNode.Answer(parts: parts, held: true))
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.redraw"
        try? DeviceKey.delete(tag: tag)
        let key = try DeviceKey.create(tag: tag)
        defer { try? DeviceKey.delete(tag: tag) }
        let session = Session(key: key, node: PairedNode(origin: node.origin, device: key.device, name: "tests", fleet: "f_tests", nodeId: nil))
        session.client.pin.proved()
        let chat = ChatModel()
        await chat.open("cv_1", with: session.client)
        try #require(chat.thread.turns.count == 24, "\(chat.problem ?? "")")
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = UIHostingController(rootView: NavigationStack { ChatView(session: session, chat: chat) })
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(800))
        let read = MarkdownKept.shared.parsed
        chat.draft = "And now?"
        chat.send(with: session.client)
        // Ten words on end with no earlier answer drawn again. (SwiftUI doesn't always compare at first: on a loaded Mac `==` was
        // not once called for the first words, up to thirty of them, and every row was drawn for each; then it was. 1 December
        // 2026.) A row that is never the same is drawn for each of the two hundred.
        var askedAt: [Int: Int] = [:]
        var quiet = false
        let end = Date.now.addingTimeInterval(40)
        while !quiet, Date.now < end, chat.thread.turns.last?.content.hasSuffix("word199 ") != true {
            try await Task.sleep(for: .milliseconds(5))
            let come = chat.thread.turns.last?.content.split(separator: " ").count ?? 0
            askedAt[come] = MarkdownKept.shared.asked
            if come > 10, let before = askedAt[come - 10] { quiet = MarkdownKept.shared.asked - before <= 2 }
        }
        #expect(quiet, "Earlier answers were drawn again for every word: \(askedAt.sorted { $0.key < $1.key }.suffix(12))")
        // Its own words aren't kept while they come; nothing that was said before is read again.
        #expect(MarkdownKept.shared.parsed == read, "\(MarkdownKept.shared.parsed - read) texts were read again")
    }

    private func node(_ parts: [(afterMs: Int, String)], kept: String = "null", held: Bool) async throws -> TestNode {
        let head = Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk("data: {\"type\":\"turn\",\"id\":\"tn_1\",\"conversation\":\(kept),\"answer\":null,\"role\":\"planner\",\"replay\":false}\n\n")
        return try await TestNode(TestNode.Answer(parts: [(0, head)] + parts.map { ($0.afterMs, TestNode.Answer.chunk($0.1)) } + (held ? [] : [(0, Data("0\r\n\r\n".utf8))]), held: held))
    }

    private func client(_ node: TestNode) -> NodeClient { NodeClient(origin: node.origin, signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: NodePin("n", proven: true)) }
    private func text(_ words: String) -> String { "data: {\"type\":\"text\",\"text\":\"\(words)\"}\n\n" }

    private func until(_ seconds: Double = 10, _ done: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while !done() {
            if Date.now > end { return false }
            try? await Task.sleep(for: .milliseconds(2))
        }
        return true
    }

    /// Words that come faster than a screen is worth drawing for are drawn together, all of them, thirty times a second at most.
    @Test func wordsAreDrawnTogetherThirtyTimesASecondAtMost() async throws {
        let words = (0..<200).map { "w\($0) " }
        let node = try await node(words.map { (5, text($0)) }, held: false)
        defer { node.stop() }
        let chat = ChatModel(), client = client(node)
        var lengths: [Int] = []
        chat.draft = "Tell me."
        let began = Date.now
        chat.send(with: client)
        #expect(await until {
            let length = chat.thread.turns.last?.content.utf16.count ?? 0
            if length != lengths.last { lengths.append(length) }
            return chat.thread.turns.last?.status == .done
        })
        let seconds = Date.now.timeIntervalSince(began)
        #expect(chat.thread.turns.last?.content == words.joined())
        print("TOGETHER drawn \(lengths.count) times in \(seconds) s for 200 words")
        #expect(Double(lengths.count) <= seconds * 31 + 3, "Drawn \(lengths.count) times in \(seconds) s")
        #expect(lengths.count >= 8, "Drawn \(lengths.count) times: held back")
    }

    /// The first words are drawn as they come, and what comes after words (a tool, its end) after all of them.
    @Test func theFirstWordsComeAtOnceAndWhatFollowsWordsFollowsThemAll() async throws {
        let node = try await node([(50, text("One ")), (0, text("two ")), (0, "data: {\"type\":\"tool\",\"id\":\"t1\",\"name\":\"look\",\"title\":\"Looking\",\"input\":\"\"}\n\n"), (400, text("three."))], held: true)
        defer { node.stop() }
        let chat = ChatModel(), client = client(node)
        chat.draft = "Tell me."
        chat.send(with: client)
        #expect(await until(2) { chat.thread.turns.last?.content.hasPrefix("One ") == true })
        #expect(await until(2) { chat.thread.turns.last?.steps.contains { $0.text == "Looking" } == true })
        #expect(chat.thread.turns.last?.content == "One two ")
        #expect(await until(2) { chat.thread.turns.last?.content == "One two three." })
        let steps = chat.thread.turns.last?.steps.map(\.text) ?? []
        let looked = try #require(steps.firstIndex(of: "Looking"))
        #expect(steps[..<looked].contains("Answering") && steps[looked...].contains("Answering"), "\(steps)")
        // Left, what came is drawn.
        chat.linkLost()
        #expect(chat.thread.turns.last?.content == "One two three.")
    }

    /// A watch gone silent for three of the node's beats is dropped; one that goes on saying something isn't.
    @Test func aWatchIsDeadOnlyOnceItIsSilent() async throws {
        let beating = try await node((0..<14).map { _ in (100, ": beat\n\n") }, kept: #""cv_1""#, held: true)
        defer { beating.stop() }
        let chat = ChatModel(), client = client(beating)
        chat.beat = 200
        chat.draft = "Tell me."
        chat.send(with: client)
        try await Task.sleep(for: .milliseconds(1_200))
        #expect(chat.answering, "Dropped though it beat")
        #expect(await until(4) { !chat.answering }, "Silent, it was watched on")
    }
}
#endif
