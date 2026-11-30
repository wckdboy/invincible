import Foundation

/// The node's unauthenticated `/connect/` routes. Nothing about them is signed in a header: the device signs inside the
/// bodies (Connect's signing inputs). Nothing answering throws `SignIn.Stop.unreachable`.
protocol ConnectTransport: Sendable {
    /// The address asked: a sign-in's answer is taken only where the node's own address in it is this one.
    var origin: URL { get }
    func send(_ method: String, _ path: String, body: Data?, timeout: TimeInterval) async throws -> (status: Int, body: Data)
}

/**
 * This device joining a fleet by signing in (Easy Connect), as the web app does it (apps/web/src/connect.ts) with an app's
 * return: ask the node what it offers, start a sign-in signed with this device's key and committed to a verifier, check
 * the node's proof of its id, have you sign in at the provider and confirm on the node's own page (the app's web session),
 * then finish it, signed again, for the node the start proved, and check its proof once more. Nothing of the sign-in is
 * kept: a closed app starts again.
 */
struct SignIn: Sendable {
    /// What a node offers (`GET /connect/methods`). An older node, or one that doesn't answer, offers invites alone.
    struct Methods: Decodable, Equatable, Sendable {
        var google = false
        var cloudflare = false
        var github = false

        /// The sign-ins on, in the order every app offers them.
        var offered: [SsoProvider] {
            SsoProvider.allCases.filter { provider in
                switch provider {
                case .google: google
                case .cloudflare: cloudflare
                case .github: github
                }
            }
        }

        init(google: Bool = false, cloudflare: Bool = false, github: Bool = false) {
            (self.google, self.cloudflare, self.github) = (google, cloudflare, github)
        }

        init(from decoder: any Decoder) throws {
            let fields = try decoder.container(keyedBy: Field.self)
            // (Anything but a true is off, as the web reads it.)
            google = (try? fields.decode(Bool.self, forKey: .google)) ?? false
            cloudflare = (try? fields.decode(Bool.self, forKey: .cloudflare)) ?? false
            github = (try? fields.decode(Bool.self, forKey: .github)) ?? false
        }

        private enum Field: String, CodingKey { case google, cloudflare, github }
    }

    /// A sign-in under way: where you sign in, and what its finish needs. The verifier never leaves this device until then.
    struct Started: Sendable, Equatable {
        let tx: String
        let authorize: URL
        let node: String
        let verifier: String
        let provider: SsoProvider
    }

    /// What waits for your approval from another device, and the code it shows beside it (core's SsoAwaitingApproval).
    struct Awaiting: Decodable, Equatable, Sendable {
        let scopes: [String]
        let code: String
        let expiresAt: Double
    }

    /// The node's answer to a finish that holds (core's SsoFinishResponse).
    struct Finished: Decodable, Equatable, Sendable {
        let device: String
        let name: String
        let scopes: [String]
        let awaiting: Awaiting?
        let fleet: String
        let fleetName: String?
        let node: String
        let nodeName: String
        let proof: String
    }

    /// Why a sign-in stopped, in words for this device's screen.
    enum Stop: LocalizedError, Equatable, Sendable {
        /// The node said no; what it said, in plain words.
        case refused(String)
        /// This device's key is in the fleet already: a sign-in can't enrol it again.
        case alreadyEnrolled
        /// The node's proof of which node it is didn't hold: nothing more is asked of it.
        case unproven(String)
        /// The provider's answer came back without a ticket (the node's fixed list of reasons).
        case callback(SsoCallbackError)
        /// No answer. Nothing was granted.
        case unreachable(String)

        var errorDescription: String? {
            switch self {
            case .refused(let why), .unproven(let why), .unreachable(let why): why
            case .alreadyEnrolled: "This device's key is already in your fleet."
            case .callback(let error): error.words
            }
        }
    }

    let signer: any RequestSigner
    let transport: any ConnectTransport
    /// A fresh challenge for each of the node's proofs (a test's own; NodeProof.challenge otherwise).
    var challenge: @Sendable () -> String = { NodeProof.challenge() }
    var check: NodeProof.Checker = .app
    var now: @Sendable () -> Date = { .now }

