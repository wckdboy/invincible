import Foundation

/*
 * A terminal in a sandbox on your node (an agent's VM): the node's record of one (core's TerminalView), what watching it
 * sends (core's TerminalEvent), what is typed sent in order (core's terminal-input.ts), and the addresses a sign-in
 * prints, picked out of what it shows so a phone can open them.
 */

/// A terminal open on the node.
struct TerminalRecord: Decodable, Sendable, Equatable {
    let id: String
    let sandbox: String
    let cols: Int
    let rows: Int
    /// Nil while its shell runs.
    let exitCode: Int?
}

/// What watching a terminal sends: what it shows (base64), and its shell's end.
enum TerminalEvent: Equatable, Sendable {
    case output(String)
    case exit(Int)

    init?(json: String) {
        struct Frame: Decodable { let type: String; let data: String?; let code: Int? }
        guard let frame = try? JSONDecoder().decode(Frame.self, from: Data(json.utf8)) else { return nil }
        switch frame.type {
        case "output": guard let data = frame.data else { return nil }; self = .output(data)
        case "exit": self = .exit(frame.code ?? 0)
        default: return nil
        }
    }
}

/// A terminal's size in characters.
struct TerminalSize: Codable, Sendable, Equatable { let cols: Int; let rows: Int }

/// One request's worth of what was typed, and the size it has now (core's TerminalInput); and which of its sender's it is.
struct TerminalInput: Encodable, Sendable, Equatable {
    /// Whose it is (made for one terminal's typing in one place, as a change's key is) and which of theirs, from 1: the node
    /// types each once, in its order.
    struct Sent: Encodable, Sendable, Equatable, Hashable { let by: String; let nth: Int }
    var data: String?
    var size: TerminalSize?
    var sent: Sent? = nil
}

/// What is typed into `terminal`, as the node takes it.
struct TerminalTyped: Encodable, Sendable {
    let terminal: String
    let data: String?
    let size: TerminalSize?
    let sent: TerminalInput.Sent?

    init(_ terminal: String, _ input: TerminalInput) {
        (self.terminal, data, size, sent) = (terminal, input.data, input.size, input.sent)
    }
}

/**
 * What is typed into a terminal, sent in order (core's `inputQueue`): one request at a time, and what is typed (or a new
 * size) while one is on its way goes next, together, the latest size only. A request that fails is told, and nothing
 * more is sent after it. A paste larger than one request goes in pieces, in order.
 *
 * One whose answer was lost may have been typed. Where the node types each number once (`again`), each is numbered, and one
 * that is lost goes again as it was: half a second on, then twice as long each time, for a minute.
 */
@MainActor final class TerminalInputQueue {
    /// The most one request carries (the route's limit), in UTF-16 units as the node counts them.
    static let maxData = 65_536
    private let send: (TerminalInput) async throws -> Void
    private let failed: (any Error) -> Void
    private var typed = ""
    private var size: TerminalSize?
    private var sending = false
    private var broken = false
    private let again: Again?
    private let by: String
    private var nth = 0

    /// Which failures are sent again, and the clock they are sent by (ms).
    struct Again {
        let lost: (any Error) -> Bool
        var now: () -> Double = { Date.now.timeIntervalSince1970 * 1000 }
        var wait: (Double) async -> Void = { try? await Task.sleep(for: .milliseconds($0)) }
    }

    private static let againMs = 60_000.0
    private static let firstWaitMs = 500.0
    private static let longestWaitMs = 8_000.0

    init(send: @escaping (TerminalInput) async throws -> Void, failed: @escaping (any Error) -> Void, again: Again? = nil) {
        self.send = send
        self.failed = failed
        self.again = again
        by = again == nil ? "" : ChangeKey.make()
    }

    /// Sent until what came of it is known.
    private func sendOne(_ input: TerminalInput) async throws {
        guard let again else { return try await send(input) }
        let until = again.now() + Self.againMs
        var ms = Self.firstWaitMs
        while true {
            do {
                return try await send(input)
            } catch {
                guard !(error is CancellationError), again.lost(error), again.now() < until else { throw error }
            }
            await again.wait(ms)
            ms = min(ms * 2, Self.longestWaitMs)
        }
    }

    func type(_ data: String) { typed += data; flush() }
    func resize(_ next: TerminalSize) { size = next; flush() }
    var idle: Bool { !sending }

    private func flush() {
        guard !broken, !sending, !typed.isEmpty || size != nil else { return }
        // A piece never splits a character: it ends at the last whole one within the limit.
        var piece = ""
        var units = 0
        for character in typed {
            let count = String(character).utf16.count
            if units + count > Self.maxData { break }
            piece.append(character)
            units += count
        }
        typed.removeFirst(piece.count)
        if again != nil { nth += 1 }
        let input = TerminalInput(data: piece.isEmpty ? nil : piece, size: size, sent: again == nil ? nil : .init(by: by, nth: nth))
        size = nil
        sending = true
        Task {
            do {
                try await sendOne(input)
                sending = false
                flush()
            } catch {
                sending = false
                broken = true
                failed(error)
            }
        }
    }
}

enum Terminals {
    private struct Listed: Decodable { let terminals: [TerminalRecord] }
    private struct Opened: Decodable { let terminal: TerminalRecord }
    private struct Open: Encodable { let sandbox: String; let size: TerminalSize }

    /// The terminal in `sandbox`: the one open there, else one opened at `size` (`fresh`), once however often it is asked for:
    /// one left as it opened, or whose answer was lost, is asked for again as it was.
    static func open(_ client: NodeClient, sandbox: String, size: TerminalSize) async throws -> (terminal: TerminalRecord, fresh: Bool) {
        let one = Once.at("terminal \(sandbox)")
        if let open = try await client.get("/api/terminals", as: Listed.self).terminals.first(where: { $0.sandbox == sandbox && $0.exitCode == nil }) {
            one.edited()
            return (open, false)
        }
        // (Its size is told it once it is watched.)
        func ask() async throws -> TerminalRecord {
            let body = try one.lostWhere { _ in true }?.body ?? NodeClient.object(Open(sandbox: sandbox, size: size))
            return try await client.once(one, "/api/terminals", body, as: Opened.self).value.terminal
        }
        let opened = try await ask()
        // (That one has ended since: this is another.)
        return (opened.exitCode != nil ? try await ask() : opened, true)
    }

    /// What a terminal shows, as text: its escape sequences (colours, moves, titles) taken out.
    static func plain(_ text: String) -> String {
        text.replacing(#/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>78]/#, with: "")
    }

    /// The web addresses in what a terminal showed, in order: a sign-in's page to open on the phone.
    static func links(in text: String) -> [URL] {
        plain(text).matches(of: #/https?:\/\/[^\s"'<>`]+/#).compactMap { match in
            let raw = String(match.output).trimmingCharacters(in: CharacterSet(charactersIn: ".,;:)]}"))
            return URL(string: raw).flatMap { ["https", "http"].contains($0.scheme ?? "") && $0.host() != nil ? $0 : nil }
        }
    }
}
