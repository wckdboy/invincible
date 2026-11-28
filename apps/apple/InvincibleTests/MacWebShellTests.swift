#if os(macOS)
import AppKit
import Carbon.HIToolbox
import Foundation
import Network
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

    // The review's cases, each with its verdict: the parity vectors' macBridge, made by core's macBridgeSigns, which the
    // review's PoC plays against a real daemon (packages/node/test/mac-shell-bridge.test.ts). Neither side can drift.
    @Test func thisMacsKeySignsOnlyItsOwnRequestsToTheNodeItPinnedOnceThatNodeProvedItself() throws {
        let fixture = Vectors.shared.macBridge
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
        // localhost and [::1] are this Mac too, but a node from before held only 127.0.0.1: what holds [::1] at its port
        // would answer (the re-review's R1). Paired so, the app opens 127.0.0.1 itself (Joining.canonical).
        #expect(try !opens("http://localhost:7400"))
        #expect(try !opens("http://[::1]:7400"))
        #expect(Joining.canonical(try #require(URL(string: "http://localhost:7400"))) == URL(string: "http://127.0.0.1:7400"))
        #expect(Joining.canonical(try #require(URL(string: "http://LocalHost:7400/"))) == URL(string: "http://127.0.0.1:7400/"))
        #expect(Joining.canonical(try #require(URL(string: "http://[::1]:7400"))) == URL(string: "http://127.0.0.1:7400"))
        #expect(Joining.canonical(try #require(URL(string: "https://ultra.tail1234.ts.net"))) == URL(string: "https://ultra.tail1234.ts.net"))
        #expect(Joining.canonical(try #require(URL(string: "http://100.100.12.34:7400"))) == URL(string: "http://100.100.12.34:7400"))
        // An IPv4 address only as plain dotted decimal (the third check's N5): its other forms, which one parser reads as
        // one address and another as another, or as a name, aren't taken for this Mac or for Tailscale.
        for other in ["http://127.1:7400", "http://127.0.1:7400", "http://0177.0.0.1:7400", "http://0x7f.0.0.1:7400", "http://2130706433:7400",
                      "http://127.000.000.001:7400", "http://0100.0100.0.1:7400", "http://100.64.1:7400", "http://127.0.0.1.:7400", "http://127.0.0.256:7400"] {
            #expect(try !opens(other), "\(other) was taken")
        }
        #expect(ShellAddress.dottedDecimal("127.0.0.1") == [127, 0, 0, 1])
        #expect(ShellAddress.dottedDecimal("100.64.0.0") == [100, 64, 0, 0])
        #expect(ShellAddress.dottedDecimal("0.0.0.0") == [0, 0, 0, 0])
        #expect(ShellAddress.dottedDecimal("01.2.3.4") == nil)
        #expect(ShellAddress.dottedDecimal("1.2.3") == nil)
        #expect(ShellAddress.dottedDecimal("1.2.3.4.5") == nil)
        #expect(ShellAddress.dottedDecimal("1..3.4") == nil)
        #expect(ShellAddress.dottedDecimal("+1.2.3.4") == nil)
        // Nor a Tailscale address with a zone, which would go out another interface.
        #expect(try !opens("http://[fd7a:115c:a1e0::1%25en0]:7400"))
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
        func decide(_ address: String, main: Bool = true, clicked: Bool = false, fromMain: Bool = true, cleared: Bool = false, sameDocument: Bool = false, reload: Bool = false) throws -> ShellNavigation.Decision {
            let url = try #require(URL(string: address))
            return ShellNavigation.decide(.init(url: url, mainFrame: main, clicked: clicked, fromMainFrame: fromMain, ours: WebShell.ours(url, origin: node), sameDocument: sameDocument, cleared: cleared, reload: reload))
        }
        // The main frame holds only the node's own pages, each once its node proved itself (the app lets that one in), the
        // same page's own moves (its address's #), and never a blob:, data: or about: page, which would carry its origin.
        #expect(try decide("http://127.0.0.1:7400/", cleared: true) == .allow)
        #expect(try decide("http://127.0.0.1:7400/") == .prove)
        #expect(try decide("http://127.0.0.1:7400/pair") == .prove)
        #expect(try decide("http://127.0.0.1:7400/#/inbox", sameDocument: true) == .allow)
        // A reload is a new document (the page's "new version", location.reload()): its node proves itself first (R3).
        #expect(try decide("http://127.0.0.1:7400/#/inbox", sameDocument: true, reload: true) == .prove)
        let here = try #require(URL(string: "http://127.0.0.1:7400/#/inbox"))
        #expect(WebShell.sameDocument(try #require(URL(string: "http://127.0.0.1:7400/#/task/t1")), as: here))
        #expect(WebShell.sameDocument(here, as: here))
        // (The same address with no # is a new document, as is another path.)
        #expect(!WebShell.sameDocument(try #require(URL(string: "http://127.0.0.1:7400/")), as: here))
        #expect(!WebShell.sameDocument(try #require(URL(string: "http://127.0.0.1:7400/pair#/inbox")), as: here))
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

    // R1 of the re-review: paired at http://localhost:P, the proof and the page went to whatever holds [::1]:P (the node
    // holds only 127.0.0.1:P), which can relay whoami's proof to the node and serve its own page.
    @Test func aMacPairedAtLocalhostGetsItsPageFromItsNodeNeverFromWhatHoldsIPv6Loopback() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let port = try #require(node.origin.port)
        let relay = try V6Relay(port: UInt16(port), to: node.origin)
        defer { relay.stop() }
        let tag = "sh.invincible.bot.tests.shell.localhost"
        defer { try? DeviceKey.delete(tag: tag) }
        let key = try DeviceKey.create(tag: tag)
        let localhost = try #require(URL(string: "http://localhost:\(port)"))
        let shell = WebShell(session: Session(key: key, node: PairedNode(origin: localhost, device: key.device, name: "tests", fleet: "f_tests", nodeId: node.a)))
        #expect(await eventually(10) { node.seen().contains(where: Self.page) || relay.seen().contains { !$0.hasPrefix("/api/") } })
        try await Task.sleep(for: .milliseconds(500))
        #expect(relay.seen().isEmpty, "what holds [::1] was asked: \(relay.seen())")
        #expect(node.seen().contains(where: Self.page), "its node was never asked for its page: \(node.seen().map(\.path))")
        _ = shell
    }

    /// The frame asking, as the bridge reads it: the shell's main frame holding its node's page, unless said otherwise.
    private func asker(_ shell: WebShell, main: Bool = true, document: String? = nil) throws -> WebShell.Asker {
        let origin = shell.origin
        return WebShell.Asker(mainFrame: main, scheme: try #require(origin.scheme), host: try #require(origin.host), port: origin.port ?? 0, document: try document.map { try #require(URL(string: $0)) } ?? origin)
    }

    /// A request naming `node`, made now (v2), or whoami's proof (v1).
    private func request(naming node: String) -> Data {
        Data(["invincible-req/v2", "GET", "/api/team", String(Int(Date.now.timeIntervalSince1970 * 1000)), "Zn0nceAbcdef", "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU", node].joined(separator: "\n").utf8)
    }
    private var whoamisProof: Data {
        Data(["invincible-req/v1", "GET", "/api/whoami?challenge=Q2hhbGxlbmdlRm9yVGhlTm9kZVRvU2ln", String(Int(Date.now.timeIntervalSince1970 * 1000)), "Zn0nceAbcdef", "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"].joined(separator: "\n").utf8)
    }

    // R4 of the re-review: the bridge's own gate, and the page the app let in handing over to the bridge at its commit.
    @Test func theBridgeSignsOnlyForThePageLetInAfterItsProof() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.gate"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        // Before its page is in: whoami's proof, nothing else.
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
        #expect(shell.signs(whoamisProof, for: try asker(shell)))
        #expect(await eventually(10) { shell.proven }, "its page was never let in")
        #expect(shell.signs(request(naming: node.a), for: try asker(shell)))
        #expect(!shell.signs(request(naming: node.b), for: try asker(shell)), "a request naming another node was signed")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell, main: false)), "a frame's ask was signed")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell, document: "blob:\(shell.origin.absoluteString)0e3c")), "a blob: document's ask was signed")
        // A document the app didn't let in right after a proof commits: from then on, nothing but whoami's proof.
        shell.webView(shell.web, didCommit: nil)
        #expect(!shell.proven)
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
    }

    @Test func whileARefusalStandsTheBridgeSignsNothingButWhoamisProof() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.refused"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.proven }, "its page was never let in")
        node.mode = .b
        shell.tryAgain()
        #expect(await eventually(10) { shell.state.refused != nil }, "a node that proved to be another wasn't said")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
        #expect(shell.signs(whoamisProof, for: try asker(shell)), "whoami's proof, how the node is asked again which it is, wasn't signed")
    }

    // R2 of the re-review: a page let in once was trusted for its whole life, though what it fetches later (a script it
    // loads lazily) could come from whatever holds the node's port while the node is gone.
    @Test func aNodeSeenGoneTakesThePagesTrustAwayUntilItsNodeProvesItselfAgain() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.gone"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.proven }, "its page was never let in")
        shell.nodeGone()
        #expect(!shell.proven, "the page kept its trust with its node gone")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
        // Back: the page is trusted again once its node proves itself again, and only then does the bridge sign for it.
        let asked = node.seen().count
        shell.nodeBack()
        #expect(await eventually(10) { shell.proven }, "its page wasn't trusted again")
        #expect(node.seen().dropFirst(asked).contains { $0.path.hasPrefix("/api/whoami?challenge=") }, "trusted again without its node proving itself")
        #expect(shell.signs(request(naming: node.a), for: try asker(shell)))
    }

    // N1 of the third check (28 November 2026): the node seen gone while the page's load was under way (its proof asked,
    // or what an earlier page left being forgotten) left that load to go on, cleared, and whatever took the node's port
    // meanwhile had its page committed as trusted. Here the node proves itself as it was, is seen gone before its page
    // loads, and B answers from then: no page comes in on the proof from before.
    @Test func aNodeSeenGoneWhileItsProofIsAskedLetsNoPageInOnThatProof() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.holdsWhoami = true
        let tag = "sh.invincible.bot.tests.shell.gone-proving"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { node.heldCount() == 1 }, "its proof was never asked")
        shell.nodeGone()
        // (The load under way is made again, its node asked afresh.)
        #expect(await eventually(10) { node.heldCount() == 2 }, "its node wasn't asked again")
        node.answerHeld()
        node.mode = .b
        node.holdsWhoami = false
        node.answerHeld()
        #expect(await eventually(10) { shell.state.refused != nil }, "what answers there now wasn't said not to be its node")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains(where: Self.page), "a page came in on the proof from before: \(node.seen().map(\.path))")
        #expect(!shell.proven)
    }

    @Test func aNodeSeenGoneWhileWhatAnEarlierPageLeftIsForgottenLetsNoPageInOnThatProof() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.gone-forgetting"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        shell.whileForgetting = { [weak shell] in
            shell?.whileForgetting = nil
            node.mode = .b
            shell?.nodeGone()
        }
        #expect(await eventually(10) { shell.state.refused != nil }, "what answers there now wasn't said not to be its node")
        try await Task.sleep(for: .milliseconds(500))
        #expect(!node.seen().contains(where: Self.page), "a page came in on the proof from before: \(node.seen().map(\.path))")
        #expect(!shell.proven)
    }

    // N1, the third check's best of all: what answered WebKit may not be what answered the proof before it, so the page
    // that came in is trusted only once its node proves itself again, after it came in.
    @Test func aPageIsTrustedOnlyOnceItsNodeProvesItselfAgainAfterItCameIn() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        node.holdsWhoami = true
        let tag = "sh.invincible.bot.tests.shell.after-commit"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { node.heldCount() == 1 }, "its proof was never asked")
        node.answerHeld()
        #expect(await eventually(10) { node.seen().contains(where: Self.page) && node.heldCount() == 1 }, "its node wasn't asked again once its page came in")
        #expect(!shell.proven, "the page was trusted before its node proved itself again")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
        // B answers that one: the page is never trusted.
        node.mode = .b
        node.holdsWhoami = false
        node.answerHeld()
        #expect(await eventually(10) { shell.state.refused != nil }, "what answered after the page came in wasn't said not to be its node")
        #expect(!shell.proven)
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
    }

    @Test func whatThePageAsksWhileItsNodeProvesItselfAgainWaitsForThatProof() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.waits"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        #expect(await eventually(10) { shell.proven }, "its page was never trusted")
        node.holdsWhoami = true
        shell.nodeGone()
        let message = request(naming: node.a)
        let who = try asker(shell)
        // Asked with its node seen gone: its node is asked to prove itself again, and the ask waits for that.
        let asked = Task { await shell.signsOnceSettled(message, for: who) }
        #expect(await eventually(10) { node.heldCount() == 1 }, "its node wasn't asked to prove itself again")
        #expect(!shell.proven)
        node.holdsWhoami = false
        node.answerHeld()
        #expect(await asked.value, "what the page asked meanwhile wasn't signed once its node proved itself")
        #expect(shell.proven)
    }

    // N2 of the third check: the page lost its trust only once the stream was said down, 3 s after it ended, and a hello
    // meanwhile, which proves nothing, kept it. Every end of a stream that said hello takes it at once now, and only the
    // shell's own proof gives it back.
    @Test func everyEndOfItsStreamTakesThePagesTrustAtOnceAndAHelloNeverGivesItBack() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.stream-end"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        shell.session.live(true)
        defer { shell.session.live(false) }
        #expect(await eventually(10) { shell.proven && shell.session.linkUp }, "its page was never trusted with its stream up")
        // What holds the node's address from now on is another, its stream's hello included.
        node.mode = .b
        node.endStreams()
        #expect(await eventually(LiveLink.helloWait / 2000) { !shell.proven }, "the page kept its trust once its stream ended")
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
        let streams = { node.seen().filter { $0.path.hasPrefix("/api/live") }.count }
        #expect(await eventually(10) { streams() >= 2 }, "its stream wasn't opened again")
        #expect(await eventually(10) { shell.state.refused != nil }, "what answers there now wasn't said not to be its node")
        #expect(!shell.proven)
        #expect(!shell.signs(request(naming: node.a), for: try asker(shell)))
    }

    @Test func itsStreamBackThePageIsTrustedAgainOnceItsNodeProvesItselfNotLoadedAgain() async throws {
        let node = try await LocalNode(.a)
        defer { node.stop() }
        let tag = "sh.invincible.bot.tests.shell.stream-back"
        defer { try? DeviceKey.delete(tag: tag) }
        let shell = try shell(at: node, pinned: node.a, tag: tag)
        shell.session.live(true)
        defer { shell.session.live(false) }
        #expect(await eventually(10) { shell.proven && shell.session.linkUp }, "its page was never trusted with its stream up")
        let pages = node.seen().filter(Self.page).count
        let asked = node.seen().count
        node.endStreams()
        #expect(await eventually(LiveLink.helloWait / 2000) { !shell.proven }, "the page kept its trust once its stream ended")
        #expect(await eventually(10) { shell.proven }, "the page wasn't trusted again with its node back")
        #expect(node.seen().dropFirst(asked).contains { $0.path.hasPrefix("/api/whoami?challenge=") }, "trusted again without its node proving itself")
        #expect(node.seen().filter(Self.page).count == pages, "the page was loaded again")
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
#endif
