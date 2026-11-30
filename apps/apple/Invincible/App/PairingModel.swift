import Foundation
import Observation

/// Joining this device, step by step for its screen: pairing with an invite, as the PWA's pairing page goes
/// (apps/web/src/pair.ts), network trouble retried and only a definite answer (declined, unverifiable, expired) ending it;
/// or signing in with what the node offers (Easy Connect, SignIn), as the web's connect page goes (apps/web/src/connect.ts).
@MainActor @Observable final class PairingModel {
    enum Stage: Equatable {
        /// Paste a link, name this device, ask.
        case entering
        case asking
        /// Signing in: the provider's page open, or the node's answer being finished.
        case signingIn(SsoProvider)
        /// Asked: the code to compare, and what is happening now.
        case waiting(code: String, note: String)
        case approved
        /// Signed in and in the fleet for everyday use; what runs it waits for another device's approval, by this code.
        case signedIn(code: String)
        /// A definite no: a fresh invite is needed.
        case stopped(String)
        /// This device's key is known to the fleet, but the node won't accept it.
        case refusedKey
    }

    /// What the field holds: an invite (and the node it names, if it names one), or a node's address to sign in to.
    enum Target: Equatable {
        case invite(origin: URL?)
        case node(origin: URL, provider: SsoProvider?)
    }

    /// What a node said it offers, at the address asked.
    struct Offer: Equatable {
        let origin: URL
        /// Nil: nothing answered there.
        let methods: SignIn.Methods?
    }

    var link = ""
    var name = PairingModel.defaultName
    private(set) var stage = Stage.entering
    /// Something said under the form that doesn't end pairing: no answer, or a refusal worth asking again after.
    private(set) var problem: String?
    /// What the node in the field offers, once it said; the address being asked meanwhile.
    private(set) var offer: Offer?
    private(set) var looking: URL?
    /// The provider a Quick Connect link chose, offered first.
    private(set) var chosen: SsoProvider?
    private var task: Task<Void, Never>?
    private var lookTask: Task<Void, Never>?
    /// What a link opened in the app or a code scanned put in the field: its node isn't asked anything until you go on
    /// (`lookUp`), or change the field (Easy Connect's review, L1).
    private var held: String?
    /// Signed in, with the rest waiting: this pairing, kept already, taken into the app once you go on.
    private var signedIn: (key: DeviceKey, node: PairedNode)?

    /// What a new device is called until you name it (the PWA calls an installed app the same).
    static var defaultName: String { "Invincible app on \(ThisDevice.kind)" }

    var canAsk: Bool { stage == .entering && !link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// What the field holds now.
    var target: Target? { Self.target(link) }

    /// The sign-ins the node in the field offers, the one its link chose first; none while the field holds an invite,
    /// which is its own way in.
    var offered: [SsoProvider] {
        guard case .node(let origin, _)? = target, let offer, offer.origin == origin, let methods = offer.methods else { return [] }
        let all = methods.offered
        guard let chosen, all.contains(chosen) else { return all }
        return [chosen] + all.filter { $0 != chosen }
    }

    /// What the field holds: an invite as pairing reads one (any link carrying `#pair=`, or a bare one), else a link core
    /// reads (Quick Connect, an invite at `invincible://pair`), else an address typed alone (`keep.example.test`, https).
    static func target(_ text: String) -> Target? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let invite = try? Invite.decode(trimmed) { return .invite(origin: Joining.origin(for: trimmed, invite: invite)) }
        switch ConnectLink.parse(trimmed) {
        case .connect(let origin, let provider)?:
            return URL(string: origin).map { Target.node(origin: Joining.canonical($0), provider: provider) }
        case .invite(let invite, let origin)?:
            let at = origin.flatMap(URL.init(string:)) ?? (try? Invite.decode(invite)).flatMap { Joining.origin(for: invite, invite: $0) }
            return .invite(origin: at.map(Joining.canonical))
        default:
            break
        }
        guard !trimmed.contains("://"), !trimmed.contains(where: \.isWhitespace), let origin = ConnectLink.strictOrigin("https://" + trimmed) else { return nil }
        return URL(string: origin).map { Target.node(origin: $0, provider: nil) }
    }

