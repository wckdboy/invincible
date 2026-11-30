#if os(macOS)
import AppKit
import Network
import SwiftUI
import WebKit

/*
 * The Mac app's window is the web app, the node's own, in a WKWebView (the lead's decision of 28 November 2026: the Mac
 * app is a near copy of T3 Code, itself a web UI; measured beside the native window in mac-desktop's PLATFORM.md). What
 * only the Mac can do stays native around it: the first run and joining, This Mac, the menu bar, notifications with Touch
 * ID, Sparkle, Computer Use, and a key that brings your agent from anywhere (GlobalKey). The page holds no key: this Mac's
 * stays in its Secure Enclave.
 *
 * The app trusts content, never connections (the Mac shell's fourth check of 28 November 2026, M1, and the lead's word
 * that day): WebKit keeps a connection pool of its own, so whatever held the node's port once could go on carrying the
 * page's requests after the node came back, whatever a proof at the port said. So:
 * - the page's code comes from the app, never from WebKit's network: the app's own scheme (PageAddress), each file the
 *   node's signed web app lists (WebBundle), fetched by the app's own client once the node proved itself, and served only
 *   if its bytes are the ones the node signed (PageFiles);
 * - the page makes no request of its own: what it asks of its node it asks the app (Bridge's request), which sends it as
 *   it sends its own (NodeClient.relay: signed for the node it pinned, once that node proved itself) and hands the answer
 *   back; WebKit loads nothing over http(s) at all (a content blocker, and a policy with connect-src 'none'), and keeps
 *   nothing (a store of its own, in memory);
 * - the key signs nothing for the page: the bridge has no signing to ask for;
 * - the main frame holds only the page's own documents; another site opens in your browser only on your click
 *   (ShellNavigation).
 */

/// The web app's address for a place the app was asked to show (a notification, an `invincible:` link, the menu bar).
enum WebRoute {
    static func of(_ place: Place, rows: [RosterRow]) -> String? {
        switch place {
        case .home: "#/home"
        case .primary, .chats: "#/chat"
        case .agents: "#/team"
        case .inbox: "#/inbox"
        case .more, .everything: "#/more"
        case .keys: "#/vault"
        case .connectors: "#/connectors"
        case .agent(let id): rows.first { $0.id == id }?.room.map(room) ?? "#/team"
        case .room(let id): room(id)
        case .task(let id): "#/task/\(part(id))"
        // (This Mac is the app's own, in Settings.)
        case .thisMac: nil
        }
    }

    static func chat(_ id: String?) -> String { id.map { "#/chat?c=\(part($0))" } ?? "#/chat" }
    static func room(_ id: String) -> String { "#/team?room=\(part(id))" }

    /// What the page shows, as a notification would name it (Push.presentation: one about that very thing is told only
    /// in the list while it shows), from its address.
    static func shown(_ url: URL?) -> Push.Destination? {
        guard let fragment = url?.fragment, fragment.hasPrefix("/") else { return nil }
        let parts = fragment.split(separator: "?", maxSplits: 1)
        let path = parts.first.map(String.init) ?? ""
        let query = parts.count > 1 ? String(parts[1]) : ""
        if path.hasPrefix("/task/") { return .task(String(path.dropFirst("/task/".count))) }
        if path == "/inbox" { return .inbox }
        if path == "/chat" {
            let id = query.split(separator: "&").first { $0.hasPrefix("c=") }.map { String($0.dropFirst(2)) }
            return .chat(id?.removingPercentEncoding)
        }
        return nil
    }

    private static func part(_ id: String) -> String { id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/?#&="))) ?? id }
}

/// The addresses the app speaks to a node at for its window (the review's F3): HTTPS (tailscale serve's), this Mac itself, or
/// Tailscale's own addresses over plain HTTP (RFC 6598's shared range, which Tailscale gives its machines, and
/// fd7a:115c:a1e0::/48), where WireGuard keeps the path. Plain HTTP anywhere else (an address on your network, a .local
/// name, any name at all) is whoever sits on that path: the window says so, and offers the classic window.
enum ShellAddress {
    static func allowed(_ origin: URL) -> Bool {
        guard let scheme = origin.scheme?.lowercased(), let named = origin.host?.lowercased() else { return false }
        if scheme == "https" { return true }
        guard scheme == "http" else { return false }
        let host = named.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if let bytes = dottedDecimal(host) { return bytes[0] == 127 || (bytes[0] == 100 && bytes[1] & 0xC0 == 64) }
        // (Not [::1] itself, nor localhost: Joining.canonical speaks to those at 127.0.0.1. Nor one with a zone, which would
        // send it out another interface than Tailscale's.)
        if !host.contains("%"), let v6 = IPv6Address(host) { return [UInt8](v6.rawValue).starts(with: [0xFD, 0x7A, 0x11, 0x5C, 0xA1, 0xE0]) }
        return false
    }

