#if os(macOS)
import AppKit
import Foundation
import Testing
@testable import Invincible

/// The Mac app's own behaviour, apart from its node (MacNodeTests): what it does as it starts, and what its menus offer.
// (One at a time: two of them pair the app itself, MacApp.shared, and one would find the other's pairing.)
@MainActor @Suite(.serialized) struct MacAppTests {
    @Test func aTestRunNeverStartsTheAppOnTheMacItRunsOn() {
        // Hosted by a test, the app reads no device key, no pairing and no node of the Mac it runs on: the test makes its own.
        #expect(MacApp.startsItself([:]))
        #expect(!MacApp.startsItself(["XCTestConfigurationFilePath": "/tmp/a-test-run.xctestconfiguration"]))
        #expect(!MacApp.startsItself(ProcessInfo.processInfo.environment), "this run is a test's, and the app started itself")
    }

    @Test func theMenusLeaveThePagesKeysToThePage() {
        // The window is the web app, and T3 Code's keys are the page's (~/.t3/userdata/keybindings.json, as T3 Code ships
        // them): no item in the menus may take one, or the page never sees it. Before 28 November 2026 File and View held
        // ⌘N, ⇧⌘N, ⌘K, ⇧⌘B and ⌘0–⌘4 for the SwiftUI window.
        struct Key: Equatable {
            let key: String
            let modifiers: NSEvent.ModifierFlags
        }
        var page: [Key] = []
        for key in ["n", "k", "p", "b", "d", "j", "s", "[", "]"] { page.append(Key(key: key, modifiers: [.command])) }
        // (And Invincible's own where T3 Code leaves a key free: ⇧⌘I Needs you, ⌘0 your agent; apps/web's lib/keys.ts.)
        for key in ["n", "f", "b", "j", "[", "]", "m", "a", "p", "c", "i"] { page.append(Key(key: key, modifiers: [.command, .shift])) }
        for key in ["n", "b"] { page.append(Key(key: key, modifiers: [.command, .option])) }
        for digit in 0...9 { page.append(Key(key: String(digit), modifiers: [.command])) }
        func items(_ menu: NSMenu?) -> [NSMenuItem] { (menu?.items ?? []).flatMap { [$0] + items($0.submenu) } }
        let held = items(NSApp.mainMenu).filter { item in
            page.contains(Key(key: item.keyEquivalent.lowercased(), modifiers: item.keyEquivalentModifierMask.intersection(.deviceIndependentFlagsMask)))
        }
        #expect(held.isEmpty, "the menus hold the page's keys: \(held.map { "\($0.title) (\($0.keyEquivalent))" })")
    }

