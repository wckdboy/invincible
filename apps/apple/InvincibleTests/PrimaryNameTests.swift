import Foundation
import SwiftUI
import Testing
@testable import Invincible

/// What your agent is called (Primary): as its node names it, "Invincible" until then, at most forty code points; and
/// observed, so that naming it otherwise is drawn wherever its name shows, at once, and nothing else is drawn again for it.
/// One at a time: the name is one for the whole app. (The app's other tests give the name they hold their lines to.)
@MainActor @Suite(.serialized) struct PrimaryNameTests {
    @Test func thePrimaryIsCalledWhatTheNodeNamesItAndInvincibleUntilThen() {
        defer { Primary.named(nil) }
        #expect(Primary.name == "Invincible")
        Primary.named("  Atlas \n")
        #expect(Primary.name == "Atlas")
        Primary.named("   ")
        #expect(Primary.name == "Invincible")
        Primary.named(String(repeating: "x", count: 80))
        #expect(Primary.name.count == 40)
        Primary.named(nil)
        #expect(Primary.name == "Invincible")
    }

    /// Forty code points, as the web counts them (`[...name].slice(0, 40)`) and Android: an emoji at the cut is whole or
    /// not there, and one made of several counts each of them.
    @Test func itsNameIsCutAtFortyCodePointsAsTheWebCutsIt() {
        let a = String(repeating: "a", count: 39)
        #expect(Primary.taken(a + "🦅b") == a + "🦅")
        #expect(Primary.taken(a + "a🦅") == a + "a")
        #expect(Primary.taken(String(repeating: "🦅", count: 50)) == String(repeating: "🦅", count: 40))
        // A flag is two code points: forty of them are twenty flags.
        #expect(Primary.taken(String(repeating: "🇩🇰", count: 30)) == String(repeating: "🇩🇰", count: 20))
        // The web's cut inside one made of several: what is left of it is what the web leaves.
        #expect(Array(Primary.taken(a + "👩‍🚀")!.unicodeScalars).count == 40)
        #expect(Primary.taken("  Argus \n") == "Argus" && Primary.taken("   ") == nil && Primary.taken(nil) == nil)
    }

    /// Told as it changes, and only then: each whoami says the same name again.
    @Test func itsNameIsObserved() {
        defer { Primary.named(nil) }
        Primary.named("Atlas")
        #expect(told({ _ = Primary.name }, by: { Primary.named("Argus") }))
        #expect(Primary.name == "Argus")
        #expect(!told({ _ = Primary.name }, by: { Primary.named(" Argus ") }), "The same name again was drawn again")
        #expect(told({ _ = Primary.name }, by: { Primary.named(nil) }))
        // Its own tool's name and its place in the search too (the tool's was kept from the first time it was read).
        #expect(told({ _ = Agents.harnesses }, by: { Primary.named("Argus") }))
        #expect(Agents.harnesses.first { $0.id == "native" }?.name == "Argus")
        #expect(CommandPalette.places(matching: "", needsYou: 0).first?.title == "Argus")
    }

