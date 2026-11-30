import Foundation
import Network

/// A node on this machine's loopback that answers each request, in the order they come, with the next of what it was given
/// (the last again and again): as its bytes are, over as long as a test says, or cut off. What it was asked is kept, whole.
final class TestNode: @unchecked Sendable {
    struct Taken: Sendable {
        let method: String
        let path: String
        let head: String
        let body: Data
        /// Its path alone.
        var route: String { path.components(separatedBy: "?")[0] }
        var json: [String: Any] { (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:] }
    }

    /// What is sent back: each part after its wait (ms), and then the connection closed, or (`held`) left as it is.
    struct Answer: Sendable {
        var parts: [(afterMs: Int, bytes: Data)]
        var held = false

        /// A quick answer, whole.
        static func json(_ text: String, status: String = "200 OK", type: String = "application/json") -> Answer {
            Answer(parts: [(0, Data("HTTP/1.1 \(status)\r\ncontent-type: \(type)\r\ncontent-length: \(text.utf8.count)\r\nconnection: close\r\n\r\n\(text)".utf8))])
        }

        /// Nothing: the connection closed once the request was read (its answer lost).
        static let lost = Answer(parts: [])

        /// The head a real node begins a long answer with (30 November 2026), and a space at once.
        static let begun = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store, no-transform\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nx-accel-buffering: no\r\nDate: Mon, 30 Nov 2026 19:58:46 GMT\r\nTransfer-Encoding: chunked\r\n\r\n".utf8) + chunk(" ")
        static func chunk(_ text: String) -> Data { Data("\(String(text.utf8.count, radix: 16))\r\n\(text)\r\n".utf8) }

        /// As a node sends a long one: its head and a space at once, a space each `everyMs` for `spaces` more, then the answer.
        static func slow(_ text: String, spaces: Int = 0, everyMs: Int = 0) -> Answer {
            Answer(parts: [(0, begun)] + (0..<spaces).map { _ in (everyMs, chunk(" ")) } + [(everyMs, chunk(text) + Data("0\r\n\r\n".utf8))])
        }
    }

    private struct NoPort: Error {}
    let origin: URL
    private let listener: NWListener
    private let queue = DispatchQueue(label: "sh.invincible.bot.tests.test-node")
    private let lock = NSLock()
    private var answers: [Answer]
    private var log: [Taken] = []
    private var connections: [NWConnection] = []
    private final class Box: @unchecked Sendable { weak var node: TestNode? }

    init(_ answers: Answer...) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        let box = Box()
        listener.newConnectionHandler = { connection in box.node?.serve(connection) }
        let queue = self.queue
        let port = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, any Error>) in
            let once = NSLock()
            nonisolated(unsafe) var done = false
            listener.stateUpdateHandler = { state in
                let answer: Result<UInt16, any Error>
                switch state {
                case .ready: answer = listener.port.map { .success($0.rawValue) } ?? .failure(NoPort())
                case .failed(let error): answer = .failure(error)
                default: return
                }
                if once.withLock({ defer { done = true }; return !done }) { continuation.resume(with: answer) }
            }
            listener.start(queue: queue)
        }
        self.listener = listener
        self.answers = answers
        origin = URL(string: "http://127.0.0.1:\(port)")!
        box.node = self
    }

    /// What it was asked, in order.
    var taken: [Taken] { lock.withLock { log } }

    /// What it answers from now on.
    func answer(_ next: Answer...) { lock.withLock { answers = next } }

    func stop() {
        listener.cancel()
        for connection in lock.withLock({ connections }) { connection.cancel() }
    }

    private func serve(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.start(queue: queue)
        read(connection, had: Data())
    }

    private func read(_ connection: NWConnection, had: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, complete, error in
            guard let self else { return connection.cancel() }
            let all = had + (data ?? Data())
            if let end = all.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: all[..<end.lowerBound], as: UTF8.self)
                let length = head.lowercased().components(separatedBy: "\r\n").first { $0.hasPrefix("content-length:") }.flatMap { Int($0.dropFirst(15).trimmingCharacters(in: .whitespaces)) } ?? 0
                let body = all[end.upperBound...]
                if body.count >= length { return self.take(connection, head: head, body: Data(body)) }
            }
            if complete || error != nil { return connection.cancel() }
            self.read(connection, had: all)
        }
    }

    private func take(_ connection: NWConnection, head: String, body: Data) {
        let words = head.components(separatedBy: "\r\n")[0].components(separatedBy: " ")
        let answer = lock.withLock { () -> Answer in
            log.append(Taken(method: words[0], path: words.count > 1 ? words[1] : "", head: head, body: body))
            return answers.count > 1 ? answers.removeFirst() : answers.first ?? .lost
        }
        send(connection, answer.parts[...], held: answer.held)
    }

    private func send(_ connection: NWConnection, _ parts: ArraySlice<(afterMs: Int, bytes: Data)>, held: Bool) {
        guard let part = parts.first else {
            if !held { connection.cancel() }
            return
        }
        queue.asyncAfter(deadline: .now() + .milliseconds(part.afterMs)) { [weak self] in
            connection.send(content: part.bytes, completion: .contentProcessed { _ in self?.send(connection, parts.dropFirst(), held: held) })
        }
    }
}
