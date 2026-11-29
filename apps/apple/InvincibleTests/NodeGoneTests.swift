import CryptoKit
import Foundation
import Network
import Testing
@testable import Invincible

/// This device's client once its node is seen gone (Node/NodeClient.swift, NodePin.reset; the Mac shell's fourth check of
/// 28 November 2026, M1, and its PoC, mac-shell-recheck4-pocs): a session keeps its connections, so whatever held the node's
/// port once would go on carrying what is asked after the node came back, whatever a proof at the port said. Seen gone,
/// nothing is asked before a fresh proof, made over a session of its own, and what is asked after goes over connections
/// made after it.
@MainActor @Suite(.serialized) struct NodeGoneTests {

    /// Who answered: the squatter or the node (each says, in what it answers).
    private func who(_ data: Data) -> String { (try? JSONDecoder().decode([String: String].self, from: data))?["who"] ?? String(decoding: data, as: UTF8.self) }

    // In the order it happens (the fifth check's P1 and its PoC, mac5-pocs): the node seen gone, then what holds its port
    // asked while the node is away (the page's reach probe, every 2 s or so after a request failed, unsigned, as anyone asks
    // it), then that one letting the port go, keeping its connection, and the node back there proving itself. The probe
    // made the connections what was asked after the proof went over, so every signed request reached the squatter.
    @Test func whatIsAskedAfterTheNodesProofReachesTheNodeWhateverWasAskedWhileItWasAway() async throws {
        let squatter = try await Squatter()
        defer { squatter.stop() }
        let tag = "sh.invincible.bot.tests.gone.kept"
        defer { try? DeviceKey.delete(tag: tag) }
        let origin = try #require(URL(string: "http://127.0.0.1:\(squatter.port)"))
        // (Asking as a device does once its node proved itself, none pinned yet: the proof after pins the node.)
        let client = NodeClient(origin: origin, signer: try DeviceKey.create(tag: tag), pin: NodePin(nil, proven: true))
        // Seen gone, another holding the node's port (it answers over keep-alive, and keeps its connections).
        client.pin.reset()
        #expect(!client.pin.proven)
        let probe = try await client.relay("POST", NodeClient.reachPath, body: Data("{}".utf8))
        #expect(probe.status == 200)
        _ = try await Self.whole(probe)
        await squatter.letGo()
        let node = try await LocalNode(.a, port: squatter.port)
        defer { node.stop() }
        node.serve(team: Data(#"{"who":"node"}"#.utf8))
        #expect(try await client.prove(check: .app).proven == .pin(node.a))
        // Every request after reaches the node: the app's own, and the page's, relayed.
        #expect(who(try await client.raw("/api/team")) == "node")
        #expect(who(try await Self.whole(client.relay("GET", "/api/team", body: nil))) == "node")
        #expect(who(try await client.raw("/api/team")) == "node")
        // (Asked once, by the probe, and never after: the sixth check's L5.)
        #expect(squatter.asked() == 1, "the squatter was asked \(squatter.asked()) times")
    }

    // The fifth check's P1: the connections what is asked goes over are made by a proof that held for the node as it is now,
    // and by nothing else: none once the node is seen gone, none by a proof asked before that, new ones by each that holds.
    @Test func onlyAProofThatHeldMakesTheConnectionsWhatIsAskedGoesOver() throws {
        let pin = NodePin("n", proven: true)
        let first = try #require(pin.connections)
        pin.reset()
        #expect(pin.connections == nil)
        #expect(throws: NodeError.self) { _ = try pin.task(for: URLRequest(url: try #require(URL(string: "http://127.0.0.1:9/api/team"))), delegate: Unasked()) }
        pin.proved(at: pin.epoch - 1)
        #expect(pin.connections == nil)
        pin.proved(at: pin.epoch)
        let second = try #require(pin.connections)
        #expect(second != first)
        pin.proved(at: pin.epoch)
        #expect(pin.connections != second)
        pin.reset()
        pin.older()
        #expect(pin.connections != nil)
    }

    /// A delegate for a task that is never sent.
    private final class Unasked: NSObject, URLSessionDataDelegate {}

    /// A counter read across threads (how many proofs held, how many requests finished).
    private final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        @discardableResult func add() -> Int { lock.withLock { count += 1; return count } }
        var value: Int { lock.withLock { count } }
    }

    // The sixth check's L1 and its PoC (mac6-pocs/race): a proof that holds lets the session before it go, and a request
    // that had just picked that session up made its task on it after it was let go: the app aborted ("Task created in a
    // session that has been invalidated", NSGenericException, exit 134), the iPhone's as well. Requests asked while proofs
    // hold back to back, for as long as they're asked (the PoC so aborted at once; a millisecond apart, within 7 s): none
    // aborts.
    @Test(.timeLimit(.minutes(1))) func requestsAskedWhileProofsHoldBackToBackNeverAbortTheApp() async throws {
        let pin = NodePin("n", proven: true)
        // (Nothing listens at port 9: each request is refused at once, so as many as can be are asked.)
        let client = NodeClient(origin: try #require(URL(string: "http://127.0.0.1:9")), signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: pin)
        let end = Date.now.addingTimeInterval(8)
        let proofs = Counter()
        let asked = Counter()
        let finished = Counter()
        let proving = Thread {
            defer { finished.add() }
            while Date.now < end {
                autoreleasepool { pin.proved(at: pin.epoch) }
                let held = proofs.add()
                // On the iPhone Simulator, an unpaced spin retires URLSessions faster than CFNetwork drains them, so
                // the eight readers starve behind the invalidation backlog until after `end` (only 8 requests total).
                // Keep proofs racing ahead of requests without outrunning the queue.
                while Date.now < end && held > asked.value * 4 + 32 {
                    Thread.sleep(forTimeInterval: 0.0005)
                }
            }
        }
        proving.start()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    while Date.now < end {
                        _ = try? await client.raw("/api/team")
                        asked.add()
                    }
                }
            }
        }
        while finished.value == 0 { try? await Task.sleep(for: .milliseconds(5)) }
        // (And proofs held all the while: one that stopped early would let any request pass.)
        #expect(asked.value > 100, "only \(asked.value) requests were asked")
        #expect(proofs.value > 1_000, "only \(proofs.value) proofs held while \(asked.value) requests were asked")
    }

    // The seventh check's N1 and its PoC (mac7-pocs/cancel): a request cancelled while its body was still coming gave the
    // bytes so far as the whole answer, with no error, since a cancelled `for try await` just ends; a picture whose view
    // went away was then kept as its first half until the app quit. Cancelled once its head and half its body are in, each
    // way of asking throws CancellationError, the page's relay too, and a picture's look keeps nothing.
    @Test func aRequestCancelledMidBodyThrowsAndKeepsNothing() async throws {
        let server = try await HalfAnswer()
        defer { server.stop() }
        let client = NodeClient(origin: try #require(URL(string: "http://127.0.0.1:\(server.port)")), signer: FakeSigner(key: P256.Signing.PrivateKey()), pin: NodePin("n", proven: true))
        struct Asked: Encodable { let id: String }
        let ways: [(String, @Sendable () async throws -> Void)] = [
            ("raw", { _ = try await client.raw("/api/uploads/get") }),
            ("bytes", { _ = try await client.bytes("/api/uploads/get", Asked(id: "half")) }),
            ("get", { let _: [String: Int] = try await client.get("/api/team") }),
            ("relay", { _ = try await Self.whole(try await client.relay("GET", "/api/uploads/get", body: nil)) }),
        ]
        for (way, asking) in ways {
            let before = server.halves()
            let asked = Task { try await asking() }
            try await Self.halfIsIn(server, after: before)
            asked.cancel()
            await #expect(throws: CancellationError.self, "\(way) cancelled mid-body") { try await asked.value }
        }
        // A picture's look, asked and cancelled so, keeps nothing: it is asked again when the picture is shown again.
        let looks = AttachmentLooks()
        let picture = AttachmentRef(id: "half", name: "half.png", type: "image/png", bytes: HalfAnswer.length)
        let before = server.halves()
        let loading = Task { await looks.load(picture, with: client) }
        try await Self.halfIsIn(server, after: before)
        loading.cancel()
        await loading.value
        #expect(looks.data(picture.id) == nil, "a picture cancelled mid-body was kept as \(looks.data(picture.id)?.count ?? 0) bytes")
    }

    /// Once the server has sent half a body since `before`, and a moment more for it to be read.
    private static func halfIsIn(_ server: HalfAnswer, after before: Int) async throws {
        for _ in 0..<500 where server.halves() == before { try await Task.sleep(for: .milliseconds(10)) }
        #expect(server.halves() > before, "the half body was never sent")
        try await Task.sleep(for: .milliseconds(200))
    }

    /// A relayed answer's body, whole.
    private static func whole(_ relayed: NodeClient.Relayed) async throws -> Data {
        var data = Data()
        for try await part in relayed.parts { data.append(part) }
        return data
    }

    @Test func aProofAskedBeforeTheNodeWasSeenGoneCountsForNothing() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.holdsWhoami = true
        let tag = "sh.invincible.bot.tests.gone.proof"
        defer { try? DeviceKey.delete(tag: tag) }
        let client = NodeClient(origin: node.origin, signer: try DeviceKey.create(tag: tag), pin: NodePin(node.a))
        let proving = Task { try await client.prove(check: .app) }
        for _ in 0..<200 where node.heldCount() == 0 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(node.heldCount() == 1, "its proof was never asked")
        client.pin.reset()
        node.holdsWhoami = false
        node.answerHeld()
        await #expect(throws: NodeError.self) { _ = try await proving.value }
        #expect(!client.pin.proven, "a proof asked before the node was seen gone was taken")
        // The next one, asked after, is.
        _ = try await client.prove(check: .app)
        #expect(client.pin.proven)
    }
}