    /// A chat isn't drawn again for it: its messages, an agent's in a room and a room's own screen don't read it. Its title,
    /// its box and your agent's own words in a room do, each for itself.
    @Test func namedOtherwiseAChatIsNotDrawnAgain() async throws {
        defer { Primary.named(nil) }
        // (With its agents and its rooms read, so each screen is whole: its box too.)
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(team: try team())
        let key = try key()
        defer { try? DeviceKey.delete(tag: Self.tag) }
        let session = Session(key: key, node: PairedNode(origin: node.origin, device: key.device, name: "tests", fleet: "f_tests", nodeId: node.a))
        await session.refresh()
        let agent = try #require(session.team?.agents.first?.id, "the node's agents weren't read"), room = try #require(session.team?.rooms.first?.id)
        Primary.named("Atlas")
        let rename = { Primary.named(Primary.name == "Atlas" ? "Argus" : "Atlas") }
        #expect(!told({ _ = ChatView(session: session).body }, by: rename), "The chat reads its name itself")
        #expect(!told({ _ = RoomView(session: session, id: room).body }, by: rename), "A room's screen reads its name itself")
        #expect(!told({ _ = AgentView(session: session, id: agent).body }, by: rename), "An agent's screen reads its name itself")
        let answer = ChatThread.Turn(id: 1, role: .assistant, content: "Done.", steps: [], status: .done)
        #expect(!told({ _ = MessageRow(turn: answer).body }, by: rename), "A message reads its name")
        func bubble(_ speaker: String) -> TeamBubble { TeamBubble(message: message(speaker), agents: [], named: true) }
        #expect(!told({ _ = bubble("ada").body }, by: rename), "An agent's words read your agent's name")
        #expect(!told({ _ = bubble("owner").body }, by: rename), "Your own words read your agent's name")
        #expect(told({ _ = bubble("primary").body }, by: rename), "Your agent's words in a room don't follow its name")
    }

    #if os(iOS)
    /// On screen: the chat's bar says the new name with nothing asked, and nothing else told.
    @Test func onScreenItsNameChangesAtOnce() async throws {
        defer { Primary.named(nil) }
        Primary.named("Atlas")
        let session = Session(key: try key(), node: PairedNode(origin: URL(string: "http://127.0.0.1:9")!, device: "d", name: "tests", fleet: "f_tests", nodeId: nil))
        defer { try? DeviceKey.delete(tag: Self.tag) }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
        window.rootViewController = UIHostingController(rootView: NavigationStack { ChatView(session: session) })
        window.makeKeyAndVisible()
        defer { window.isHidden = true }
        #expect(await shows("Atlas", window), "The chat's bar never said its name")
        let before = Date.now
        Primary.named("Argus")
        #expect(await shows("Argus", window), "Named otherwise, the chat's bar says the old name")
        print("NAME shown \(Int(Date.now.timeIntervalSince(before) * 1000)) ms after it was named")
    }

    /// Whether the window's bar is titled so, within three seconds.
    private func shows(_ name: String, _ window: UIWindow) async -> Bool {
        let end = Date.now.addingTimeInterval(3)
        while Date.now < end {
            if titles(window.rootViewController).contains(name) { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return false
    }

    private func titles(_ controller: UIViewController?) -> [String] {
        guard let controller else { return [] }
        return [controller.navigationItem.title].compactMap(\.self) + controller.children.flatMap { titles($0) }
    }
    #endif

    private static let tag = "sh.invincible.bot.tests.name"
    private func key() throws -> DeviceKey {
        try? DeviceKey.delete(tag: Self.tag)
        return try DeviceKey.create(tag: Self.tag)
    }

    /// The vectors' agents, as a node answers /api/team.
    private func team() throws -> Data {
        let url = try #require(Bundle(for: Told.self).url(forResource: "core-vectors", withExtension: "json"))
        let vectors = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let agents = try #require(vectors["agents"] as? [String: Any])
        return try JSONSerialization.data(withJSONObject: try #require(agents["snapshot"]))
    }

    private func message(_ speaker: String) -> TeamMessage {
        try! JSONDecoder().decode(TeamMessage.self, from: Data(#"{"id":"m","room":"r","speaker":"\#(speaker)","speakerName":"","text":"Words.","createdAt":1,"status":"done"}"#.utf8))
    }

    /// Whether what `reads` read is told that something it read changed, by `change`.
    private func told(_ reads: () -> Void, by change: () -> Void) -> Bool {
        let told = Told()
        withObservationTracking(reads) { told.yes() }
        change()
        return told.was
    }

    private final class Told: @unchecked Sendable {
        private let lock = NSLock()
        private var said = false
        func yes() { lock.withLock { said = true } }
        var was: Bool { lock.withLock { said } }
    }
}