    /// What the node at `transport`'s address offers, within 3.5 s (the web's wait): invites alone where it answers
    /// without saying (an older node), nil where nothing answers.
    static func methods(_ transport: any ConnectTransport) async -> Methods? {
        guard let (status, body) = try? await transport.send("GET", "/connect/methods", body: nil, timeout: 3.5) else { return nil }
        guard status == 200 else { return Methods() }
        return (try? JSONDecoder().decode(Methods.self, from: body)) ?? Methods()
    }

    /// Starts a sign-in with `provider`, for this device by `name`: signed by its key, committed to a fresh verifier, and
    /// taken only once the node proves which node it is.
    func start(_ provider: SsoProvider, name: String) async throws -> Started {
        let verifier = Connect.verifier()
        let challenge = challenge()
        let fields = Connect.StartFields(provider: provider, device: signer.device, name: name, returnTo: Connect.returnTo, clientCommitment: Connect.sha256(verifier), challenge: challenge, ts: Self.ms(now()))
        let sig = try signer.sign(Connect.startSigningInput(fields)).base64URLEncodedString()
        struct Body: Encodable { let provider: String; let device: String; let name: String; let returnTo: String; let clientCommitment: String; let challenge: String; let ts: Int64; let sig: String }
        let body = try JSONEncoder().encode(Body(provider: provider.rawValue, device: fields.device, name: name, returnTo: fields.returnTo, clientCommitment: fields.clientCommitment, challenge: challenge, ts: fields.ts, sig: sig))
        let (status, data) = try await transport.send("POST", "/connect/sso/start", body: body, timeout: 12)
        guard status == 200 else { throw Self.stop(status, data, at: "start") }
        struct Answer: Decodable { let tx: String; let authorizeUrl: String; let node: String; let proof: String }
        guard let answer = try? JSONDecoder().decode(Answer.self, from: data) else { throw Stop.refused("Your node's answer to the sign-in wasn't one this app can read. Update it, or use an invite.") }
        guard NodeProof.isNode(answer.node), check.verify(answer.node, challenge, answer.proof) else { throw Self.unproven }
        guard JS.isB64u(answer.tx, length: 32), let authorize = URL(string: answer.authorizeUrl), Self.mayOpen(authorize) else {
            throw Stop.refused("Your node's answer to the sign-in wasn't one this app can read. Update it, or use an invite.")
        }
        if let stop = Self.pageProblem(provider, authorize, asked: transport.origin) { throw stop }
        return Started(tx: answer.tx, authorize: authorize, node: answer.node, verifier: verifier, provider: provider)
    }

    /// Where Google's and GitHub's own sign-in pages are (core's SSO_SIGN_IN_ORIGINS).
    static let providerPages: [SsoProvider: String] = [.google: "https://accounts.google.com", .github: "https://github.com"]

    /// Whether the page a start named is where the address this device asked would put it, checked before you sign in
    /// anywhere (core's signInPageProblem): Google's and GitHub's on the provider's own host, returning to the address
    /// asked; Cloudflare's at the address asked. A relay passing your node's answers on, or another name for your node, is
    /// refused here, before a provider's sign-in, and can't choose the page you sign in on. It adds to the finish's check
    /// of the answer's own address, never replaces it, and names the address asked, never one the page named.
    static func pageProblem(_ provider: SsoProvider, _ authorize: URL, asked: URL) -> Stop? {
        let place = Connect.place(asked)
        let passing = "Something there may be passing your node's answers on, so nothing was connected. Use the address you know is your node's own."
        if provider == .cloudflare {
            guard let page = origin(of: authorize), samePlace(page, asked) else {
                return .refused("This sign-in's page is at another address than the one this app asked, \(place). \(passing)")
            }
            return nil
        }
        guard providersOwn(provider, authorize) else {
            return .refused("This sign-in's page isn't \(provider.title)'s own. Something at \(place) may be passing your node's answers on, so nothing was connected. Use the address you know is your node's own.")
        }
        let returns = URLComponents(url: authorize, resolvingAgainstBaseURL: false)?.queryItems?.filter { $0.name == "redirect_uri" } ?? []
        guard returns.count == 1, let back = returns[0].value.flatMap({ URL(string: $0) }), let at = origin(of: back), samePlace(at, asked) else {
            return .refused("This sign-in would come back to another address than the one this app asked, \(place). \(passing)")
        }
        return nil
    }