/// What takes a node's port while the node is away: it answers each request over keep-alive (`{"who":"squatter"}`), and lets
/// the port go when told while keeping the connections it has, as the fourth check's PoC did (squatter.ts).
final class Squatter: @unchecked Sendable {
    let port: UInt16
    private let listener: NWListener
    private let queue = DispatchQueue(label: "sh.invincible.bot.tests.squatter")
    private let lock = NSLock()
    private var count = 0
    private var connections: [NWConnection] = []
    private final class Box: @unchecked Sendable { weak var squatter: Squatter? }

    init() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        let box = Box()
        listener.newConnectionHandler = { connection in box.squatter?.serve(connection) }
        let queue = self.queue
        port = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, any Error>) in
            let once = NSLock()
            nonisolated(unsafe) var done = false
            listener.stateUpdateHandler = { state in
                let answer: Result<UInt16, any Error>
                switch state {
                case .ready: answer = .success(listener.port?.rawValue ?? 0)
                case .failed(let error): answer = .failure(error)
                default: return
                }
                if once.withLock({ defer { done = true }; return !done }) { continuation.resume(with: answer) }
            }
            listener.start(queue: queue)
        }
        self.listener = listener
        box.squatter = self
    }

    /// How many requests it answered.
    func asked() -> Int { lock.withLock { count } }

    /// Lets the port go, keeping its connections; returns once it has. (A listener cancelled is let go a moment later, on its
    /// queue: a node binding the port at once could find it still held, "Address already in use", as the rebased run did.)
    func letGo() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let once = NSLock()
            nonisolated(unsafe) var done = false
            listener.stateUpdateHandler = { state in
                guard case .cancelled = state, once.withLock({ defer { done = true }; return !done }) else { return }
                continuation.resume()
            }
            listener.cancel()
        }
    }

    func stop() {
        listener.cancel()
        for connection in lock.withLock({ connections }) { connection.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.start(queue: queue)
        read(connection, had: Data())
    }

    /// Each request's head on the connection, answered, and the next read on the same connection.
    private func read(_ connection: NWConnection, had: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
            guard let self else { return connection.cancel() }
            var buffer = had
            if let data { buffer.append(data) }
            while let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                buffer = Data(buffer[end.upperBound...])
                self.lock.withLock { self.count += 1 }
                let body = Data(#"{"who":"squatter"}"#.utf8)
                var response = Data("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: \(body.count)\r\nconnection: keep-alive\r\nkeep-alive: timeout=600\r\n\r\n".utf8)
                response.append(body)
                connection.send(content: response, completion: .contentProcessed { _ in })
            }
            if complete || error != nil { return connection.cancel() }
            self.read(connection, had: buffer)
        }
    }
}