    /// An IPv4 address written as plain dotted decimal (four parts, each 0 to 255, no leading zero): its bytes. Nil for
    /// any other way of writing one (127.1, 0x7f.0.0.1, 0177.0.0.1, 2130706433), which one parser reads as one address and
    /// another as another, or as a name to look up (the third check of 28 November 2026, N5).
    static func dottedDecimal(_ host: String) -> [UInt8]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var bytes: [UInt8] = []
        for part in parts {
            guard (1...3).contains(part.utf8.count), part.utf8.allSatisfy({ (48...57).contains($0) }), part.utf8.count == 1 || part.utf8.first != 48,
                  let byte = UInt8(part) else { return nil }
            bytes.append(byte)
        }
        return bytes
    }
}

/// Where the window's page is: the app's own scheme, never the node's address, so WebKit's network never fetches a byte of
/// it (PageFiles serves each).
enum PageAddress {
    static let scheme = "invincible-app"
    static let host = "app"

    /// The page, opened at `route` (an address of the web app's own, its # and what follows) when there is one.
    static func url(_ route: String? = nil) -> URL {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.host = host
        parts.path = "/"
        if let route, route.hasPrefix("#") { parts.fragment = String(route.dropFirst()) }
        return parts.url ?? URL(string: "\(scheme)://\(host)/")!
    }

    /// Whether `url` is one of the page's own (its scheme and host).
    static func isOurs(_ url: URL) -> Bool {
        url.scheme?.lowercased() == scheme && url.host?.lowercased() == host
    }

    /// The policy each of the page's own documents is served under (the node's own, assets.ts, but that the page asks the
    /// network for nothing: it asks the app, Bridge's request).
    static let pagePolicy = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'none'",
        "worker-src 'none'",
        "manifest-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].joined(separator: "; ")

    /// The policy of the page a block runs its code in (frame.html, the node's FRAME_CSP in assets.ts): a sandbox, its own
    /// scripts and nothing from the network, framed by the page alone.
    static let framePolicy = [
        "sandbox allow-scripts",
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "media-src data: blob:",
        "font-src data:",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'self'",
    ].joined(separator: "; ")

    /// Every load of http(s) the web view would make, refused (WebKit's own content blocker): the page asks the app, never
    /// the network, and a link to another site opens in your browser (ShellNavigation).
    static let noNetwork = #"[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}}]"#
}

/// The page's own files (the window's scheme, PageAddress): each one the signed bundle lists (WebBundle), fetched by the
/// app's own client once the node proved itself, and served only if its bytes are the ones the node signed. Anything
/// else, and any byte changed on the way, is no file (the Mac shell's fourth check of 28 November 2026, M1).
@MainActor final class PageFiles: NSObject, WKURLSchemeHandler {
    private let client: NodeClient
    /// The bundle the node signed, checked against its pin: nothing is served without it.
    var bundle: WebBundle?
    /// The files served this far, by their SHA-256: each is fetched once.
    private var kept: [String: Data] = [:]
    private var running: [ObjectIdentifier: Task<Void, Never>] = [:]
    /// (A test's: each path the page asked for, in order.)
    private(set) var asked: [String] = []

    init(client: NodeClient) { self.client = client }

    /// The node's signed web app, fetched and checked against `node` (WebBundle.verified): thrown when it isn't the node's,
    /// or when the node built it before the newest this Mac took from it (one the node signed once, said again by whatever
    /// held its port: the fifth check's P2), which is kept for good, per node.
    func load(node: String) async throws -> WebBundle {
        let answer = try await client.raw(WebBundle.path)
        guard let bundle = WebBundle.verified(answer, node: node) else { throw NodeError.notYours(other: nil) }
        let floor = WebBundle.floorKey(device: client.signer.device, node: node)
        let newest = UserDefaults.standard.integer(forKey: floor)
        guard bundle.built >= newest else { throw WebBundle.Older() }
        if bundle.built > newest { UserDefaults.standard.set(bundle.built, forKey: floor) }
        self.bundle = bundle
        return bundle
    }


    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        running[id] = Task { [weak self] in
            guard let self else { return }
            let answer = await self.answer(task.request)
            // (Stopped meanwhile: WebKit takes nothing more for it.)
            guard self.running.removeValue(forKey: id) != nil else { return }
            switch answer {
            case .success(let (response, data)):
                task.didReceive(response)
                task.didReceive(data)
                task.didFinish()
            case .failure(let error):
                task.didFailWithError(error)
            }
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        running.removeValue(forKey: ObjectIdentifier(task))?.cancel()
    }

    /// A file of the page, as the node signed it, or why there is none.
    private func answer(_ request: URLRequest) async -> Result<(URLResponse, Data), any Error> {
        guard let url = request.url, PageAddress.isOurs(url), (request.httpMethod ?? "GET") == "GET",
              let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath, WebBundle.isPath(path) else {
            return .failure(URLError(.unsupportedURL))
        }
        guard let bundle, let file = bundle.files[path] else { return .failure(URLError(.fileDoesNotExist)) }
        asked.append(path)
        let bytes: Data
        if let held = kept[file.sha256] {
            bytes = held
        } else {
            do {
                bytes = try await client.raw(path)
            } catch {
                return .failure(error)
            }
            // A byte that isn't the node's is no file.
            guard file.holds(bytes) else { return .failure(NodeError(status: 0, message: "A file of its web app isn't the one it signed.")) }
            kept[file.sha256] = bytes
        }
        let headers = [
            "Content-Type": file.type,
            "Content-Security-Policy": path == "/frame.html" ? PageAddress.framePolicy : PageAddress.pagePolicy,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        ]
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else { return .failure(URLError(.badServerResponse)) }
        return .success((response, bytes))
    }
}

