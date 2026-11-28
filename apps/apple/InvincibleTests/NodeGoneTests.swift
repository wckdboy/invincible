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

    @Test func aConnectionWhatHeldThePortKeptCarriesNothingOnceTheNodeIsSeenGone() async throws {
        let squatter = try await Squatter()
        defer { squatter.stop() }
        let tag = "sh.invincible.bot.tests.gone.kept"
        defer { try? DeviceKey.delete(tag: tag) }
        let origin = try #require(URL(string: "http://127.0.0.1:\(squatter.port)"))
        // (Asking as a device does once its node proved itself, none pinned yet: the proof after pins the node.)
        let client = NodeClient(origin: origin, signer: try DeviceKey.create(tag: tag), pin: NodePin(nil, proven: true))
        // The node away: what holds its port answers, over keep-alive, and lets the port go, keeping its connection.
        #expect(who(try await client.raw("/api/team")) == "squatter")
        squatter.letGo()
        let node = try await LocalNode(.a, port: squatter.port)
        defer { node.stop() }
        node.serve(team: Data(#"{"who":"node"}"#.utf8))
        // (The hazard, as the PoC found it: the kept connection still carries what is asked.)
        #expect(who(try await client.raw("/api/team")) == "squatter")
        // Seen gone: nothing is asked before a fresh proof, over a session of its own, which reaches the node at its port.
        client.pin.reset()
        #expect(!client.pin.proven)
        let proven = try await client.prove(check: .app)
        #expect(proven.proven == .pin(node.a))
        // What is asked after goes over connections made after it: the node's.
        #expect(who(try await client.raw("/api/team")) == "node")
        #expect(who(try await client.raw("/api/team")) == "node")
        #expect(squatter.asked() == 2, "the squatter was asked after the node was seen gone")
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

    /// Lets the port go, keeping its connections.
    func letGo() { listener.cancel() }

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