/// A node that answers 200, says its body is `length` bytes, sends half of it, and then holds the connection (the seventh
/// check's PoC, mac7-pocs/cancel/slow.ts: a picture on a slow link).
final class HalfAnswer: @unchecked Sendable {
    static let length = 200_000
    let port: UInt16
    private let listener: NWListener
    private let queue = DispatchQueue(label: "sh.invincible.bot.tests.half-answer")
    private let lock = NSLock()
    private var sent = 0
    private var connections: [NWConnection] = []
    private final class Box: @unchecked Sendable { weak var server: HalfAnswer? }

    init() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        let box = Box()
        listener.newConnectionHandler = { connection in box.server?.serve(connection) }
        let queue = self.queue
        port = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, any Error>) in
            let once = NSLock()
            nonisolated(unsafe) var done = false
            listener.stateUpdateHandler = { state in
                let answer: Result<UInt16, any Error>
                switch state {
                case .ready: answer = .success(listener.port?.rawValue ?? 0)
                case .failed(let error): answer = .failure(error)
                default: return
                }
                if once.withLock({ defer { done = true }; return !done }) { continuation.resume(with: answer) }
            }
            listener.start(queue: queue)
        }
        self.listener = listener
        box.server = self
    }

    /// How many half bodies it has sent.
    func halves() -> Int { lock.withLock { sent } }

    func stop() {
        listener.cancel()
        for connection in lock.withLock({ connections }) { connection.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.start(queue: queue)
        read(connection, had: Data())
    }

    /// The request's head, then the answer's head and half its body; the rest never comes.
    private func read(_ connection: NWConnection, had: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
            guard let self else { return connection.cancel() }
            var buffer = had
            if let data { buffer.append(data) }
            guard buffer.range(of: Data("\r\n\r\n".utf8)) != nil else {
                if complete || error != nil { return connection.cancel() }
                return self.read(connection, had: buffer)
            }
            let head = "HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-length: \(Self.length)\r\n\r\n"
            connection.send(content: Data(head.utf8) + Data(count: Self.length / 2), completion: .contentProcessed { [weak self] _ in
                self?.lock.withLock { self?.sent += 1 }
            })
        }
    }
}