/// What a navigation in the page may do (the review's F4 and F5): the main frame holds only the page's own documents (its
/// scheme's: every byte of them the node's, PageFiles), never a blob:, data: or about: one; a frame its own, about:srcdoc,
/// data: or blob:. A download is of the page's own bytes. An `invincible:` link, or another site in your browser, only on
/// your click in the page itself: never on a script's word, and never a frame's.
enum ShellNavigation {
    enum Decision: Equatable, Sendable { case allow, cancel, follow, openOutside, download }

    struct Facts: Sendable {
        let url: URL
        /// It is for the main frame, or a new window.
        let mainFrame: Bool
        /// A click on a link (WKNavigationType.linkActivated).
        let clicked: Bool
        /// The frame that asked is the main frame.
        let fromMainFrame: Bool
        /// It asks to be downloaded.
        var download = false
    }

    static func decide(_ facts: Facts) -> Decision {
        let scheme = facts.url.scheme?.lowercased() ?? ""
        let ours = PageAddress.isOurs(facts.url)
        let yours = facts.clicked && facts.fromMainFrame && facts.mainFrame
        if scheme == "invincible" { return yours ? .follow : .cancel }
        if facts.download { return ours || scheme == "blob" || scheme == "data" ? .download : .cancel }
        if facts.mainFrame {
            if ours { return .allow }
            if ["http", "https", "mailto"].contains(scheme) { return yours ? .openOutside : .cancel }
            return .cancel
        }
        return ours || ["about", "data", "blob"].contains(scheme) ? .allow : .cancel
    }
}

/// Where the page is asked to go: a route, and a count, so the same place asked for twice goes twice.
struct WebGo: Equatable {
    let route: String
    let count: Int
    /// Your agent's message box takes the keys once it is there (the global key).
    var focus = false
}

/// What the window shows of the page beside it: whether it couldn't be reached, is older than this app, isn't this Mac's
/// node, or is at an address the app won't open a page at.
@MainActor @Observable final class WebShellState {
    /// Why the page couldn't be opened (the node can't be reached and nothing of it is kept), in words; nil: it's there.
    var trouble: String?
    /// The node's web app is older than this one: it signs no web app for it to hold the page to (routes.webBundle).
    var older = false
    /// The node at the paired address proved to be another, its proof failed, or what it signed of its web app isn't its:
    /// no page, and nothing asked of it.
    var refused: NodeError?
    /// The paired address is plain HTTP off this Mac and off Tailscale (ShellAddress): no page is opened there.
    var insecure = false
}

/// A request the page asked for, for as long as it isn't whole: what stops it, wherever it stands.
@MainActor private final class RelayedAsk {
    private(set) var stopped = false
    private var cancel: () -> Void = {}

    /// What stops it from here on (at once, if it was stopped before).
    func runs(stoppedBy cancel: @escaping () -> Void) {
        self.cancel = cancel
        if stopped { cancel() }
    }

    func stop() {
        stopped = true
        cancel()
    }
}