    @Test func anInvincibleLinkOpensItsPlaceInTheMainWindow() async throws {
        // (As an iPad's: a task's thread, an agent's page, Needs you, a chat; an invite is the join screen's, as before.) The
        // window is the web app: the page goes to that place's address (WebShell.swift), and the classic window's place
        // follows too.
        let mac = MacApp.shared
        let before = mac.place
        defer { mac.place = before }
        let task = try #require(URL(string: "invincible://task/task-abcdefghijkl"))
        await mac.follow(try #require(Push.link(task)))
        #expect(mac.place == .task("task-abcdefghijkl"))
        #expect(mac.webGo?.route == "#/task/task-abcdefghijkl")
        let agent = try #require(URL(string: "invincible://agent/builder"))
        await mac.follow(try #require(Push.link(agent)))
        #expect(mac.place == .agent("builder"))
        #expect(mac.webGo?.route.hasPrefix("#/team") == true)
        await mac.follow(.inbox)
        #expect(mac.place == .inbox)
        #expect(mac.webGo?.route == "#/inbox")
        await mac.follow(.chat("cv_abc"))
        #expect(mac.webGo?.route == "#/chat?c=cv_abc")
        // The same place asked for twice goes twice (a notification about the page already shown still brings it).
        let count = mac.webGo?.count ?? 0
        await mac.follow(.chat("cv_abc"))
        #expect(mac.webGo?.count == count + 1)
    }

    @Test func aNotificationsShipItAsksTouchIDOverThePage() async throws {
        // F6 of the security review of 28 November 2026: the owner's word of 25 November put Touch ID (Face ID on an iPhone)
        // behind a notification's Ship it, as behind its Approve. The page shows the task; the app asks Touch ID over it,
        // then ships (MacWebRoot), as the classic window did. Paired with the test's own key and a node it never reaches.
        let app = MacApp.shared.app
        let tag = "sh.invincible.bot.tests.ship.\(UUID().uuidString)"
        defer { try? app.forget(tag: tag) }
        app.start(tag: tag)
        try #require(MacApp.shared.session == nil, "paired before the test paired it")
        let key = try DeviceKey.create(tag: tag)
        let nowhere = try #require(URL(string: "http://127.0.0.1:9"))
        app.paired(key: key, node: PairedNode(origin: nowhere, device: key.device, name: "Invincible app on Mac", fleet: "f_ship_test", nodeName: nil, fleetName: nil))
        let session = try #require(MacApp.shared.session)
        let mac = MacApp.shared
        let before = mac.place
        defer { mac.place = before }
        await mac.follow(.ship("task-abcdefghijkl"))
        #expect(mac.place == .task("task-abcdefghijkl"))
        #expect(mac.webGo?.route == "#/task/task-abcdefghijkl")
        #expect(session.shipToOpen == "task-abcdefghijkl", "a notification's Ship it was left to the page, with no Touch ID")
    }

    @Test func forgettingThisMacOrPairingAgainForgetsWhatItTookOfANodesWebApp() async throws {
        // The sixth check's L4: the newest web app this Mac took from a node is its floor (WebShell's PageFiles), and it had
        // no way back: a node whose clock once ran ahead, or one set up anew at the same id, was refused from then on.
        // Pairing again, and forgetting this Mac, forget it. Paired with the test's own key and a node it never reaches.
        let app = MacApp.shared.app
        let tag = "sh.invincible.bot.tests.floor.\(UUID().uuidString)"
        app.start(tag: tag)
        try #require(MacApp.shared.session == nil, "paired before the test paired it")
        let key = try DeviceKey.create(tag: tag)
        // (The floor as this device keeps it: its own, so no other test's is touched.)
        let floor = "sh.invincible.bot.web-app-built.\(key.device).n_floor_test"
        defer {
            try? app.forget(tag: tag)
            UserDefaults.standard.removeObject(forKey: floor)
        }
        UserDefaults.standard.set(1_795_000_000_000, forKey: floor)
        let nowhere = try #require(URL(string: "http://127.0.0.1:9"))
        app.paired(key: key, node: PairedNode(origin: nowhere, device: key.device, name: "Invincible app on Mac", fleet: "f_floor_test", nodeName: nil, fleetName: nil))
        #expect(UserDefaults.standard.object(forKey: floor) == nil, "pairing again kept a node's floor")
        UserDefaults.standard.set(1_795_000_000_000, forKey: floor)
        try app.forget(tag: tag)
        #expect(UserDefaults.standard.object(forKey: floor) == nil, "forgetting this Mac kept a node's floor")
    }

    @Test func theMenusComeOnWhenThisMacIsPairedWhileTheAppRuns() async throws {
        // A first run's join pairs this Mac while the app runs (AppModel.paired): File's Build comes on at once, with no
        // menu opened since, and goes off again as it is forgotten. Before 27 November 2026 the menus kept the state they
        // were last filled with (SwiftUI fills them as a menu opens). Paired with the test's own key and a node it never
        // reaches (port 9 of this Mac, where nothing answers), so it reads and touches nothing of the Mac it runs on.
        let app = MacApp.shared.app
        let tag = "sh.invincible.bot.tests.menus.\(UUID().uuidString)"
        defer { try? app.forget(tag: tag) }
        app.start(tag: tag)
        try #require(MacApp.shared.session == nil, "paired before the test paired it")
        let needsAFleet: Set = ["Build with \(Primary.name)…"]
        let before = try offered()
        #expect(needsAFleet.isDisjoint(with: before), "on before this Mac is paired: \(needsAFleet.intersection(before).sorted())")

        let key = try DeviceKey.create(tag: tag)
        let nowhere = try #require(URL(string: "http://127.0.0.1:9"))
        app.paired(key: key, node: PairedNode(origin: nowhere, device: key.device, name: "Invincible app on Mac", fleet: "f_menus_test", nodeName: nil, fleetName: nil))
        try #require(MacApp.shared.session != nil)
        try await until(5) { needsAFleet.isSubset(of: try offered()) }
        let paired = try offered()
        #expect(needsAFleet.isSubset(of: paired), "still off once this Mac is paired: \(needsAFleet.subtracting(paired).sorted())")

        try app.forget(tag: tag)
        try await until(5) { needsAFleet.isDisjoint(with: try offered()) }
        let forgotten = try offered()
        #expect(needsAFleet.isDisjoint(with: forgotten), "still on once this Mac is forgotten: \(needsAFleet.intersection(forgotten).sorted())")
    }

    @Test func theMenusFollowWhatTheyReadEachTimeItChanges() async throws {
        // (MacMenus, which the menus follow: what it reads of an observable model is in its offer as it changes, again and
        // again, as the app's pairing, its session and its updater change; each new offer is told on, and only a new one,
        // as the app's has the main menu filled again.)
        let source = MenusSource()
        let menus = MacMenus(reading: { MacMenus.Offer(paired: source.paired, mayCheckForUpdates: source.updates) }, changed: { source.told.append($0) })
        #expect(menus.offer == MacMenus.Offer())
        source.paired = true
        try await until(2) { menus.offer.paired }
        #expect(menus.offer == MacMenus.Offer(paired: true))
        source.updates = true
        try await until(2) { menus.offer.mayCheckForUpdates }
        #expect(menus.offer == MacMenus.Offer(paired: true, mayCheckForUpdates: true))
        source.paired = false
        try await until(2) { !menus.offer.paired }
        #expect(menus.offer == MacMenus.Offer(mayCheckForUpdates: true))
        source.updates = true
        try await Task.sleep(for: .milliseconds(200))
        #expect(source.told == [MacMenus.Offer(paired: true), MacMenus.Offer(paired: true, mayCheckForUpdates: true), MacMenus.Offer(mayCheckForUpdates: true)])
    }

    /// The titles of the File menu's items that are on as it stands, not filled first as opening it would have it: the
    /// state its keys go by. Found again each time: the menus may be made anew as they change.
    private func offered() throws -> Set<String> {
        let title = "Build with \(Primary.name)…"
        let menu = try #require(NSApp.mainMenu?.items.compactMap(\.submenu).first { $0.items.contains { $0.title == title } }, "no menu with \(title) among \(NSApp.mainMenu?.items.map(\.title) ?? [])")
        menu.update()
        return Set(menu.items.filter(\.isEnabled).map(\.title))
    }

    /// Waits until it holds, or `seconds` have gone by (the test's own #expect then says what didn't).
    private func until(_ seconds: Double, _ holds: () throws -> Bool) async throws {
        let end = Date.now.addingTimeInterval(seconds)
        while try !holds(), Date.now < end { try await Task.sleep(for: .milliseconds(100)) }
    }
}

/// What MacMenus reads in its test: an observable model, as the app's are.
@MainActor @Observable private final class MenusSource {
    var paired = false
    var updates = false
    /// Each offer MacMenus told on.
    var told: [MacMenus.Offer] = []
}
#endif
