import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import Invincible

/// A change sent again after its answer was lost happens once (Once, the web's lib/once.ts; core's change-key.ts): held to
/// the vectors' `changeKeys`, and over real connections (TestNode) with answers lost, refused, cut off and late.
@MainActor @Suite(.serialized) struct OnceTests {
    struct Vectors: Decodable {
        struct Key: Decodable { let key: String; let takes: Bool }
        struct Route: Decodable { let path: String; let from: Int; let body: [String: JSONValue] }
        struct Outcome: Decodable { let status: Int; let byNode: Bool; let known: Bool }
        struct Sends: Decodable {
            struct Step: Decodable { let send: String; let status: Int; let byNode: Bool; let waitMs: Double; let edited: Bool; let key: Int }
            let name: String
            let steps: [Step]
        }
        let keys: [Key]
        let read: Int
        let keptMs: Double
        let heldMs: Double
        let routes: [Route]
        let outcomes: [Outcome]
        let sends: [Sends]
    }

    private final class Token {}
    static let vectors: Vectors = {
        struct Root: Decodable { let changeKeys: Vectors }
        let url = Bundle(for: Token.self).url(forResource: "core-vectors", withExtension: "json")!
        return try! JSONDecoder().decode(Root.self, from: Data(contentsOf: url)).changeKeys
    }()

    private func client(_ node: TestNode, level: Int = ChangeKey.read) -> NodeClient {
        let pin = NodePin("n", proven: true)
        pin.changeKeys = level
        return NodeClient(origin: node.origin, signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: pin)
    }

    private func failed(_ work: () async throws -> Void) async -> NodeError? {
        do { try await work() } catch { return error as? NodeError }
        return nil
    }

    private func key(_ taken: TestNode.Taken) -> String? { taken.json["key"] as? String }

    // MARK: the rules

