#if os(macOS)
import AppKit
import Foundation
import ScreenCaptureKit
import SwiftUI
import Testing
@testable import Invincible

/// A dev node to pair with, and a folder for the pictures, were given.
private let shotsAsked = ProcessInfo.processInfo.environment["INVINCIBLE_DEV_NODE"] != nil && ProcessInfo.processInfo.environment["INVINCIBLE_SHOTS"] != nil

/**
 * The Mac app as it looks, in pictures, as the PWA's `measure/first-load.ts --shots` takes its own: the first run's three
 * steps, joining, the main window (the web app in its shell, WebShell.swift) among the agents, an agent, the primary's
 * chat and the Inbox (and at its end, what was noticed), Settings (General with the global key, Keys, Connectors), the app
 * menu with Check for Updates, the agents in the menu bar, and the Build window, in light and dark. Run
 * only when asked, against a fresh throwaway node (`scripts/dev-node.ts`, which lets one app in): it pairs as you would,
 * the two codes compared before it approves, then pictures the app's own windows as the window server draws them (an app
 * may picture its own windows without being let record the screen). This Mac's node is shown as given (`ThisMac.show`):
 * a build here carries none, and this Mac is never made one. It leaves no key behind.
 *
 *   bun apps/apple/scripts/dev-node.ts --dir /tmp/invincible-mac-shots
 *   TEST_RUNNER_INVINCIBLE_DEV_NODE=/tmp/invincible-mac-shots TEST_RUNNER_INVINCIBLE_SHOTS=/tmp/shots \
 *     xcodebuild -scheme InvincibleMac -destination 'platform=macOS' -derivedDataPath build test -only-testing:InvincibleMacTests/MacShots
 */
@MainActor @Suite(.serialized, .enabled(if: shotsAsked, "takes pictures only when asked, against a dev node"))
struct MacShots {
    let node = URL(fileURLWithPath: ProcessInfo.processInfo.environment["INVINCIBLE_DEV_NODE"] ?? "/nonexistent")
    let shots = URL(fileURLWithPath: ProcessInfo.processInfo.environment["INVINCIBLE_SHOTS"] ?? "/nonexistent")

