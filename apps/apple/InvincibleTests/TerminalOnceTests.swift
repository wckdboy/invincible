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
}