    @Test func aKeyIsCoresAndEachIsItsOwn() {
        let v = Self.vectors
        #expect(v.read == ChangeKey.read && v.heldMs == Once.heldMs && !v.keys.isEmpty && !v.outcomes.isEmpty)
        for one in v.keys { #expect(ChangeKey.takes(one.key) == one.takes, "\(one.key)") }
        let made = (0..<200).map { _ in ChangeKey.make() }
        #expect(made.allSatisfy(ChangeKey.takes) && Set(made).count == 200)
        for one in v.outcomes { #expect(ChangeKey.outcomeKnown(status: one.status, byNode: one.byNode) == one.known, "\(one.status) \(one.byNode)") }
    }

    /// Every route that takes a key is sent one by a node that says it takes one there, and by no other (a node refuses an
    /// input with a key it doesn't know of), whatever the vectors hold; and each this app sends one with is among them.
    @Test func eachRouteIsKeyedFromTheLevelTheNodeSaysItTakesItAt() async throws {
        let routes = Self.vectors.routes
        let sent: Set<String> = [NodeClient.chatPath, "/api/team/messages", "/api/team/tasks", "/api/team/give", AgentRoom.steerPath, "/api/turns/steer", "/api/conversations/queue"]
        #expect(sent.isSubset(of: routes.map(\.path)), "\(sent.subtracting(routes.map(\.path)))")
        #expect(Set(routes.map(\.from)) == Set(1...ChangeKey.read), "\(routes.map(\.from))")
        let node = try await TestNode(.json("{}"))
        defer { node.stop() }
        for level in 0...ChangeKey.read {
            let client = client(node, level: level)
            for route in routes {
                #expect(ChangeKey.from(route.path) == route.from, "\(route.path)")
                #expect(client.pin.takesKey(route.path) == (level >= route.from), "\(route.path) at \(level)")
                let body = route.body.filter { $0.key != "key" }
                #expect(body.count == route.body.count - 1 && route.body["key"]?.string.map(ChangeKey.takes) == true, "\(route.path)")
                if route.path == NodeClient.chatPath {
                    _ = await failed { for try await _ in client.chat(Once(), body) {} }
                } else {
                    _ = try await client.once(Once(), route.path, body, as: JSONValue.self)
                }
                let taken = try #require(node.taken.last)
                #expect(taken.route == route.path && (key(taken).map(ChangeKey.takes) ?? false) == (level >= route.from), "\(route.path) at \(level): \(taken.json)")
            }
        }
        #expect(node.taken.count == routes.count * (ChangeKey.read + 1))
    }

    @Test func aPlaceSendsTheKeysTheWebSends() {
        #expect(!Self.vectors.sends.isEmpty)
        for one in Self.vectors.sends {
            let clock = Mutex(0.0)
            let place = Once(now: { clock.withLock { $0 } })
            var made: [String] = []
            for step in one.steps {
                clock.withLock { $0 += step.waitMs }
                if step.edited { place.edited() }
                let sent = place.begin("/api/team/messages", ["room": .string("forge"), "text": .string(step.send)])
                #expect(ChangeKey.takes(sent.key))
                if !made.contains(sent.key) { made.append(sent.key) }
                #expect(made.firstIndex(of: sent.key) == step.key, "\(one.name): \(step.send)")
                place.end(sent, lost: !ChangeKey.outcomeKnown(status: step.status, byNode: step.byNode))
            }
        }
    }

    @Test func aRepeatSaysWhenItWasDone() throws {
        let zone = try #require(TimeZone(identifier: "Europe/Copenhagen"))
        #expect(ChangeKey.alreadyDone(Data(#"{"id":"m1","repeated":{"at":1796047331000}}"#.utf8), locale: Locale(identifier: "en_GB"), zone: zone) == "Already done at 15:02")
        #expect(ChangeKey.alreadyDone(Data(#"{"id":"m1"}"#.utf8)) == nil)
        #expect(ChangeKey.alreadyDone(Data("[]".utf8)) == nil)
    }

    // MARK: over a connection

    struct Said: Decodable { let id: String }
    private let words: [String: JSONValue] = ["room": .string("forge"), "text": .string("Please look at the importer.")]

    @Test func aChangeWhoseAnswerWasLostGoesAgainWithItsKeyAndTheNextWithItsOwn() async throws {
        let node = try await TestNode(.lost, .json(#"{"id":"m1","repeated":{"at":1796047331000}}"#), .json(#"{"id":"m2"}"#))
        defer { node.stop() }
        let client = client(node), one = Once()
        let lost = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(lost?.unknown == true && lost?.unreachable == true)
        #expect(lost?.message.hasSuffix(", so it may have gone through. Sending the same again in the next five minutes won't do it twice.") == true, "\(lost?.message ?? "nothing")")
        #expect(one.lostWith("Please look at the importer.")?.path == "/api/team/messages")
        let again = try await client.once(one, "/api/team/messages", words, as: Said.self)
        #expect(again.value.id == "m1" && again.repeated?.hasPrefix("Already done at ") == true)
        // The node has said: the same words after are another message.
        let next = try await client.once(one, "/api/team/messages", words, as: Said.self)
        #expect(next.value.id == "m2" && next.repeated == nil)
        let keys = node.taken.map(key)
        #expect(node.taken.count == 3 && keys[0] != nil && keys[0] == keys[1] && keys[2] != keys[1], "\(keys)")
        #expect(node.taken[0].body == node.taken[1].body, "What went again wasn't what went")
    }

    @Test func aNodeFromBeforeIsSentNoKey() async throws {
        let node = try await TestNode(.lost, .json(#"{"id":"m1"}"#))
        defer { node.stop() }
        let client = client(node, level: 0), one = Once()
        let lost = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(lost?.message.hasSuffix(", so it may have gone through. Look before you do it again.") == true, "\(lost?.message ?? "nothing")")
        _ = try await client.once(one, "/api/team/messages", words, as: Said.self)
        #expect(node.taken.count == 2 && node.taken.allSatisfy { $0.json["key"] == nil && $0.json["text"] as? String == "Please look at the importer." })
    }

    /// Whoami says how much of them it takes.
    @Test func whoamiSaysWhetherItTakesOne() throws {
        func me(_ more: String) throws -> WhoAmI { try JSONDecoder().decode(WhoAmI.self, from: Data(#"{"device":"d","kind":"client","scopes":[],"node":"n_a","nodeName":"A"\#(more)}"#.utf8)) }
        for level in 0...3 { #expect(try ChangeKey.level(me(#","changeKeys":\#(level)"#)) == level) }
        #expect(try ChangeKey.level(me("")) == 0 && ChangeKey.level(nil) == 0)
        #expect(NodePin("n", proven: true).changeKeys == 0)
    }

    @Test func whatTheNodeSaysEndsIt() async throws {
        let node = try await TestNode(.json(#"{"error":"the room is closed"}"#, status: "409 Conflict"), .json(#"{"id":"m1"}"#))
        defer { node.stop() }
        let client = client(node), one = Once()
        let refused = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(refused?.status == 409 && refused?.message == "the room is closed" && refused?.unknown == false)
        _ = try await client.once(one, "/api/team/messages", words, as: Said.self)
        #expect(key(node.taken[0]) != key(node.taken[1]))
    }

    /// A proxy's word for a node that's away, an edge's own failure and an answer that isn't JSON say nothing of it.
    @Test func whatIsntTheNodesWordSaysNothingOfIt() async throws {
        for (status, body, type, says) in [
            ("502 Bad Gateway", "<html>", "text/html", "Invincible's node isn't answering (502), so it may have gone through."),
            ("524 A Timeout Occurred", "timed out", "text/plain", "Something in front of the node answered 524, so it may have gone through."),
            ("401 Unauthorized", "<html>", "text/html", "Something in front of the node answered 401, so it may have gone through."),
            ("200 OK", "<html>Sign in</html>", "application/json", "so it may have gone through."),
        ] {
            let node = try await TestNode(.json(body, status: status, type: type), .json(#"{"id":"m1"}"#))
            defer { node.stop() }
            let client = client(node), one = Once()
            let lost = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
            #expect(lost?.unknown == true && lost?.message.contains(says) == true, "\(status): \(lost?.message ?? "nothing")")
            _ = try await client.once(one, "/api/team/messages", words, as: Said.self)
            #expect(key(node.taken[0]) == key(node.taken[1]), "\(status)")
        }
        // Too large to be taken was refused before it was read, whoever says it.
        let node = try await TestNode(.json("<html>", status: "413 Content Too Large", type: "text/html"))
        defer { node.stop() }
        let one = Once()
        let client = client(node)
        let large = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(large?.status == 413 && large?.unknown == false && one.lostWhere { _ in true } == nil)
    }

    /// Passed on and lost there, the node itself doesn't know: its key is done with.
    @Test func theNodesOwnWordThatItDoesntKnowIsItsWord() async throws {
        let node = try await TestNode(.json(#"{"error":"rack stopped answering","unknown":true}"#, status: "502 Bad Gateway"))
        defer { node.stop() }
        let client = client(node), one = Once()
        let lost = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(lost?.unknown == true && lost?.unknownByNode == true)
        #expect(lost?.message == "rack stopped answering, so it may have gone through. Look before you do it again.")
        #expect(one.lostWhere { _ in true } == nil)
    }

    /// Nothing listens there: it was never sent, and isn't said to have maybe gone through.
    @Test func whatNeverLeftIsntSaidToHave() async throws {
        let gone = try await TestNode(.lost)
        gone.stop()
        try await Task.sleep(for: .milliseconds(100))
        let client = client(gone), one = Once()
        let away = await failed { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        #expect(away?.unreachable == true && away?.unknown == false, "\(away?.message ?? "nothing")")
        #expect(one.lostWhere { _ in true } == nil)
    }

    @Test func calledOffOnItsWayItMayHaveGoneThrough() async throws {
        let node = try await TestNode(TestNode.Answer(parts: [], held: true))
        defer { node.stop() }
        let client = client(node), one = Once(), words = words
        let sending = Task { _ = try await client.once(one, "/api/team/messages", words, as: Said.self) }
        for _ in 0..<200 where node.taken.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        sending.cancel()
        await #expect(throws: CancellationError.self) { try await sending.value }
        #expect(one.lostWith("Please look at the importer.") != nil)
    }

    // MARK: your message to your agent

    private static let turn = "data: {\"type\":\"turn\",\"id\":\"tn_1\",\"conversation\":\"cv_1\",\"answer\":null,\"role\":\"planner\",\"replay\":false}\n\n"
    private static let replay = "data: {\"type\":\"turn\",\"id\":\"tn_1\",\"conversation\":\"cv_1\",\"answer\":null,\"role\":\"planner\",\"replay\":true}\n\n"
    private static let said = "data: {\"type\":\"text\",\"text\":\"Tidied.\"}\n\ndata: {\"type\":\"done\",\"ref\":\"m\"}\n\n"
    private func events(_ text: String) -> TestNode.Answer { .json(text, type: "text/event-stream") }
    private let kept: TestNode.Answer = .json(#"{"error":"no such chat"}"#, status: "404 Not Found")

    private func until(_ seconds: Double = 5, _ done: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while !done() {
            if Date.now > end { return false }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return true
    }

    @Test func aMessageLostBeforeAWordOfItsAnswerIsRetriedAsItWent() async throws {
        let node = try await TestNode(.lost, events(Self.replay + Self.said), kept)
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { chat.canRetry }, "A message lost before a word of its answer offered no Retry")
        #expect(chat.thread.turns.last?.error?.contains("so it may have gone through. Sending the same again in the next five minutes won't do it twice.") == true)
        #expect(!chat.canAskAgain)
        chat.retry(with: client)
        #expect(await until { chat.thread.turns.last?.status == .done })
        #expect(chat.thread.turns.map(\.content) == ["Tidy the logs.", "Tidied."] && !chat.canRetry)
        let chats = node.taken.filter { $0.route == "/api/chat" }
        #expect(chats.count == 2 && key(chats[0]) != nil && chats[0].body == chats[1].body, "\(chats.map { String(decoding: $0.body, as: UTF8.self) })")
    }

    /// The link gone silent before a word of its answer: a new chat's, with nowhere to be found again, is there to retry; a
    /// kept one's is read again, and stays to retry where the node doesn't keep it.
    @Test func aMessageLeftBeforeAWordOfItsAnswerIsRetriedAsItWent() async throws {
        let silent = TestNode.Answer(parts: [], held: true)
        let node = try await TestNode(silent, events(Self.replay + Self.said), kept)
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { node.taken.count == 1 })
        chat.linkLost()
        #expect(chat.canRetry && !chat.answering && chat.thread.turns.last?.error?.contains("so it may have gone through. Sending the same again") == true, "\(chat.thread.turns.last?.error ?? "nothing")")
        chat.retry(with: client)
        #expect(await until { chat.thread.turns.last?.status == .done })
        #expect(chat.thread.turns.map(\.content) == ["Tidy the logs.", "Tidied."])
        let chats = node.taken.filter { $0.route == "/api/chat" }
        #expect(chats.count == 2 && key(chats[0]) != nil && chats[0].body == chats[1].body)
    }

    private func detail(_ messages: [(String, String)]) -> TestNode.Answer {
        let kept = messages.enumerated().map { #"{"id":\#($0.offset + 1),"role":"\#($0.element.0)","content":"\#($0.element.1)","status":"done","createdAt":\#(1000 + $0.offset),"steps":[]}"# }.joined(separator: ",")
        return .json(#"{"conversation":{"id":"cv_1","title":"Logs","role":"planner","pinned":false,"messages":[\#(kept)],"turn":null}}"#)
    }

    @Test func inAKeptChatItStaysUnlessTheNodeKeepsIt() async throws {
        let silent = TestNode.Answer(parts: [], held: true), before = [("user", "Continue."), ("assistant", "Done.")]
        // (Said before with the very same words: it isn't that one.)
        let node = try await TestNode(detail(before), silent, detail(before), events(Self.replay + Self.said), detail(before))
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        await chat.open("cv_1", with: client)
        #expect(chat.thread.turns.count == 2, "\(chat.problem ?? "")")
        chat.draft = "Continue."
        chat.send(with: client)
        #expect(await until { node.taken.count == 2 })
        await chat.resume(with: client)
        #expect(chat.thread.turns.map(\.content) == ["Continue.", "Done.", "Continue.", ""] && chat.canRetry, "\(chat.thread.turns.map(\.content))")
        // Read again as the node says its chats moved, it stays, and is still there to retry.
        await chat.noticed(chats: "1", turns: [], with: client)
        #expect(chat.canRetry)
        chat.retry(with: client)
        #expect(await until { node.taken.filter { $0.route == "/api/chat" }.count == 2 })
        let chats = node.taken.filter { $0.route == "/api/chat" }
        #expect(key(chats[0]) != nil && chats[0].body == chats[1].body)
        // Kept after all, it is there once, with nothing to retry.
        let took = try await TestNode(detail(before), silent, detail(before + [("user", "Continue."), ("assistant", "Done again.")]))
        defer { took.stop() }
        let other = self.client(took), again = ChatModel()
        await again.open("cv_1", with: other)
        again.draft = "Continue."
        again.send(with: other)
        #expect(await until { took.taken.count == 2 })
        await again.resume(with: other)
        #expect(again.thread.turns.map(\.content) == ["Continue.", "Done.", "Continue.", "Done again."] && !again.canRetry)
    }

    /// Its first event says it was taken: what is lost after is the watching, not the message.
    @Test func oneCutAfterItWasTakenIsNotRetried() async throws {
        let cut = TestNode.Answer(parts: [(0, Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk(Self.turn))])
        let node = try await TestNode(cut, kept)
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { chat.turn == nil && chat.thread.turns.last?.status != .streaming && !node.taken.isEmpty })
        #expect(!chat.canRetry && chat.lostAnswer == nil)
    }

    /// A steer whose answer was lost goes as that steer again, though its turn has ended since and the box would send it.
    @Test func aSteerLostGoesWhereItWentFirst() async throws {
        let live = TestNode.Answer(parts: [(0, Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk(Self.turn)), (800, TestNode.Answer.chunk(Self.said) + Data("0\r\n\r\n".utf8))])
        let node = try await TestNode(live, .lost, kept, .json(#"{"ok":true,"repeated":{"at":1796047331000}}"#), kept)
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { chat.turn == "tn_1" })
        chat.typed = "Shorter, please."
        chat.deliver(.steer, enter: .steer, with: client)
        #expect(await until { chat.notice != nil })
        #expect(chat.notice?.title == "It may have gone through" && chat.draft == "Shorter, please.", "\(chat.notice?.title ?? "nothing")")
        // Its turn has ended, so its box sends.
        #expect(await until { !chat.answering && node.taken.count == 3 })
        chat.send(with: client)
        #expect(await until { chat.notice?.title.hasPrefix("Already done at ") == true }, "\(chat.notice?.title ?? "nothing")")
        let steers = node.taken.filter { $0.route == "/api/turns/steer" }
        #expect(steers.count == 2 && key(steers[0]) != nil && steers[0].body == steers[1].body)
        #expect(chat.draft.isEmpty && node.taken.filter { $0.route == "/api/chat" }.count == 1)
    }

    /// One queued whose answer was lost is queued again, though Steer is pressed now: it isn't said twice, each way once.
    @Test func aQueuedMessageLostIsQueuedAgain() async throws {
        let live = TestNode.Answer(parts: [(0, Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk(Self.turn))], held: true)
        let node = try await TestNode(live, .lost, .json(#"{"queue":[],"held":null,"started":null,"repeated":{"at":1796047331000}}"#))
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { chat.conversation == "cv_1" })
        chat.typed = "And then this."
        chat.deliver(.queue, enter: .steer, with: client)
        #expect(await until { chat.notice?.title == "It may have gone through" })
        chat.deliver(.steer, enter: .steer, with: client)
        #expect(await until { chat.notice?.title.hasPrefix("Already done at ") == true }, "\(chat.notice?.title ?? "nothing")")
        #expect(node.taken.map(\.route) == ["/api/chat", "/api/conversations/queue", "/api/conversations/queue"] && node.taken[1].body == node.taken[2].body)
    }

    /// Edited since, the same words are another message.
    @Test func editedItIsAnother() async throws {
        let live = TestNode.Answer(parts: [(0, Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8) + TestNode.Answer.chunk(Self.turn))], held: true)
        let node = try await TestNode(live, .lost, .json(#"{"ok":true}"#))
        defer { node.stop() }
        let client = client(node), chat = ChatModel()
        chat.draft = "Tidy the logs."
        chat.send(with: client)
        #expect(await until { chat.turn == "tn_1" })
        chat.typed = "Shorter, please."
        chat.deliver(.steer, enter: .steer, with: client)
        #expect(await until { chat.notice != nil })
        chat.typed = "Shorter"
        chat.typed = "Shorter, please."
        chat.deliver(.steer, enter: .steer, with: client)
        #expect(await until { node.taken.count == 3 })
        let steers = node.taken.filter { $0.route == "/api/turns/steer" }
        #expect(key(steers[0]) != key(steers[1]))
    }

    /// A room's box keeps its words until they went, and a lost one goes again as it was.
    @Test func aRoomsWordsGoOnce() async throws {
        let room = #"{"id":"forge-\#(UUID().uuidString)","name":"Forge","members":["ada"],"direct":false,"turnBudget":4,"paused":false,"updatedAt":1,"messages":[],"tasks":[],"deliveries":[]}"#
        let node = try await TestNode(.json(room), .lost, .json(room), .json(#"{"id":"m1","repeated":{"at":1796047331000}}"#), .json(room))
        defer { node.stop() }
        let client = client(node), model = AgentRoom(room: "forge")
        await model.load(room: "forge", with: client)
        #expect(model.problem == nil, "\(model.problem ?? "")")
        model.typed = "Please look at the importer."
        await model.send(with: client)
        #expect(model.unsent?.unknown == true && model.unsent?.words.contains("so it may have gone through") == true && model.draft == "Please look at the importer.", "\(model.unsent?.words ?? "nothing")")
        // Read again meanwhile, it is said still.
        await model.load(room: "forge", with: client)
        #expect(model.problem == nil && model.unsent != nil)
        await model.send(with: client)
        #expect(model.draft.isEmpty && model.unsent == nil && model.repeated?.hasPrefix("Already done at ") == true, "\(model.repeated ?? "nothing")")
        let messages = node.taken.filter { $0.route == "/api/team/messages" }
        #expect(messages.count == 2 && key(messages[0]) != nil && messages[0].body == messages[1].body)
    }
}
