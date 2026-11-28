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
 * stays in its Secure Enclave, and the app signs for the page (apps/web's lib/mac-app.ts is the other side).
 *
 * What it signs, and for which page, is held as the native client holds its own requests (the security review of 28
 * November 2026, mac-shell-review.md, F1 to F5; docs/SECURITY.md, the apps):
 * - the page is let in only right after the node at the paired address proved itself, a fresh whoami each time, and
 *   only at an address nothing on the way can write (ShellAddress); a node that proves to be another gets no page;
 * - it is trusted only once its node proves itself again after it came in, and loses that the moment the node is seen
 *   gone, until the node proves itself again (the third check of 28 November 2026, N1 and N2);
 * - the key signs whoami's proof, and otherwise only a request naming the node this Mac pinned, made within a minute
 *   (ShellSigning), asked by the main frame holding the node's own page;
 * - the main frame holds only the node's pages; another site opens in your browser only on your click (ShellNavigation).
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

/// What the page may have this Mac's key sign, a request as core's request-auth.ts lays one out ("invincible-req/v2",
/// then method, path, time in milliseconds, nonce, body hash and the node; v1 without the node):
/// - whoami's proof, always (`GET /api/whoami?challenge=…`, v1, as core takes it from anyone): how a node says which it is;
/// - otherwise only a request naming the node this Mac pinned (v2), once that node proved itself here, before the page
///   asking was let in and again since it came in, and isn't refused or seen gone since (Pin.proven): never one naming
///   another node of your fleet, or none, which every node took (v1) until 14 December 2026;
/// - made within core's minute either way (MAX_REQUEST_SKEW_MS), so nothing signed can be kept for later.
/// Never a word in your name. It is core's macBridgeSigns, held to core's verdicts on the security review's cases
/// (mac-shell-review.md, F1 and F2) by the parity vectors' macBridge.
enum ShellSigning {
    static let window: TimeInterval = 60

    /// This Mac's pin as the bridge reads it when the page asks.
    struct Pin: Equatable, Sendable {
        /// The node this Mac pinned (nil: none yet, or a node from before, which proves nothing).
        let node: String?
        /// It proved itself here before the page asking was let in and again since it came in, and isn't refused or seen gone
        /// since (WebShell.proven).
        let proven: Bool
    }

    static func allowed(_ message: Data, now: Date = .now, pin: Pin) -> Bool {
        guard let text = String(data: message, encoding: .utf8) else { return false }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let v2 = lines.first == "invincible-req/v2" && lines.count == 7
        let v1 = lines.first == "invincible-req/v1" && lines.count == 6
        guard v1 || v2 else { return false }
        let method = lines[1], path = lines[2], time = lines[3]
        guard !method.isEmpty, method == method.uppercased(), path.hasPrefix("/"),
              !time.isEmpty, time.utf8.allSatisfy({ (48...57).contains($0) }), let ms = Double(time),
              abs(ms / 1000 - now.timeIntervalSince1970) <= window else { return false }
        if v1 { return method == "GET" && isWhoamiProof(path) }
        guard pin.proven, let node = pin.node, NodeProof.isNode(node) else { return false }
        return lines[6] == node
    }

    /// Whoami asked with a challenge, and nothing else (core's NODE_CHALLENGE: NodeProof.isChallenge).
    static func isWhoamiProof(_ path: String) -> Bool {
        let asked = "/api/whoami?challenge="
        return path.hasPrefix(asked) && NodeProof.isChallenge(String(path.dropFirst(asked.count)))
    }

    /// Whether a frame's origin is the node's: its scheme, host and port (a default port as none).
    static func sameOrigin(scheme: String, host: String, port: Int, as origin: URL) -> Bool {
        guard let theirs = origin.scheme?.lowercased(), let theirHost = origin.host?.lowercased() else { return false }
        let defaults = ["http": 80, "https": 443]
        let mine = port == 0 ? defaults[scheme.lowercased()] ?? 0 : port
        let node = origin.port ?? defaults[theirs] ?? 0
        return scheme.lowercased() == theirs && host.lowercased() == theirHost && mine == node
    }
}

/// The addresses the app opens a node's page at (the review's F3): HTTPS (tailscale serve's), this Mac itself, or
/// Tailscale's own addresses over plain HTTP (100.64.0.0/10, fd7a:115c:a1e0::/48), where WireGuard keeps the path. Plain
/// HTTP anywhere else (an address on your network, a .local name, any name at all) is whoever sits on that path, and the
/// page that has this Mac's key sign would be theirs: the window says so, and offers the classic window.
enum ShellAddress {
    static func allowed(_ origin: URL) -> Bool {
        guard let scheme = origin.scheme?.lowercased(), let named = origin.host?.lowercased() else { return false }
        if scheme == "https" { return true }
        guard scheme == "http" else { return false }
        let host = named.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if let bytes = dottedDecimal(host) { return bytes[0] == 127 || (bytes[0] == 100 && bytes[1] & 0xC0 == 64) }
        // (Not [::1] itself, nor localhost: Joining.canonical opens those at 127.0.0.1. Nor one with a zone, which would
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

/// What a navigation in the page may do (the review's F4 and F5). The main frame holds only the node's own pages, each let
/// in right after its node proved itself (`prove`, then the app's own load: `cleared`), and that page's own moves (its
/// address's #); never a blob:, data: or about: page, which would carry the node's origin to the bridge. A frame draws its
/// own: the node's pages, about:srcdoc, data:, blob:. An `invincible:` link, or another site in your browser, only on your
/// click in the page itself: never on a script's word, and never a frame's.
enum ShellNavigation {
    enum Decision: Equatable, Sendable { case allow, cancel, follow, openOutside, prove }

    struct Facts: Sendable {
        let url: URL
        /// It is for the main frame, or a new window.
        let mainFrame: Bool
        /// A click on a link (WKNavigationType.linkActivated).
        let clicked: Bool
        /// The frame that asked is the main frame.
        let fromMainFrame: Bool
        /// The node's own origin.
        let ours: Bool
        /// Only the # of the page that is there moves.
        let sameDocument: Bool
        /// The app's own load, right after the node proved itself.
        let cleared: Bool
        /// A reload (location.reload(), the page's "new version"): a new document, even at the same address.
        var reload = false
    }

    static func decide(_ facts: Facts) -> Decision {
        let scheme = facts.url.scheme?.lowercased() ?? ""
        let yours = facts.clicked && facts.fromMainFrame && facts.mainFrame
        if scheme == "invincible" { return yours ? .follow : .cancel }
        if facts.mainFrame {
            if facts.ours, scheme == "http" || scheme == "https" { return (facts.sameDocument && !facts.reload) || facts.cleared ? .allow : .prove }
            if ["http", "https", "mailto"].contains(scheme) { return yours ? .openOutside : .cancel }
            return .cancel
        }
        return facts.ours || ["about", "data", "blob"].contains(scheme) ? .allow : .cancel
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
    /// The node's web app is older than this one: it never asked this Mac to sign (it doesn't know the app's key).
    var older = false
    /// The node at the paired address proved to be another, or its proof failed: it gets no page, and nothing is signed.
    var refused: NodeError?
    /// The paired address is plain HTTP off this Mac and off Tailscale (ShellAddress): no page is opened there.
    var insecure = false
}

/// The web view, and everything the page asks of the app: its key's signature, forgetting this device, a file, a link.
@MainActor final class WebShell: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let session: Session
    let web: WKWebView
    let state = WebShellState()
    private let content = WKUserContentController()
    private var signed = 0
    private var retry: Task<Void, Never>?
    private var waitingForPage: Task<Void, Never>?
    private var tries = 0
    private var shownObservation: NSKeyValueObservation?
    /// A proof under way, the page let in once it holds.
    private var proving: Task<Void, Never>?
    /// Where the app's own load under way goes, from its proof to its commit: made again if the node is seen gone
    /// meanwhile, its proof perhaps from before then.
    private var loading: URL?
    /// Counts what could put something other than the node's own page in the main frame, or something else in the node's
    /// place: each load the app makes, each document that commits, and each time the node is seen gone. A proof, the load
    /// it clears and that load's commit each stand only while the count they began under does (the third check of 28
    /// November 2026, N1).
    private var generation = 0
    /// The app's own load, right after its node proved itself, by the count it was made under: its commit is the app's own
    /// only while that count stands.
    private var cleared: Int?
    /// The document in the main frame came in by the app's own load (none yet, or another since: false): its own moves
    /// (its address's #) are its own, and it is trusted again by its node's fresh proof alone.
    private(set) var letIn = false
    /// The page there is trusted: it came in by the app's own load, and its node proved itself at its address after it
    /// committed and since anything last said the node was gone (vouch). Only then does the key sign more than whoami's
    /// proof for it (ShellSigning.Pin.proven).
    private(set) var proven = false
    /// That proof under way, for the page there: what the page asks meanwhile waits for it.
    private var vouching: Task<Void, Never>?
    /// The node was seen gone since the page was last trusted, or its last proof wasn't answered: it proves itself again
    /// once it is seen back, or as the page next asks for a signature.
    private var tainted = false
    /// The node's address the page is opened at, and proved at (Joining.canonical).
    let origin: URL
    /// (A test's: what happens while what an earlier page left is forgotten, between a proof and the load it clears.)
    var whileForgetting: (@MainActor () -> Void)?

    init(session: Session) {
        self.session = session
        origin = Joining.canonical(session.node.origin)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.userContentController = content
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
        // The node seen gone takes the page's trust at once; seen back, the node proves itself before the page has it
        // again (the third check of 28 November 2026, N2).
        session.nodeSeen = { [weak self] there in
            if there { self?.nodeBack() } else { self?.nodeGone() }
        }
        if ShellAddress.allowed(origin) { load() } else { state.insecure = true }
    }

    /// The node's page, from its root; where it opens is the page's own choice (it keeps the chat you had open).
    func load(_ route: String? = nil) {
        var address = origin
        if let route, let url = URL(string: route, relativeTo: address)?.absoluteURL { address = url }
        open(address)
    }

    /// The node proves itself first, a fresh whoami (Session.proveForPage), and only then is its page let in, with what an
    /// earlier page could have left to outlive it gone (forgetKept). Before that, no page, and nothing signed but whoami's
    /// proof; a node that proves to be another, or whose proof fails, gets no page, and the window says so.
    private func open(_ url: URL) {
        guard !state.insecure else { return }
        let at = flip()
        loading = url
        proving = Task { [weak self] in
            guard let self else { return }
            let judged = await session.proveForPage(at: origin)
            // (Each step stands only while nothing has moved the count on: the node seen gone, another load.)
            guard !Task.isCancelled, generation == at else { return }
            switch judged {
            case .proven:
                state.refused = nil
                await forgetKept()
                guard !Task.isCancelled, generation == at else { return }
                proving = nil
                // Who the device is, as of this proof: the node it pinned.
                content.removeAllUserScripts()
                content.addUserScript(WKUserScript(source: Self.identity(session), injectionTime: .atDocumentStart, forMainFrameOnly: true))
                cleared = at
                web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData))
            case .refused(let why):
                (proving, loading) = (nil, nil)
                retry?.cancel()
                state.trouble = nil
                state.refused = why
            case .unanswered(let why):
                (proving, loading) = (nil, nil)
                failed(why)
            }
        }
    }

    /// The count moves on: whatever was under way for the page under the last (a proof, the load it cleared, the page's
    /// own proof) stands no more, and the page there isn't trusted until its node proves itself again. The new count.
    @discardableResult private func flip() -> Int {
        generation += 1
        proven = false
        cleared = nil
        proving?.cancel()
        proving = nil
        vouching?.cancel()
        vouching = nil
        return generation
    }

    /// A service worker or a cached script an earlier page left could serve the next page in its place, even once the node
    /// proved itself: gone first (the review's open question on service workers).
    private func forgetKept() async {
        whileForgetting?()
        let kinds: Set<String> = [WKWebsiteDataTypeServiceWorkerRegistrations, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeFetchCache]
        await web.configuration.websiteDataStore.removeData(ofTypes: kinds, modifiedSince: .distantPast)
    }

    /// The page goes to `route`, as following a link inside it would; and its message box takes the keys when asked.
    func go(_ next: WebGo) {
        // (No page of it yet: it opens there, once its node has proved itself.)
        guard web.url != nil, letIn, proving == nil, cleared == nil else { return load(next.route) }
        let route = Self.js(next.route)
        let focus = next.focus ? "requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector('.composer textarea, textarea')?.focus()));" : ""
        web.evaluateJavaScript("if (location.hash !== \(route)) location.hash = \(route); \(focus)", completionHandler: nil)
    }

    /// Runs `script` in the page (MacShots: a page scrolled to its end).
    func run(_ script: String) async {
        _ = try? await web.evaluateJavaScript(script)
    }

    /// Who the device is, said before the page's first script (window.__invincibleMac): its id, its name, and the node it
    /// proved itself to be.
    static func identity(_ session: Session) -> String {
        let said: [String: Any] = ["v": 1, "device": session.key.device, "name": session.node.name, "node": session.node.nodeId ?? ""]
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
        let port: Int
        /// The document the frame holds.
        let document: URL?
    }

    /// Whether `asker` may ask anything of the app at all: the main frame, holding the node's own page (its origin the
    /// node's, its document one of the node's pages; the main frame never holds a blob:, data: or about: one:
    /// ShellNavigation), at an address the app opens.
    func mayAsk(_ asker: Asker) -> Bool {
        asker.mainFrame
            && ShellSigning.sameOrigin(scheme: asker.scheme, host: asker.host, port: asker.port, as: origin)
            && asker.document.map { Self.ours($0, origin: origin) } == true
            && ShellAddress.allowed(origin)
    }

    /// Whether the bridge signs `message` for `asker` now: ShellSigning, under this Mac's pin as it stands, and only for a
    /// page let in right after its node proved itself, whose node proved itself again since it came in (`proven`).
    func signs(_ message: Data, for asker: Asker, now: Date = .now) -> Bool {
        let pin = session.client.pin
        return mayAsk(asker) && ShellSigning.allowed(message, now: now, pin: .init(node: pin.node, proven: proven && pin.proven && pin.refused == nil))
    }

    /// The node was seen gone (Session.nodeSeen: a stream of its that had said hello ended, however it ended, or a read
    /// found nothing there): whatever the page fetches from now on, a script among it, may be whatever took the node's
    /// address meanwhile. The page signs nothing more but whoami's proof from now on, and a load under way is made again,
    /// its node proving itself first, as its proof may be from before (the third check of 28 November 2026, N1 and N2).
    func nodeGone() {
        let again = loading
        flip()
        loading = nil
        tainted = true
        if let again { open(again) }
    }

    /// The node was seen back (a stream of its said hello, or a read was answered again): a page that lost its trust has it
    /// again once its node proves itself at its address (vouch), never on the node's word, as a hello proves nothing. A
    /// document the app didn't let in is replaced by its own, its node proving itself first.
    func nodeBack() {
        guard tainted, proving == nil, cleared == nil, !state.insecure else { return }
        if letIn {
            vouch()
        } else {
            open(web.url.flatMap { Self.ours($0, origin: origin) ? $0 : nil } ?? origin)
        }
    }

    /// The node at the page's address proves itself again, a whoami of the shell's own, for the page there: once it holds,
    /// with nothing having said the node was gone or brought another document meanwhile, the page is trusted. Right after
    /// the page came in (what answered WebKit may not be what answered the proof before it), and once the node is back.
    private func vouch() {
        guard letIn, vouching == nil else { return }
        let at = generation
        vouching = Task { [weak self] in
            guard let self else { return }
            let judged = await session.proveForPage(at: origin)
            guard !Task.isCancelled, generation == at else { return }
            vouching = nil
            switch judged {
            case .proven:
                state.refused = nil
                let lost = tainted
                tainted = false
                proven = true
                // The page's own stream, lost meanwhile, opens again now (as the web app's live.ts does when the network is
                // back), not at its next try.
                if lost { web.evaluateJavaScript("dispatchEvent(new Event('online'))", completionHandler: nil) }
            case .refused(let why):
                tainted = true
                retry?.cancel()
                state.trouble = nil
                state.refused = why
            case .unanswered:
                tainted = true
            }
        }
    }

    /// What the page asks waits for its page's proof under way (just after it came in, or with its node back); with its
    /// node seen gone since, its node is asked to prove itself again first. Whether nothing moved the count on meanwhile:
    /// the page that asked is the one there, and its node wasn't seen gone.
    private func settle() async -> Bool {
        if tainted { nodeBack() }
        let at = generation
        if let vouching { await vouching.value }
        return generation == at
    }

    /// Whether the bridge signs `message` for `asker` once its page's proof under way is done (the page's "sign").
    func signsOnceSettled(_ message: Data, for asker: Asker) async -> Bool {
        let settled = await settle()
        return settled && signs(message, for: asker)
    }

    func answer(_ message: WKScriptMessage) async -> (Any?, String?) {
        let frame = message.frameInfo
        let asker = Asker(mainFrame: frame.isMainFrame, scheme: frame.securityOrigin.protocol, host: frame.securityOrigin.host, port: frame.securityOrigin.port, document: frame.request.url)
        guard mayAsk(asker) else { return (nil, "Only your node's own page may ask this.") }
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return (nil, "Unreadable.") }
        switch kind {
        case "sign":
            guard let text = body["message"] as? String, let bytes = Data(base64URLEncoded: text), await signsOnceSettled(bytes, for: asker) else {
                return (nil, "This Mac's key signs only its own requests to your node, once your node has proved itself, made just now.")
            }
            do {
                let signature = try session.key.sign(bytes)
                signed += 1
                state.older = false
                return (signature.base64URLEncodedString(), nil)
            } catch {
                return (nil, error.localizedDescription)
            }
        case "forget":
            guard await settle(), proven else { return (nil, "Only your node's own page may ask this.") }
            await forget()
            return (nil, nil)
        default:
            return (nil, "Nothing of the kind here.")
        }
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
        let main = action.targetFrame?.isMainFrame ?? true
        let facts = ShellNavigation.Facts(
            url: url,
            mainFrame: main,
            clicked: action.navigationType == .linkActivated,
            fromMainFrame: action.sourceFrame.isMainFrame,
            ours: Self.ours(url, origin: origin),
            sameDocument: main && letIn && Self.sameDocument(url, as: webView.url),
            cleared: main && cleared != nil && cleared == generation,
            reload: action.navigationType == .reload
        )
        let decision = ShellNavigation.decide(facts)
        // (A download is a file the node's own page offers, kept in Downloads.)
        if action.shouldPerformDownload { return decision == .allow || decision == .prove ? .download : .cancel }
        switch decision {
        case .allow: return .allow
        case .prove:
            open(url)
            return .cancel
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

    /// A document came into the main frame: the app's own load's, right after its node proved itself, with nothing since
    /// (letIn), or another. Neither is trusted yet: the node at its address proves itself again first, now that the page is
    /// in (vouch), as what answered WebKit may not be what answered the proof (the third check of 28 November 2026, N1).
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        let ours = cleared != nil && cleared == generation
        flip()
        loading = nil
        letIn = ours
        tainted = !ours
        if ours { vouch() }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        tries = 0
        state.trouble = nil
        // A page that never asks this Mac to sign doesn't know the app's key: the node's web app is older than this app.
        waitingForPage?.cancel()
        let before = signed
        waitingForPage = Task { [weak self] in
            try? await Task.sleep(for: .seconds(10))
            guard let self, !Task.isCancelled, self.signed == before else { return }
            self.state.older = true
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        cleared = nil
        loading = nil
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    /// The page couldn't be opened (the node away, and nothing of it kept): said in words, and tried again by itself, 3 s
    /// then doubling to 30 s, as the web app does; each time its node proves itself first.
    private func failed(_ error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        let name = session.node.nodeName ?? "your node"
        state.trouble = "Can't reach \(name) right now. \(error.localizedDescription)"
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
        letIn = false
        open(webView.url.flatMap { Self.ours($0, origin: origin) ? $0 : nil } ?? origin)
    }

    // MARK: what a page opens

    /// A link to open apart (`target=_blank`, `window.open`): the node's own in this window, once its node proves itself;
    /// another site in your browser, on your click in the page; nothing else.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        let facts = ShellNavigation.Facts(url: url, mainFrame: true, clicked: action.navigationType == .linkActivated, fromMainFrame: action.sourceFrame.isMainFrame, ours: Self.ours(url, origin: origin), sameDocument: false, cleared: false)
        switch ShellNavigation.decide(facts) {
        case .prove: open(url)
        case .openOutside: NSWorkspace.shared.open(url)
        case .follow: if let destination = Push.link(url) { Task { await MacApp.shared.follow(destination) } }
        case .allow, .cancel: break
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

    static func ours(_ url: URL, origin: URL) -> Bool {
        guard let scheme = url.scheme, let host = url.host else { return false }
        return ShellSigning.sameOrigin(scheme: scheme, host: host, port: url.port ?? 0, as: origin)
    }

    /// Whether going to `url` moves only within the page that is there: its address, a # apart (a # it has, as every
    /// address of the web app's own has). The same address with no #, or another, is a new document.
    static func sameDocument(_ url: URL, as current: URL?) -> Bool {
        guard url.fragment != nil, let current, var here = URLComponents(url: current, resolvingAgainstBaseURL: true), var there = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return false }
        here.fragment = nil
        there.fragment = nil
        return here == there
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

    /// The node at the paired address isn't this Mac's: no page, nothing signed; Try again asks whoami again, nothing else.
    private func notYours(_ refused: NodeError, _ shell: WebShell) -> some View {
        VStack {
            Spacer()
            NotYourNodeCard(trouble: refused, retry: { shell.tryAgain() }, forget: { Task { await shell.forget() } })
                .frame(maxWidth: 560)
                .clipShape(.rect(cornerRadius: Metrics.cardRadius, style: .continuous))
            Spacer()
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
            Text("Your node's app is older than this Mac app, so it can't use this Mac's key. Update your node, or use the classic window meanwhile.")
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
