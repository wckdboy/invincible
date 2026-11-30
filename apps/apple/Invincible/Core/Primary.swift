import Foundation
import Observation
import Synchronization

/// The primary: the one agent you talk to (docs/ARCHITECTURE.md §1), which plans, remembers and gives the work to the
/// agents. Its handle on the wire is core's TEAM_PRIMARY, a handle no agent can have. Its name is the node's to say, and
/// it is "Invincible" until you name it there (`GET /api/whoami`'s `primaryName`, which a node that names it sends).
/// The app is called Invincible whatever the primary is named: what it says of itself (its notifications, macOS's
/// permissions, a device's name) says "Invincible".
enum Primary {
    /// Its handle in rooms, tasks, messages and seats (core's TEAM_PRIMARY).
    static let handle = "primary"
    /// What it is called until the node names it.
    static let unnamed = "Invincible"

    private static let given = Given()

    /// What it is called: the node's name for it, else "Invincible". Observed: what reads it as it is drawn is drawn again
    /// as the node names it otherwise, every screen at once, and nothing else is (nothing asks for it again and again).
    static var name: String { given.name ?? unnamed }

    /// The node's word for it, as `whoami` gave it: a name, or none (nil, or nothing but spaces: unnamed).
    static func named(_ name: String?) { given.take(taken(name)) }

    /// The one place its name is kept.
    final class Given: Observable, Sendable {
        private let said = Mutex<String?>(nil)
        private let registrar = ObservationRegistrar()

        var name: String? {
            registrar.access(self, keyPath: \.name)
            return said.withLock { $0 }
        }

        /// The same name again (each whoami says it) is nothing new.
        func take(_ name: String?) {
            guard said.withLock({ $0 != name }) else { return }
            registrar.withMutation(of: self, keyPath: \.name) { said.withLock { $0 = name } }
        }
    }

    /// A name as it is taken: its ends trimmed, at most forty code points, as the web and Android count them (a flag is two,
    /// where Swift's characters count one); nil for none.
    static func taken(_ name: String?) -> String? {
        guard let said = name?.trimmingCharacters(in: .whitespacesAndNewlines), !said.isEmpty else { return nil }
        return String(String.UnicodeScalarView(said.unicodeScalars.prefix(40)))
    }
}
