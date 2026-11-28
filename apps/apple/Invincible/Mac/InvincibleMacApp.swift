#if os(macOS)
import AppKit
import SwiftUI
import UserNotifications

/*
 * Invincible on the Mac (docs/MAC.md, M1): once this Mac is paired its main window is the web app, the node's own, in a
 * thin native shell (WebShell.swift; the lead's decision of 28 November 2026: a near copy of T3 Code, itself a web UI),
 * and the page's keys are the page's. Around it, what only the app does: joining and the first run, Settings (This Mac,
 * Keys, Connectors, and the key that brings your agent from anywhere: GlobalKey), the agents in the menu bar, which keeps
 * the app running with its windows closed, notifications with Touch ID, and updates. With M2 it is also the node's
 * manager (This Mac, the first run) and its launcher (MacMain, the app's entry point). The SwiftUI window it had before
 * (MacPlaces) stays only for a node whose web app is older than this app.
 */
struct InvincibleMacApp: App {
    @NSApplicationDelegateAdaptor(MacDelegate.self) private var delegate
    private let mac = MacApp.shared

    var body: some Scene {
        Window(Primary.name, id: MacApp.main) {
            MacRoot(mac: mac)
        }
        .defaultSize(width: 1180, height: 780)
        .commands { MacCommands(mac: mac) }
        // An `invincible:` link comes here, to joining.
        .handlesExternalEvents(matching: ["invincible"])

        // Build: a workbench with the primary, T3 Code's (docs/BUILD.md).
        Window("Build", id: MacApp.build) {
            MacBuildRoot(mac: mac)
        }
        .defaultSize(width: 1360, height: 860)
        .handlesExternalEvents(matching: [])

        WindowGroup(for: PlaceWindow.self) { $window in
            MacWindowRoot(mac: mac, window: window)
        }
        .defaultSize(width: 760, height: 760)
        .handlesExternalEvents(matching: [])

        Settings {
            MacSettings(mac: mac)
        }

        MenuBarExtra {
            MenuBarAgents(mac: mac)
        } label: {
            MenuBarMark(mac: mac)
        }
        .menuBarExtraStyle(.window)
    }
}

/// What the Mac app's windows, menus and menu bar share: whether this Mac is paired (and with what), the place its main
/// window shows (kept for the next launch), and what a menu asked of it.
@MainActor @Observable final class MacApp {
    static let shared = MacApp()
    /// The main window's id.
    static let main = "main"
    /// The Build window's id (docs/BUILD.md).
    static let build = "build"

    let app = AppModel()
    /// The first run, on a Mac that isn't a node and an app that isn't paired.
    let firstRun = FirstRun()
    /// This Mac as a node.
    let thisMac = ThisMac()
    /// What its agents' VMs need (`invincible sandbox setup`): the first run's step 3, and This Mac's.
    let vmSetup = VMSetup()
    var place: Place = MacApp.keptPlace() {
        didSet {
            UserDefaults.standard.set(try? JSONEncoder().encode(place), forKey: Self.placeKey)
            // The window is the web app: it goes there too (unless an address of its own follows: show(_:at:)).
            if !placing { go(WebRoute.of(place, rows: session?.rows ?? [])) }
        }
    }
    /// A place is being chosen with an address of its own for the page (show(_:at:)): the page goes there once.
    @ObservationIgnored private var placing = false
    /// The web app in the main window (WebShell.swift), once the window has shown it.
    var web: WebShell?
    /// Where the page is asked to go next: by a place chosen (the menu bar), a link, a notification, the global key.
    private(set) var webGo: WebGo?
    /// The SwiftUI window this app had before the web came (MacPlaces), for a node whose web app is older than this app.
    var classic = false
    /// Opens the main window when it is closed: the menu bar's mark hands this over (SwiftUI's openWindow is a view's).
    @ObservationIgnored var openMainWindow: (() -> Void)?
    /// The agents are being given a task (⇧⌘N).
    var giving = false
    /// Search, or ask (⌘K): the palette over the main window.
    var searching = false
    /// A new chat was asked for (⌘N): the primary's message box takes the keys.
    var composerWanted = false
    /// An invite an `invincible:` link handed over, for the join screen.
    var handed: String?
    /// What the menus offer (MacMenus): kept in step with the app, for the menus to follow.
    @ObservationIgnored private(set) lazy var menus = MacMenus(mac: self)
    private var loop: Task<Void, Never>?

    private static let placeKey = "sh.invincible.bot.mac.place"

    var session: Session? {
        if case .paired(let session) = app.phase { session } else { nil }
    }

    private static func keptPlace() -> Place {
        UserDefaults.standard.data(forKey: placeKey).flatMap { try? JSONDecoder().decode(Place.self, from: $0) } ?? .home
    }

    /// Whether the app starts itself as it launches (reads this Mac's device key, reads and may restart This Mac's node,
    /// keeps the live stream open): not while a test hosts it. A test makes its own key, session and node (MacShots), so a
    /// test run never reads the key, the pairing or the node of the Mac it runs on.
    static func startsItself(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
        environment["XCTestConfigurationFilePath"] == nil
    }

