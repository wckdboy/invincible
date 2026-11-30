import AuthenticationServices
import SwiftUI

/// Joining the fleet: paste the invite link, name this device, ask; then compare the code with the node's and wait for
/// your approval there. It is the PWA's pairing page, in the system's own form. Or, where the field names a node that
/// offers it, sign in instead (Easy Connect: the web's connect page): Continue with Google, GitHub or Cloudflare, in the
/// system's web session, the one way in a screen shows at its foot.
struct JoinView: View {
    let app: AppModel
    /// An invite this device was handed (on a Mac, by an `invincible:` link): put in the link's field, as a paste is.
    var handed: String? = nil
    @State private var model = PairingModel()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.webAuthenticationSession) private var webSession
    /// The camera open on a code to join by (an iPhone's and an iPad's).
    @State private var scanning = false

    var body: some View {
        NavigationStack {
            GroupedList {
                Section {
                    VStack(spacing: Space.s3) {
                        AppMark(size: 88)
                        Text("Join your fleet").font(.largeTitle.bold()).multilineTextAlignment(.center)
                        Text("This \(ThisDevice.kind) gets its own key. It can sign, but it can never be read out, not even by this app.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Space.s2)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

                switch model.stage {
                case .entering, .asking, .signingIn: asking
                case .waiting(let code, let note): waiting(code: code, note: note)
                case .approved: approved
                case .signedIn(let code): signedIn(code: code)
                case .stopped(let why): stopped(why)
                case .refusedKey: refusedKey
                }
            }
            .hairlinePage()
            // Ask to join rides above the keyboard, never under it: in the list, the link typed or pasted with the keyboard
            // up left it below the fold, under the keyboard (iOS 26.1: the tap landed on the keyboard, and nothing was
            // asked). So does the sign-in that takes its place where the field names a node that offers one.
            .safeAreaInset(edge: .bottom) {
                switch model.stage {
                case .entering, .asking, .signingIn: model.waitsForYou ? AnyView(lookUpButton) : model.offered.isEmpty ? AnyView(askButton) : AnyView(signInButtons)
                case .signedIn: carryOnButton
                default: EmptyView()
                }
            }
            .screen("join.screen")
            // Asking turning into waiting for your approval is shown moving, unless the device asks for less motion.
            .animation(reduceMotion ? nil : .default, value: model.stage)
        }
        .onChange(of: handed, initial: true) { _, link in
            if let link, model.stage == .entering { model.take(link) }
        }
        .onChange(of: model.link) { model.look() }
        #if os(iOS)
        // An invite or a Quick Connect link opened in this app (the Camera app's reading of a code, a link tapped): taken
        // as a paste is. (The Mac app hands its links over itself: `handed`.)
        .onOpenURL { url in
            if model.stage == .entering, ConnectLink.parse(url.absoluteString)?.joins == true { model.take(url.absoluteString) }
        }
        .sheet(isPresented: $scanning) { ScanSheet { model.take($0) } }
        #endif
    }

    @ViewBuilder private var asking: some View {
        Section {
            FormField("Invite link, or your node's address", text: $model.link, axis: .vertical)
                .lineLimit(2...5)
                .font(.footnote.monospaced())
                .capitals(.never)
                .autocorrectionDisabled()
                .keyboard(.url)
                .disabled(model.stage != .entering)
                .accessibilityIdentifier("invite-link")
            PasteButton(payloadType: String.self) { strings in
                model.paste(strings.first ?? "")
            }
            .disabled(model.stage != .entering)
            #if os(iOS)
            if ScanSheet.canScan {
                Button {
                    scanning = true
                } label: {
                    Label("Scan a QR code", systemImage: "qrcode.viewfinder")
                }
                .disabled(model.stage != .entering)
                .accessibilityIdentifier("join.scan")
            }
            #endif
            if let said = nodeSaid {
                said
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("join.node")
            }
        } header: {
            SectionHead("Invite or address")
        } footer: {
            PageNote("From `invincible invite --client` on your node, or from Invite a device in Invincible on another of your devices. Or your node's address, to sign in where it offers that.")
        }
        Section {
            FormField("Name", text: $model.name)
                .capitals(.words)
                .autocorrectionDisabled()
                .disabled(model.stage != .entering)
                .accessibilityIdentifier("device-name")
        } header: {
            SectionHead("Name this device")
        } footer: {
            PageNote("How it appears in your fleet's device list.")
        }
        if let problem = model.problem {
            Section {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color.danger)
                    .accessibilityIdentifier("join.problem")
            }
        }
    }

    /// What the node the field names said of signing in there, while it isn't an invite: being asked, nothing to say, or
    /// no answer. (Where it offers a sign-in, the buttons at the foot say it.)
    private var nodeSaid: AnyView? {
        guard case .node(let origin, _)? = model.target else { return nil }
        let host = Connect.place(origin)
        if model.waitsForYou {
            return AnyView(Label("A link named \(host). Nothing is asked of it until you continue.", systemImage: "link")
                .fixedSize(horizontal: false, vertical: true))
        }
        if model.looking == origin {
            return AnyView(HStack(spacing: Space.s2) {
                ProgressView()
                Text("Asking \(host) how to join…")
            })
        }
        guard let offer = model.offer, offer.origin == origin else { return nil }
        guard let methods = offer.methods else {
            return AnyView(Label("Can't reach \(host). Check the address, or paste an invite.", systemImage: "wifi.exclamationmark"))
        }
        guard methods.offered.isEmpty else { return nil }
        return AnyView(Label("\(host) offers no sign-in. Paste an invite from it instead.", systemImage: "info.circle"))
    }

    private var askButton: some View {
        Button {
            model.ask(app: app)
        } label: {
            HStack(spacing: Space.s2) {
                if model.stage == .asking { ProgressView().tint(Color.onAccent) }
                Text("Ask to join").fontWeight(.semibold)
            }
            .foregroundStyle(Prominent.label(dimmed: !(model.canAsk || model.stage == .asking)))
            .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.glassProminent)
        .disabled(!model.canAsk)
        .padding(Metrics.margin)
        .accessibilityIdentifier("ask-to-join")
    }

    /// A node a link named, not asked yet: Continue asks it how to join (the one way on at the foot).
    private var lookUpButton: some View {
        Button {
            model.lookUp()
        } label: {
            Text("Continue").fontWeight(.semibold)
                .foregroundStyle(Prominent.label())
                .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.glassProminent)
        .padding(Metrics.margin)
        .accessibilityIdentifier("join.lookup")
    }

    /// The node's sign-ins, under the node they sign in to (its host in full, wrapped, never cut), the first in the ink
    /// (the screen's one primary path), the rest quiet beneath it.
    private var signInButtons: some View {
        VStack(spacing: Space.s2) {
            if let origin = model.offer?.origin {
                Text("Sign in to \(Text(Connect.place(origin)).bold())")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("signin.node")
            }
            ForEach(Array(model.offered.enumerated()), id: \.element) { index, provider in
                let busy = model.stage == .signingIn(provider)
                let button = Button {
                    model.signIn(provider, app: app, authenticate: authenticate)
                } label: {
                    HStack(spacing: Space.s2) {
                        if busy { ProgressView().tint(index == 0 ? Color.onAccent : nil) }
                        Text("Continue with \(provider.title)").fontWeight(.semibold)
                    }
                    .foregroundStyle(index == 0 ? AnyShapeStyle(Prominent.label(dimmed: model.stage != .entering && !busy)) : AnyShapeStyle(Color.primary))
                    .frame(maxWidth: .infinity, minHeight: 34)
                }
                .disabled(model.stage != .entering)
                .accessibilityIdentifier("signin.\(provider.rawValue)")
                if index == 0 { button.buttonStyle(.glassProminent) } else { button.buttonStyle(.glass) }
            }
        }
        .padding(Metrics.margin)
    }

    /// Opens a sign-in in the system's web session (Safari's, so an account you're signed in to there is one tap), and
    /// hands back the node's answer to this app (`invincible://sso-callback?…`). Closing it is no error: it says nothing.
    private func authenticate(_ url: URL) async throws -> URL {
        do {
            return try await webSession.authenticate(using: url, callback: .customScheme(Connect.callbackScheme), additionalHeaderFields: [:])
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            throw CancellationError()
        }
    }

    private func waiting(code: String, note: String) -> some View {
        Group {
            Section {
                VStack(spacing: Space.s3) {
                    Text("Your code").font(.subheadline).foregroundStyle(.secondary)
                    Text(code)
                        .font(.system(size: 46, weight: .semibold, design: .monospaced))
                        .accessibilityLabel(code.map(String.init).joined(separator: " "))
                        .accessibilityIdentifier("pairing-code")
                    Text("On your node, approve \(Text(model.name).bold()) only if it shows this exact code: in Needs you on another device, or in the terminal running `invincible invite`.")
                        .font(.footnote)
                        .multilineTextAlignment(.center)
                    HStack(spacing: Space.s2) {
                        ProgressView()
                        Text(note)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, Space.s2)
            }
            Section {
                Button("Cancel", role: .cancel) { model.cancel() }
            }
        }
    }

    private var approved: some View {
        Section {
            Label("Approved and verified. Welcome to the fleet.", systemImage: "checkmark.shield.fill")
                .font(.headline)
        }
    }

    /// Signed in: everyday use now, and the code another device of yours approves the rest by (the web's "One more step").
    private func signedIn(code: String) -> some View {
        Section {
            VStack(spacing: Space.s3) {
                Label("Signed in and verified", systemImage: "checkmark.shield.fill").font(.headline)
                Text("This \(ThisDevice.kind) can talk to your agent and read now. To manage your fleet, its keys and how your agent works too, another device of yours must approve it.")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                Text(code)
                    .font(.system(size: 46, weight: .semibold, design: .monospaced))
                    .accessibilityLabel(code.map(String.init).joined(separator: " "))
                    .accessibilityIdentifier("signin-code")
                Text("Approve it in Needs you there, only if it shows this code, or with `invincible pairings` on your node.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, Space.s2)
        }
    }

    private var carryOnButton: some View {
        Button {
            model.carryOn(app: app)
        } label: {
            Text("Continue").fontWeight(.semibold)
                .foregroundStyle(Prominent.label())
                .frame(maxWidth: .infinity, minHeight: 34)
        }
        .buttonStyle(.glassProminent)
        .padding(Metrics.margin)
        .accessibilityIdentifier("signin.continue")
    }

    private func stopped(_ why: String) -> some View {
        Group {
            Section {
                Label("Pairing stopped", systemImage: "xmark.octagon.fill").font(.headline).foregroundStyle(Color.danger)
                Text(why)
            } footer: {
                Text("Ask for a fresh invite with `invincible invite --client`.")
            }
            Section {
                Button("Start again") { model.restart() }
            }
        }
    }

    private var refusedKey: some View {
        Group {
            Section {
                Label("This device's key isn't accepted", systemImage: "key.slash").font(.headline).foregroundStyle(Color.danger)
                Text("The fleet knows this device's key, but the node won't accept it. If it was revoked, forget the key and use a fresh invite.")
            }
            Section {
                Button("Forget this device's key", role: .destructive) { model.forgetKey(app: app) }
            }
        }
    }
}
