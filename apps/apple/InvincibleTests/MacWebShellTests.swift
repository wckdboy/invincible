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

    @Test func thisMacsKeySignsOnlyARequestToItsNodeMadeJustNow() {
        let now = Date(timeIntervalSince1970: 1_795_800_000)
        let ms = Int(now.timeIntervalSince1970 * 1000)
        func request(_ label: String = "invincible-req/v2", method: String = "GET", path: String = "/api/whoami", at: Int? = nil, node: String? = "n_node") -> Data {
            var parts = [label, method, path, String(at ?? ms), "nonce123", "Zm9vYmFy"]
            if let node { parts.append(node) }
            return Data(parts.joined(separator: "\n").utf8)
        }
        #expect(ShellSigning.allowed(request(), now: now))
        #expect(ShellSigning.allowed(request("invincible-req/v1", node: nil), now: now))
        #expect(ShellSigning.allowed(request(at: ms - 4 * 60 * 1000), now: now))
        // Dated for later, or long ago: never signed ahead, never replayed from a page's store.
        #expect(!ShellSigning.allowed(request(at: ms + 6 * 60 * 1000), now: now))
        #expect(!ShellSigning.allowed(request(at: ms - 6 * 60 * 1000), now: now))
        // Anything that isn't a request: a word in your name, another label, a part more or less, a lowercase method.
        #expect(!ShellSigning.allowed(Data("invincible-word/v1\nsomething".utf8), now: now))
        #expect(!ShellSigning.allowed(request("invincible-req/v3"), now: now))
        #expect(!ShellSigning.allowed(request("invincible-req/v1"), now: now))
        #expect(!ShellSigning.allowed(request(node: nil), now: now))
        #expect(!ShellSigning.allowed(request(method: "get"), now: now))
        #expect(!ShellSigning.allowed(request(path: "api/whoami"), now: now))
        #expect(!ShellSigning.allowed(Data([0xFF, 0xFE, 0x00]), now: now))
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
#endif
