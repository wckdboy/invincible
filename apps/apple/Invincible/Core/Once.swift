import Foundation
import Synchronization

/// A change that happens once, however often it is sent (core's change-key.ts, held to the vectors' `changeKeys`): a change
/// that isn't safe to repeat goes with a key made for it alone, and while nobody knows what came of it, sending it again
/// sends the same key, which the node answers with what came of the first.
enum ChangeKey {
    /// What this app sends keys by, of what a node says it takes in whoami (`changeKeys`): 1, with a message, a task, a steer,
    /// a loop's run, a connector's call and a kept artifact; 2, also with a memory, an idea, an outcome, and with what is asked
    /// of a sandbox, and what is typed into a terminal may be numbered. A node refuses an input with a key it doesn't know of.
    static let read = 2

    /// The routes a node takes a key with from 2 on; any other that takes one, from 1 (the vectors' `from`).
    private static let since2: Set<String> = ["/api/team/outcomes", "/api/memories", "/api/archive/ideas", "/api/sandboxes", "/api/sandboxes/exec", "/api/terminals"]

    /// How much a node must say it takes for what goes to `path` to have a key.
    static func from(_ path: String) -> Int { since2.contains(path) ? 2 : 1 }

    /// How much it must say for what is typed into a terminal to be numbered.
    static let numbered = 2

    /// 128 random bits, base64url.
    static func make() -> String { Data((0..<16).map { _ in UInt8.random(in: .min ... .max) }).base64URLEncodedString() }

    static func takes(_ key: String) -> Bool { key.wholeMatch(of: #/[A-Za-z0-9_-]{22}/#) != nil }

    /// How much of it the node whose whoami this is takes: 0, one from before, which takes no key.
    static func level(_ me: WhoAmI?) -> Int { me?.changeKeys ?? 0 }

    /// Whether an answer says what came of a change: the node's own does, whatever it is; no answer, or what something on
    /// the way says for a node that isn't answering, doesn't.
    static func outcomeKnown(status: Int, byNode: Bool) -> Bool { status != 0 && byNode }

    /// What a repeat's answer says of itself: when what it answers with was done, and that nothing was done again ("Already
    /// done at 14:02", the web's alreadyDone); nil: it was done just now.
    static func alreadyDone(_ answer: Data, locale: Locale = .current, zone: TimeZone = .current) -> String? {
        struct Answer: Decodable {
            struct Repeated: Decodable { let at: Double }
            let repeated: Repeated?
        }
        guard let at = (try? JSONDecoder().decode(Answer.self, from: answer))?.repeated?.at else { return nil }
        var style = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale)
        style.timeZone = zone
        return "Already done at \(Date(timeIntervalSince1970: at / 1000).formatted(style))"
    }
}

/// A place's changes that happen once (the web's lib/once.ts): one of these belongs to each place that sends one (a message
/// box, a form). Each thing sent has a key of its own; one whose answer was lost is held, and sending the same thing again
/// sends it as it was, its key and all (NodeClient.once). It is held for `heldMs`, and let go of as soon as its words are
/// edited: after that the same words are another change, as they are once the node has said what came of it.
final class Once: Sendable {
    /// How long a change whose answer was lost is held: long enough to press again, too short for a later, separate one.
    static let heldMs: Double = 5 * 60_000

    /// A change as it was sent.
    struct Sent: Sendable, Equatable {
        let path: String
        let body: [String: JSONValue]
        let key: String
        var keyed: [String: JSONValue] { body.merging(["key": .string(key)]) { _, key in key } }
    }

    private let now: @Sendable () -> Double
    private let lost = Mutex<[(sent: Sent, at: Double)]>([])

    init(now: @escaping @Sendable () -> Double = { Date.now.timeIntervalSince1970 * 1000 }) { self.now = now }

    private func held(_ lost: inout [(sent: Sent, at: Double)]) -> [(sent: Sent, at: Double)] {
        let at = now()
        lost.removeAll { at - $0.at >= Self.heldMs }
        return lost
    }

    /// Sends this: with the key it was sent with before, where its answer was lost; else with its own. Its end is told (`end`).
    func begin(_ path: String, _ body: [String: JSONValue]) -> Sent {
        lost.withLock { lost in
            guard let again = held(&lost).first(where: { $0.sent.path == path && $0.sent.body == body })?.sent else { return Sent(path: path, body: body, key: ChangeKey.make()) }
            lost.removeAll { $0.sent == again }
            return again
        }
    }

    /// What came of it: known, or `lost` (it may have gone through), which is when it is held.
    func end(_ sent: Sent, lost: Bool) {
        guard lost else { return }
        let at = now()
        self.lost.withLock { $0.append((sent, at)) }
    }

    /// What was lost here and is still held, that `found`: sent again where it went first, whatever would be chosen now (a
    /// steer of a turn that has ended since, say, which as a new message would be a second one).
    func lostWhere(_ found: ([String: JSONValue]) -> Bool) -> Sent? {
        lost.withLock { held(&$0).first { found($0.sent.body) }?.sent }
    }

    /// The held change that said these words (a message's or a steer's).
    func lostWith(_ words: String) -> Sent? { lostWhere { $0["text"]?.string == words } }

    /// Its words were edited, or cleared: what is sent next is another change.
    func edited() { lost.withLock { $0 = [] } }

    private static let places = Mutex<[String: Once]>([:])

    /// The one of a place that may be left and come back to with the same words in it (a room's message box, by its room).
    static func at(_ place: String) -> Once {
        places.withLock { places in
            if let one = places[place] { return one }
            let one = Once()
            places[place] = one
            return one
        }
    }

    /// Another node, or the same paired anew: what was lost on its way to the one before is nothing to it.
    static func forget() { places.withLock { $0 = [:] } }
}

/// The words for a change whose outcome nobody knows: it was sent, its answer was lost (the web's lib/unknown.ts).
enum Unknown {
    static let mayHave = "so it may have gone through"

    /// `why` its answer was lost, that it may have gone through, and what to do: `keyed`, it is held to be sent as it was;
    /// `byNode`, the node says itself that it doesn't know (it was passed on, and lost there), and its key is done with.
    static func said(_ why: String, keyed: Bool, byNode: Bool) -> String {
        let first = why.components(separatedBy: ", \(mayHave)")[0].components(separatedBy: ". ")[0]
        let then = keyed && !byNode ? "Sending the same again in the next five minutes won't do it twice." : "Look before you do it again."
        return "\(first.hasSuffix(".") ? String(first.dropLast()) : first), \(mayHave). \(then)"
    }

    /// A failure as a place shows it, its own `title` giving way where it would say what nobody knows.
    static func titled(_ title: String, _ error: any Error) -> (title: String, detail: String) {
        let said = error.localizedDescription
        guard let error = error as? NodeError, error.unknown else { return (title, said) }
        return ("It may have gone through", said.replacingOccurrences(of: ", \(mayHave)", with: ""))
    }

    /// A failure in one sentence: the place's own words and why, or the failure's alone where they would say what nobody knows.
    static func because(_ words: String, _ error: any Error) -> String {
        (error as? NodeError)?.unknown == true ? error.localizedDescription : "\(words): \(error.localizedDescription)"
    }
}