    /// A link handed over (scanned, opened in the app, given to the Mac): an invite or a Quick Connect link put in the field
    /// as core reads it (an invite as its link, a node as its address, the provider it chose remembered); anything else as
    /// it is. The node it names is asked nothing until you go on (`lookUp`): a link can name any address.
    func take(_ text: String) {
        switch ConnectLink.parse(text) {
        case .invite(let invite, let origin)?:
            link = origin.map { "\($0)/#pair=\(invite)" } ?? invite
        case .connect(let origin, let provider)?:
            (link, chosen) = (origin, provider)
        default:
            link = text
        }
        held = link
    }

    /// A paste: taken as a handed link is, and its node asked at once, as a typed address is.
    func paste(_ text: String) {
        take(text)
        held = nil
    }

    /// Whether the field holds a node a link put there, not yet asked: Continue asks it (`lookUp`).
    var waitsForYou: Bool {
        guard case .node? = target, let held else { return false }
        return held == link
    }

    /// You went on: the node the field names is asked what it offers.
    func lookUp() {
        held = nil
        look()
    }

    /// Asks the node the field names what it offers, once the field rests (0.4 s), and only when it names another node
    /// you typed, pasted or went on to. An invite is its own way in: nothing is asked for one.
    func look() {
        var origin: URL?
        if case .node(let named, _)? = target, !waitsForYou { origin = named }
        if origin == looking, origin != nil { return }
        lookTask?.cancel()
        looking = nil
        guard let origin, offer?.origin != origin else { return }
        looking = origin
        lookTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            let methods = await SignIn.methods(NodeConnectTransport(origin: origin))
            guard !Task.isCancelled, let self, self.looking == origin else { return }
            (self.offer, self.looking) = (Offer(origin: origin, methods: methods), nil)
        }
    }

    /// Signs in with `provider` at the node in the field: `authenticate` opens its page in the system's web session and
    /// returns the node's answer (`invincible://sso-callback?…`), or throws CancellationError where you closed it.
    func signIn(_ provider: SsoProvider, app: AppModel, authenticate: @escaping @MainActor (URL) async throws -> URL) {
        guard stage == .entering, offered.contains(provider), let origin = offer?.origin else { return }
        problem = nil
        let named = Connect.deviceName(name)
        let name = named.isEmpty ? Connect.deviceName(Self.defaultName) : named
        stage = .signingIn(provider)
        task = Task { await signingIn(app: app, origin: origin, provider: provider, name: name, authenticate: authenticate) }
    }

    /// Into the app, once signed in with the rest waiting: the pairing was kept as the sign-in finished.
    func carryOn(app: AppModel) {
        guard let signedIn else { return }
        self.signedIn = nil
        app.paired(key: signedIn.key, node: signedIn.node)
    }

    func ask(app: AppModel) {
        guard canAsk else { return }
        problem = nil
        let text = link
        let name = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
        let invite: Invite
        do {
            invite = try Invite.decode(text)
        } catch {
            problem = "That isn't an Invincible invite. Copy the whole link that invincible invite --client printed."
            return
        }
        guard invite.kind == .client else {
            stage = .stopped("This invite is for a machine. Run invincible join … on that machine instead.")
            return
        }
        guard let origin = Joining.origin(for: text, invite: invite) else {
            problem = Joining.holdsUser(text.trimmingCharacters(in: .whitespacesAndNewlines))
                ? "That link's address has a name and an @ before its host, so it would go somewhere other than it shows. Ask for a fresh invite."
                : "That link doesn't say where your node is."
            return
        }
        stage = .asking
        task = Task { await run(app: app, invite: invite, origin: origin, name: name) }
    }

    func cancel() {
        task?.cancel()
        task = nil
        stage = .entering
    }

    func restart() {
        task?.cancel()
        (task, link, problem, stage, chosen, held) = (nil, "", nil, .entering, nil, nil)
    }

    /// The key the fleet knows but won't accept: forget it, so a fresh invite makes a new device.
    func forgetKey(app: AppModel) {
        do {
            try app.forget()
            restart()
        } catch {
            problem = error.localizedDescription
        }
    }

    private func run(app: AppModel, invite: Invite, origin: URL, name: String) async {
        let key: DeviceKey
        do {
            key = try DeviceKey.load() ?? DeviceKey.create()
        } catch {
            (stage, problem) = (.entering, error.localizedDescription)
            return
        }
        let joining = Joining(invite: invite, device: key.device, transport: NodePairTransport(origin: origin))
        let waiting: @Sendable (Bool) -> Void = { [weak self] retrying in
            _ = Task { @MainActor in
                guard let self, case .waiting(let code, _) = self.stage else { return }
                self.stage = .waiting(code: code, note: retrying ? "Connection lost. Retrying…" : "Waiting for your approval…")
            }
        }
        do {
            // Asked already, before the app was closed? Then it waits on; approved meanwhile? Then it's done.
            switch try? await joining.status() {
            case .approved?:
                return await finish(app: app, key: key, origin: origin, invite: invite, name: name)
            case .pending?:
                break
            case nil:
                try await joining.ask(name: name)
            }
            stage = .waiting(code: joining.code, note: "Waiting for your approval…")
            try await joining.approval(onRetry: waiting)
            await finish(app: app, key: key, origin: origin, invite: invite, name: name)
        } catch Joining.Stop.alreadyEnrolled {
            // Approved earlier, then the app went away: a signed request says whether the node takes this key (whoami, the
            // one request a node that hasn't proved itself yet is asked: NodePin).
            if (try? await NodeClient(origin: origin, signer: key).provenWhoami(challenge: NodeProof.challenge()))?.me != nil {
                await finish(app: app, key: key, origin: origin, invite: invite, name: name)
            } else {
                stage = .refusedKey
            }
        } catch Joining.Stop.alreadyUsed {
            // Approved while the app was away? The status proof will tell.
            stage = .waiting(code: joining.code, note: "Checking with your node…")
            do {
                try await joining.approval(onRetry: waiting)
                await finish(app: app, key: key, origin: origin, invite: invite, name: name)
            } catch {
                stopped(error)
            }
        } catch {
            stopped(error)
        }
    }

    private func signingIn(app: AppModel, origin: URL, provider: SsoProvider, name: String, authenticate: @MainActor (URL) async throws -> URL) async {
        let key: DeviceKey
        do {
            key = try DeviceKey.load() ?? DeviceKey.create()
        } catch {
            (stage, problem) = (.entering, error.localizedDescription)
            return
        }
        let signIn = SignIn(signer: key, transport: NodeConnectTransport(origin: origin))
        do {
            let started = try await signIn.start(provider, name: name)
            let answer = try await authenticate(started.authorize)
            let finished = try await signIn.finish(started, callback: answer)
            // Paired as a pairing leaves it: the node's id as it proved it at the start and again at the finish.
            var paired = PairedNode(origin: origin, device: key.device, name: finished.name, fleet: finished.fleet, nodeName: finished.nodeName, fleetName: finished.fleetName)
            paired.nodeId = finished.node
            (link, chosen) = ("", nil)
            if let awaiting = finished.awaiting {
                // Kept now, so an app closed on the code comes back paired.
                paired.save()
                signedIn = (key, paired)
                stage = .signedIn(code: awaiting.code)
            } else {
                stage = .approved
                try? await Task.sleep(for: .milliseconds(700))
                app.paired(key: key, node: paired)
            }
        } catch SignIn.Stop.alreadyEnrolled {
            stage = .refusedKey
        } catch is CancellationError {
            stage = .entering
        } catch {
            (stage, problem) = (.entering, error.localizedDescription)
        }
    }

    private func stopped(_ error: any Error) {
        switch error {
        case is CancellationError: break
        case Joining.Stop.ended(let why): stage = .stopped(why)
        case Joining.Stop.refused(let why), Joining.Stop.unreachable(let why): (stage, problem) = (.entering, why)
        default: (stage, problem) = (.entering, error.localizedDescription)
        }
    }

    private func finish(app: AppModel, key: DeviceKey, origin: URL, invite: Invite, name: String) async {
        // Approved: what the node says this device is, and which node it is, proven: pinned from the pairing, and named in
        // what this device signs from then on (the slice 8 note's item 11). A node from before proves nothing: pinned at
        // the first proof it gives.
        let challenge = NodeProof.challenge()
        let me = try? await NodeClient(origin: origin, signer: key).provenWhoami(challenge: challenge)
        let proven = me.map { NodeProof.judge(pinned: nil, said: $0.said, challenge: challenge, now: .now, check: .app) }
        if proven == .failed {
            stage = .stopped("The node's proof of which node it is didn't hold: this device isn't paired with it.")
            return
        }
        stage = .approved
        link = ""
        try? await Task.sleep(for: .milliseconds(700))
        var paired = PairedNode(origin: origin, device: key.device, name: name, fleet: invite.f, nodeName: me?.me?.nodeName, fleetName: me?.me?.fleetName)
        if case .pin(let id) = proven { paired.nodeId = id }
        app.paired(key: key, node: paired)
    }
}
