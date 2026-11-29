import Darwin
import Foundation

/**
 * HTTP/1.1 to this Mac's node over its admin socket, `admin.sock` in its home (packages/node's daemon.ts
 * serveAdminSocket): the one way the node's admin credential goes. Over TCP it went to whatever held 127.0.0.1 at the
 * node's port, which another account on the Mac could take in a restart's gap and keep while LocalAdmin asked, twice a
 * second for two minutes (the Mac shell's sixth check, O1). A Unix socket in the node's 0700 home is reached by this
 * account alone. One request a connection (Connection: close), its answer read to its end.
 */
enum AdminSocket {
    struct Answer: Sendable, Equatable {
        let status: Int
        /// Its headers, by their names in lower case.
        let headers: [String: String]
        let body: Data
    }

    /// The most an answer is read to: the node's admin answers are small.
    static let most = 16 << 20

    /// The longest socket path an address holds on a Mac (SOCK_MAXADDRLEN, less its length and family): past sockaddr_un's
    /// 104 bytes, so a long home's socket is reached as the node makes it (the Mac shell's seventh check, I2; measured to
    /// 253 bytes against Bun's sockets). The node refuses to make one longer (daemon.ts ADMIN_SOCKET_LONGEST).
    static let longest = Int(SOCK_MAXADDRLEN) - 2

    /// `path` as a socket's address, as long as it needs to be (its first byte says how long), or nil: empty, longer than
    /// `longest`, or holding a NUL.
    static func address(_ path: String) -> [UInt8]? {
        let name = Array(path.utf8)
        guard !name.isEmpty, name.count <= longest, !name.contains(0) else { return nil }
        return [UInt8(2 + name.count), UInt8(AF_UNIX)] + name
    }

    /// `method target` asked at `path`, with `headers` and `body`, waiting `timeout` for each read and write: the answer, or
    /// NodeError (status 0, unreachable) when nothing answers there.
    static func exchange(path: String, method: String, target: String, headers: [(String, String)], body: Data?, timeout: TimeInterval) async throws -> Answer {
        var head = "\(method) \(target) HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
        for (name, value) in headers { head += "\(name): \(value)\r\n" }
        head += "Content-Length: \(body?.count ?? 0)\r\n\r\n"
        var asked = Data(head.utf8)
        if let body { asked.append(body) }
        let request = asked
        let raw = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, any Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result { try roundTrip(path: path, request: request, timeout: timeout) })
            }
        }
        return try parse(raw)
    }

    private static func unreachable(_ path: String, _ why: String) -> NodeError {
        NodeError(status: 0, message: "Nothing answers at \(path) (\(why)): the node isn't running.", unreachable: true)
    }

    /// The request written to a new connection at `path`, and everything read back until the node closes it.
    private static func roundTrip(path: String, request: Data, timeout: TimeInterval) throws -> Data {
        guard let address = Self.address(path) else { throw unreachable(path, "its path is longer than a socket's address holds, \(longest) bytes") }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw unreachable(path, String(cString: strerror(errno))) }
        defer { close(fd) }
        var wait = timeval(tv_sec: Int(timeout), tv_usec: Int32((timeout - timeout.rounded(.down)) * 1_000_000))
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var quiet: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &quiet, socklen_t(MemoryLayout<Int32>.size))
        let connected = address.withUnsafeBytes { raw in
            raw.baseAddress!.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(raw.count)) }
        }
        guard connected == 0 else { throw unreachable(path, String(cString: strerror(errno))) }
        try request.withUnsafeBytes { buffer in
            var sent = 0
            while sent < buffer.count {
                let wrote = write(fd, buffer.baseAddress! + sent, buffer.count - sent)
                guard wrote > 0 else { throw unreachable(path, String(cString: strerror(errno))) }
                sent += wrote
            }
        }
        var answer = Data()
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let got = read(fd, &chunk, chunk.count)
            if got == 0 { break }
            guard got > 0 else {
                throw errno == EAGAIN || errno == EWOULDBLOCK
                    ? NodeError(status: 0, message: "The node didn't answer within \(Int(timeout)) s.", unreachable: true)
                    : unreachable(path, String(cString: strerror(errno)))
            }
            answer.append(contentsOf: chunk[0..<got])
            guard answer.count <= most else { throw NodeError(status: 0, message: "The node's answer was larger than this app reads.") }
        }
        return answer
    }

    /// An HTTP/1.1 answer as it came: its status, its headers and its body (by its length, or chunked, or to its end).
    static func parse(_ raw: Data) throws -> Answer {
        let notHTTP = NodeError(status: 0, message: "The node's answer wasn't HTTP.")
        guard let end = raw.range(of: Data("\r\n\r\n".utf8)) else { throw notHTTP }
        let lines = String(decoding: raw[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let first = lines.first?.split(separator: " ", maxSplits: 2) ?? []
        guard first.count >= 2, first[0].hasPrefix("HTTP/1."), let status = Int(first[1]), (100...999).contains(status) else { throw notHTTP }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        var body = Data(raw[end.upperBound...])
        if headers["transfer-encoding"]?.lowercased() == "chunked" {
            body = try dechunked(body)
        } else if let said = headers["content-length"], let length = Int(said), length >= 0 {
            guard length <= body.count else { throw NodeError(status: 0, message: "The node's answer ended before its length.") }
            body = body.prefix(length)
        }
        return Answer(status: status, headers: headers, body: body)
    }

    /// A chunked body, whole.
    static func dechunked(_ data: Data) throws -> Data {
        let cut = NodeError(status: 0, message: "The node's answer ended inside a chunk.")
        var whole = Data()
        var at = data.startIndex
        while true {
            guard let line = data[at...].range(of: Data("\r\n".utf8)) else { throw cut }
            let size = String(decoding: data[at..<line.lowerBound], as: UTF8.self).split(separator: ";").first.map(String.init) ?? ""
            guard let count = Int(size.trimmingCharacters(in: .whitespaces), radix: 16), count >= 0 else { throw cut }
            at = line.upperBound
            if count == 0 { return whole }
            guard data.distance(from: at, to: data.endIndex) >= count + 2 else { throw cut }
            whole.append(data[at..<data.index(at, offsetBy: count)])
            at = data.index(at, offsetBy: count + 2)
        }
    }
}
