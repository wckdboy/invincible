import SwiftUI

/**
 * Your connectors (the PWA's Connectors): the services the primary reaches for you, each with where its key or its sign-in
 * stands; and those in the node's catalog to add, the hosted MCP servers it ships among them (core mcp-library.ts).
 * One opens to what it can do, who may use it, its key or its sign-in (Google's, Microsoft's or the MCP server's own
 * page, which comes back to your node), and to remove it.
 */
struct ConnectorsView: View {
    let session: Session
    @State private var connectors: [ConnectorView]?
    @State private var problem: String?

    private var installed: [ConnectorView] { (connectors ?? []).filter(\.installed) }
    private var catalog: [ConnectorView] { (connectors ?? []).filter { !$0.installed } }

    var body: some View {
        GroupedList {
            if let problem {
                Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
            }
            if !installed.isEmpty {
                Section(head: "Connected") {
                    ForEach(installed) { connector in
                        NavigationLink { ConnectorDetail(session: session, id: connector.id) { await load() } } label: { ConnectorRow(connector: connector) }
                    }
                }
            }
            if !catalog.isEmpty {
                Section {
                    ForEach(catalog) { connector in
                        NavigationLink { ConnectorDetail(session: session, id: connector.id) { await load() } } label: { ConnectorRow(connector: connector) }
                    }
                } header: {
                    SectionHead("Add")
                } footer: {
                    PageNote("Each reaches its service as you allow: reading, making and changing run freely, and anything sent out, pushed or deleted asks you first, but your agent's own work on GitHub, which it approves itself and says so: its pushes in the repositories you gave its agents, built where GitHub says your default branch stands, its words on its own threads, and its merge of that proven work once GitHub says the pull request is clean and its checks pass, where you leave merging on (GitHub's own page says where).")
                }
            }
        }
        .hairlinePage()
        .screen("connectors.screen")
        .placeTitle("Connectors")
        .overlay { if connectors == nil, problem == nil { ProgressView() } }
        .refreshable { await load() }
        .task { await load() }
    }

    private func load() async {
        struct Listed: Decodable { let connectors: [ConnectorView] }
        do {
            connectors = try await session.client.get("/api/connectors", as: Listed.self).connectors.sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
            problem = nil
        } catch {
            problem = "The connectors couldn't be read: \(error.localizedDescription)"
        }
    }
}

/// A connector in a line: its name, what it is for, and where its key or sign-in stands.
private struct ConnectorRow: View {
    let connector: ConnectorView

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            VStack(alignment: .leading, spacing: Space.line) {
                Text(connector.label).font(.headline)
                if let description = connector.description { Text(description).font(.subheadline).foregroundStyle(.secondary).lineLimit(2) }
            }
            Spacer(minLength: Space.s2)
            if connector.installed, let state = Connectors.state(key: connector.key, signIn: connector.oauth?.provider) {
                StateBadge(text: state.label, tone: state.tone)
            }
        }
        .padding(.vertical, Space.s1)
        .accessibilityElement(children: .combine)
    }
}

/// A state as a still dot and its word (I10: never a pill, never a colour alone; StateLabel's look): a connector's key, a
/// task's state, an agent's. Its words are its baseline, so it sits on the line of what it is beside. The ink at work
/// and for what needs you (said in its weight), grey for the rest, red only for what went wrong.
struct StateBadge: View {
    let text: String
    let tone: String
    /// Work in hand (kept for the places that pass it: every state has its dot now).
    var busy = false
    /// On the row an iPad shows selected, in the list's tint: white, as the row's words are, whatever its tone.
    var selected = false

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
            Text(text).fontWeight(strong ? .semibold : .regular)
        }
        .font(.caption)
        .foregroundStyle(color)
    }

    private var strong: Bool { tone == "needs" || tone == "warn" }

    private var color: Color {
        if selected { return .white }
        return switch StateLabel.tone(tone) {
        case .active: .primary
        case .failed: .danger
        case .quiet: .secondary
        }
    }
}

/// One connector: what it can do and who may use it, its key or its sign-in, and adding or removing it.
struct ConnectorDetail: View {
    let session: Session
    let id: String
    let changed: () async -> Void
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss
    @State private var connector: ConnectorView?
    @State private var origin = ""
    @State private var key = ""
    @State private var client = ""
    @State private var clientSecret = ""
    @State private var working = false
    @State private var problem: String?
    /// A started sign-in: Microsoft's code to type at its page, or Google's page opened; the node says when it's done.
    @State private var started: Started?
    @State private var removing = false
    /// Where its own merging stands, on GitHub's: each repository you gave an agent that this connector ships to (the team's `merging`).
    @State private var merging: [Merging]?

