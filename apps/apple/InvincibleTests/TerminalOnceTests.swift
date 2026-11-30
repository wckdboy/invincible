import CryptoKit
import Foundation
import Testing
@testable import Invincible

/// A terminal opened once, though its answer is lost, and what is typed into it typed once (core's terminal-input.ts, the
/// vectors' `changeKeys.typed`).
@MainActor @Suite(.serialized) struct TerminalOnceTests {
    private func client(_ node: TestNode, level: Int = ChangeKey.read) -> NodeClient {
        let pin = NodePin("n", proven: true)
        pin.changeKeys = level
        return NodeClient(origin: node.origin, signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: pin)
    }

    private static let size = TerminalSize(cols: 80, rows: 24)
    private func record(_ id: String, _ sandbox: String, exit: String = "null") -> String { #"{"id":"\#(id)","sandbox":"\#(sandbox)","cols":80,"rows":24,"exitCode":\#(exit)}"# }

    // MARK: opened once

    @Test func oneWhoseAnswerWasLostIsOpenedOnceSizeAndAll() async throws {
        let sandbox = "s-\(UUID().uuidString)"
        let node = try await TestNode(.json(#"{"terminals":[]}"#), .lost, .json(#"{"terminals":[]}"#), .json(#"{"terminal":\#(record("tm_1", sandbox)),"repeated":{"at":1}}"#))
        defer { node.stop() }
        let client = client(node)
        await #expect(throws: NodeError.self) { _ = try await Terminals.open(client, sandbox: sandbox, size: Self.size) }
        // Asked for again at another size (the phone turned meanwhile), it is the one it opened, as it was asked for.
        let opened = try await Terminals.open(client, sandbox: sandbox, size: TerminalSize(cols: 120, rows: 40))
        #expect(opened.terminal.id == "tm_1" && opened.fresh)
        let asked = node.taken.filter { $0.method == "POST" }
        #expect(asked.map(\.route) == ["/api/terminals", "/api/terminals"] && asked[0].body == asked[1].body && (asked[0].json["key"] as? String).map(ChangeKey.takes) == true, "\(asked.map(\.json))")
    }

    @Test func oneOpenAlreadyIsTakenUpAndNothingIsHeldForIt() async throws {
        let sandbox = "s-\(UUID().uuidString)"
        let node = try await TestNode(.json(#"{"terminals":[]}"#), .lost, .json(#"{"terminals":[\#(record("tm_1", sandbox))]}"#), .json(#"{"terminals":[]}"#), .json(#"{"terminal":\#(record("tm_2", sandbox))}"#))
        defer { node.stop() }
        let client = client(node)
        await #expect(throws: NodeError.self) { _ = try await Terminals.open(client, sandbox: sandbox, size: Self.size) }
        let up = try await Terminals.open(client, sandbox: sandbox, size: Self.size)
        #expect(up.terminal.id == "tm_1" && !up.fresh)
        // Ended since, the next is another, with a key of its own.
        _ = try await Terminals.open(client, sandbox: sandbox, size: Self.size)
        let asked = node.taken.filter { $0.method == "POST" }
        #expect(asked.count == 2 && asked[0].json["key"] as? String != asked[1].json["key"] as? String)
    }

    @Test func oneThatEndedSinceItWasOpenedIsOpenedAnew() async throws {
        let sandbox = "s-\(UUID().uuidString)"
        let node = try await TestNode(.json(#"{"terminals":[]}"#), .lost, .json(#"{"terminals":[]}"#), .json(#"{"terminal":\#(record("tm_1", sandbox, exit: "0")),"repeated":{"at":1}}"#), .json(#"{"terminal":\#(record("tm_2", sandbox))}"#))
        defer { node.stop() }
        let client = client(node)
        await #expect(throws: NodeError.self) { _ = try await Terminals.open(client, sandbox: sandbox, size: Self.size) }
        let opened = try await Terminals.open(client, sandbox: sandbox, size: Self.size)
        #expect(opened.terminal.id == "tm_2" && opened.fresh)
        let keys = node.taken.filter { $0.method == "POST" }.map { $0.json["key"] as? String }
        #expect(keys.count == 3 && keys[0] == keys[1] && keys[2] != keys[1])
    }

    @Test func aNodeThatTakesNoKeyForItIsSentNone() async throws {
        for level in 0..<ChangeKey.from("/api/terminals") {
            let sandbox = "s-\(UUID().uuidString)"
            let node = try await TestNode(.json(#"{"terminals":[]}"#), .json(#"{"terminal":\#(record("tm_1", sandbox))}"#))
            defer { node.stop() }
            _ = try await Terminals.open(client(node, level: level), sandbox: sandbox, size: Self.size)
            #expect(node.taken.last?.json["key"] == nil && node.taken.last?.json["sandbox"] as? String == sandbox, "\(level)")
        }
    }

    // MARK: typed once

    struct Typed: Decodable {
        struct Request: Decodable, Equatable { let nth: Int; let data: String; let answer: String }
        let input: JSONValue
        let runs: [[Request]]
    }

    private final class Token {}
    static let typed: Typed = {
        struct Keys: Decodable { let typed: Typed }
        struct Root: Decodable { let changeKeys: Keys }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).changeKeys.typed
    }()

    private struct Answered: Error { let how: String }

    private func until(_ done: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(5)
        while !done() {
            if Date.now > end { return false }
            try? await Task.sleep(for: .milliseconds(2))
        }
        return true
    }

    @Test func whatIsTypedIsNumberedAndSentAgainAsTheVectorsHaveIt() async {
        #expect(!Self.typed.runs.isEmpty)
        for run in Self.typed.runs {
            var answers = run.map(\.answer)
            var sent: [Typed.Request] = []
            var by = Set<String>()
            var now = 0.0
            let queue = TerminalInputQueue(send: { input in
                let answer = answers.isEmpty ? "typed" : answers.removeFirst()
                by.insert(input.sent?.by ?? "")
                sent.append(.init(nth: input.sent?.nth ?? 0, data: input.data ?? "", answer: answer))
                if answer != "typed" { throw Answered(how: answer) }
            }, failed: { _ in }, again: .init(lost: { ($0 as? Answered)?.how == "lost" }, now: { now }, wait: { now += $0 }))
            for key in ["a", "b", "c"] {
                queue.type(key)
                #expect(await until { queue.idle })
            }
            #expect(sent == run)
            #expect(by.count == 1 && by.allSatisfy(ChangeKey.takes), "One place's, for all of it: \(by)")
        }
    }

    @Test func whatIsTypedIsAsTheNodeReadsIt() throws {
        let input = Self.typed.input
        let one = TerminalTyped(try #require(input["terminal"]?.string), TerminalInput(data: input["data"]?.string, sent: .init(by: try #require(input["sent"]?["by"]?.string), nth: 1)))
        #expect(try NodeClient.object(one) == input.object)
        #expect(try NodeClient.object(TerminalTyped("tm_1", TerminalInput(size: Self.size))) == ["terminal": .string("tm_1"), "size": .object(["cols": .number(80), "rows": .number(24)])])
    }

    @Test func oneLostGoesAgainForAMinuteSoonAtFirst() async {
        var now = 0.0
        var waits: [Double] = []
        var sent: [TerminalInput.Sent?] = []
        var failures = 0
        let queue = TerminalInputQueue(send: { sent.append($0.sent); throw Answered(how: "lost") }, failed: { _ in failures += 1 }, again: .init(lost: { _ in true }, now: { now }, wait: { waits.append($0); now += $0 }))
        queue.type("a")
        #expect(await until { failures == 1 })
        #expect(waits.prefix(5) == [500, 1_000, 2_000, 4_000, 8_000])
        #expect(waits.max() == 8_000 && (60_000...68_000).contains(waits.reduce(0, +)), "\(waits)")
        #expect(Set(sent).count == 1)
        queue.type("b")
        try? await Task.sleep(for: .milliseconds(30))
        #expect(sent.count == waits.count + 1, "Something was typed after one that never arrived")
    }

    /// What a failure says of what was typed: lost, and sent again; or the node's word, and it ends.
    @Test func onlyWhatNobodyKnowsOfIsTypedAgain() async throws {
        func failure(_ answer: TestNode.Answer) async throws -> NodeError {
            let node = try await TestNode(answer)
            defer { node.stop() }
            let pin = NodePin("n", proven: true)
            pin.changeKeys = ChangeKey.read
            let client = NodeClient(origin: node.origin, signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: pin, numberedWait: 1)
            do { try await client.numbered("/api/terminals/input", TerminalTyped("tm_1", TerminalInput(data: "a"))) } catch let error as NodeError { return error }
            throw Answered(how: "nothing")
        }
        #expect(try await failure(.lost).answerLost)
        // (Within its own wait, the five seconds of one that is sent again, here one, not a change's half a minute.)
        let began = Date.now
        #expect(try await failure(TestNode.Answer(parts: [], held: true)).answerLost)
        #expect(Date.now.timeIntervalSince(began) < 15)
        #expect(try await failure(.json("<html>", status: "502 Bad Gateway", type: "text/html")).answerLost)
        #expect(try await !failure(.json(#"{"error":"something typed before this never arrived"}"#, status: "409 Conflict")).answerLost)
        #expect(try await !failure(.json(#"{"error":"rack stopped answering","unknown":true}"#, status: "502 Bad Gateway")).answerLost)
        #expect(!NodeError.notYours(other: "n_a").answerLost)
        let gone = NodeError(status: 0, message: "Can't reach it.", unreachable: true)
        #expect(gone.answerLost && !gone.unknown)
    }

    /// To a node from before, unnumbered as ever.
    @Test func aNodeFromBeforeIsTypedIntoAsItWas() {
        let pin = NodePin("n", proven: true)
        for level in 0...ChangeKey.read {
            pin.changeKeys = level
            #expect(pin.numbers == (level >= ChangeKey.numbered))
        }
    }
}
