#if os(macOS)
import AppKit
import SwiftUI
import WebKit

/*
 * The Mac app's window is the web app, the node's own, in a WKWebView (the lead's decision of 28 November 2026: the Mac
 * app is a near copy of T3 Code, itself a web UI; measured beside the native window in mac-desktop's PLATFORM.md). What
 * only the Mac can do stays native around it: the first run and joining, This Mac, the menu bar, notifications with Touch
 * ID, Sparkle, Computer Use, and a key that brings your agent from anywhere (GlobalKey). The page holds no key: this Mac's
 * stays in its Secure Enclave, and the app signs for the page (ShellSigning), only a request to its node, only for the
 * node's own page (apps/web's lib/mac-app.ts is the other side).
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

/// What the page may have this Mac's key sign: a request to its node as core's request-auth.ts lays it out
/// ("invincible-req/v2", then method, path, time, nonce, body hash and the node; v1 without the node), made just now.
/// Nothing else: never a word in your name, never a request dated for later.
enum ShellSigning {
    static let window: TimeInterval = 5 * 60

    static func allowed(_ message: Data, now: Date = .now) -> Bool {
        guard let text = String(data: message, encoding: .utf8) else { return false }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        guard let label = lines.first,
              (label == "invincible-req/v2" && lines.count == 7) || (label == "invincible-req/v1" && lines.count == 6) else { return false }
        let method = lines[1]
        guard !method.isEmpty, method == method.uppercased(), lines[2].hasPrefix("/"), let ms = Double(lines[3]) else { return false }
        return abs(ms / 1000 - now.timeIntervalSince1970) <= window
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

/// Where the page is asked to go: a route, and a count, so the same place asked for twice goes twice.
struct WebGo: Equatable {
    let route: String
    let count: Int
    /// Your agent's message box takes the keys once it is there (the global key).
    var focus = false
}

/// What the window shows of the page beside it: whether it couldn't be reached, and whether it is older than this app.
@MainActor @Observable final class WebShellState {
    /// Why the page couldn't be opened (the node can't be reached and nothing of it is kept), in words; nil: it's there.
    var trouble: String?
    /// The node's web app is older than this one: it never asked this Mac to sign (it doesn't know the app's key).
    var older = false
}

/// The web view, and everything the page asks of the app: its key's signature, forgetting this device, a file, a link.
@MainActor final class WebShell: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let session: Session
    let web: WKWebView
    let state = WebShellState()
    private var signed = 0
    private var retry: Task<Void, Never>?
    private var waitingForPage: Task<Void, Never>?
    private var tries = 0
    private var shownObservation: NSKeyValueObservation?

    init(session: Session) {
        self.session = session
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let content = WKUserContentController()
        content.addUserScript(WKUserScript(source: Self.identity(session), injectionTime: .atDocumentStart, forMainFrameOnly: true))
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
        load()
    }

    /// The node's page, from its root; where it opens is the page's own choice (it keeps the chat you had open).
    func load(_ route: String? = nil) {
        var address = session.node.origin
        if let route, let url = URL(string: route, relativeTo: address)?.absoluteURL { address = url }
        web.load(URLRequest(url: address))
    }

    /// The page goes to `route`, as following a link inside it would; and its message box takes the keys when asked.
    func go(_ next: WebGo) {
        // (Nothing opened yet: it opens there.)
        guard web.url != nil else { return load(next.route) }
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

    func answer(_ message: WKScriptMessage) async -> (Any?, String?) {
        let frame = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              ShellSigning.sameOrigin(scheme: frame.protocol, host: frame.host, port: frame.port, as: session.node.origin) else {
            return (nil, "Only your node's own page may ask this.")
        }
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return (nil, "Unreadable.") }
        switch kind {
        case "sign":
            guard let text = body["message"] as? String, let bytes = Data(base64URLEncoded: text), ShellSigning.allowed(bytes) else {
                return (nil, "This Mac's key signs only a request to your node, made just now.")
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
            await forget()
            return (nil, nil)
        default:
            return (nil, "Nothing of the kind here.")
        }
    }

    /// Forgetting this device, asked from the page: the app asks you first, as This Mac's own Forget does.
    private func forget() async {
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
        if action.shouldPerformDownload { return .download }
        if url.scheme == "invincible" {
            if let destination = Push.link(url) { await MacApp.shared.follow(destination) }
            return .cancel
        }
        // The node's own pages, and what a page draws in its own frames (an answer's page, about:srcdoc), stay here.
        if Self.ours(url, origin: session.node.origin) || ["about", "data", "blob"].contains(url.scheme ?? "") { return .allow }
        // Anything else is the browser's.
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        return .cancel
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

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }

    /// The page couldn't be opened (the node away, and nothing of it kept): said in words, and tried again by itself, 3 s
    /// then doubling to 30 s, as the web app does.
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

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    // MARK: what a page opens

    /// A link to open apart (`target=_blank`, `window.open`): the node's own in this window, the rest in the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if Self.ours(url, origin: session.node.origin) { webView.load(action.request) } else if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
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
/// notification asked for, its yes behind Touch ID; a node that can't be reached, in words; a node older than this app.
struct MacWebRoot: View {
    @Bindable var mac: MacApp
    let session: Session
    @State private var open: ActionView?

    var body: some View {
        ZStack(alignment: .top) {
            if let shell = mac.web {
                WebShellView(shell: shell)
                if let said = shell.state.trouble {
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