    /// The provider's own page: https on its own host. A Debug build also takes plain http on this machine, the dev
    /// node's stand-ins (scripts/dev-node.ts); a Release build never does.
    private static func providersOwn(_ provider: SsoProvider, _ url: URL) -> Bool {
        guard let page = origin(of: url) else { return false }
        if page == providerPages[provider] { return true }
        #if DEBUG
        if let local = ConnectLink.strictOrigin(page), local.hasPrefix("http://") { return true }
        #endif
        return false
    }

    /// A URL's origin, written one way (`scheme://host[:port]`, in lower case, a default port left out), or nil for one
    /// with userinfo (which can make one host read as another) or no host.
    private static func origin(of url: URL) -> String? {
        guard url.user == nil, url.password == nil, let scheme = url.scheme?.lowercased(), let host = url.host(percentEncoded: false)?.lowercased(), !host.isEmpty else { return nil }
        let named = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let standard = scheme == "https" ? 443 : scheme == "http" ? 80 : nil
        let port = url.port.flatMap { $0 == standard ? nil : $0 }
        return "\(scheme)://\(named)\(port.map { ":\($0)" } ?? "")"
    }

    /// Finishes `started` with the node's answer (`invincible://sso-callback?tx=…&ticket=…&origin=…`): only where it came
    /// back from the address this device asked, signed for the node the start proved, with the verifier, and taken only if
    /// that same node proves itself again.
    func finish(_ started: Started, callback: URL) async throws -> Finished {
        guard case .ssoCallback(let tx, let ticket, let error, let origin)? = ConnectLink.parse(callback.absoluteString), JS.same(tx, started.tx) else {
            throw Stop.refused("The sign-in came back for another sign-in than this one. Start again.")
        }
        // The node's own address, which its page wrote and your browser had from the node itself: a relay at the address
        // this device asked, forwarding to your node, can't rewrite it (docs/SECURITY.md, "a relay"). Nothing is sent on
        // unless it is that address, and never for an answer that names none.
        let asked = Connect.place(transport.origin)
        guard let origin, URL(string: origin) != nil else {
            throw Stop.refused("Your node's answer didn't say which address it came from, so this app can't tell it came from \(asked). Nothing was connected. Update your node, or use an invite.")
        }
        guard Self.samePlace(origin, transport.origin) else {
            // (Never the address the answer named: whoever answers at the address asked picks that one, and could name a
            // lookalike to send you to.)
            throw Stop.refused("This sign-in's answer named another address than the one this app asked, \(asked). Something there may be passing your node's answers on, so nothing was connected. Use the address you know is your node's own.")
        }
        if let error { throw Stop.callback(error) }
        guard let ticket else { throw Stop.callback(.invalidState) }
        let challenge = challenge()
        let ts = Self.ms(now())
        let sig = try signer.sign(Connect.finishSigningInput(tx: tx, ticketHash: Connect.sha256(ticket), device: signer.device, node: started.node, challenge: challenge, ts: ts)).base64URLEncodedString()
        struct Body: Encodable { let tx: String; let ticket: String; let device: String; let clientVerifier: String; let challenge: String; let ts: Int64; let sig: String }
        let body = try JSONEncoder().encode(Body(tx: tx, ticket: ticket, device: signer.device, clientVerifier: started.verifier, challenge: challenge, ts: ts, sig: sig))
        let (status, data) = try await transport.send("POST", "/connect/sso/finish", body: body, timeout: 12)
        guard status == 200 else { throw Self.stop(status, data, at: "finish") }
        guard let finished = try? JSONDecoder().decode(Finished.self, from: data) else { throw Stop.refused("Your node's answer to the sign-in wasn't one this app can read. Update it, or use an invite.") }
        // The node that finishes is the one that started, proving it again: else nothing of its answer is taken.
        guard JS.same(finished.node, started.node), check.verify(finished.node, challenge, finished.proof) else { throw Self.unproven }
        guard JS.same(finished.device, signer.device) else { throw Stop.refused("Your node enrolled another device than this one. Stopping here, to be safe.") }
        return finished
    }

