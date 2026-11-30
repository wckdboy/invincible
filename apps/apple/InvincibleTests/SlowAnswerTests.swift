import CryptoKit
import Foundation
import Testing
@testable import Invincible

/// An answer that begins within a second whatever its work takes (the node's early head, #184): a space, one more every ten
/// seconds, then the answer, or the failure that came of it at 200, in as many fields as a quick one would have. Its bytes
/// are a real node's, as it sent them (TestNode.Answer.begun), the time between them these tests'.
@Suite(.serialized) struct SlowAnswerTests {
    struct Said: Decodable, Equatable { let slow: Bool }

    /// `wait`: how long this client waits for the next of an answer.
    private func client(_ node: TestNode, wait: TimeInterval = 60, keyedWait: TimeInterval = 30, signer: any RequestSigner = FakeSigner(key: P256.Signing.PrivateKey())) -> NodeClient {
        let pin = NodePin("n", proven: true)
        pin.changeKeys = ChangeKey.read
        return NodeClient(origin: node.origin, signer: signer, pin: pin, wait: { _ in wait }, keyedWait: keyedWait)
    }

    private func failed(_ work: () async throws -> Void) async -> NodeError? {
        do { try await work() } catch { return error as? NodeError }
        return nil
    }

    struct Body: Encodable { var id = "forge" }
    private static let name: [String: JSONValue] = ["name": .string("nightly")]

