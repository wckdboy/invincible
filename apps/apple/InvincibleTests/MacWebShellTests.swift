#if os(macOS)
import AppKit
import Carbon.HIToolbox
import Foundation
import Testing
@testable import Invincible

/// The Mac app's shell (Mac/WebShell.swift, Mac/GlobalKey.swift): where the page goes for a place, what this Mac's key
/// signs for the page and for whom, and the key that brings your agent from anywhere.
@MainActor struct MacWebShellTests {
    @Test func aPlaceIsTheWebAppsAddress() {
        let rows = [RosterRow(id: "builder", name: "Builder", room: "r_builder", line: "", needs: false)]
        #expect(WebRoute.of(.home, rows: []) == "#/home")
        #expect(WebRoute.of(.primary, rows: []) == "#/chat")
        #expect(WebRoute.of(.agents, rows: []) == "#/team")
        #expect(WebRoute.of(.inbox, rows: []) == "#/inbox")
        #expect(WebRoute.of(.more, rows: []) == "#/more")
        #expect(WebRoute.of(.keys, rows: []) == "#/vault")
        #expect(WebRoute.of(.task("t_abc"), rows: []) == "#/task/t_abc")
        // An agent's page is its own room's; one with none (or unknown here) is the agents'.
        #expect(WebRoute.of(.agent("builder"), rows: rows) == "#/team?room=r_builder")
        #expect(WebRoute.of(.agent("nobody"), rows: rows) == "#/team")
        #expect(WebRoute.of(.room("r_x"), rows: []) == "#/team?room=r_x")
        // This Mac is the app's own (Settings), not the page's.
        #expect(WebRoute.of(.thisMac, rows: []) == nil)
        #expect(WebRoute.chat("cv_1") == "#/chat?c=cv_1")
        #expect(WebRoute.chat(nil) == "#/chat")
        // An id is one part of the address, never more of it.
        #expect(WebRoute.of(.task("a/b?c#d&e=f"), rows: []) == "#/task/a%2Fb%3Fc%23d%26e%3Df")
    }

    @Test func whatThePageShowsIsNamedAsANotificationWouldBe() throws {
        let node = "http://127.0.0.1:7400/"
        #expect(WebRoute.shown(URL(string: node + "#/task/t_abc")) == .task("t_abc"))
        #expect(WebRoute.shown(URL(string: node + "#/inbox")) == .inbox)
        #expect(WebRoute.shown(URL(string: node + "#/chat?c=cv_1")) == .chat("cv_1"))
        #expect(WebRoute.shown(URL(string: node + "#/chat")) == .chat(nil))
        #expect(WebRoute.shown(URL(string: node + "#/team")) == nil)
        #expect(WebRoute.shown(URL(string: node)) == nil)
        #expect(WebRoute.shown(nil) == nil)
    }

    // MARK: what this Mac's key signs for the page (the security review of 28 November 2026, mac-shell-review.md, F1, F2)

    /// The cases the bridge is held to (Fixtures/mac-bridge-cases.json), its TypeScript mirror as well
    /// (packages/node/test/mac-shell-bridge.test.ts, which then plays the review's PoC against a real daemon).
    struct BridgeCases: Decodable {
        struct Pin: Decodable { let node: String?; let proven: Bool }
        struct Case: Decodable { let name: String; let lines: [String]; let pin: Pin; let signs: Bool }
        let now: Double
        let pinned: String
        let other: String
        let cases: [Case]

        static func load() throws -> BridgeCases {
            let url = try #require(Bundle(for: BridgeCasesToken.self).url(forResource: "mac-bridge-cases", withExtension: "json"), "mac-bridge-cases.json isn't in the test bundle")
            return try JSONDecoder().decode(BridgeCases.self, from: Data(contentsOf: url))
        }
    }