    private static let unproven = Stop.unproven("Your node's proof of which node it is didn't hold. Stopping here, to be safe.")

    /// Whether `said`, the node's own address in its answer, is the address `asked`: each written as an origin is
    /// (ConnectLink.strictOrigin: case and a default port aside), a node on this machine at 127.0.0.1 (Joining.canonical),
    /// and a host's final dot, which names the same host, aside.
    static func samePlace(_ said: String, _ asked: URL) -> Bool {
        guard let one = written(said), let other = written(asked.absoluteString) else { return false }
        return one == other
    }

    /// An address written one way (`scheme://host[:port]`), or nil where it isn't an origin.
    private static func written(_ raw: String) -> String? {
        guard let strict = ConnectLink.strictOrigin(raw), let url = URL(string: strict), let local = ConnectLink.strictOrigin(Joining.canonical(url).absoluteString),
              let split = local.range(of: "://") else { return nil }
        var host = String(local[split.upperBound...])
        var port = ""
        if let colon = host.lastIndex(of: ":"), !host.hasSuffix("]") {
            port = String(host[colon...])
            host = String(host[..<colon])
        }
        if host.count > 1, host.hasSuffix(".") { host.removeLast() }
        return String(local[..<split.upperBound]) + host + port
    }

    /// A sign-in's page: https, or plain http only to this machine (a node under test, the dev node's stand-in GitHub).
    static func mayOpen(_ url: URL) -> Bool {
        let host = (url.host(percentEncoded: false) ?? "").lowercased()
        switch url.scheme?.lowercased() {
        case "https": return !host.isEmpty
        case "http": return ["127.0.0.1", "localhost", "localhost.", "::1", "[::1]"].contains(host)
        default: return false
        }
    }

    static func ms(_ date: Date) -> Int64 { Int64((date.timeIntervalSince1970 * 1000).rounded(.down)) }

    /// What the node's refusal means, in plain words: its own where they are plain already.
    static func stop(_ status: Int, _ data: Data, at step: String) -> Stop {
        struct Said: Decodable { let error: String? }
        let said = (try? JSONDecoder().decode(Said.self, from: data))?.error ?? ""
        switch status {
        case 409 where said.contains("already enrolled"):
            return .alreadyEnrolled
        case 401 where said.contains("clock skew"):
            return .refused("This device's clock is more than a minute from your node's. Set its time to set itself, then try again.")
        case 401 where step == "finish":
            return .refused("Your node couldn't finish this sign-in: it expired, or didn't match. Start again.")
        case 401:
            return .refused("Your node didn't take this device's signature. Try again.")
        case 403 where said.contains("not enabled"):
            return .refused(SsoCallbackError.notConfigured.words)
        case 429:
            return .refused("Too many sign-ins from here just now. Wait a minute, then try again.")
        case 503 where said.contains("public origin"):
            return .refused("Your node has no public address for sign-in yet. Set one in Fleet → Easy Connect, or use an invite.")
        case 502, 503, 504:
            return .unreachable("Invincible's node isn't answering (\(status)). It may be restarting.")
        default:
            return .refused(said.isEmpty ? "Your node answered \(status)." : said)
        }
    }
}

/// The `/connect/` routes over HTTP at the node's address, as pairing's are (NodePairTransport): never waiting forever.
struct NodeConnectTransport: ConnectTransport {
    let origin: URL

    func send(_ method: String, _ path: String, body: Data?, timeout: TimeInterval) async throws -> (status: Int, body: Data) {
        guard let url = URL(string: path, relativeTo: origin)?.absoluteURL else { throw SignIn.Stop.refused("\(path) isn't a path on the node") }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = body
        }
        let host = origin.host() ?? "the node"
        do {
            let (data, response) = try await NodeClient.unpinned.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let json = ((response as? HTTPURLResponse)?.value(forHTTPHeaderField: "content-type") ?? "").contains("application/json")
            if [502, 503, 504].contains(status), !json { throw SignIn.Stop.unreachable("Invincible's node isn't answering (\(status)). It may be restarting.") }
            return (status, data)
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw SignIn.Stop.unreachable(error.code == .timedOut ? "No answer from \(host) within \(Int(timeout)) s." : "Can't reach \(host).")
        }
    }
}