    /// `asked`: whose sign-in it is (an MCP server's), in the node's words, read before its page is opened.
    enum Started: Equatable { case page, asked(String, URL), code(String, URL) }
    /// A repository you gave an agent, and whether the primary merges its agents' proven work there itself (core's TeamMergeView).
    struct Merging: Decodable, Identifiable, Equatable { let repository: String; let on: Bool; var id: String { repository } }

    private var google: Bool { connector?.oauth?.provider == "google" }
    /// A hosted MCP server's own sign-in: no app of yours, its page back to your node as Google's is.
    private var mcp: Bool { connector?.oauth?.provider == "mcp" }
    private var who: String { mcp ? connector?.label ?? "it" : google ? "Google" : "Microsoft" }

    var body: some View {
        Form {
            if let connector {
                Section {
                    if let description = connector.description { Text(description) }
                    if connector.installed, let state = Connectors.state(key: connector.key, signIn: connector.oauth?.provider) {
                        HStack {
                            StateBadge(text: state.label, tone: state.tone)
                            if let account = connector.oauth?.account { Text(account).font(.footnote).foregroundStyle(.secondary) }
                        }
                        if connector.oauth == nil, let explain = Connectors.keyState[connector.key]?.explain { Text(explain).font(.footnote).foregroundStyle(.secondary) }
                    }
                    if let problem = connector.problem { Label(problem, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Color.danger) }
                }
                if !connector.installed {
                    add(connector)
                } else if connector.oauth != nil {
                    signIn(connector)
                } else if ["missing", "optional-missing", "wrong-origin"].contains(connector.key), session.can("vault:write") {
                    sealKey(connector)
                }
                if connector.access != nil || connector.private {
                    Section(head: "Who may use it") {
                        if let access = connector.access {
                            Label(access.allowed.isEmpty ? "\(Primary.name)'s alone" : "\(Primary.name)'s, and \(ListFormatter.localizedString(byJoining: access.allowed))'s", systemImage: "shield.lefthalf.filled")
                        }
                        if connector.private { Label("What it reads stays in the answer that read it: the ledger keeps no word of it, and no agent reads its calls' words.", systemImage: "eye.slash").font(.footnote) }
                    }
                }
                if let merging, !merging.isEmpty {
                    Section {
                        ForEach(merging) { entry in
                            if session.can("fleet:admin") {
                                Toggle(isOn: Binding(get: { entry.on }, set: { on in Task { await setMerging(entry.repository, on) } })) { mergingLine(entry) }
                                    .disabled(working)
                            } else {
                                mergingLine(entry)
                            }
                        }
                    } header: {
                        SectionHead("Merging")
                    } footer: {
                        PageNote("\(Primary.name) merges its agents' proven work itself where you leave it on: only its own pushes of that work, into your default branch, once GitHub says the pull request is clean and its checks pass. Off, the merge is yours.")
                    }
                }
                if !connector.tools.isEmpty {
                    Section(head: "What it can do") {
                        ForEach(connector.tools) { tool in
                            VStack(alignment: .leading, spacing: Space.line) {
                                HStack {
                                    Text(tool.name).font(.callout.monospaced())
                                    Spacer()
                                    Text(Connectors.classLine(tool)).font(.caption).foregroundStyle(tool.asks ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                                }
                                if !tool.description.isEmpty { Text(tool.description).font(.caption).foregroundStyle(.secondary).lineLimit(3) }
                            }
                        }
                    }
                }
                if connector.installed, session.can("brain:write") {
                    // In the ink: red is for what went wrong; the question that follows has the system's red.
                    Section { Button("Remove \(connector.label)…") { removing = true }.foregroundStyle(.primary) }
                }
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle(connector?.label ?? "Connector")
        .inlineTitle()
        .confirmationDialog("Remove \(connector?.label ?? "it")?", isPresented: $removing, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { Task { await remove() } }
        } message: {
            Text("\(Primary.name) can't reach it until you add it again. Its key or sign-in stays in the vault.")
        }
        .task { await load() }
        // While a sign-in is open, the node is asked again until it says you're in.
        .task(id: started) {
            guard started != nil else { return }
            for _ in 0..<200 where !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                await load()
                guard connector?.key == "ready" else { continue }
                // An MCP server's tools are listed just after you sign in: a few seconds' grace for them.
                for _ in 0..<6 where mcp && connector?.tools.isEmpty == true && !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(2))
                    await load()
                }
                started = nil
                await changed()
                return
            }
        }
    }