    @Test func thisMacsKeySignsOnlyItsOwnRequestsToTheNodeItPinnedOnceThatNodeProvedItself() throws {
        let fixture = try BridgeCases.load()
        let now = Date(timeIntervalSince1970: fixture.now / 1000)
        #expect(fixture.cases.count >= 30)
        for item in fixture.cases {
            let node = item.pin.node == "pinned" ? fixture.pinned : item.pin.node == "other" ? fixture.other : nil
            let signs = ShellSigning.allowed(Data(item.lines.joined(separator: "\n").utf8), now: now, pin: .init(node: node, proven: item.pin.proven))
            #expect(signs == item.signs, "\(item.name): it \(item.signs ? "signs" : "refuses") it")
        }
        // (Bytes that aren't text are never a request.)
        #expect(!ShellSigning.allowed(Data([0xFF, 0xFE, 0x00]), now: now, pin: .init(node: fixture.pinned, proven: true)))
    }

    // MARK: where the page opens (F3)

    @Test func thePageOpensOnlyOverHTTPSOnThisMacOrOverTailscale() throws {
        func opens(_ address: String) throws -> Bool { ShellAddress.allowed(try #require(URL(string: address))) }
        // HTTPS (tailscale serve's), this Mac itself, Tailscale's own addresses (WireGuard keeps the path).
        #expect(try opens("https://ultra.tail1234.ts.net"))
        #expect(try opens("https://example.test:8444"))
        #expect(try opens("http://127.0.0.1:7400"))
        #expect(try opens("http://localhost:7400"))
        #expect(try opens("http://[::1]:7400"))
        #expect(try opens("http://100.64.0.1:7400"))
        #expect(try opens("http://100.100.12.34"))
        #expect(try opens("http://100.127.255.254:7400"))
        #expect(try opens("http://[fd7a:115c:a1e0::1]:7400"))
        #expect(try opens("http://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]"))
        // Plain HTTP anywhere else: whoever sits on that path (ARP on the Wi-Fi) would write the page that signs.
        #expect(try !opens("http://100.63.255.255:7400"))
        #expect(try !opens("http://100.128.0.1:7400"))
        #expect(try !opens("http://192.168.1.20:7400"))
        #expect(try !opens("http://10.0.0.5"))
        #expect(try !opens("http://mac-mini.local:7400"))
        #expect(try !opens("http://ultra.tail1234.ts.net"))
        #expect(try !opens("http://[fd7a:115c:a1e1::1]"))
        #expect(try !opens("http://[fe80::1]"))
        #expect(try !opens("ftp://127.0.0.1"))
        #expect(try !opens("file:///tmp/page.html"))
    }

    // MARK: where the page goes (F4, F5)

    @Test func thePageAndItsFramesKeepToWhatTheyMay() throws {
        let node = try #require(URL(string: "http://127.0.0.1:7400/"))
        func decide(_ address: String, main: Bool = true, clicked: Bool = false, fromMain: Bool = true, cleared: Bool = false, sameDocument: Bool = false) throws -> ShellNavigation.Decision {
            let url = try #require(URL(string: address))
            return ShellNavigation.decide(.init(url: url, mainFrame: main, clicked: clicked, fromMainFrame: fromMain, ours: WebShell.ours(url, origin: node), sameDocument: sameDocument, cleared: cleared))
        }
        // The main frame holds only the node's own pages, each once its node proved itself (the app lets that one in), the
        // same page's own moves (its address's #), and never a blob:, data: or about: page, which would carry its origin.
        #expect(try decide("http://127.0.0.1:7400/", cleared: true) == .allow)
        #expect(try decide("http://127.0.0.1:7400/") == .prove)
        #expect(try decide("http://127.0.0.1:7400/pair") == .prove)
        #expect(try decide("http://127.0.0.1:7400/#/inbox", sameDocument: true) == .allow)
        #expect(try decide("blob:http://127.0.0.1:7400/0e3c") == .cancel)
        #expect(try decide("data:text/html,hi") == .cancel)
        #expect(try decide("about:blank") == .cancel)
        // A frame draws its own: about:srcdoc, data:, blob:, the node's own pages (an answer's page, the Run frame).
        #expect(try decide("about:srcdoc", main: false) == .allow)
        #expect(try decide("data:text/html,hi", main: false) == .allow)
        #expect(try decide("blob:http://127.0.0.1:7400/0e3c", main: false) == .allow)
        #expect(try decide("http://127.0.0.1:7400/frame.html", main: false) == .allow)
        // Another site: your browser, on your click in the page, never on a script's word, and never a frame's.
        #expect(try decide("https://github.com/x/y/pull/7", clicked: true) == .openOutside)
        #expect(try decide("mailto:you@example.test", clicked: true) == .openOutside)
        #expect(try decide("https://github.com/x/y/pull/7") == .cancel)
        #expect(try decide("https://example.invalid/what-the-page-wrote", main: false, clicked: true, fromMain: false) == .cancel)
        #expect(try decide("https://example.invalid/what-the-page-wrote", main: false) == .cancel)
        #expect(try decide("https://example.invalid/what-the-page-wrote", clicked: true, fromMain: false) == .cancel)
        // An invincible: link, on a click in the page itself.
        #expect(try decide("invincible://task/task-abcdefghijkl", clicked: true) == .follow)
        #expect(try decide("invincible://task/task-abcdefghijkl") == .cancel)
        #expect(try decide("invincible://task/task-abcdefghijkl", main: false, clicked: true, fromMain: false) == .cancel)
        // Nothing else.
        #expect(try decide("file:///etc/hosts") == .cancel)
        #expect(try decide("file:///etc/hosts", main: false) == .cancel)
        #expect(try decide("javascript:alert(1)", clicked: true) == .cancel)
    }

    // MARK: the page, only once its node proved itself (F1)

    private func shell(at node: LocalNode, pinned: String?, tag: String) throws -> WebShell {
        let key = try DeviceKey.create(tag: tag)
        return WebShell(session: Session(key: key, node: PairedNode(origin: node.origin, device: key.device, name: "tests", fleet: "f_tests", nodeId: pinned)))
    }

    private func eventually(_ seconds: Double, _ done: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while !done() {
            if Date.now > end { return false }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return true
    }

    /// Whether the page itself (anything but the API) was asked of the node.
    private static func page(_ asked: LocalNode.Asked) -> Bool { !asked.path.hasPrefix("/api/") }

    @Test func itsPageLoadsOnlyOnceItsNodeHasProvedItselfThere() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.proven"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { node.seen().contains(where: Self.page) }, "the page was never asked: \(node.seen().map(\.path))")
        let asked = node.seen()
        let proof = try #require(asked.firstIndex { $0.path.hasPrefix("/api/whoami?challenge=") }, "no proof was asked: \(asked.map(\.path))")
        let page = try #require(asked.firstIndex(where: Self.page))
        #expect(proof < page, "the page was asked before its node proved itself: \(asked.map(\.path))")
        #expect(shell.state.refused == nil)
    }

    @Test func aNodeThatProvesToBeAnotherGetsNoPageAndSaysSo() async throws {
        let node = try await LocalNode(.b)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.another"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.state.refused != nil }, "a node that proved to be another wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains(where: Self.page), "its page was asked of a node that proved to be another: \(node.seen().map(\.path))")
    }

    @Test func aPageOpenedAgainIsOpenedOnlyOnceItsNodeProvesItselfAgain() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.again"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { node.seen().contains(where: Self.page) })
        // Another answers at the address now (this Mac's node restarting, and something else on its port meanwhile).
        node.mode = .b
        _ = node.asked()
        shell.tryAgain()
        #expect(await eventually(10) { shell.state.refused != nil }, "a node that proved to be another wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains(where: Self.page), "the page was opened again from a node that proved to be another: \(node.seen().map(\.path))")
    }