/// The web view, and everything the page asks of the app: its requests to its node, forgetting this device, a file, a link.
@MainActor final class WebShell: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let session: Session
    let web: WKWebView
    let state = WebShellState()
    /// The node's address the app speaks to it at (Joining.canonical).
    let origin: URL
    /// The page's own files, from the node's signed web app.
    let files: PageFiles
    private let content = WKUserContentController()
    private var retry: Task<Void, Never>?
    private var opening: Task<Void, Never>?
    private var tries = 0
    private var shownObservation: NSKeyValueObservation?
    /// The requests the page asked for that aren't whole yet, by the page's id for each: from before each is asked until its
    /// body has ended.
    private var relays: [String: RelayedAsk] = [:]
    private var voiceOverObservation: NSKeyValueObservation?

    /// WebRTC taken out of the page and every frame in it at its start, before any script of theirs runs (the sixth check's
    /// L2): neither the page's `connect-src` nor the content blocker governs it. RTCPeerConnection, RTCDataChannel and their
    /// webkit-prefixed forms are gone from the page, from a page the primary made run in its frame, and from a srcdoc frame
    /// that page makes, and no datagram leaves any of them. (Lockdown Mode holds it off too, but takes the JIT with it,
    /// which cost the page more than this asks: docs/SECURITY.md.)
    static let noWebRTC = """
        for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "webkitRTCDataChannel"]) {
          try { delete globalThis[name]; } catch {}
          try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch {}
        }
        """

    /// The rules that hold the page off the network, as WebKit compiles them (PageAddress.noNetwork; a test gives others).
    private let noNetwork: String

    init(session: Session, noNetwork: String = PageAddress.noNetwork) {
        self.noNetwork = noNetwork
        self.session = session
        origin = Joining.canonical(session.node.origin)
        files = PageFiles(client: session.client)
        let config = WKWebViewConfiguration()
        // (Nothing of a page outlives the window: no cache, no store, no worker.)
        config.websiteDataStore = .nonPersistent()
        config.userContentController = content
        config.setURLSchemeHandler(files, forURLScheme: PageAddress.scheme)
        config.preferences.isElementFullscreenEnabled = true
        web = WKWebView(frame: .zero, configuration: config)
        super.init()
        content.addScriptMessageHandler(Bridge(self), contentWorld: .page, name: "invincibleMac")
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.setAccessibilityLabel(Primary.name)
        // What the window shows, as a notification would name it (MacNotices).
        shownObservation = web.observe(\.url) { web, _ in
            MainActor.assumeIsolated { MacNotices.shared.showing = WebRoute.shown(web.url) }
        }
        // VoiceOver going on or off, said to the page (what moves the keys by itself doesn't while it is on: ui/rest.ts).
        voiceOverObservation = NSWorkspace.shared.observe(\.isVoiceOverEnabled) { [weak self] workspace, _ in
            let on = workspace.isVoiceOverEnabled
            Task { @MainActor in
                _ = try? await self?.web.callAsyncJavaScript("window.__invincibleMacVoiceOver?.(on)", arguments: ["on": on], in: nil, contentWorld: .page)
            }
        }
        if ShellAddress.allowed(origin) { load() } else { state.insecure = true }
    }

    /// The page, at `route` when there is one (else where the page's own choice takes it: it keeps the chat you had open).
    func load(_ route: String? = nil) {
        open(route)
    }

    /// The node proves itself first, a fresh whoami (Session.proveForPage), then gives its web app as it signed it, checked
    /// against the node this Mac pinned (PageFiles.load); only then is the page opened, at the app's own address, every
    /// byte of it held to what the node signed. A node that proves to be another, or whose proof or web app fails, gets
    /// no page, and the window says so; a node from before this app, which signs no web app, is said to be older. An open
    /// asked for meanwhile takes its place: the one under way stands down, whatever its proof said (cut short, it is no
    /// failure), and a try again waiting is dropped.
    private func open(_ route: String?) {
        guard !state.insecure else { return }
        opening?.cancel()
        retry?.cancel()
        opening = Task { [weak self] in
            guard let self else { return }
            let judged = await session.proveForPage(at: origin)
            guard !Task.isCancelled else { return }
            switch judged {
            case .refused(let why): return refuse(why)
            case .unanswered(let why): return failed(why)
            case .proven: break
            }
            guard let node = session.client.pin.node else { return refuse(.notYours(other: nil)) }
            do {
                _ = try await files.load(node: node)
            } catch where Task.isCancelled {
                return
            } catch let error as NodeError where [404, 501].contains(error.status) {
                state.older = true
                return
            } catch let error as NodeError where error.notYourNode != nil {
                return refuse(error)
            } catch {
                return failed(error)
            }
            guard !Task.isCancelled else { return }
            do {
                try await blockNetwork()
            } catch {
                // (No page the web view isn't held off the network for: said, and opened only at your Try Again.)
                guard !Task.isCancelled else { return }
                state.trouble = "This Mac couldn't hold the window's page off the network, so it opens none. \(error.localizedDescription)"
                return
            }
            guard !Task.isCancelled else { return }
            state.refused = nil
            state.older = false
            content.removeAllUserScripts()
            // (WebRTC out of the page and every frame in it, before any script of theirs runs: WebShell.noWebRTC.)
            content.addUserScript(WKUserScript(source: Self.noWebRTC, injectionTime: .atDocumentStart, forMainFrameOnly: false))
            content.addUserScript(WKUserScript(source: Self.identity(session, origin: origin), injectionTime: .atDocumentStart, forMainFrameOnly: true))
            web.load(URLRequest(url: PageAddress.url(route), cachePolicy: .reloadIgnoringLocalAndRemoteCacheData))
        }
    }

    private func refuse(_ why: NodeError) {
        retry?.cancel()
        state.trouble = nil
        state.refused = why
    }

    /// Every http(s) load of the web view refused, before its first page (PageAddress.noNetwork, compiled once). Rules that
    /// don't compile throw, and the page isn't opened (the fifth check's nit).
    private func blockNetwork() async throws {
        guard !rulesAdded else { return }
        content.add(try await Self.compiled(noNetwork))
        rulesAdded = true
    }

    /// `list` as WebKit compiles it: the app's own kept once it is.
    private static func compiled(_ list: String) async throws -> WKContentRuleList {
        let own = list == PageAddress.noNetwork
        if own, let rules { return rules }
        guard let store = WKContentRuleListStore.default(),
              let compiled = try await store.compileContentRuleList(forIdentifier: own ? "sh.invincible.bot.mac.no-network" : "sh.invincible.bot.mac.no-network.given", encodedContentRuleList: list) else {
            throw NodeError(status: 0, message: "WebKit compiled no rules.")
        }
        if own { rules = compiled }
        return compiled
    }

    private static var rules: WKContentRuleList?
    private var rulesAdded = false

    /// The page goes to `route`, as following a link inside it would; and its message box takes the keys when asked.
    func go(_ next: WebGo) {
        // (No page yet: it opens there.)
        guard let url = web.url, PageAddress.isOurs(url) else { return load(next.route) }
        let route = Self.js(next.route)
        let focus = next.focus ? "requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector('.composer textarea, textarea')?.focus()));" : ""
        web.evaluateJavaScript("if (location.hash !== \(route)) location.hash = \(route); \(focus)", completionHandler: nil)
    }

    /// Runs `script` in the page (MacShots: a page scrolled to its end).
    func run(_ script: String) async {
        _ = try? await web.evaluateJavaScript(script)
    }

    /// Who the device is, said before the page's first script (window.__invincibleMac): its id, its name, the node it proved
    /// itself to be, that node's address (the page's own is the app's: an invite, a sign-in's return name the node's), and
    /// whether VoiceOver is on (each change after is said too).
    static func identity(_ session: Session, origin: URL, voiceOver: Bool = NSWorkspace.shared.isVoiceOverEnabled) -> String {
        var said: [String: Any] = ["v": 1, "device": session.key.device, "name": session.node.name, "node": session.client.pin.node ?? session.node.nodeId ?? "", "origin": origin.absoluteString]
        // (It says when a request leaves for its node, to a page that asks to be told: request's `sent`.)
        said["sends"] = true
        if voiceOver { said["voiceOver"] = true }
        let json = (try? JSONSerialization.data(withJSONObject: said, options: [.withoutEscapingSlashes])).flatMap { String(data: $0, encoding: .utf8) } ?? "null"
        return "window.__invincibleMac = Object.freeze(\(json));"
    }

    /// A string as a JavaScript literal.
    static func js(_ text: String) -> String {
        (try? JSONSerialization.data(withJSONObject: [text], options: [.withoutEscapingSlashes])).flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) } ?? "\"\""
    }

    // MARK: what the page asks (Bridge)

    /// The frame that asks, as the bridge reads it.
    struct Asker: Sendable {
        let mainFrame: Bool
        let scheme: String
        let host: String
    }

    /// Whether `asker` may ask anything of the app at all: the main frame, holding one of the page's own documents (the
    /// app's scheme; the main frame never holds anything else: ShellNavigation).
    static func mayAsk(_ asker: Asker) -> Bool {
        asker.mainFrame && asker.scheme.lowercased() == PageAddress.scheme && asker.host.lowercased() == PageAddress.host
    }

    /// A request the page may ask the app to make of its node: a GET or a POST, to the node's API (`/api/…`, as the app
    /// signs it for the node it pinned), or the pairing's status (unsigned, as anyone asks it); its path as the node reads
    /// it, a path and a query, and nothing that would take it elsewhere.
    static func mayRelay(method: String, path: String) -> Bool {
        guard method == "GET" || method == "POST", path.utf8.count <= 8_192 else { return false }
        guard path.hasPrefix("/api/") || (path == NodeClient.reachPath && method == "POST") else { return false }
        // (No part `.` or `..`, written plainly or escaped: one would take the path out of /api as the node reads it, the
        // fifth check's nit.)
        let parts = (path.split(separator: "?", maxSplits: 1).first ?? "").split(separator: "/", omittingEmptySubsequences: false)
        guard !parts.contains(where: { [".", ".."].contains($0.lowercased().replacingOccurrences(of: "%2e", with: ".")) }) else { return false }
        return !path.contains("//") && path.unicodeScalars.allSatisfy { $0.value > 0x20 && $0.value < 0x7F && $0 != "#" && $0 != "\\" }
    }

    /// The most the page may ask the app to send in one request: what its node takes (packages/node's daemon.ts,
    /// MAX_REQUEST_BODY). Past it, nothing is sent (the fifth check's nit).
    static let bodyMost = 8 * 1024 * 1024

    /// What the page asks to send (base64url), as bytes, when it is no more than bodyMost.
    static func body(_ text: String) -> Data? {
        guard text.utf8.count <= bodyMost / 3 * 4 + 4, let bytes = Data(base64URLEncoded: text), bytes.count <= bodyMost else { return nil }
        return bytes
    }

    func answer(_ message: WKScriptMessage) async -> (Any?, String?) {
        let frame = message.frameInfo
        guard Self.mayAsk(Asker(mainFrame: frame.isMainFrame, scheme: frame.securityOrigin.protocol, host: frame.securityOrigin.host)) else {
            return (nil, "Only this window's own page may ask this.")
        }
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return (nil, "Unreadable.") }
        switch kind {
        case "request":
            return await request(body)
        case "cancel":
            if let id = body["id"] as? String { relays.removeValue(forKey: id)?.stop() }
            return (nil, nil)
        case "forget":
            await forget()
            return (nil, nil)
        default:
            return (nil, "Nothing of the kind here.")
        }
    }

    /// The page's request, made by the app (NodeClient.relay): its answer's status and the headers it reads, as soon as its
    /// head comes, its body following in parts (window.__invincibleMacStream), the last saying it ended, or why: the page
    /// measures how long an answer took to begin, as it does in a browser (api.ts' LIMITS). Asked whole, as a page from
    /// before asks, the answer is its body too (base64url), once it has all come.
    private func request(_ body: [String: Any]) async -> (Any?, String?) {
        guard let id = body["id"] as? String, (1...64).contains(id.utf8.count), let method = body["method"] as? String, let path = body["path"] as? String,
              Self.mayRelay(method: method, path: path) else { return (nil, "Not a request this window makes.") }
        var sent: Data?
        if let text = body["body"] as? String {
            guard method == "POST", let bytes = Self.body(text) else { return (nil, "Not a request this window makes.") }
            sent = bytes
        }
        let streams = body["stream"] as? Bool ?? false
        // (Kept from here, before anything is asked, so a cancel ends it wherever it stands: waiting for its node's proof, for
        // its head, for its body. The network's request ends with it: NodeClient.relay.)
        let relay = RelayedAsk()
        relays.updateValue(relay, forKey: id)?.stop()
        let client = session.client
        let tells = streams && body["sent"] as? Bool ?? false
        let asking = Task { [weak self] in
            // (Told as it leaves, once its node has proved itself here: the page's time for an answer to begin counts from
            // then, and one that never left is never said to have gone through. NodeClient.relay waits for the same proof.)
            if path != NodeClient.reachPath { try await client.pin.ready() }
            if tells { self?.tellLeft(id) }
            return try await client.relay(method, path, body: sent)
        }
        relay.runs { asking.cancel() }
        let relayed: NodeClient.Relayed
        do {
            relayed = try await asking.value
        } catch {
            over(id, relay)
            return (Self.failed(relay, error), nil)
        }
        // (Cancelled as its head came: its parts, never read, end its request.)
        if relay.stopped { return (["aborted": true], nil) }
        let head: [String: Any] = ["status": relayed.status, "headers": relayed.headers]
        if !streams {
            let reading = Task {
                var whole = Data()
                for try await part in relayed.parts { whole.append(part) }
                return whole
            }
            relay.runs { reading.cancel() }
            let read = await reading.result
            over(id, relay)
            switch read {
            case .success(let whole): return (head.merging(["body": whole.base64URLEncodedString()]) { $1 }, nil)
            // (Cancelled mid-body: the page is told it was aborted, as before its head came, and never given half.)
            case .failure(let error): return (Self.failed(relay, error), nil)
            }
        }
        let handing = Task { [weak self] in
            var ending: [String: Any] = ["end": true]
            do {
                for try await part in relayed.parts {
                    guard let self, !Task.isCancelled else { return }
                    _ = try? await self.web.callAsyncJavaScript("window.__invincibleMacStream?.(id, part)", arguments: ["id": id, "part": ["chunk": part.base64URLEncodedString()]], in: nil, contentWorld: .page)
                }
            } catch {
                ending = ["error": error.localizedDescription]
            }
            guard let self, !Task.isCancelled else { return }
            self.over(id, relay)
            _ = try? await self.web.callAsyncJavaScript("window.__invincibleMacStream?.(id, part)", arguments: ["id": id, "part": ending], in: nil, contentWorld: .page)
        }
        relay.runs { handing.cancel() }
        return (head, nil)
    }

    /// The page is told that its request leaves (and nobody waits for it to have heard).
    private func tellLeft(_ id: String) {
        Task { [weak self] in
            _ = try? await self?.web.callAsyncJavaScript("window.__invincibleMacStream?.(id, part)", arguments: ["id": id, "part": ["sent": true]], in: nil, contentWorld: .page)
        }
    }

    /// What the page is told of a request that gave no answer: that it was aborted, or why.
    private static func failed(_ relay: RelayedAsk, _ error: any Error) -> [String: Any] {
        relay.stopped || error is CancellationError ? ["aborted": true] as [String: Any] : ["network": error.localizedDescription] as [String: Any]
    }

    /// A request of the page's that has ended (unless another was asked under its id since).
    private func over(_ id: String, _ relay: RelayedAsk) {
        if relays[id] === relay { relays[id] = nil }
    }

    /// Forgetting this device, asked from the page or the window's refusal: the app asks you first, as This Mac's own
    /// Forget does.
    func forget() async {
        let alert = NSAlert()
        alert.messageText = "Forget this Mac?"
        alert.informativeText = "This Mac's key is deleted, and it can't be recovered. Pairing again makes a new device; the old one stays in your fleet's list until you revoke it there."
        alert.addButton(withTitle: "Forget This Mac")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        let window = web.window
        let answer = if let window { await alert.beginSheetModal(for: window) } else { alert.runModal() }
        guard answer == .alertFirstButtonReturn else { return }
        do { try MacApp.shared.app.forget() } catch { state.trouble = "This Mac couldn't be forgotten: \(error.localizedDescription)" }
    }

    // MARK: navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let facts = ShellNavigation.Facts(url: url, mainFrame: action.targetFrame?.isMainFrame ?? true, clicked: action.navigationType == .linkActivated,
                                          fromMainFrame: action.sourceFrame.isMainFrame, download: action.shouldPerformDownload)
        switch ShellNavigation.decide(facts) {
        case .allow: return .allow
        case .download: return .download
        case .follow:
            if let destination = Push.link(url) { await MacApp.shared.follow(destination) }
            return .cancel
        case .openOutside:
            NSWorkspace.shared.open(url)
            return .cancel
        case .cancel: return .cancel
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        if let http = response.response as? HTTPURLResponse, (http.value(forHTTPHeaderField: "Content-Disposition") ?? "").lowercased().hasPrefix("attachment") { return .download }
        return response.canShowMIMEType ? .allow : .download
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    /// A download goes to Downloads, under a name of its own.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        let name = (suggestedFilename as NSString).lastPathComponent
        var target = folder.appending(path: name.isEmpty ? "download" : name)
        var n = 2
        while FileManager.default.fileExists(atPath: target.path) {
            let base = (name as NSString).deletingPathExtension
            let ext = (name as NSString).pathExtension
            target = folder.appending(path: ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        return target
    }

    /// A new document in the main frame: what the one before asked to stream ends with it.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        for relay in relays.values { relay.stop() }
        relays = [:]
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        tries = 0
        state.trouble = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    /// The page couldn't be opened (the node away, and nothing of it kept): said in words, and tried again by itself, 3 s
    /// then doubling to 30 s, as the web app does; each time its node proves itself first.
    private func failed(_ error: Error) {
        if (error as NSError).code == NSURLErrorCancelled || error is CancellationError { return }
        let name = session.node.nodeName ?? "your node"
        // (An older web app is said as itself, and tried again as the rest: the node itself may give a newer one soon.)
        state.trouble = error is WebBundle.Older ? error.localizedDescription : "Can't reach \(name) right now. \(error.localizedDescription)"
        retry?.cancel()
        let wait = min(30, 3 * pow(2, Double(tries)))
        tries += 1
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.load()
        }
    }

    func tryAgain() {
        tries = 0
        retry?.cancel()
        load()
    }

    /// The page's process ended: the page is opened again where it was, its node proving itself first.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        load(webView.url.flatMap { PageAddress.isOurs($0) ? $0.fragment.map { "#\($0)" } : nil })
    }

    // MARK: what a page opens

    /// A link to open apart (`target=_blank`, `window.open`): the page's own in this window; another site in your browser,
    /// on your click in the page; nothing else.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        let facts = ShellNavigation.Facts(url: url, mainFrame: true, clicked: action.navigationType == .linkActivated, fromMainFrame: action.sourceFrame.isMainFrame)
        switch ShellNavigation.decide(facts) {
        case .allow: web.load(URLRequest(url: url))
        case .openOutside: NSWorkspace.shared.open(url)
        case .follow: if let destination = Push.link(url) { Task { await MacApp.shared.follow(destination) } }
        case .download, .cancel: break
        }
        return nil
    }

    /// A file input: the Mac's own open panel.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        let answer = if let window = webView.window { await panel.beginSheetModal(for: window) } else { panel.runModal() }
        return answer == .OK ? panel.urls : nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        let alert = NSAlert()
        alert.messageText = message
        _ = alert.runModal()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return alert.runModal() == .alertFirstButtonReturn
    }
}