    @Test(.timeLimit(.minutes(20))) func theMacAsItLooks() async throws {
        try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true)
        let tag = "sh.invincible.bot.tests.shots.\(UUID().uuidString)"
        defer {
            try? DeviceKey.delete(tag: tag)
            PairedNode.forget()
            NSApp.appearance = nil
        }
        let main = try window { $0.identifier?.rawValue.hasPrefix(MacApp.main) == true }
        main.setContentSize(NSSize(width: 1280, height: 800))
        MacApp.shared.thisMac.show(config: NodeHome.Config(name: "mini", fleet: nil, port: 7777, keystore: "os", keepAwake: true),
                                   revision: "4f2c9e1a7b30d58e6c41f9a2b7d3e0c5a8f61b24", service: .on, started: Date.now.addingTimeInterval(-3 * 3600 - 12 * 60),
                                   answering: WhoAmI(device: "admin", kind: "admin", scopes: [], node: "n_mini", nodeName: "mini", fleet: nil, fleetName: "homelab"),
                                   stayingOn: StayingOn(lines: [
                                       StayingOn.runsAtLogin(.on),
                                       StayingOn.logsIn(autoLogin: "owner", me: "owner", fileVault: false),
                                       StayingOn.staysAwake(set: true, held: true),
                                       StayingOn.startsAfterPowerCut(false),
                                       StayingOn.reachable(.on(name: "mini.example.test", published: nil)),
                                   ]),
                                   command: .none,
                                   log: "[invincible] node mini up · fleet homelab · http://127.0.0.1:7777 · vault unlocked · 1 loop(s) here of 1\n[invincible] compute: Measured this node for the first time\n[invincible] node mini up · fleet homelab · http://127.0.0.1:7777 · vault unlocked · 1 loop(s) here of 1")
        // In front, as you would see it: Settings opened from the app's menu brings the app in front.
        try await openSettings().close()
        // Its agents' VMs as `invincible sandbox setup status` said them on the Mac mini made fresh, then once set up.
        let fresh: [VMSetup.Line] = [
            .init(step: .container, state: .todo, said: "not installed: Apple's signed installer (1.7.1, 170 MB) is fetched from its releases on GitHub, checked against the one Apple published, and installed"),
            .init(step: .firewall, state: .todo, said: "not installed: it keeps each sandbox here from this Mac, your network and the other sandboxes"),
            .init(step: .service, state: .todo, said: "not running: it is started, and container fetches its recommended Linux kernel, once"),
            .init(step: .node, state: .todo, said: "it doesn't host VMs yet: it is restarted, and finds container as it starts"),
            .init(step: .image, state: .todo, said: "not built yet: the node builds it (a few minutes, the first time)"),
            .init(step: .vm, state: .todo, said: "not tried yet: one is made through the firewall, a command run in it, and it is removed"),
        ]
        let setUp: [VMSetup.Line] = [
            .init(step: .container, state: .done, said: "1.7.1 is installed"),
            .init(step: .firewall, state: .done, said: "on: a gateway sandbox reaches the gateway alone, an online one its resolver and the internet, and no sandbox another"),
            .init(step: .service, state: .done, said: "running, with its kernel"),
            .init(step: .node, state: .done, said: "it hosts agents' VMs"),
            .init(step: .image, state: .done, said: "built"),
            .init(step: .vm, state: .done, said: "one was made through the firewall, ran a command, and was removed, in 4 s"),
        ]
        MacApp.shared.vmSetup.show(fresh)
        // The first run's three steps, as a Mac with no node sees them, in a window of the test's own: this build carries
        // no node and isn't in Applications, which the first run would say.
        let run = FirstRun()
        run.name = "mini"
        let first = firstRunWindow(run, size: main.frame.size)
        NSApp.activate()
        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            for (step, name) in [(FirstRun.Step.node, "1-node"), (.stayOn, "2-keep-on"), (.vms, "3-vms")] {
                run.step = step
                try await Task.sleep(for: .seconds(1.5))
                try await snap(first, "first-run-\(name)-\(look)")
            }
            MacApp.shared.vmSetup.show(setUp)
            try await Task.sleep(for: .seconds(1.5))
            try await snap(first, "first-run-3-vms-set-up-\(look)")
            MacApp.shared.vmSetup.show(fresh)
            run.step = .node
            run.way = .join
            run.invite = "gi1.not-a-real-invite-only-a-picture-of-one"
            try await Task.sleep(for: .seconds(1.5))
            try await snap(first, "first-run-1-join-\(look)")
            run.way = .start
        }
        // The first run in the smallest window the app allows (the audit's: does it fit?).
        NSApp.appearance = NSAppearance(named: .aqua)
        first.setContentSize(NSSize(width: 820, height: 560))
        for (step, name) in [(FirstRun.Step.node, "1-node"), (.stayOn, "2-keep-on"), (.vms, "3-vms")] {
            run.step = step
            try await Task.sleep(for: .seconds(1.5))
            try await snap(first, "first-run-\(name)-min-light")
        }
        run.step = .node
        first.close()
        NSApp.appearance = nil
        MacApp.shared.vmSetup.show(setUp)
        // Just the app: joining, with an `invincible:` link's invite filled in. (Hosted by a test the app doesn't start itself:
        // it is told to, with the test's own key, which isn't made yet, so it is unpaired and reads nothing of this Mac's.)
        MacApp.shared.app.start(tag: tag)
        MacApp.shared.firstRun.active = false
        main.makeKeyAndOrderFront(nil)
        MacApp.shared.handed = try String(contentsOf: node.appending(path: "invite.txt"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            try await Task.sleep(for: .seconds(1.5))
            try await snap(main, "join-\(look)")
        }
        NSApp.appearance = nil

        let session = try await pair(tag: tag)
        // (The node's live stream open, as the app's own start keeps it, which a test-hosted app doesn't do by itself.)
        session.live(true)
        try await until(30) { session.team != nil && session.inboxLoaded }
        // Paired in the app's life (as a first run's join does), the menus that need a fleet are there at once.
        try await Task.sleep(for: .seconds(2))
        let build = "Build with \(Primary.name)…"
        let fileMenu = try #require(NSApp.mainMenu?.items.first { $0.submenu?.items.contains { $0.title == build } == true }?.submenu)
        fileMenu.update()
        #expect(fileMenu.items.first { $0.title == build }?.isEnabled == true, "\(build) is greyed out once this Mac is paired")
        // The window is the web app, which signs with this Mac's key (its first request, WebShell.swift's bridge).
        try await until(30) { MacApp.shared.web?.state.older == false && MacApp.shared.web?.web.isLoading == false }

        // The primary asked to show what it found: the stand-in's answer holds everything an answer can.
        session.chat.draft = "Show me where the release stands"
        session.chat.send(with: session.client)
        try await until(60) { !session.chat.answering && session.chat.thread.turns.count >= 2 }
        // In front, as you would see it (a window behind another is drawn dimmed). macOS doesn't let an app put itself in
        // front, but Settings opened from its menu comes in front, and the app with it.
        try await openSettings().close()
        main.makeKeyAndOrderFront(nil)

        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            for (place, name) in [(Place.agents, "agents"), (.agent("ada"), "agent"), (.primary, "chat"), (.inbox, "inbox")] {
                MacApp.shared.place = place
                try await Task.sleep(for: .seconds(3))
                try await snap(main, "main-\(name)-\(look)")
                if place == .inbox {
                    // What was noticed for you, below the fold: the Inbox at its end, as a wheel would bring it.
                    await MacApp.shared.web?.run(Self.scrollToEnd)
                    try await Task.sleep(for: .seconds(1.5))
                    try await snap(main, "main-inbox-end-\(look)")
                }
            }
            let settings = try await openSettings()
            try await snap(settings, "settings-\(look)")
            // Its other tabs, each as a click on it in the window's toolbar chooses it.
            for (label, name) in [("This Mac", "this-mac"), ("Keys", "keys"), ("Connectors", "connectors"), ("General", "")] {
                guard let item = settings.toolbar?.items.first(where: { $0.label == label }), let action = item.action else {
                    Issue.record("Settings has no \(label) tab among \(settings.toolbar?.items.map(\.label) ?? [])")
                    continue
                }
                NSApp.sendAction(action, to: item.target, from: item)
                try await Task.sleep(for: .seconds(2))
                if !name.isEmpty { try await snap(settings, "settings-\(name)-\(look)") }
            }
            settings.close()
            main.makeKeyAndOrderFront(nil)
            // The app menu, open, with Check for Updates (off in a build that carries no update key).
            try await snapAppMenu("app-menu-\(look)")
            // The menu bar's mark, and the panel it opens.
            let bar = try window { $0.isVisible && $0.contentView.flatMap(statusButton) != nil }
            let button = try #require(bar.contentView.flatMap(statusButton))
            try draw(button, "menu-bar-mark-\(look)")
            // What the mark opens, as the app draws it, on the menu's own material: in a panel of this test's, since SwiftUI
            // fills its own panel only for a click on the mark, which can't be made from inside the app.
            let panel = menuPanel()
            try await Task.sleep(for: .seconds(2))
            try await snap(panel, "menu-bar-\(look)")
            panel.orderOut(nil)
        }
        // Every place at every size, and the Build window (the audit of 27 November 2026).
        try await sweep(main)
        try await buildWindow()
        main.makeKeyAndOrderFront(nil)
    }

    /// The window when the node at its address isn't this Mac's, and when this Mac is paired at an address nothing
    /// protects (the security review of 28 November 2026, F1 and F3), each in a window of the test's own, light and dark:
    /// a node on this Mac's loopback that proves to be another (LocalNode), and a documentation address over plain HTTP,
    /// which the window opens no page at. No dev node is asked anything, and this Mac's own node is never touched.
    @Test(.timeLimit(.minutes(5))) func theWindowWhenItsNodeIsntThisMacsOrItsAddressIsntPrivate() async throws {
        try FileManager.default.createDirectory(at: shots, withIntermediateDirectories: true)
        let other = try await LocalNode(.b)
        defer { other.stop() }
        let tag = "sh.invincible.bot.tests.shots.shell.\(UUID().uuidString)"
        defer {
            try? DeviceKey.delete(tag: tag)
            NSApp.appearance = nil
        }
        let key = try DeviceKey.create(tag: tag)
        func paired(at origin: URL) -> Session {
            Session(key: key, node: PairedNode(origin: origin, device: key.device, name: "Invincible app on Mac", fleet: "f_shots", nodeName: "mini", fleetName: "homelab", nodeId: other.a))
        }
        NSApp.activate()
        let refused = shellWindow(paired(at: other.origin))
        try await until(15) { MacApp.shared.web?.state.refused != nil }
        try await looks(refused, "shell-not-your-node")
        refused.close()
        let insecure = shellWindow(paired(at: try #require(URL(string: "http://192.0.2.10:7400"))))
        try await until(15) { MacApp.shared.web?.state.insecure == true }
        try await looks(insecure, "shell-insecure-address")
        insecure.close()
    }

    /// A window of the test's own holding the main window's root for `session`, as the main window holds it (its least
    /// size too: without it the window takes the size of what it shows, the refusal's card alone).
    private func shellWindow(_ session: Session) -> NSWindow {
        let view = MacWebRoot(mac: MacApp.shared, session: session)
            .frame(minWidth: 820, minHeight: 560)
            .tint(.ink)
            .formStyle(.grouped)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = Primary.name
        window.contentView = NSHostingView(rootView: view)
        window.setContentSize(NSSize(width: 1280, height: 800))
        window.center()
        window.makeKeyAndOrderFront(nil)
        return window
    }

    /// `window` pictured light, then dark.
    private func looks(_ window: NSWindow, _ name: String) async throws {
        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            try await Task.sleep(for: .seconds(1.5))
            try await snap(window, "\(name)-\(look)")
        }
    }

    /// The page's tallest scroller, at its end (the web app's own: what a wheel would bring).
    static let scrollToEnd = """
        (() => { let best = document.scrollingElement, room = best.scrollHeight - best.clientHeight;
          for (const el of document.querySelectorAll("*")) { const r = el.scrollHeight - el.clientHeight;
            if (r > room && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) { best = el; room = r; } }
          best.scrollTop = best.scrollHeight; })();
        """

    /// The dev node's tasks by what they show (its /__dev/tasks): one at work, one that failed, one proven (--heavy's).
    private struct DevTasks: Decodable {
        let working: String?
        let failed: String?
        let proven: String?
    }

    private func devTasks() async throws -> DevTasks {
        let front = try String(contentsOf: node.appending(path: "front.txt"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let (data, _) = try await URLSession.shared.data(from: try #require(URL(string: front + "/__dev/tasks")))
        return try JSONDecoder().decode(DevTasks.self, from: data)
    }

    /// Every place of the main window at four sizes, from the smallest the app allows to the whole screen, in light and dark:
    /// where does it fall apart? Named sweep-<size>-<place>-<look>.
    private func sweep(_ main: NSWindow) async throws {
        let tasks = try await devTasks()
        var places: [(Place, String)] = [(.home, "home"), (.primary, "chat"), (.agents, "agents"), (.agent("builder"), "agent"), (.inbox, "needs"), (.more, "more"), (.keys, "keys"), (.connectors, "connectors")]
        if let working = tasks.working { places.insert((.task(working), "task-working"), at: 2) }
        if let failed = tasks.failed { places.insert((.task(failed), "task-failed"), at: 3) }
        let screen = try #require(NSScreen.main).visibleFrame
        let sizes: [(String, NSSize?)] = [("min", NSSize(width: 820, height: 560)), ("default", NSSize(width: 1180, height: 780)), ("wide", NSSize(width: 1600, height: 1000)), ("screen", nil)]
        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            for (size, content) in sizes {
                if let content { main.setContentSize(content) } else { main.setFrame(screen, display: true) }
                for (place, name) in places {
                    MacApp.shared.place = place
                    try await Task.sleep(for: .seconds(2))
                    try await snap(main, "sweep-\(size)-\(name)-\(look)")
                }
            }
        }
        NSApp.appearance = nil
        main.setContentSize(NSSize(width: 1280, height: 800))
        MacApp.shared.place = .home
    }

    /// The Build window, opened as its menu item opens it, at its default size and the smallest, light and dark.
    private func buildWindow() async throws {
        let title = "Build with \(Primary.name)…"
        let file = try #require(NSApp.mainMenu?.items.first { $0.submenu?.items.contains { $0.title == title } == true }?.submenu)
        let item = try #require(file.items.firstIndex { $0.title == title })
        file.performActionForItem(at: item)
        try await Task.sleep(for: .seconds(3))
        guard let build = NSApp.windows.first(where: { $0.identifier?.rawValue.hasPrefix(MacApp.build) == true }) else {
            Issue.record("\(title) opened no window: its item is \(file.items[item].isEnabled ? "on" : "off")")
            return
        }
        for (look, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            NSApp.appearance = NSAppearance(named: appearance)
            for (size, content) in [("default", NSSize(width: 1360, height: 860)), ("min", NSSize(width: 820, height: 560))] {
                build.setContentSize(content)
                try await Task.sleep(for: .seconds(2.5))
                try await snap(build, "build-\(size)-\(look)")
            }
        }
        NSApp.appearance = nil
        build.close()
    }

    /// Pairs as you would with the dev node's invite: asks, compares the node's code with this Mac's, then approves.
    private func pair(tag: String) async throws -> Session {
        let link = try String(contentsOf: node.appending(path: "invite.txt"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        let invite = try Invite.decode(link)
        let origin = try #require(Joining.origin(for: link, invite: invite))
        let key = try DeviceKey.create(tag: tag)
        let joining = Joining(invite: invite, device: key.device, transport: NodePairTransport(origin: origin))
        try await joining.ask(name: "Invincible app on Mac")
        let shown = node.appending(path: "pairing.txt")
        try await until(10) { FileManager.default.fileExists(atPath: shown.path) }
        let code = try String(contentsOf: shown, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
        try #require(code == joining.code, "the node shows another code: not approved")
        try code.filter(\.isNumber).write(to: node.appending(path: "approve"), atomically: true, encoding: .utf8)
        try await joining.approval()
        let me = try? await NodeClient(origin: origin, signer: key).provenWhoami(challenge: NodeProof.challenge()).me
        MacApp.shared.app.paired(key: key, node: PairedNode(origin: origin, device: key.device, name: "Invincible app on Mac", fleet: invite.f, nodeName: me?.nodeName, fleetName: me?.fleetName))
        return try #require(MacApp.shared.session)
    }

    /// Settings, opened as a click on Settings… in the app's menu opens it.
    private func openSettings() async throws -> NSWindow {
        let appMenu = try #require(NSApp.mainMenu?.items.first?.submenu)
        let item = try #require(appMenu.items.firstIndex { $0.keyEquivalent == "," })
        appMenu.performActionForItem(at: item)
        try await Task.sleep(for: .seconds(2))
        return try window { $0.identifier?.rawValue.localizedStandardContains("settings") == true }
    }

    /// A window of the test's own holding the first run, as the main window holds it.
    private func firstRunWindow(_ run: FirstRun, size: NSSize) -> NSWindow {
        let view = FirstRunView(mac: MacApp.shared, run: run, unready: nil, carriesNode: true)
            .frame(minWidth: 820, minHeight: 560)
            .tint(.ink)
            .formStyle(.grouped)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = Primary.name
        window.contentView = NSHostingView(rootView: view)
        window.setContentSize(NSSize(width: 1180, height: 760))
        window.center()
        window.makeKeyAndOrderFront(nil)
        return window
    }

    /// The app menu, pictured while it is open. The menu's tracking holds the main thread, the main actor with it, so the
    /// window it opened (the window server lists it among this app's) is pictured off it, and the menu is closed from the
    /// run loop's tracking mode, or by an Escape, as a click elsewhere would close it.
    private func snapAppMenu(_ name: String) async throws {
        let menu = try #require(NSApp.mainMenu?.items.first?.submenu)
        let before = Set(try await SCShareableContent.currentProcess.windows.map(\.windowID))
        let file = shots.appending(path: "\(name).png")
        nonisolated(unsafe) let open = menu
        let taking = Task.detached { () -> String? in
            defer {
                RunLoop.main.perform(inModes: [.eventTracking, .default]) {
                    MainActor.assumeIsolated {
                        open.cancelTracking()
                        let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, characters: "\u{1B}", charactersIgnoringModifiers: "\u{1B}", isARepeat: false, keyCode: 53)
                        if let escape { NSApp.postEvent(escape, atStart: false) }
                    }
                }
            }
            do {
                try await Task.sleep(for: .seconds(1.5))
                let opened = try await SCShareableContent.currentProcess.windows.filter { !before.contains($0.windowID) && $0.frame.height > 100 }
                guard let window = opened.max(by: { $0.frame.height < $1.frame.height }) else { return "no window opened for the menu" }
                try await Self.capture(window.windowID, to: file)
                return nil
            } catch {
                return "\(error)"
            }
        }
        let screen = try #require(NSScreen.main)
        menu.popUp(positioning: nil, at: NSPoint(x: screen.visibleFrame.minX + 24, y: screen.visibleFrame.maxY - 4), in: nil)
        if let failure = await taking.value { Issue.record("the app menu wasn't pictured: \(failure)") }
    }

    private func menuPanel() -> NSPanel {
        let content = NSHostingView(rootView: MenuBarAgents(mac: MacApp.shared))
        let size = content.fittingSize
        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let material = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        (material.material, material.blendingMode, material.state) = (.menu, .behindWindow, .active)
        material.wantsLayer = true
        material.layer?.cornerRadius = Metrics.innerRadius
        material.layer?.masksToBounds = true
        content.frame = material.bounds
        content.autoresizingMask = [.width, .height]
        material.addSubview(content)
        panel.contentView = material
        (panel.isOpaque, panel.backgroundColor, panel.hasShadow) = (false, .clear, true)
        if let screen = NSScreen.main {
            panel.setFrameTopLeftPoint(NSPoint(x: screen.visibleFrame.maxX - size.width - 80, y: screen.visibleFrame.maxY - 8))
        }
        panel.orderFrontRegardless()
        return panel
    }

    private func until(_ seconds: Double, _ done: () -> Bool) async throws {
        let end = Date.now.addingTimeInterval(seconds)
        while !done() {
            try #require(Date.now < end, "waited \(seconds) s")
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func window(_ which: (NSWindow) -> Bool) throws -> NSWindow {
        let found = NSApp.windows.first(where: which)
        let among = NSApp.windows.map { "\($0.className) \($0.identifier?.rawValue ?? "-")" }
        return try #require(found, "no such window among \(among)")
    }

    private func statusButton(in view: NSView) -> NSStatusBarButton? {
        if let button = view as? NSStatusBarButton { return button }
        return view.subviews.lazy.compactMap(statusButton).first
    }

    /// A window as the window server draws it, glass and all: one of this app's own, which it may picture without being let
    /// record the screen.
    private func snap(_ window: NSWindow, _ name: String) async throws {
        let id = try #require(CGWindowID(exactly: window.windowNumber), "\(window.className) isn't one of the window server's")
        try await Self.capture(id, to: shots.appending(path: "\(name).png"))
    }

    /// One of this app's windows, by the window server's id for it, pictured into `file`.
    nonisolated private static func capture(_ id: CGWindowID, to file: URL) async throws {
        let content = try await SCShareableContent.currentProcess
        let shown = try #require(content.windows.first { $0.windowID == id }, "the window server doesn't list this window")
        let filter = SCContentFilter(desktopIndependentWindow: shown)
        let configuration = SCStreamConfiguration()
        configuration.width = Int(filter.contentRect.width * CGFloat(filter.pointPixelScale))
        configuration.height = Int(filter.contentRect.height * CGFloat(filter.pointPixelScale))
        configuration.showsCursor = false
        configuration.ignoreShadowsSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        try #require(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])).write(to: file)
    }

    /// A view as it draws itself: the menu bar's mark, whose window the menu bar's own process holds.
    private func draw(_ view: NSView, _ name: String) throws {
        let rep = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        try #require(rep.representation(using: .png, properties: [:])).write(to: shots.appending(path: "\(name).png"))
    }
}
#endif