    @ViewBuilder private func add(_ connector: ConnectorView) -> some View {
        Section {
            if connector.needsOrigin {
                // A plain string: as a localized key, its address would be made a link drawn in the tint.
                FormField("Its address, e.g. http://homeassistant.local:8123" as String, text: $origin)
                    .keyboard(.url)
                    .capitals(.never)
                    .autocorrectionDisabled()
            }
            Button("Add \(connector.label)") { Task { await install() } }
                .disabled(working || !session.can("brain:write") || (connector.needsOrigin && origin.trimmingCharacters(in: .whitespaces).isEmpty))
        } footer: {
            if let help = connector.keyHelp {
                Text(help)
            } else if connector.kind == "mcp", let url = connector.url {
                // A plain string: as a localized key, its address would be made a link drawn in the tint.
                Text(verbatim: "Its own server, \(url.replacingOccurrences(of: "https://", with: "")), and only that. " + (connector.oauth != nil ? "You sign in as yourself next: no key and no app of yours." : "It needs no sign-in."))
            }
        }
    }

    @ViewBuilder private func signIn(_ connector: ConnectorView) -> some View {
        if mcp, connector.key != "ready" {
            // No app of yours: the primary registers itself with the server when you sign in.
            Section {
                signInButton("Sign in to \(who)")
            } footer: {
                Text("As yourself, through \(who)'s own page: no key and no app of yours. The node keeps the sign-in, sealed, and lists its tools then; nothing of it comes back to this device.")
            }
        } else if connector.key == "missing" || connector.key == "wrong-origin" {
            Section {
                FormField(google ? "1234-abc.apps.googleusercontent.com" : "00000000-0000-0000-0000-000000000000", text: $client)
                    .font(.body.monospaced())
                    .capitals(.never)
                    .autocorrectionDisabled()
                if google {
                    FormField("Its client secret", text: $clientSecret, secure: true).capitals(.never).autocorrectionDisabled()
                }
                Button("Seal the app") { Task { await sealApp() } }
                    .disabled(working || client.isEmpty || (google && clientSecret.isEmpty) || !session.can("vault:write"))
            } header: {
                Text("The app you registered with \(who)")
            } footer: {
                Text(google
                    ? "Its redirect URI is \(Connectors.callback(origin: session.node.origin)). The secret is sealed in the vault and never shown again."
                    : "An app for any organization's and personal accounts, with public client flows on. Its id is sealed in the vault.")
            }
        } else if connector.key == "ready" {
            Section {
                Button("Sign out", role: .destructive) { Task { await signOut() } }.disabled(working || !session.can("brain:write"))
            } footer: {
                Text(mcp ? "Sign in again any time." : "The app you registered stays: sign in again any time.")
            }
        } else {
            Section {
                signInButton("Sign in with \(who)")
            } footer: {
                Text("As yourself, through \(who)'s own page: the node keeps the sign-in, sealed, and nothing of it comes back to this device.")
            }
        }
    }

    /// Sign in, and what to do while it's open: finish at the page, or type the code at Microsoft's.
    @ViewBuilder private func signInButton(_ title: String) -> some View {
        Button(title) { Task { await startSignIn() } }
            .buttonStyle(.borderedProminent)
            .tint(.ink)
            .disabled(working || !session.can("brain:write"))
        switch started {
        case .page:
            Text("Finish in the page that opened: choose your account and allow it. This page says when you're signed in.").font(.footnote)
        case .asked(let said, let url):
            VStack(alignment: .leading, spacing: Space.s2) {
                Text(said).font(.footnote)
                Button("Continue to \(url.host() ?? "its page")") {
                    started = .page
                    openURL(url)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        case .code(let code, let url):
            VStack(alignment: .leading, spacing: Space.s2) {
                Text("Open \(url.host() ?? url.absoluteString), sign in, and type this code:").font(.footnote)
                HStack {
                    Text(code).font(.title2.monospaced().weight(.semibold)).textSelection(.enabled)
                    Spacer()
                    Button("Copy") { Pasteboard.copy(code) }.buttonStyle(.bordered).controlSize(.small)
                    Button("Open") { openURL(url) }.buttonStyle(.bordered).controlSize(.small)
                }
            }
        case nil:
            EmptyView()
        }
    }

    @ViewBuilder private func sealKey(_ connector: ConnectorView) -> some View {
        Section {
            FormField("Paste its key", text: $key, secure: true).capitals(.never).autocorrectionDisabled()
            Button("Seal it") { Task { await seal() } }.disabled(working || key.isEmpty || connector.secret == nil)
        } header: {
            Text("Its key")
        } footer: {
            Text(connector.keyHelp ?? "Sealed for your full nodes, pinned to \(connector.label)'s own address, never shown again.")
        }
    }

    private func load() async {
        struct Listed: Decodable { let connectors: [ConnectorView] }
        do {
            let all = try await session.client.get("/api/connectors", as: Listed.self).connectors
            connector = all.first { $0.id == id }
            // GitHub's: where its own merging stands, for the repositories this connector ships to (one more owner's
            // own connector, github-<owner>, ships to that owner's; GitHub's to the rest).
            if id == "github" || id.hasPrefix("github-"), session.can("chat") {
                struct Team: Decodable { var merging: [Merging]? }
                let owners = Set(all.filter { $0.installed && $0.id.hasPrefix("github-") }.map { String($0.id.dropFirst("github-".count)) })
                merging = (try? await session.client.get("/api/team", as: Team.self))?.merging?.filter { entry in
                    let owner = String(entry.repository.prefix { $0 != "/" })
                    return id == "github" ? !owners.contains(owner) : id == "github-\(owner)"
                }
            }
        } catch {
            problem = error.localizedDescription
        }
    }

    @ViewBuilder private func mergingLine(_ entry: Merging) -> some View {
        VStack(alignment: .leading, spacing: Space.line) {
            Text(entry.repository).font(.callout.monospaced())
            Text(entry.on ? "Merges itself" : "Off: the merge is yours").font(.caption).foregroundStyle(.secondary)
        }
    }

    /// Your switch for its own merging in a repository (`POST /api/team/merge`, yours alone: fleet:admin).
    private func setMerging(_ repository: String, _ on: Bool) async {
        struct Merge: Encodable { let repository: String; let on: Bool }
        await run { _ = try await session.client.post("/api/team/merge", Merge(repository: repository, on: on), as: JSONValue.self) }
    }

    /// One request, its failure said, then the connector as the node has it now.
    private func run(_ request: () async throws -> Void) async {
        working = true
        defer { working = false }
        do {
            try await request()
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
        await load()
        await changed()
    }

    private func install() async {
        struct Add: Encodable { let id: String; let origin: String? }
        let address = origin.trimmingCharacters(in: .whitespacesAndNewlines)
        await run { _ = try await session.client.post("/api/connectors", Add(id: id, origin: address.isEmpty ? nil : address), as: JSONValue.self) }
    }

    private func remove() async {
        struct Remove: Encodable { let id: String }
        await run { _ = try await session.client.post("/api/connectors/remove", Remove(id: id), as: JSONValue.self) }
        dismiss()
    }

    private func seal() async {
        guard let secret = connector?.secret else { return }
        let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
        // Cleared before anything is sent: never shown back.
        key = ""
        struct Secret: Encodable { let name: String; let value: String; let provider: String }
        await run { _ = try await session.client.post("/api/secrets", Secret(name: secret, value: value, provider: id), as: JSONValue.self) }
    }

    private func sealApp() async {
        struct App: Encodable { let connector: String; let client: String; let secret: String? }
        let app = App(connector: id, client: client.trimmingCharacters(in: .whitespacesAndNewlines), secret: google ? clientSecret.trimmingCharacters(in: .whitespacesAndNewlines) : nil)
        clientSecret = ""
        await run { _ = try await session.client.post("/api/oauth/app", app, as: JSONValue.self) }
    }

    private func startSignIn() async {
        struct Start: Encodable { let connector: String; let redirect: String? }
        struct Started: Decodable { let flow: String; let url: String; let code: String?; let said: String? }
        working = true
        defer { working = false }
        do {
            let answer = try await session.client.post("/api/oauth/start", Start(connector: id, redirect: google || mcp ? Connectors.callback(origin: session.node.origin) : nil), as: Started.self)
            guard let url = URL(string: answer.url), ["https", "http"].contains(url.scheme ?? "") else { problem = "The node gave no page to sign in at."; return }
            if answer.flow == "device", let code = answer.code {
                started = .code(code, url)
            } else if let said = answer.said {
                started = .asked(said, url)
            } else {
                // Google's (or the MCP server's) own page, in Safari: it comes back to your node, which says when you're in.
                started = .page
                openURL(url)
            }
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func signOut() async {
        struct Out: Encodable { let connector: String }
        await run { _ = try await session.client.post("/api/oauth/signout", Out(connector: id), as: JSONValue.self) }
    }
}