    @Test func onlyTheNodesOwnPageMayAsk() throws {
        let node = try #require(URL(string: "https://ultra.example.test:8444"))
        #expect(ShellSigning.sameOrigin(scheme: "https", host: "ultra.example.test", port: 8444, as: node))
        #expect(ShellSigning.sameOrigin(scheme: "HTTPS", host: "Ultra.Example.Test", port: 8444, as: node))
        #expect(!ShellSigning.sameOrigin(scheme: "http", host: "ultra.example.test", port: 8444, as: node))
        #expect(!ShellSigning.sameOrigin(scheme: "https", host: "evil.example.test", port: 8444, as: node))
        #expect(!ShellSigning.sameOrigin(scheme: "https", host: "ultra.example.test", port: 443, as: node))
        // A default port is no port.
        let plain = try #require(URL(string: "https://ultra.example.test"))
        #expect(ShellSigning.sameOrigin(scheme: "https", host: "ultra.example.test", port: 0, as: plain))
        #expect(ShellSigning.sameOrigin(scheme: "https", host: "ultra.example.test", port: 443, as: plain))
        #expect(WebShell.ours(try #require(URL(string: "https://ultra.example.test:8444/#/inbox")), origin: node))
        #expect(!WebShell.ours(try #require(URL(string: "https://github.com/wckdboy")), origin: node))
    }