/// The page's way to the app, held weakly: the content controller keeps what it is given, and the web view keeps it.
@MainActor private final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var shell: WebShell?

    init(_ shell: WebShell) { self.shell = shell }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let shell else { return (nil, "This window has closed.") }
        return await shell.answer(message)
    }
}

/// The web view in SwiftUI.
private struct WebShellView: NSViewRepresentable {
    let shell: WebShell
    func makeNSView(context: Context) -> WKWebView { shell.web }
    func updateNSView(_ view: WKWebView, context: Context) {}
}

/// The main window once this Mac is paired: the web app, with what only the app can do around it: an approval its
/// notification asked for, its yes behind Touch ID, and its Ship it, Touch ID first; a node that can't be reached, or that
/// isn't this Mac's, in words; an address the app won't open a page at; a node older than this app.
struct MacWebRoot: View {
    @Bindable var mac: MacApp
    let session: Session
    @State private var open: ActionView?
    @State private var shipping: TeamTask?
    @State private var shipTitle = ""
    @State private var shipTrouble: String?

    var body: some View {
        ZStack(alignment: .top) {
            if let shell = mac.web {
                WebShellView(shell: shell)
                if shell.state.insecure {
                    insecure
                } else if let refused = shell.state.refused ?? ChatView.refusal(session.trouble) {
                    notYours(refused, shell)
                } else if let said = shell.state.trouble {
                    unreachable(said, shell)
                } else if shell.state.older {
                    older
                }
            }
        }
        .onAppear {
            if mac.web?.session !== session { mac.web = WebShell(session: session) }
            if let next = mac.webGo { mac.web?.go(next) }
        }
        .onChange(of: mac.webGo) { _, next in if let next { mac.web?.go(next) } }
        // The app's own session keeps up while the page does (the menu bar and notifications read it).
        .task { await session.refresh() }
        // Where a tapped notification or one of its buttons asked to go (MacNotices), as an `invincible:` link goes.
        .task(id: MacNotices.shared.opened) {
            guard let opened = MacNotices.shared.opened else { return }
            MacNotices.shared.opened = nil
            await mac.follow(opened)
        }
        .onDisappear { MacNotices.shared.showing = nil }
        .sheet(item: $open) { action in ApprovalSheet(session: session, action: action, guarded: true) }
        // An approval its notification's Approve asked to see: its card, its yes behind Touch ID (DeviceOwner).
        .task(id: session.approvalToOpen) {
            guard let id = session.approvalToOpen else { return }
            if !session.waiting.contains(where: { $0.id == id }) { await session.reread(["actions"], force: true) }
            session.approvalToOpen = nil
            open = session.waiting.first { $0.id == id }
        }
        // Ship it, from its notification: Touch ID first (the owner's word of 25 November 2026, as an approval's yes), then
        // its pull request, by the app itself, as the classic window's task did (TaskView). Shipped from the page, it asks no
        // Touch ID, as in the classic window.
        .task(id: session.shipToOpen) {
            guard let id = session.shipToOpen else { return }
            session.shipToOpen = nil
            if session.team?.tasks.contains(where: { $0.id == id }) != true { await session.reread(["team"], force: true) }
            guard let task = session.team?.tasks.first(where: { $0.id == id }), TaskCard.actions(task).contains(.ship) else {
                shipTrouble = "There's nothing of it to ship now: it was shipped already, or kept nothing."
                return
            }
            if let why = await DeviceOwner.confirm("Ship “\(task.title)” as a pull request") {
                shipTrouble = why
            } else {
                shipTitle = String(task.title.prefix(120))
                shipping = task
            }
        }
        .alert("Ship it as a pull request?", isPresented: .init(get: { shipping != nil }, set: { if !$0 { shipping = nil } }), presenting: shipping) { task in
            TextField("Pull request title", text: $shipTitle)
            Button("Open pull request") { Task { await ship(task) } }
                .disabled(shipTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("Cancel", role: .cancel) {}
        } message: { task in
            Text("\(task.changes.map { "\($0.files) file\($0.files == 1 ? "" : "s")" } ?? "Its changes"), on a new invincible/… branch of its repository, as it was verified. Its checks are followed after.")
        }
        .alert("That didn't go through", isPresented: .init(get: { shipTrouble != nil }, set: { if !$0 { shipTrouble = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(shipTrouble ?? "")
        }
    }

    private func ship(_ task: TeamTask) async {
        struct Ship: Encodable { let task: String; let title: String }
        struct Shipped: Decodable { let url: String?; let pr: Int? }
        do {
            _ = try await session.client.post("/api/team/ship", Ship(task: task.id, title: shipTitle.trimmingCharacters(in: .whitespacesAndNewlines)), as: Shipped.self)
        } catch {
            shipTrouble = error.localizedDescription
        }
    }

    private func unreachable(_ said: String, _ shell: WebShell) -> some View {
        ContentUnavailableView {
            Label("Can't open \(Primary.name)", systemImage: "wifi.exclamationmark")
        } description: {
            Text(said)
        } actions: {
            Button("Try Again") { shell.tryAgain() }
                .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }

    /// The node at the paired address isn't this Mac's: no page, nothing signed; Try Again asks whoami again, nothing else.
    /// Said as the window's other empty states are, one block in its middle, and its way out the quieter of the two: a
    /// destructive action is never the prominent one, as Settings draws it (the lead's look note of 28 November 2026).
    private func notYours(_ refused: NodeError, _ shell: WebShell) -> some View {
        ContentUnavailableView {
            Label {
                Text(TroubleRow.title(refused))
            } icon: {
                Image(systemName: TroubleRow.symbol(refused)).foregroundStyle(Color.danger)
            }
        } description: {
            Text(TroubleRow.detail(refused))
        } actions: {
            HStack(spacing: Space.s2) {
                Button("Try Again") { shell.tryAgain() }
                    .buttonStyle(.borderedProminent)
                // (Plain, its words red: a bordered button drew them red only in a window without the keys.)
                Button(role: .destructive) { Task { await shell.forget() } } label: {
                    Text("Forget This Mac…").foregroundStyle(Color.danger)
                }
                .buttonStyle(.borderless)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }

    /// The paired address is plain HTTP that nothing protects: no page there (the review's F3).
    private var insecure: some View {
        ContentUnavailableView {
            Label("This address isn't private", systemImage: "lock.slash")
        } description: {
            Text("This Mac is paired with your node at \(session.node.origin.absoluteString), over plain HTTP, where anything on the way could write the page that uses this Mac's key. The app opens your node's page only over HTTPS, on this Mac, or over Tailscale. Pair this Mac again at your node's Tailscale address, or use the classic window meanwhile.")
        } actions: {
            Button("Use the Classic Window") { mac.classic = true }
                .buttonStyle(.borderedProminent)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }

    private var older: some View {
        HStack(spacing: Space.s3) {
            Text("Your node is older than this Mac app: it signs no web app for this window to hold its page to. Update your node, or use the classic window meanwhile.")
                .font(.callout)
            Spacer(minLength: Space.s2)
            Button("Use the Classic Window") { mac.classic = true }
        }
        .padding(Space.s3)
        .background(.bar, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
        .padding(Space.s3)
    }
}
#endif