    /// Reads this Mac's key, then keeps the node's live stream open while the app runs, windows or not (the menu bar shows
    /// the agents), and reads this Mac's own node again (the sidebar's foot shows it): every 5 s in front, every 15 behind.
    /// A node the app runs is restarted onto a new release once, at launch.
    func run() {
        guard loop == nil else { return }
        GlobalKey.shared.action = { [weak self] in self?.summon() }
        GlobalKey.shared.register()
        app.start()
        if case .unpaired = app.phase { firstRun.active = FirstRun.wanted(paired: false) }
        Task {
            await thisMac.refresh()
            await thisMac.restartIfNewRelease()
        }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                // The node's live stream, open while the app runs (the menu bar shows the agents): nothing is asked of the
                // node while nothing changes.
                if let session = self?.session, !session.liveOn { session.live(true) }
                // Its notifications, while the node tells this Mac (MacNotices): followed on the stream.
                if let session = self?.session { await MacNotices.shared.start(session) }
                await self?.thisMac.refresh()
                try? await Task.sleep(for: .seconds(NSApplication.shared.isActive ? 5 : 15))
            }
        }
    }

    /// Back in front: the chat on screen as the node holds it now (an answer it was watching may have gone on).
    func cameBack() async {
        guard let session else { return }
        await MacNotices.shared.cameBack(session)
        await session.chat.resume(with: session.client)
        if !session.linkUp { await session.refresh() }
    }

    /// An `invincible:` link (a task, an agent, an approval, a chat), as the iPad follows one: its place in the main window,
    /// and what then opens there. (Until 27 November 2026 the Mac took only an invite from a link, and the rest did nothing.)
    func follow(_ destination: Push.Destination) async {
        switch destination {
        case .inbox: place = .inbox
        case .settings: show(.more, at: "#/settings")
        case .overview: show(.agents, at: "#/overview")
        case .chat(let id):
            show(.primary, at: WebRoute.chat(id))
            if classic, let id, let session { await session.chat.open(id, with: session.client) }
        case .approval(let id):
            // Its card, its yes behind Touch ID: the app's own, over the page (MacWebRoot), as Needs you's in the classic window.
            place = .inbox
            session?.approvalToOpen = id
        case .task(let id): place = .task(id)
        case .agent(let id): place = .agent(id)
        case .ship(let id):
            // The task, and its Ship it asked Touch ID first (the owner's word of 25 November 2026), over the page
            // (MacWebRoot) as in the classic window (TaskView).
            place = .task(id)
            session?.shipToOpen = id
        }
    }

    /// The classic window's place, and the page at `route`: one move for each (a chat's own address, not the chats').
    private func show(_ next: Place, at route: String) {
        placing = true
        place = next
        placing = false
        go(route)
    }

    /// The page goes to `route` (an address in the web app, `#/task/<id>`), its message box taking the keys if asked.
    func go(_ route: String?, focus: Bool = false) {
        guard let route else { return }
        webGo = WebGo(route: route, count: (webGo?.count ?? 0) + 1, focus: focus)
    }

    /// The global key: the main window in front, on your agent's conversation, its message box taking the keys.
    func summon() {
        NSApp.activate()
        if let window = NSApp.windows.first(where: { $0.identifier?.rawValue.hasPrefix(MacApp.main) == true }) {
            window.makeKeyAndOrderFront(nil)
        } else {
            openMainWindow?()
        }
        go("#/chat", focus: true)
    }

}

/// What macOS tells the app: it has started, it is in front again, and a notification is shown or answered. Closing its
/// last window leaves it in the menu bar.
final class MacDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
        // An approval's Approve… and Decline, a task's Ship it…, as the iPhone's (NoticeAnswers).
        NoticeAnswers.register()
        guard MacApp.startsItself() else { return }
        MacApp.shared.run()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { await MacApp.shared.cameBack() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// While the app is in front a notification still shows, but one about what its main window shows now only in the list.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let showing = await MainActor.run { MacNotices.shared.showing }
        return NoticeAnswers.options(notification.request.content.userInfo, showing: showing)
    }

    /// Approve…: the main window, at the approval's card, its yes behind Touch ID or the Mac's password. Decline: answered
    /// there, signed by this Mac's key. Ship it…: the task, its ship behind the same check. Anything else: where it says.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let destination = await NoticeAnswers.answer(response) else { return }
        await MainActor.run { MacNotices.shared.opened = destination }
    }
}

/// The main window: joining until this Mac is in the fleet, the app itself after.
struct MacRoot: View {
    let mac: MacApp