    // (What the app waits for is the next of it, a space among them, never the whole: work may take minutes.)
    @Test func workThatTakesLongerThanTheAppWaitsForAWordIsWaitedForWhileItsSpacesCome() async throws {
        let node = try await TestNode(.slow(#"{"slow":true}"#, spaces: 16, everyMs: 250))
        defer { node.stop() }
        let client = client(node, wait: 3)
        for (way, ask) in [
            ("get", { try await client.get("/api/team", as: Said.self) }),
            ("read", { try await client.read("/api/team", as: Said.self).value }),
            ("post", { try await client.post("/api/loops", Body(), as: Said.self) }),
            ("once", { try await client.once(Once(), "/api/loops/run", Self.name, as: Said.self).value }),
        ] as [(String, () async throws -> Said)] {
            let began = Date.now
            #expect(try await ask() == Said(slow: true), "\(way)")
            #expect(Date.now.timeIntervalSince(began) > 3, "\(way) was over before the app's wait")
        }
    }

    @Test func anAnswerThatBeganAndStandsStillIsNobodyThereAndAChangeMayHaveGoneThrough() async throws {
        let node = try await TestNode(TestNode.Answer(parts: [(0, TestNode.Answer.begun)], held: true))
        defer { node.stop() }
        let client = client(node, wait: 1)
        let read = await failed { _ = try await client.get("/api/team", as: Said.self) }
        #expect(read?.unreachable == true && read?.status == 0, "\(read?.message ?? "nothing")")
        let one = Once()
        let change = await failed { _ = try await client.once(one, "/api/loops/run", Self.name, as: Said.self) }
        #expect(change?.message.hasSuffix(", so it may have gone through. Sending the same again in the next five minutes won't do it twice.") == true, "\(change?.message ?? "nothing")")
        #expect(one.lostWhere { _ in true } != nil)
        // (A change sent with a key waits less: it may be sent again.)
        let began = Date.now
        _ = await failed { _ = try await self.client(node, wait: 60, keyedWait: 1).once(Once(), "/api/loops/run", Self.name, as: Said.self) }
        #expect(Date.now.timeIntervalSince(began) < 20)
    }

    // A GET's answer begins early only for one that says it reads a failure that comes late: one that doesn't is answered
    // when its work is done, and a read of more than a minute was "Can't reach …: timed out".
    @Test func whatIsAskedSaysItReadsAFailureThatComesLateAndSignsIt() async throws {
        struct Vectors: Decodable { struct Late: Decodable { let path: String; let asked: String }; let late: [Late] }
        struct Root: Decodable { let changeKeys: Vectors }
        let url = try #require(Bundle(for: Signed.self).url(forResource: "core-vectors", withExtension: "json"))
        let late = try JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).changeKeys.late
        #expect(late.count == 2)
        for one in late { #expect(RequestAuth.readsLate(one.path) == one.asked) }
        let node = try await TestNode(.slow(#"{"slow":true}"#))
        defer { node.stop() }
        let signed = Signed()
        let client = client(node, signer: signed)
        _ = try await client.get("/api/team", as: Said.self)
        _ = try await client.read("/api/team?since=4", as: Said.self)
        _ = try await client.post("/api/team/room", Body(), as: Said.self)
        _ = try await client.once(Once(), "/api/team/give", Self.name, as: Said.self)
        #expect(node.taken.map(\.path) == ["/api/team?late=1", "/api/team?since=4&late=1", "/api/team/room?late=1", "/api/team/give?late=1"])
        #expect(signed.paths() == node.taken.map(\.path), "What is signed isn't what is asked")
        // (Whoami's proof is asked as it always was: any node, however old, answers it.)
        _ = try? await client.provenWhoami(challenge: "c2xpY2UtOC1jaGFsbGVuZ2U")
        #expect(node.taken.last?.path == "/api/whoami?challenge=c2xpY2UtOC1jaGFsbGVuZ2U")
    }

    @Test func aFailureThatCameLateIsTheRefusalItIsOfAReadAsOfAChange() async throws {
        let node = try await TestNode(.slow(#"{"error":"the room is closed","status":409}"#))
        defer { node.stop() }
        let client = client(node)
        for (way, ask) in [
            ("get", { _ = try await client.get("/api/team", as: JSONValue.self) }),
            ("read", { _ = try await client.read("/api/team", as: JSONValue.self) }),
            ("post", { _ = try await client.post("/api/team/messages", Body(), as: JSONValue.self) }),
        ] as [(String, () async throws -> Void)] {
            let refused = await failed(ask)
            #expect(refused?.status == 409 && refused?.message == "the room is closed" && refused?.unreachable == false && refused?.unknown == false, "\(way): \(refused?.message ?? "nothing")")
        }
        // (With all that a quick one says: what each field was refused for.)
        node.answer(.slow(#"{"error":"invalid input","issues":[{"path":["goal"],"message":"too short"}],"status":400}"#))
        #expect(await failed { _ = try await client.post("/api/team/give", Body(), as: JSONValue.self) }?.status == 400)
    }

    @Test func oneNobodyKnowsTheOutcomeOfSaysSoThoughItCameLate() async throws {
        let node = try await TestNode(.slow(#"{"error":"rack stopped answering","unknown":true,"status":502}"#))
        defer { node.stop() }
        let client = client(node), one = Once()
        let lost = await failed { _ = try await client.once(one, "/api/loops/run", Self.name, as: JSONValue.self) }
        #expect(lost?.unknown == true && lost?.unknownByNode == true)
        #expect(lost?.message == "rack stopped answering, so it may have gone through. Look before you do it again.")
        #expect(one.lostWhere { _ in true } == nil, "Its key isn't done with")
    }

    // (An answer may hold these words among others: only these fields, and no more, are a failure.)
    @Test func anAnswerThatOnlyHoldsTheseFieldsAmongOthersIsAnAnswer() async throws {
        for text in [#"{"error":"gave-up","status":"failed"}"#, #"{"error":null,"status":200}"#, #"{"error":"gave-up","status":409,"id":"task-1"}"#, #"[{"error":"x","status":409}]"#] {
            let node = try await TestNode(.slow(text))
            defer { node.stop() }
            let client = client(node)
            let want = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
            #expect(try await client.get("/api/team/task", as: JSONValue.self) == want)
            #expect(try await client.post("/api/team/task", Body(), as: JSONValue.self) == want)
        }
    }

    @Test func anAnswerCutOffInItsSpacesIsALostConnection() async throws {
        let node = try await TestNode(TestNode.Answer(parts: [(0, TestNode.Answer.begun), (50, TestNode.Answer.chunk(" "))]))
        defer { node.stop() }
        let client = client(node), one = Once()
        let lost = await failed { _ = try await client.once(one, "/api/loops/run", Self.name, as: JSONValue.self) }
        #expect(lost?.unreachable == true && lost?.unknown == true, "\(lost?.message ?? "nothing")")
        #expect(one.lostWhere { _ in true } != nil)
    }

    /// A signer that keeps what it signed.
    private final class Signed: RequestSigner, @unchecked Sendable {
        private let key = P256.Signing.PrivateKey()
        private let lock = NSLock()
        private var said: [String] = []
        var device: String { FakeSigner(key: key).device }
        func sign(_ message: Data) throws -> Data {
            lock.withLock { said.append(String(decoding: message, as: UTF8.self)) }
            return try FakeSigner(key: key).sign(message)
        }
        func paths() -> [String] { lock.withLock { said.map { $0.components(separatedBy: "\n").first { $0.hasPrefix("/api/") } ?? "" } } }
    }
}
