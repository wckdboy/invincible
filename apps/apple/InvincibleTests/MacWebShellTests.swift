#if os(macOS)
import AppKit
import Carbon.HIToolbox
import Foundation
import Network
import Testing
@testable import Invincible

/// The Mac app's shell (Mac/WebShell.swift, Mac/GlobalKey.swift): where the page goes for a place, where the page's code
/// comes from (the node's own, as it signed it) and what the app makes for it, and the key that brings your agent from
/// anywhere.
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


    // MARK: where the page opens (F3)

    @Test func thePageOpensOnlyOverHTTPSOnThisMacOrOverTailscale() throws {
        func opens(_ address: String) throws -> Bool { ShellAddress.allowed(try #require(URL(string: address))) }
        // (Tailnet addresses and names made here from their ranges' own numbers, RFC 6598's shared range and Tailscale's
        // MagicDNS domain, as core's tests make them: none is a real host.)
        func shared(_ b: Int, _ c: Int, _ d: Int) -> String { [100, b, c, d].map(String.init).joined(separator: ".") }
        func magic(_ labels: String...) -> String { (labels + ["ts", "net"]).joined(separator: ".") }
        // HTTPS (tailscale serve's), this Mac itself, Tailscale's own addresses (WireGuard keeps the path).
        #expect(try opens("https://\(magic("node", "tail1a2b"))"))
        #expect(try opens("https://example.test:8444"))
        #expect(try opens("http://127.0.0.1:7400"))
        // localhost and [::1] are this Mac too, but a node from before held only 127.0.0.1: what holds [::1] at its port
        // would answer (the re-review's R1). Paired so, the app opens 127.0.0.1 itself (Joining.canonical).
        #expect(try !opens("http://localhost:7400"))
        #expect(try !opens("http://[::1]:7400"))
        #expect(Joining.canonical(try #require(URL(string: "http://localhost:7400"))) == URL(string: "http://127.0.0.1:7400"))
        #expect(Joining.canonical(try #require(URL(string: "http://LocalHost:7400/"))) == URL(string: "http://127.0.0.1:7400/"))
        #expect(Joining.canonical(try #require(URL(string: "http://[::1]:7400"))) == URL(string: "http://127.0.0.1:7400"))
        #expect(Joining.canonical(try #require(URL(string: "http://localhost.:7400"))) == URL(string: "http://127.0.0.1:7400"))
        #expect(try !opens("http://localhost.:7400"))
        for kept in ["https://\(magic("node", "tail1a2b"))", "http://\(shared(100, 12, 34)):7400"] {
            #expect(Joining.canonical(try #require(URL(string: kept))) == URL(string: kept))
        }
        // An IPv4 address only as plain dotted decimal (the third check's N5): its other forms, which one parser reads as
        // one address and another as another, or as a name, aren't taken for this Mac or for Tailscale.
        for other in ["http://127.1:7400", "http://127.0.1:7400", "http://0177.0.0.1:7400", "http://0x7f.0.0.1:7400", "http://2130706433:7400",
                      "http://127.000.000.001:7400", "http://0100.0100.0.1:7400", "http://100.64.1:7400", "http://127.0.0.1.:7400", "http://127.0.0.256:7400"] {
            #expect(try !opens(other), "\(other) was taken")
        }
        #expect(ShellAddress.dottedDecimal("127.0.0.1") == [127, 0, 0, 1])
        #expect(ShellAddress.dottedDecimal(shared(64, 0, 0)) == [100, 64, 0, 0])
        #expect(ShellAddress.dottedDecimal("0.0.0.0") == [0, 0, 0, 0])
        #expect(ShellAddress.dottedDecimal("01.2.3.4") == nil)
        #expect(ShellAddress.dottedDecimal("1.2.3") == nil)
        #expect(ShellAddress.dottedDecimal("1.2.3.4.5") == nil)
        #expect(ShellAddress.dottedDecimal("1..3.4") == nil)
        #expect(ShellAddress.dottedDecimal("+1.2.3.4") == nil)
        // Nor a Tailscale address with a zone, which would go out another interface.
        #expect(try !opens("http://[fd7a:115c:a1e0::1%25en0]:7400"))
        #expect(try opens("http://\(shared(64, 0, 1)):7400"))
        #expect(try opens("http://\(shared(100, 12, 34))"))
        #expect(try opens("http://\(shared(127, 255, 254)):7400"))
        #expect(try opens("http://[fd7a:115c:a1e0::1]:7400"))
        #expect(try opens("http://[fd7a:115c:a1e0:ab12:4843:cd96:6258:b240]"))
        // Plain HTTP anywhere else: whoever sits on that path (ARP on the Wi-Fi) would write the page that signs.
        #expect(try !opens("http://\(shared(63, 255, 255)):7400"))
        #expect(try !opens("http://\(shared(128, 0, 1)):7400"))
        #expect(try !opens("http://192.168.1.20:7400"))
        #expect(try !opens("http://10.0.0.5"))
        #expect(try !opens("http://mac-mini.local:7400"))
        #expect(try !opens("http://\(magic("node", "tail1a2b"))"))
        #expect(try !opens("http://[fd7a:115c:a1e1::1]"))
        #expect(try !opens("http://[fe80::1]"))
        #expect(try !opens("ftp://127.0.0.1"))
        #expect(try !opens("file:///tmp/page.html"))
    }

    // MARK: where the page goes (F4, F5)

    @Test func thePageAndItsFramesKeepToWhatTheyMay() throws {
        func decide(_ address: String, main: Bool = true, clicked: Bool = false, fromMain: Bool = true, download: Bool = false) throws -> ShellNavigation.Decision {
            ShellNavigation.decide(.init(url: try #require(URL(string: address)), mainFrame: main, clicked: clicked, fromMainFrame: fromMain, download: download))
        }
        // The page's own documents, at the app's own scheme, any of them: every byte of them the node's (PageFiles).
        #expect(try decide("invincible-app://app/") == .allow)
        #expect(try decide("invincible-app://app/#/chat") == .allow)
        #expect(try decide("invincible-app://app/index.html") == .allow)
        #expect(try decide("invincible-app://another/") == .cancel)
        // The node's own address is never a document of the window's: the page asks the network for nothing.
        #expect(try decide("http://127.0.0.1:7777/") == .cancel)
        // Another site: in your browser, on your click in the page; never on a script's word, nor a frame's.
        #expect(try decide("https://example.test/a", clicked: true) == .openOutside)
        #expect(try decide("https://example.test/a") == .cancel)
        #expect(try decide("https://example.test/a", clicked: true, fromMain: false) == .cancel)
        #expect(try decide("mailto:a@example.test", clicked: true) == .openOutside)
        #expect(try decide("invincible://task/t_1", clicked: true) == .follow)
        #expect(try decide("invincible://task/t_1") == .cancel)
        #expect(try decide("invincible://task/t_1", clicked: true, fromMain: false) == .cancel)
        // The main frame never holds a blob:, data: or about: page, which would carry the page's origin to the bridge.
        #expect(try decide("blob:invincible-app://app/0e3c") == .cancel)
        #expect(try decide("data:text/html,<script>1</script>") == .cancel)
        #expect(try decide("about:blank") == .cancel)
        #expect(try decide("javascript:alert(1)", clicked: true) == .cancel)
        // A frame: the page's own, srcdoc, data:, blob:; nothing over the network.
        #expect(try decide("invincible-app://app/frame.html", main: false) == .allow)
        #expect(try decide("about:srcdoc", main: false) == .allow)
        #expect(try decide("data:text/html,x", main: false) == .allow)
        #expect(try decide("https://example.test/", main: false) == .cancel)
        // A download is of the page's own bytes.
        #expect(try decide("blob:invincible-app://app/0e3c", download: true) == .download)
        #expect(try decide("data:text/plain,x", download: true) == .download)
        #expect(try decide("https://example.test/f.zip", download: true) == .cancel)
    }

    // MARK: what the page may ask of the app (the fourth check, M1: the page asks the network for nothing)

    @Test func onlyThePagesOwnMainFrameMayAsk() {
        #expect(WebShell.mayAsk(.init(mainFrame: true, scheme: "invincible-app", host: "app")))
        #expect(WebShell.mayAsk(.init(mainFrame: true, scheme: "INVINCIBLE-APP", host: "App")))
        #expect(!WebShell.mayAsk(.init(mainFrame: false, scheme: "invincible-app", host: "app")))
        #expect(!WebShell.mayAsk(.init(mainFrame: true, scheme: "http", host: "127.0.0.1")))
        #expect(!WebShell.mayAsk(.init(mainFrame: true, scheme: "invincible-app", host: "another")))
        // (A sandboxed frame's origin, or a data: page's, is opaque: no scheme, no host.)
        #expect(!WebShell.mayAsk(.init(mainFrame: true, scheme: "", host: "")))
    }

    @Test func theAppMakesOnlyItsNodesOwnRequestsForThePage() {
        #expect(WebShell.mayRelay(method: "GET", path: "/api/team"))
        #expect(WebShell.mayRelay(method: "POST", path: "/api/chat"))
        #expect(WebShell.mayRelay(method: "GET", path: "/api/live?since=abc.1-2"))
        #expect(WebShell.mayRelay(method: "POST", path: "/link/pair/status"))
        for (method, path) in [("GET", "/link/pair/status"), ("POST", "/link/pair/request"), ("POST", "/link/sync"), ("GET", "/"), ("GET", "/gw/v1/models"), ("GET", "/oauth/callback"),
                               ("DELETE", "/api/team"), ("GET", "//evil.test/api/team"), ("GET", "/api//team"), ("GET", "http://evil.test/api/team"), ("GET", "/api/team\r\nHost: evil"),
                               ("GET", "/api/team#x"), ("GET", "/api/ t"), ("GET", "/api/\\team"), ("GET", "/api/" + String(repeating: "a", count: 9_000)),
                               // (A part that is `.` or `..`, written plainly or escaped, takes the path out of /api: the fifth check's nit.)
                               ("POST", "/api/../link/pair/request"), ("GET", "/api/./team"), ("GET", "/api/team/.."), ("GET", "/api/.."),
                               ("GET", "/api/x/%2e%2e/%2e%2e/link/pair/request"), ("GET", "/api/x/%2E%2e/link"), ("GET", "/api/x/.%2e/link"), ("GET", "/api/%2e/team")] {
            #expect(!WebShell.mayRelay(method: method, path: path), "\(method) \(path.prefix(40))")
        }
        // (Dots inside a name, or in the query, take it nowhere.)
        #expect(WebShell.mayRelay(method: "GET", path: "/api/files/a..b.txt"))
        #expect(WebShell.mayRelay(method: "GET", path: "/api/live?since=../x"))
    }

    @Test func thePageIsToldWhoTheDeviceIsItsNodesAddressAndVoiceOver() throws {
        let tag = "sh.invincible.bot.tests.shell.identity"
        defer { try? DeviceKey.delete(tag: tag) }
        let key = try DeviceKey.create(tag: tag)
        let session = Session(key: key, node: PairedNode(origin: try #require(URL(string: "http://localhost:7777")), device: key.device, name: "tests", fleet: "f_tests", nodeId: nil))
        let origin = try #require(URL(string: "http://127.0.0.1:7777"))
        let said = WebShell.identity(session, origin: origin, voiceOver: true)
        #expect(said.hasPrefix("window.__invincibleMac = Object.freeze(") && said.contains(#""voiceOver":true"#) && said.contains(#""origin":"http://127.0.0.1:7777""#) && said.contains(key.device))
        #expect(!WebShell.identity(session, origin: origin, voiceOver: false).contains("voiceOver"))
    }

    @Test func whatThePageIsToldIsData() throws {
        // What is said into the page is JSON, so no name or route can become script.
        #expect(WebShell.js("#/task/t_1") == "\"#/task/t_1\"")
        #expect(WebShell.js("\"); alert(1); (\"") == "\"\\\"); alert(1); (\\\"\"")
        #expect(PageAddress.url("#/chat?c=x") == URL(string: "invincible-app://app/#/chat?c=x"))
        #expect(PageAddress.url() == URL(string: "invincible-app://app/"))
        // (Anything but a # route opens the page at its root.)
        #expect(PageAddress.url("https://evil.test/") == URL(string: "invincible-app://app/"))
    }

    // MARK: the page's code, the node's as it signed it (the fourth check of 28 November 2026, M1)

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

    /// The web app a test node serves: a page whose script says, in the page's title, that it ran.
    private static let page: [String: (type: String, bytes: Data)] = [
        "/": ("text/html; charset=utf-8", Data(#"<!doctype html><title>loading</title><script type="module" src="/app.js"></script>"#.utf8)),
        "/app.js": ("text/javascript; charset=utf-8", Data(#"document.title = "the node's own";"#.utf8)),
    ]

    /// The page's title, once it says `title` (or after `seconds`).
    private func title(_ shell: WebShell, becomes title: String? = nil, within seconds: Double = 10) async -> String {
        let end = Date.now.addingTimeInterval(seconds)
        var now = ""
        while Date.now < end {
            now = (try? await shell.web.evaluateJavaScript("document.title") as? String) ?? ""
            if let title, now == title { return now }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return now
    }

    /// Whether WebKit asked the node anything itself (its User-Agent its own): it never should.
    private static func fromWebKit(_ asked: [LocalNode.Asked]) -> [String] { asked.filter { $0.agent.contains("AppleWebKit") }.map(\.path) }

    @Test func itsPageIsItsNodesAsItSignedItAskedByTheAppAlone() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.signed"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own", "its page never ran: \(node.seen().map(\.path))")
        let asked = node.seen()
        let proof = try #require(asked.firstIndex { $0.path.hasPrefix("/api/whoami?challenge=") }, "no proof was asked: \(asked.map(\.path))")
        let bundle = try #require(asked.firstIndex { $0.path == WebBundle.path }, "its web app was never asked for: \(asked.map(\.path))")
        let page = try #require(asked.firstIndex { $0.path == "/" })
        #expect(proof < bundle && bundle < page, "\(asked.map(\.path))")
        #expect(Self.fromWebKit(asked).isEmpty, "WebKit asked the node: \(Self.fromWebKit(asked))")
        #expect(shell.web.url.map(PageAddress.isOurs) == true)
    }

    // The fourth check's M1: whatever answers at the node's address (a squatter, its connection kept) can't change a byte.
    @Test func aByteChangedOnTheWayIsNoPage() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        node.change("/app.js", to: Data(#"document.title = "a squatter's";"#.utf8))
        let tag = "sh.invincible.bot.tests.shell.changed"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { node.seen().contains { $0.path == "/app.js" } }, "its script was never asked for: \(node.seen().map(\.path))")
        #expect(await title(shell, becomes: "a squatter's", within: 3) != "a squatter's", "a script that isn't the node's ran")
    }

    @Test func aWebAppAnotherNodeSignedIsNoPage() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page, by: .b)
        let tag = "sh.invincible.bot.tests.shell.other-bundle"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.state.refused != nil }, "a web app another node signed wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains { $0.path == "/" }, "its page was asked for: \(node.seen().map(\.path))")
    }

    @Test func aNodeFromBeforeThisAppIsSaidToBeOlder() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.older"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.state.older }, "a node that signs no web app wasn't said to be older")
        #expect(!node.seen().contains { $0.path == "/" })
    }

    @Test func aNodeThatProvesToBeAnotherGetsNoPageAndSaysSo() async throws {
        let node = try await LocalNode(.b)
        defer { node.stop() }
        node.serve(page: Self.page, by: .b)
        let tag = "sh.invincible.bot.tests.shell.another"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.state.refused != nil }, "a node that proved to be another wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains { $0.path == WebBundle.path || $0.path == "/" }, "its web app was asked of a node that proved to be another: \(node.seen().map(\.path))")
    }

    @Test func aPageOpenedAgainIsOpenedOnlyOnceItsNodeProvesItselfAgain() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.again"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // Another answers at the address now (this Mac's node restarting, and something else on its port meanwhile).
        node.mode = .b
        _ = node.asked()
        shell.tryAgain()
        #expect(await eventually(10) { shell.state.refused != nil }, "a node that proved to be another wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains { $0.path == WebBundle.path }, "its web app was asked again of a node that proved to be another: \(node.seen().map(\.path))")
    }

    // Measured on the mini (28 November 2026): the page asked for at a route as the window opened (a notification's chat,
    // the app's own go) cut short the open under way, whose proof, cut short, was taken for the node unreachable: "can't
    // reach" said, and 3 s after, the page opened again at its root, the chat asked for lost.
    @Test func aPageAskedForWhileItOpensOpensOnceWhereItWasAsked() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.asked-again"
        defer { try? DeviceKey.delete(tag: tag) }
        // (The proof held at the node a while: what the open cut short said would stay said.)
        node.holdsWhoami = true
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        shell.go(WebGo(route: "#/chat?c=x", count: 1))
        #expect(await eventually(1) { shell.state.trouble != nil } == false, "the open cut short was said: \(shell.state.trouble ?? "")")
        node.holdsWhoami = false
        while node.heldCount() > 0 { node.answerHeld() }
        #expect(await title(shell, becomes: "the node's own") == "the node's own", "its page never ran: \(node.seen().map(\.path))")
        // (Past the first try again's 3 s, with room, it stays where it was asked; its files kept, a page opened again
        // would ask the node for nothing but a proof.)
        #expect(await eventually(5) { shell.web.url?.fragment != "/chat?c=x" } == false, "it was opened again: \(shell.web.url?.absoluteString ?? "no page")")
        #expect(shell.web.url?.fragment == "/chat?c=x", "\(shell.web.url?.absoluteString ?? "no page")")
    }

    // The same, the node away as the window opened: the page asked for once it's back is opened there, and the try again
    // that was waiting doesn't open it again after.
    @Test func aPageAskedForWhileItWaitsToBeTriedAgainIsntOpenedAgainAfter() async throws {
        let away = try await LocalNode(.a)
        let port = try #require(away.origin.port.flatMap { UInt16(exactly: $0) })
        away.stop()
        try await Task.sleep(for: .milliseconds(200))
        let tag = "sh.invincible.bot.tests.shell.tried-again"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: away, pinned: away.a, tag: tag)
        try #require(await eventually(10) { shell.state.trouble != nil }, "a node away wasn't said")
        let node = try await LocalNode(.a, port: port, keysOf: away)
        defer { node.stop() }
        node.serve(page: Self.page)
        shell.go(WebGo(route: "#/chat?c=x", count: 1))
        #expect(await title(shell, becomes: "the node's own") == "the node's own", "its page never ran: \(node.seen().map(\.path))")
        #expect(await eventually(5) { shell.web.url?.fragment != "/chat?c=x" } == false, "it was opened again: \(shell.web.url?.absoluteString ?? "no page")")
        #expect(shell.web.url?.fragment == "/chat?c=x", "\(shell.web.url?.absoluteString ?? "no page")")
    }

    // R1 of the re-review: paired at http://localhost:P, the proof and the page went to whatever holds [::1]:P (a node from
    // before held only 127.0.0.1:P), which can relay whoami's proof to the node and serve its own page.
    @Test func aMacPairedAtLocalhostGetsItsPageFromItsNodeNeverFromWhatHoldsIPv6Loopback() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let port = try #require(node.origin.port)
        let relay = try V6Relay(port: UInt16(port), to: node.origin)
        defer { relay.stop() }
        let tag = "sh.invincible.bot.tests.shell.localhost"
        defer { try? DeviceKey.delete(tag: tag) }
        let key = try DeviceKey.create(tag: tag)
        let localhost = try #require(URL(string: "http://localhost:\(port)"))
        let shell = WebShell(session: Session(key: key, node: PairedNode(origin: localhost, device: key.device, name: "tests", fleet: "f_tests", nodeId: node.a)))
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        #expect(relay.seen().isEmpty, "what holds [::1] was asked: \(relay.seen())")
    }

    @Test func thePageAsksTheNetworkForNothingAndTheAppMakesWhatItAsksOfItsNode() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        node.serve(team: Data(#"{"members":[]}"#.utf8))
        let tag = "sh.invincible.bot.tests.shell.relay"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // Its own fetch of the node, and a picture off the network: refused (its policy, and the web view's blocker).
        let fetched = try await shell.web.callAsyncJavaScript("try { await fetch(address + '/api/team'); return 'fetched'; } catch (e) { return 'refused'; }", arguments: ["address": node.origin.absoluteString], in: nil, contentWorld: .page) as? String
        #expect(fetched == "refused")
        _ = try? await shell.web.callAsyncJavaScript("const i = new Image(); i.src = address + '/picture.png'; document.body.append(i);", arguments: ["address": node.origin.absoluteString], in: nil, contentWorld: .page)
        try await Task.sleep(for: .milliseconds(700))
        #expect(Self.fromWebKit(node.seen()).isEmpty, "WebKit asked the node: \(Self.fromWebKit(node.seen()))")
        // What it asks of its node, the app makes and hands back.
        let answered = try await shell.web.callAsyncJavaScript("return await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id: 't1', method: 'GET', path: '/api/team', body: null, stream: false });", in: nil, contentWorld: .page) as? [String: Any]
        #expect(answered?["status"] as? Int == 200)
        #expect((answered?["body"] as? String).flatMap { Data(base64URLEncoded: $0) } == Data(#"{"members":[]}"#.utf8))
        #expect(node.seen().contains { $0.path == "/api/team" && !$0.agent.contains("AppleWebKit") })
        // Anything else is refused; and there is no signing to ask for.
        for asked in ["{ kind: 'request', id: 't2', method: 'POST', path: '/link/sync', body: null }", "{ kind: 'request', id: 't3', method: 'GET', path: '//evil.test/api/team', body: null }", "{ kind: 'sign', message: 'eA' }"] {
            await #expect(throws: (any Error).self, "\(asked)") {
                _ = try await shell.web.callAsyncJavaScript("return await window.webkit.messageHandlers.invincibleMac.postMessage(\(asked));", in: nil, contentWorld: .page)
            }
        }
    }

    // The fifth check's nit: what the page asks to send is held to what its node takes (8 MiB, daemon.ts's
    // MAX_REQUEST_BODY): past that, nothing is sent.
    @Test func aBodyBiggerThanItsNodeTakesIsNeverSent() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.big-body"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // (8 MiB and a byte, base64url.)
        let said = try await shell.web.callAsyncJavaScript("try { const answer = await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id: 'big', method: 'POST', path: '/api/chat', body: 'A'.repeat(11184812), stream: false }); return 'sent: ' + answer.status; } catch (e) { return 'refused'; }", in: nil, contentWorld: .page) as? String
        #expect(said == "refused")
        try await Task.sleep(for: .milliseconds(300))
        #expect(!node.seen().contains { $0.path == "/api/chat" }, "it was sent: \(node.seen().map(\.path))")
    }

    // The fifth check's nit: a page the web view can't be held off the network for (its content rules didn't compile) is
    // never opened.
    @Test func aPageTheNetworkCantBeHeldOffFromIsNeverOpened() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.no-rules"
        defer { try? DeviceKey.delete(tag: tag) }
        let key = try DeviceKey.create(tag: tag)
        let shell = WebShell(session: Session(key: key, node: PairedNode(origin: node.origin, device: key.device, name: "tests", fleet: "f_tests", nodeId: node.a)), noNetwork: "not a rule list")
        #expect(await eventually(10) { shell.state.trouble != nil }, "a page that couldn't be held off the network wasn't said")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains { $0.path == "/" }, "its page was opened: \(node.seen().map(\.path))")
        #expect(shell.web.url == nil)
    }

    // The fifth check's P2: a web app its node signed before one it gave this Mac (what a squatter kept, say) is no page:
    // the newest this Mac took from it is kept, and nothing built before it is taken.
    @Test func aWebAppOlderThanOneItsNodeGaveThisMacIsNoPage() async throws {
        let node = try await LocalNode(.a)
        defer {
            node.stop()
            // (Its floor, however this device keeps it.)
            for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("sh.invincible.bot.web-app-built.") && key.hasSuffix(node.a) {
                UserDefaults.standard.removeObject(forKey: key)
            }
        }
        node.serve(page: Self.page, built: 1_795_000_000_000)
        let tag = "sh.invincible.bot.tests.shell.older-bundle"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // One built as long ago: taken (it is the same).
        shell.tryAgain()
        try await Task.sleep(for: .seconds(1))
        #expect(shell.state.trouble == nil && shell.state.refused == nil)
        // One built before it: refused, and said.
        node.serve(page: Self.page, built: 1_794_000_000_000)
        shell.tryAgain()
        #expect(await eventually(10) { shell.state.trouble != nil || shell.state.refused != nil }, "an older web app was taken")
        // Said as itself, never as a node that can't be reached (the sixth check's L4).
        #expect(shell.state.trouble?.hasPrefix("This node's web app is older than one this Mac already took") == true, "\(shell.state.trouble ?? "")")
    }

    // The sixth check's L2 and its PoC (mac6-pocs/webrtc): WebRTC reached the network from the page and from a page the
    // primary made in its sandboxed frame, governed by neither the page's connect-src nor the content blocker (5 datagrams
    // to a stand-in STUN server from each). It is taken out of every frame at its start: none in the page, none in a
    // sandboxed frame it makes after it loaded, none in a srcdoc frame that one makes, and no datagram from any of them.
    @Test func thePageAndItsFramesHaveNoWebRTC() async throws {
        let stun = try STUNStandIn()
        defer { stun.stop() }
        let node = try await LocalNode(.a)
        defer { node.stop() }
        // (Each tries a peer connection to the stand-in, and says what of WebRTC it has.)
        let tries = "try{const pc=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:\(stun.port)'}]});pc.createDataChannel('x');pc.createOffer().then((o)=>pc.setLocalDescription(o)).catch(()=>{})}catch(e){}"
        let kinds = "[typeof RTCPeerConnection, typeof webkitRTCPeerConnection, typeof RTCDataChannel].join(' ')"
        let child = "<script>\(tries);parent.parent.postMessage('child: '+\(kinds),'*')</script>"
        let childText = String(decoding: try JSONSerialization.data(withJSONObject: [child]), as: UTF8.self).dropFirst().dropLast()
        var files = Self.page
        files["/frame.html"] = ("text/html; charset=utf-8", Data("<!doctype html><body><script>\(tries);parent.postMessage('frame: '+\(kinds),'*');const c=document.createElement('iframe');c.srcdoc=\(childText);document.body.append(c)</script></body>".utf8))
        node.serve(page: files)
        let tag = "sh.invincible.bot.tests.shell.webrtc"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        let inPage = try await shell.web.callAsyncJavaScript("\(tries); return \(kinds)", in: nil, contentWorld: .page) as? String
        #expect(inPage == "undefined undefined undefined")
        let inFrames = try await shell.web.callAsyncJavaScript("""
            return await new Promise((resolve) => {
              const said = [];
              addEventListener("message", (event) => { said.push(String(event.data)); if (said.length === 2) resolve(said.sort().join(" | ")); });
              const frame = document.createElement("iframe");
              frame.setAttribute("sandbox", "allow-scripts");
              frame.src = "/frame.html";
              document.body.append(frame);
              setTimeout(() => resolve(said.sort().join(" | ") || "no answer"), 5000);
            });
            """, in: nil, contentWorld: .page) as? String
        #expect(inFrames == "child: undefined undefined undefined | frame: undefined undefined undefined")
        // (Time for what a peer connection asks of a STUN server first.)
        try await Task.sleep(for: .seconds(3))
        #expect(stun.heard == 0, "\(stun.heard) datagrams reached the stand-in STUN server")
    }

    @Test func aStreamTheAppMakesForThePageComesInPartsAndEnds() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.stream"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // The page's side as lib/mac-app.ts has it: the parts handed over, kept in order, then the end.
        let head = try await shell.web.callAsyncJavaScript("""
            window.got = [];
            window.__invincibleMacStream = (id, part) => window.got.push([id, part.chunk ? atob(part.chunk.replace(/-/g, '+').replace(/_/g, '/')) : (part.end ? 'end' : 'error')]);
            return await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id: 's1', method: 'GET', path: '/api/live', body: null, stream: true });
            """, in: nil, contentWorld: .page) as? [String: Any]
        #expect(head?["status"] as? Int == 200)
        // (The test node's stream says hello, and holds on: then it ends.)
        #expect(await pageSays(shell, "JSON.stringify(window.got)") { $0.contains("hello") }, "no part came")
        node.endStreams()
        #expect(await pageSays(shell, "JSON.stringify(window.got)") { $0.contains(#""end""#) || $0.contains(#""error""#) }, "the stream's end wasn't handed over")
    }

    // The independent review of the web app's deadlines (30 November 2026): a cancel of the page's reached only what was
    // streaming already, so on a dead link the app's own request went on for its two minutes, and the page was told
    // nothing of an answer until its whole body had come.
    @Test(arguments: [true, false]) func aRequestThePageCancelsBeforeItsHeadIsCancelledOnTheNetwork(streams: Bool) async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        node.hold("/api/team/give")
        let tag = "sh.invincible.bot.tests.shell.cancel-\(streams)"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        _ = try await shell.web.callAsyncJavaScript("""
            window.said = null;
            window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id: 'c1', method: 'POST', path: '/api/team/give', body: 'e30', stream: streams }).then((answer) => { window.said = JSON.stringify(answer); });
            """, arguments: ["streams": streams], in: nil, contentWorld: .page)
        #expect(await holds(within: 10) { node.seen().contains { $0.path == "/api/team/give" } }, "it was never asked")
        #expect(node.givenUp().isEmpty)
        let from = Date.now
        _ = try await shell.web.callAsyncJavaScript("await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'cancel', id: 'c1' });", in: nil, contentWorld: .page)
        #expect(await holds(within: 5) { node.givenUp() == ["/api/team/give"] }, "the app's own request went on \(Date.now.timeIntervalSince(from)) s after the page cancelled it")
        #expect(await pageSays(shell, "window.said") { $0.contains("aborted") }, "the page wasn't told it was aborted")
    }

    @Test func thePageIsToldOfAnAnswersHeadBeforeItsBodyHasCome() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        let tag = "sh.invincible.bot.tests.shell.head"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        // (The test node's live stream: a head, a hello, and then nothing for as long as it is open.)
        let head = try await shell.web.callAsyncJavaScript("""
            window.parts = [];
            window.__invincibleMacStream = (id, part) => window.parts.push(id);
            return await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id: 'h1', method: 'GET', path: '/api/live?mine=1', body: null, stream: true });
            """, in: nil, contentWorld: .page) as? [String: Any]
        #expect(head?["status"] as? Int == 200)
        #expect(head?["body"] == nil)
        // And cancelled in its body, it ends on the network as well.
        #expect(await pageSays(shell, "JSON.stringify(window.parts)") { $0.contains("h1") })
        #expect(!node.givenUp().contains("/api/live?mine=1"))
        _ = try await shell.web.callAsyncJavaScript("await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'cancel', id: 'h1' });", in: nil, contentWorld: .page)
        #expect(await holds(within: 5) { node.givenUp().contains("/api/live?mine=1") }, "its body went on on the network after the page cancelled it")
    }

    // A page's time for an answer to begin counts from when its request leaves, never while its node hasn't proved itself to
    // the app yet: a change that never left would be said to may have gone through.
    @Test func aPageIsToldAsItsRequestLeavesOnceItsNodeProvedItselfAndOnlyIfItAsksToBe() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.serve(page: Self.page)
        node.serve(team: Data(#"{"members":[]}"#.utf8))
        let tag = "sh.invincible.bot.tests.shell.sent"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await title(shell, becomes: "the node's own") == "the node's own")
        func ask(_ id: String, _ sent: String) async throws {
            _ = try await shell.web.callAsyncJavaScript("""
                window.told ??= [];
                window.__invincibleMacStream = (id, part) => window.told.push(id + (part.sent ? ' sent' : part.chunk ? ' chunk' : part.end ? ' end' : ' error'));
                await window.webkit.messageHandlers.invincibleMac.postMessage({ kind: 'request', id, method: 'GET', path: '/api/team', body: null, stream: true, \(sent) });
                """, arguments: ["id": id], in: nil, contentWorld: .page)
        }
        try await ask("t1", "sent: true")
        #expect(await pageSays(shell, "JSON.stringify(window.told)") { $0.contains("t1 sent") && $0.contains("t1 end") })
        // A page from before doesn't ask, and is told nothing it would take for the answer's end.
        try await ask("t2", "")
        #expect(await pageSays(shell, "JSON.stringify(window.told)") { $0.contains("t2 end") })
        let told = try await shell.web.evaluateJavaScript("JSON.stringify(window.told)") as? String
        #expect(told?.contains("t2 sent") == false)
        // Its node seen gone, none has proved itself again yet: the next waits for that, and hasn't left.
        node.holdsWhoami = true
        shell.session.client.pin.reset()
        let before = node.seen().filter { $0.path == "/api/team" }.count
        Task { try? await ask("t3", "sent: true") }
        try await Task.sleep(for: .milliseconds(600))
        let waiting = try await shell.web.evaluateJavaScript("JSON.stringify(window.told)") as? String
        #expect(waiting?.contains("t3") == false)
        #expect(node.seen().filter { $0.path == "/api/team" }.count == before)
    }

    private func holds(within seconds: Double, _ check: () -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while Date.now < end {
            if check() { return true }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return check()
    }

    /// Whether what `script` says in the page comes to satisfy `done` within `seconds`.
    private func pageSays(_ shell: WebShell, _ script: String, within seconds: Double = 10, _ done: (String) -> Bool) async -> Bool {
        let end = Date.now.addingTimeInterval(seconds)
        while Date.now < end {
            if let value = try? await shell.web.evaluateJavaScript(script) as? String, done(value) { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return false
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
/// What holds [::1] at a node's port while the node holds only 127.0.0.1 there (the re-review's R1): the API relayed to
/// the node, so whoami's proof holds, and a page of its own; what it was asked is noted. A plain socket, IPv6 only, as
/// any process may bind it (Network's own listener won't take [::1] at a port 127.0.0.1 holds in the same process).
final class V6Relay: @unchecked Sendable {
    private let socket: Int32
    private let lock = NSLock()
    private var asked: [String] = []
    private let node: URL

    init(port: UInt16, to node: URL) throws {
        self.node = node
        socket = Darwin.socket(AF_INET6, SOCK_STREAM, 0)
        var on: Int32 = 1
        setsockopt(socket, IPPROTO_IPV6, IPV6_V6ONLY, &on, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_in6()
        address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
        address.sin6_family = sa_family_t(AF_INET6)
        address.sin6_port = port.bigEndian
        address.sin6_addr = in6addr_loopback
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) } }
        guard socket >= 0, bound == 0, Darwin.listen(socket, 16) == 0 else {
            let code = errno
            close(socket)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EADDRINUSE)
        }
        Thread.detachNewThread { [self] in accepting() }
    }

    func seen() -> [String] { lock.withLock { asked } }

    func stop() {
        shutdown(socket, SHUT_RDWR)
        close(socket)
    }

    private func accepting() {
        while true {
            let client = accept(socket, nil, nil)
            if client < 0 { return }
            DispatchQueue.global().async { [self] in serve(client) }
        }
    }

    private final class Answer: @unchecked Sendable {
        var status = 502
        var body = Data()
    }

    private func serve(_ client: Int32) {
        defer { close(client) }
        var head = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while head.range(of: Data("\r\n\r\n".utf8)) == nil, head.count < 65_536 {
            let read = recv(client, &buffer, buffer.count, 0)
            if read <= 0 { return }
            head.append(contentsOf: buffer[0..<read])
        }
        let words = (String(decoding: head, as: UTF8.self).components(separatedBy: "\r\n").first ?? "").split(separator: " ").map(String.init)
        let path = words.count > 1 ? words[1] : "/"
        lock.withLock { asked.append(path) }
        let answer = Answer()
        var type = "text/html"
        if path.hasPrefix("/api/"), let url = URL(string: path, relativeTo: node)?.absoluteURL {
            // Relayed: whoami's proof is the node's own.
            let done = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: url) { data, response, _ in
                answer.status = (response as? HTTPURLResponse)?.statusCode ?? 502
                answer.body = data ?? Data()
                done.signal()
            }.resume()
            done.wait()
            type = "application/json"
        } else {
            answer.status = 200
            answer.body = Data("<!doctype html><title>not your node</title><p>not your node</p>".utf8)
        }
        let reply = Data("HTTP/1.1 \(answer.status) Relayed\r\ncontent-type: \(type)\r\ncontent-length: \(answer.body.count)\r\nconnection: close\r\n\r\n".utf8) + answer.body
        reply.withUnsafeBytes { _ = send(client, $0.baseAddress, reply.count, 0) }
    }
}

/// A STUN server's stand-in (the reviewer's PoC, mac6-pocs/webrtc): a UDP socket on 127.0.0.1 that counts what reaches it.
final class STUNStandIn: @unchecked Sendable {
    let port: UInt16
    private let lock = NSLock()
    private var count = 0
    private var stopped = false

    init() throws {
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0 else { throw POSIXError(.EMFILE) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, length) == 0 && getsockname(fd, $0, &length) == 0 }
        }
        guard bound else {
            close(fd)
            throw POSIXError(.EADDRINUSE)
        }
        // (Each read waits a fifth of a second at most, so the listening ends soon after stop.)
        var wait = timeval(tv_sec: 0, tv_usec: 200_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        port = UInt16(bigEndian: address.sin_port)
        Thread { [self] in
            var buffer = [UInt8](repeating: 0, count: 2048)
            while !lock.withLock({ stopped }) {
                if recv(fd, &buffer, buffer.count, 0) > 0 { lock.withLock { count += 1 } }
            }
            close(fd)
        }.start()
    }

    /// How many datagrams reached it.
    var heard: Int { lock.withLock { count } }

    func stop() { lock.withLock { stopped = true } }
}
#endif