    var body: some View {
        Group {
            if mac.firstRun.active {
                FirstRunView(mac: mac, run: mac.firstRun)
            } else {
                switch mac.app.phase {
                case .loading:
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .unpaired where NodeHome.standard.exists:
                    LocalNodeOpen(mac: mac, run: mac.firstRun)
                case .unpaired:
                    JoinView(app: mac.app, handed: mac.handed)
                        .frame(maxWidth: 600)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                case .paired(let session) where mac.classic:
                    MacPlaces(mac: mac, session: session)
                case .paired(let session):
                    MacWebRoot(mac: mac, session: session)
                case .broken(let why):
                    KeyUnreadable(why: why) { mac.app.start() }
                }
            }
        }
        .frame(minWidth: 820, minHeight: 560)
        .tint(.ink)
        .formStyle(.grouped)
        .onOpenURL { url in
            if let link = Joining.handed(url) {
                mac.handed = link
            } else if let destination = Push.link(url) {
                Task { await mac.follow(destination) }
            }
        }
    }
}

/// A window of its own: a chat, an agent or a room, while this Mac is paired.
struct MacWindowRoot: View {
    let mac: MacApp
    let window: PlaceWindow?

    var body: some View {
        Group {
            if let session = mac.session, let window {
                PlaceWindowView(session: session, window: window)
            } else {
                ContentUnavailableView("Not in a fleet", systemImage: "person.2.slash", description: Text("Join your fleet in Invincible's window first."))
            }
        }
        .frame(minWidth: 480, minHeight: 420)
        .tint(.ink)
        .formStyle(.grouped)
    }
}

/// The menus: Check for Updates, and the Build window. The page's own keys (T3 Code's: ⌘N, ⌘K, ⌘B, ⌘D, ⌘J, ⌘1–⌘9…) are the
/// page's: no item here takes one, so each reaches it (before 28 November 2026 File and View held ⌘N, ⇧⌘N, ⌘K, ⇧⌘B,
/// ⌘0–⌘4 and ⌃⌘S for the SwiftUI window).
struct MacCommands: Commands {
    let mac: MacApp
    /// What they offer, as it changes (MacMenus): a pairing made while the app runs turns them on at once.
    @ObservedObject private var menus: MacMenus
    @Environment(\.openWindow) private var openWindow

    init(mac: MacApp) {
        self.mac = mac
        _menus = ObservedObject(wrappedValue: mac.menus)
    }

    var body: some Commands {
        CommandGroup(after: .appInfo) {
            Button("Check for Updates…") { Updates.shared.check() }
                .disabled(!menus.offer.mayCheckForUpdates)
        }
        CommandGroup(replacing: .newItem) {
            Button("Build with \(Primary.name)…") {
                openWindow(id: MacApp.build)
                NSApplication.shared.activate()
            }
            .disabled(!menus.offer.paired)
        }
    }
}

/// What the menus offer: the Build window once paired, and a check for updates. SwiftUI fills the
/// main menu's items as a menu opens (its delegate's menuNeedsUpdate), not as what they read changes: a Mac paired while
/// the app ran (a first run's join) kept File's and View's items as they were last filled, off, and their keys with them,
/// so the keys they had then did nothing until File or View had been opened (27 November 2026, measured on the mini:
/// a test-hosted app's File menu read off once paired, ⌘K did nothing, and its items came on once its delegate was asked
/// to fill it). This follows what the menus read, by observation, and as it changes has the main menu's menus filled
/// again, as opening them does. The menus read the offer as an ObservableObject's, so what is filled is what it says.
@MainActor final class MacMenus: ObservableObject {
    /// What they offer at a moment.
    struct Offer: Equatable {
        var paired = false
        var mayCheckForUpdates = false
    }

    @Published private(set) var offer = Offer()
    private let reading: @MainActor () -> Offer
    private let changed: @MainActor (Offer) -> Void

    /// `changed` is told each new offer once the menus have it (the app's has the main menu filled again).
    init(reading: @escaping @MainActor () -> Offer, changed: @escaping @MainActor (Offer) -> Void = { _ in }) {
        self.reading = reading
        self.changed = changed
        follow()
    }

    /// The app's: its pairing and session (MacApp), and its updater, the main menu filled again as they change.
    convenience init(mac: MacApp) {
        self.init(reading: { [weak mac] in
            Offer(paired: mac?.session != nil, mayCheckForUpdates: Updates.shared.canCheck)
        }, changed: { _ in
            // (On the next turn: never in the middle of an update of the menus' own.)
            Task { @MainActor in MacMenus.fill(NSApp.mainMenu) }
        })
    }

    /// Has each of the main menu's menus filled again, as AppKit has one filled as it opens: SwiftUI's items, their state
    /// and their keys as they are now.
    static func fill(_ bar: NSMenu?) {
        for menu in bar?.items.compactMap(\.submenu) ?? [] {
            menu.delegate?.menuNeedsUpdate?(menu)
        }
    }

    private func follow() {
        let now = withObservationTracking { reading() } onChange: { [weak self] in
            Task { @MainActor in self?.follow() }
        }
        guard offer != now else { return }
        offer = now
        changed(now)
    }
}
#endif