    @Test func whatThePageIsToldIsData() {
        // What is said into the page is JSON, so no name or route can become script.
        #expect(WebShell.js("#/task/t_1") == "\"#/task/t_1\"")
        #expect(WebShell.js("\"); alert(1); (\"") == "\"\\\"); alert(1); (\\\"\"")
    }

    @Test func theGlobalKeyIsWrittenAsAMacMenuWritesIt() {
        #expect(GlobalKey.words(GlobalKey.standard) == "⇧⌘Space")
        #expect(GlobalKey.words(.init(key: UInt32(kVK_Space), modifiers: UInt32(controlKey | optionKey))) == "⌃⌥Space")
        #expect(GlobalKey.words(.init(key: UInt32(kVK_F5), modifiers: UInt32(cmdKey))) == "⌘F5")
    }

    @Test func theGlobalKeyIsKeptOrOffAsYouLeftIt() throws {
        let suite = "sh.invincible.bot.tests.global-key.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        // Never set: ⇧⌘Space.
        #expect(GlobalKey.saved(in: defaults) == GlobalKey.standard)
        let key = GlobalKey(defaults: defaults)
        // (Set without registering: a test never takes a key from the Mac it runs on.)
        key.keep(.init(key: UInt32(kVK_F5), modifiers: UInt32(cmdKey)))
        #expect(GlobalKey.saved(in: defaults) == .init(key: UInt32(kVK_F5), modifiers: UInt32(cmdKey)))
        key.keep(nil)
        #expect(GlobalKey.saved(in: defaults) == nil)
        key.keep(GlobalKey.standard)
        #expect(GlobalKey.saved(in: defaults) == GlobalKey.standard)
    }

    @Test func aKeyChosenNeedsCommandControlOrOption() throws {
        func pressed(_ flags: NSEvent.ModifierFlags) throws -> GlobalKey.Combo? {
            let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
                                                       characters: "i", charactersIgnoringModifiers: "i", isARepeat: false, keyCode: UInt16(kVK_ANSI_I)))
            return GlobalKey.combo(of: event)
        }
        // With ⇧ alone, or nothing, it would take your typing.
        #expect(try pressed([]) == nil)
        #expect(try pressed([.shift]) == nil)
        #expect(try pressed([.command, .shift]) == .init(key: UInt32(kVK_ANSI_I), modifiers: UInt32(cmdKey | shiftKey)))
        #expect(try pressed([.control, .option]) == .init(key: UInt32(kVK_ANSI_I), modifiers: UInt32(controlKey | optionKey)))
    }
}
/// (Whose bundle the fixtures are in.)
private final class BridgeCasesToken {}
#endif
