import CryptoKit
import Foundation
import Network
import Testing
@testable import Invincible

/// What a session does as its node answers whoami, against a node on this machine's loopback (LocalNode): a refusal
/// stands until a proof holds, a proof that lifts it opens the stream again, and a session going live proves its node at
/// once (the re-check of apps-name-node, R1 to R3).
@MainActor @Suite(.serialized) struct SessionProofTests {
    func session(at node: LocalNode, pinned: String?, tag: String) throws -> Session {
        let key = try DeviceKey.create(tag: tag)
        return Session(key: key, node: PairedNode(origin: node.origin, device: key.device, name: "tests", fleet: "f_tests", nodeId: pinned))
    }

    /// Waits until `done` holds, or `seconds` pass: whether it held.
    func eventually(_ seconds: Double, _ done: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while !done() {
            if Date.now > end { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    // R1 (rule 2): an answer that gives no proof at all (a node from before, judged so only unpinned and before the cutoff)
    // proves nothing, so a refusal that stands, stands; only a proof that holds lifts it.
    @Test func anAnswerWithNoProofLiftsNoRefusal() async throws {
        let node = try await LocalNode(.failed)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.proof.r1"
        defer { try? DeviceKey.delete(tag: tag) }
        let key = try DeviceKey.create(tag: tag)
        let before: @Sendable () -> Date = { RequestAuth.namedFrom.addingTimeInterval(-60) }
        let pin = NodePin()
        let client = NodeClient(origin: node.origin, signer: key, pin: pin)
        #expect(try await client.prove(check: .app, now: before).proven == .failed)
        #expect(pin.refused?.notYourNode == "")
        node.mode = .older
        #expect(try await client.prove(check: .app, now: before).proven == .older)
        #expect(pin.refused?.notYourNode == "", "an answer with no proof lifted the refusal")
        #expect(!pin.proven)
        node.mode = .a
        #expect(try await client.prove(check: .app, now: before).proven == .pin(node.a))
        #expect(pin.refused == nil && pin.proven && pin.node == node.a)
        // With no refusal standing, a node from before is spoken to as before: unpinned, and nothing held back.
        let fresh = NodePin()
        node.mode = .older
        #expect(try await NodeClient(origin: node.origin, signer: key, pin: fresh).prove(check: .app, now: before).proven == .older)
        #expect(fresh.proven && fresh.refused == nil && fresh.node == nil)
    }

    // R1 at the session: Try again answered with no proof keeps the refusal and what it says, and asks nothing but whoami.
    // (From the cutoff an answer with no proof fails, so the refusal stands then too.)
    @Test func tryAgainAnsweredWithNoProofKeepsTheRefusal() async throws {
        let node = try await LocalNode(.failed)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.proof.r1-session"
        defer { try? DeviceKey.delete(tag: tag) }
        let session = try session(at: node, pinned: nil, tag: tag)
        await session.refresh()
        #expect(session.client.pin.refused?.notYourNode == "")
        #expect(session.trouble?.notYourNode == "")
        node.mode = .older
        _ = node.asked()
        await session.refresh()
        #expect(session.client.pin.refused?.notYourNode == "")
        #expect(session.trouble?.notYourNode == "")
        #expect(session.whoami == nil)
        let asked = node.asked()
        #expect(!asked.isEmpty && asked.allSatisfy { $0.path.hasPrefix("/api/whoami") }, "Try again asked \(asked.map(\.path))")
    }

    // R2 (rule 2, I3): while refused, whoami alone is asked (by the fleet follower, every 15 s while the stream is down, so
    // a node put right comes back); a proof that then holds lifts the refusal, and the stream, refused with it, opens again.
    @Test func aProofThatLiftsARefusalOpensTheStreamAgain() async throws {
        let node = try await LocalNode(.b)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.proof.r2"
        defer { try? DeviceKey.delete(tag: tag) }
        let session = try session(at: node, pinned: node.a, tag: tag)
        await session.refresh()
        #expect(session.trouble?.notYourNode == node.b)
        _ = node.asked()
        session.live(true)
        defer { session.live(false) }
        // The stream is refused with it, so it is down at once, and the fleet follower asks whoami past the refusal.
        #expect(await eventually(5) { node.seen().contains { $0.path.hasPrefix("/api/whoami") } })
        let refused = node.asked()
        #expect(refused.allSatisfy { $0.path.hasPrefix("/api/whoami") }, "while refused it asked \(refused.map(\.path))")
        #expect(!session.linkUp)
        // The node is put right, and the follower's next look (as every 15 s) proves it.
        node.mode = .a
        await session.reread(["fleet"], force: true)
        #expect(session.client.pin.refused == nil && session.trouble == nil)
        #expect(await eventually(5) { session.linkUp }, "the stream never opened again: it asked \(node.seen().map(\.path))")
        #expect(!session.reconnecting)
    }

    // R3: a session going live with its node not yet proven here proves it at once, so the stream opens as the node
    // answers, never only once LiveLink says it is down for want of the proof (helloWait): every cold launch, before.
    @Test func aSessionGoingLiveProvesItsNodeAtOnce() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.proof.r3"
        defer { try? DeviceKey.delete(tag: tag) }
        let session = try session(at: node, pinned: node.a, tag: tag)
        let started = Date.now
        session.live(true)
        defer { session.live(false) }
        #expect(await eventually(10) { session.linkUp })
        let up = Date.now.timeIntervalSince(started) * 1000
        let asked = node.asked()
        let whoami = try #require(asked.first { $0.path.hasPrefix("/api/whoami") })
        let stream = try #require(asked.first { $0.path.hasPrefix("/api/live") })
        let ms = { (asked: LocalNode.Asked) in asked.at.timeIntervalSince(started) * 1000 }
        print("PROOF R3 from live(true): whoami at \(Int(ms(whoami))) ms, the stream asked at \(Int(ms(stream))) ms, up (its hello) at \(Int(up)) ms")
        #expect(ms(whoami) < LiveLink.helloWait, "whoami came \(Int(ms(whoami))) ms after the session went live, once the stream could be said down")
        #expect(up < LiveLink.helloWait, "the stream was up \(Int(up)) ms after the session went live")
        #expect(!asked.contains { $0.at < whoami.at }, "asked before whoami: \(asked.filter { $0.at < whoami.at }.map(\.path))")
    }
}

/// A node on this machine's loopback for the session's tests: whoami answered as node A or node B, each proving itself,
/// with a proof that fails, or with none (a node from before), or held unanswered until a test answers it; the live
/// stream opened with its hello and held open, or ended; anything else a 404. What was asked is noted, and when. It holds
/// nothing but two throwaway keys.
final class LocalNode: @unchecked Sendable {
    enum Mode: Sendable { case a, b, failed, older }
    struct Asked: Sendable {
        let at: Date
        let method: String
        let path: String
        /// Who asked, as its User-Agent says (WebKit's, or the app's own client's).
        var agent = ""
    }
    private struct NoPort: Error {}

    let a: String
    let b: String
    let origin: URL
    private let signingA: Curve25519.Signing.PrivateKey
    private let signingB: Curve25519.Signing.PrivateKey
    private let listener: NWListener
    private let queue: DispatchQueue
    private let lock = NSLock()
    private var current: Mode
    private var log: [Asked] = []
    /// What it answers at /api/team (nil: not here, as any other route).
    private var team: Data?
    private var streams: [NWConnection] = []
    /// The paths it answers nothing at (a link that died), and those of them whose asker has gone away since.
    private var silent: Set<String> = []
    private var left: [String] = []
    /// Whoami's asks held unanswered while `holding` (a proof under way for as long as a test likes), oldest first.
    private var holding = false
    private var held: [(connection: NWConnection, path: String)] = []
    /// The web app it serves, by path (none: a node from before, which signs none), signed in its bundle by whichever of A
    /// and B `bundleBy` says, and what is sent in place of a file's own bytes (what a squatter would serve).
    private var page: [String: (type: String, bytes: Data)]?
    private var bundleBy: Mode = .a
    /// When the node says it built the web app it signs (ms since 1970: the fifth check's P2), or nothing (a node before it).
    private var bundleBuilt: Double?
    private var changed: [String: Data] = [:]

    /// Who a connection is handed to, once the node is made.
    private final class Box: @unchecked Sendable { weak var node: LocalNode? }

    /// `port`: the port it holds (one another just let go, say); else any. `keysOf`: a node it is again (back after it was
    /// away), its keys.
    init(_ mode: Mode, port: UInt16? = nil, keysOf before: LocalNode? = nil) async throws {
        let signingA = before?.signingA ?? Curve25519.Signing.PrivateKey()
        let signingB = before?.signingB ?? Curve25519.Signing.PrivateKey()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port.flatMap { NWEndpoint.Port(rawValue: $0) } ?? .any)
        // (A port another let go of while its connections live on is taken all the same, as a node restarting takes it.)
        parameters.allowLocalEndpointReuse = true
        let listener = try NWListener(using: parameters)
        let queue = DispatchQueue(label: "sh.invincible.bot.tests.local-node")
        let box = Box()
        listener.newConnectionHandler = { connection in box.node?.serve(connection) }
        let port = try await Self.start(listener, on: queue)
        self.signingA = signingA
        self.signingB = signingB
        a = Self.id(signingA)
        b = Self.id(signingB)
        self.listener = listener
        self.queue = queue
        current = mode
        origin = URL(string: "http://127.0.0.1:\(port)")!
        box.node = self
    }

    /// How it answers whoami from now on.
    var mode: Mode {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }

    /// What was asked since this was last asked.
    func asked() -> [Asked] {
        lock.withLock {
            let asked = log
            log = []
            return asked
        }
    }

    /// What was asked since `asked()` was, kept.
    func seen() -> [Asked] { lock.withLock { log } }

    /// Whoami's asks are held unanswered from now on (true), or answered again as they come (false).
    var holdsWhoami: Bool {
        get { lock.withLock { holding } }
        set { lock.withLock { holding = newValue } }
    }

    /// How many of whoami's asks are held.
    func heldCount() -> Int { lock.withLock { held.count } }

    /// Answers the oldest of whoami's asks held, as the node is now (its mode then, not when it was asked).
    func answerHeld() {
        let next = lock.withLock { () -> (ask: (connection: NWConnection, path: String), mode: Mode)? in
            guard !held.isEmpty else { return nil }
            return (held.removeFirst(), current)
        }
        guard let next else { return }
        send(next.ask.connection, status: 200, body: whoami(next.ask.path, next.mode))
    }

    /// Answers nothing at `path` from now on, refusing nothing either.
    func hold(_ path: String) { lock.withLock { _ = silent.insert(path) } }

    /// The paths it answered nothing at, and its streams, whose asker closed its connection.
    func givenUp() -> [String] { lock.withLock { left } }

    private func wait(_ connection: NWConnection, _ path: String) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] _, _, complete, error in
            guard let self else { return connection.cancel() }
            guard complete || error != nil else { return self.wait(connection, path) }
            self.lock.withLock { self.left.append(path) }
            connection.cancel()
        }
    }

    /// Serves `files` as its web app from now on, its bundle signed by A, or by B (`by`), saying it was built at `built`.
    func serve(page files: [String: (type: String, bytes: Data)], by: Mode = .a, built: Double? = nil) {
        lock.withLock {
            page = files
            bundleBy = by
            bundleBuilt = built
        }
    }

    /// Sends `bytes` in place of `path`'s own from now on (its bundle still saying the ones it signed).
    func change(_ path: String, to bytes: Data) { lock.withLock { changed[path] = bytes } }

    /// Ends every live stream open (the node restarting, say, or its connections cut), the node itself still there.
    func endStreams() {
        for stream in lock.withLock({ () -> [NWConnection] in
            defer { streams = [] }
            return streams
        }) { stream.cancel() }
    }

    func stop() {
        listener.cancel()
        for stream in lock.withLock({ streams }) { stream.cancel() }
    }

    private static func start(_ listener: NWListener, on queue: DispatchQueue) async throws -> UInt16 {
        let told = NSLock()
        nonisolated(unsafe) var done = false
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, any Error>) in
            listener.stateUpdateHandler = { state in
                let answer: Result<UInt16, any Error>
                switch state {
                case .ready: answer = listener.port.map { .success($0.rawValue) } ?? .failure(NoPort())
                case .failed(let error): answer = .failure(error)
                default: return
                }
                let first = told.withLock {
                    defer { done = true }
                    return !done
                }
                if first { continuation.resume(with: answer) }
            }
            listener.start(queue: queue)
        }
    }

    private static func id(_ key: Curve25519.Signing.PrivateKey) -> String { "n_" + key.publicKey.rawRepresentation.base64URLEncodedString() }

    private static func proof(_ key: Curve25519.Signing.PrivateKey, _ challenge: String) -> String {
        ((try? key.signature(for: NodeProof.signingInput(challenge))) ?? Data()).base64URLEncodedString()
    }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, had: Data())
    }

    /// The request's head (a GET's whole), then the answer.
    private func read(_ connection: NWConnection, had: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
            guard let self else { return connection.cancel() }
            var head = had
            if let data { head.append(data) }
            if let end = head.range(of: Data("\r\n\r\n".utf8)) {
                self.answer(connection, String(decoding: head[..<end.lowerBound], as: UTF8.self))
            } else if complete || error != nil || head.count > 65_536 {
                connection.cancel()
            } else {
                self.read(connection, had: head)
            }
        }
    }

    private func answer(_ connection: NWConnection, _ head: String) {
        let lines = head.components(separatedBy: "\r\n")
        let words = (lines.first ?? "").split(separator: " ").map(String.init)
        let method = words.first ?? "", path = words.count > 1 ? words[1] : ""
        let agent = lines.first { $0.lowercased().hasPrefix("user-agent:") }.map { String($0.dropFirst("user-agent:".count)).trimmingCharacters(in: .whitespaces) } ?? ""
        let (mode, team, page, bundleBy, built, changed) = lock.withLock {
            log.append(Asked(at: .now, method: method, path: path, agent: agent))
            return (current, self.team, self.page, self.bundleBy, self.bundleBuilt, self.changed)
        }
        if path == WebBundle.path {
            guard let page else { return send(connection, status: 404, body: Data(#"{"error":"no such route"}"#.utf8)) }
            return send(connection, status: 200, body: bundle(page, by: bundleBy == .b ? signingB : signingA, built: built))
        }
        if let file = page?[path] {
            return send(connection, status: 200, body: changed[path] ?? file.bytes, type: file.type)
        }
        if lock.withLock({ silent.contains(path) }) {
            wait(connection, path)
        } else if path.split(separator: "?").first == "/api/team", let team {
            send(connection, status: 200, body: team)
        } else if path.hasPrefix("/api/whoami") {
            let kept = lock.withLock { () -> Bool in
                guard holding else { return false }
                held.append((connection, path))
                return true
            }
            if !kept { send(connection, status: 200, body: whoami(path, mode)) }
        } else if path.hasPrefix("/api/live") {
            stream(connection)
            wait(connection, path)
        } else {
            send(connection, status: 404, body: Data(#"{"error":"not here"}"#.utf8))
        }
    }

    /// Answers /api/team with this snapshot from now on (WorkOnceTests).
    func serve(team body: Data) { lock.withLock { team = body } }

    private func whoami(_ path: String, _ mode: Mode) -> Data {
        let challenge = URLComponents(string: path)?.queryItems?.first { $0.name == "challenge" }?.value ?? ""
        let key = mode == .b ? signingB : signingA
        var said: [String: Any] = ["device": "c_tests", "kind": "client", "scopes": ["mind:read"], "node": Self.id(key), "nodeName": mode == .b ? "B" : "A", "fleet": "f_tests", "fleetName": "tests", "primaryName": "Invincible"]
        switch mode {
        case .a, .b: said["proof"] = Self.proof(key, challenge)
        case .failed: said["proof"] = Self.proof(signingA, "another-challenge-entirely")
        case .older: break
        }
        return (try? JSONSerialization.data(withJSONObject: said)) ?? Data()
    }

    /// The web app's bundle as `key` signs it (core's web-bundle.ts), naming that key's node.
    private func bundle(_ page: [String: (type: String, bytes: Data)], by key: Curve25519.Signing.PrivateKey, built: Double?) -> Data {
        var files: [String: JSONValue] = [:]
        for (path, file) in page {
            files[path] = .object(["type": .string(file.type), "sha256": .string(Data(SHA256.hash(data: file.bytes)).base64URLEncodedString()), "size": .number(Double(file.bytes.count))])
        }
        var fields: [String: JSONValue] = ["v": .number(1), "node": .string(Self.id(key)), "files": .object(files)]
        if let built { fields["built"] = .number(built) }
        let bundle = JSONValue.object(fields)
        let input = Data("\(WebBundle.domain)\n\(CanonicalJSON.value(bundle) ?? "")".utf8)
        let sig = ((try? key.signature(for: input)) ?? Data()).base64URLEncodedString()
        return (try? JSONEncoder().encode(JSONValue.object(["bundle": bundle, "sig": .string(sig)]))) ?? Data()
    }

    private func send(_ connection: NWConnection, status: Int, body: Data, type: String = "application/json") {
        var response = Data("HTTP/1.1 \(status) \(status == 200 ? "OK" : "Not Found")\r\ncontent-type: \(type)\r\ncontent-length: \(body.count)\r\nconnection: close\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
    }

    /// The live stream: its hello (a beat of 15 s, so it is never taken for silent here), then held open until stop().
    private func stream(_ connection: NWConnection) {
        lock.withLock { streams.append(connection) }
        let hello = Data("data: {\"type\":\"hello\",\"topics\":[\"fleet\"],\"beat\":15000}\n\n".utf8)
        var response = Data("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n".utf8)
        response.append(Data("\(String(hello.count, radix: 16))\r\n".utf8) + hello + Data("\r\n".utf8))
        connection.send(content: response, completion: .contentProcessed { _ in })
    }
}
