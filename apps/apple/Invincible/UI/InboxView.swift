import SwiftUI

/// What needs you, every one (the PWA's Inbox; I10: Home's own rows, in full): each decision with its one answer in
/// place, the rest a swipe away, the whole of it a tap (its card, or its task), counted as Home counts them; then what
/// was noticed for you, news counted nowhere, each yours to dismiss or keep. Nothing here happens without your say.
struct InboxView: View {
    let session: Session
    @State private var desk = DecisionDesk()
    /// An approval its notification's Approve opened: its card, its yes given behind Face ID.
    @State private var open: ActionView?
    @Environment(\.openPlace) private var openPlace

    var body: some View {
        List {
            if let work = session.attended {
                let decisions = desk.decisions(session, work) { openPlace?($0) }
                if !decisions.isEmpty {
                    Section {
                        ForEach(decisions) { decision in DecisionRow(decision: decision, busy: desk.busy.contains(decision.id)) }
                    } header: {
                        // (Decisions: the page is called Needs you already.)
                        SectionHead(title: "Decisions", count: session.needsYou, strong: true)
                    } footer: {
                        PageNote("Nothing leaves until you approve it. Unanswered, it's a no.").padding(.top, Space.s1)
                    }
                }
            }
            let news = desk.news(session)
            if !news.isEmpty {
                Section {
                    ForEach(news) { item in DecisionRow(decision: item, busy: desk.busy.contains(item.id)) }
                } header: {
                    SectionHead("Noticed")
                } footer: {
                    PageNote("What your rules and the heartbeat told you, and what \(Primary.name) noticed about you. News: counted nowhere, and one you dismiss stays quiet until it changes.").padding(.top, Space.s1)
                }
            }
            // The approvals sent or failed lately, each its receipt (Receipts): what it did and to what, who asked, who
            // approved it, what came back. Counted nowhere.
            let recent = Self.recent(session)
            if !recent.isEmpty {
                Section {
                    ForEach(recent, id: \.action.id) { item in
                        ReceiptCard(receipt: item.receipt, whole: item.action.receipt)
                            .listRowSeparator(.hidden)
                            .listRowInsets(EdgeInsets(top: Space.s1, leading: Metrics.margin, bottom: Space.s1, trailing: Metrics.margin))
                    }
                } header: {
                    SectionHead("Recent decisions")
                }
            }
        }
        .hairlinePage()
        .overlay {
            if !session.inboxLoaded {
                ProgressView()
            } else if session.inboxCount == 0, Self.recent(session).isEmpty {
                ContentUnavailableView("Nothing needs you", systemImage: "checkmark.circle", description: Text("Approvals, keys \(Primary.name) asks for, devices asking to join, its asks to use a Mac, loops it drafted and connectors asked for wait here, each with its answer in place."))
            }
        }
        .screen("needs.screen")
        .placeTitle("Needs you")
        .refreshable { await session.refresh() }
        .modifier(DecisionDeskSheets(desk: desk, session: session))
        .sheet(item: $open) { action in ApprovalSheet(session: session, action: action, guarded: true) }
        // The devices its receipts were answered from, by the fleet's names (Session.knowDevices: once, only where one is).
        .task(id: Self.recent(session).compactMap(\.action.decidedVia)) { await session.knowDevices(Self.recent(session).compactMap(\.action.decidedVia)) }
        // An approval its notification's Approve asked to see: its card, once Needs you has it, its yes behind Face ID.
        .task(id: session.approvalToOpen) {
            guard let id = session.approvalToOpen else { return }
            if !session.waiting.contains(where: { $0.id == id }) { await session.reread(["actions"], force: true) }
            session.approvalToOpen = nil
            guard let action = session.waiting.first(where: { $0.id == id }) else { return }
            open = action
        }
    }
}

extension InboxView {
    /// The approvals sent or failed, in the order the node lists them, ten at most, each with its receipt.
    static func recent(_ session: Session) -> [(action: ActionView, receipt: Receipts.Receipt)] {
        let names = Dictionary((session.team?.agents ?? []).map { ($0.id, $0.name) }) { first, _ in first }
        return session.actions.lazy.compactMap { action in
            Receipts.action(action, device: { Receipts.device($0, names: session.deviceNames, own: session.whoami?.device, kind: ThisDevice.kind) }, agent: { names[$0] }).map { (action, $0) }
        }
        .prefix(10)
        .map(\.self)
    }
}

extension View {
    /// How an item leaves the Inbox, in its row's own word (Dismiss, Decline, Drop, Not now, End now): a swipe on an iPhone
    /// or an iPad, a right click on a Mac. Never a yes: letting anything in or out stays a deliberate press.
    @ViewBuilder
    func inboxSwipe(_ title: String, systemImage: String = "xmark", when allowed: Bool = true, action: @escaping () -> Void) -> some View {
        if allowed {
            #if os(iOS)
            swipeActions(edge: .trailing, allowsFullSwipe: true) {
                // In red, as a swipe that takes a row away is on an iPhone (a row's own tint would make it ink).
                Button(role: .destructive, action: action) { Label(title, systemImage: systemImage) }
                    .tint(Color.danger)
            }
            #else
            contextMenu {
                Button(role: .destructive, action: action) { Label(title, systemImage: systemImage) }
            }
            #endif
        } else {
            self
        }
    }
}

/// A row of what needs you, whole (in its sheet): what it is about, in the secondary ink (red is for what went wrong, and
/// none of these did), in a column of its own, and everything else beside it, so every row's words start at one edge
/// whatever its icon.
struct InboxRow<Content: View>: View {
    let symbol: String
    /// It opens: a chevron at its end, as a row that leads somewhere has.
    var opens = false
    @ViewBuilder let content: Content

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.s3) {
            Image(systemName: symbol)
                .foregroundStyle(.secondary)
                .frame(width: Metrics.iconColumn)
            VStack(alignment: .leading, spacing: Space.s3) { content }
                .frame(maxWidth: .infinity, alignment: .leading)
            if opens {
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
        }
        .padding(.vertical, Space.s1)
    }
}

/// The buttons a row of the Inbox answers with: side by side, or one above the other when the words are too big for that.
struct InboxButtons<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.s3) { content }
            VStack(alignment: .leading, spacing: Space.s2) { content }
        }
    }
}

/// An approval in a line: what it calls, why, who asked, and until when.
struct ApprovalRow: View {
    let action: ActionView

    var body: some View {
        InboxRow(symbol: Approval.symbol(action.kind), opens: true) {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text("\(action.connector).\(action.tool)").font(.headline.monospaced())
                if let why = action.why, !why.isEmpty { Text(why).font(.subheadline) }
                // Its time left counts down: in figures of one width, so the line doesn't shift as it does.
                Text("Asked by \(Approval.askedBy(action.by)) · expires in \(Text(Date(timeIntervalSince1970: action.expires / 1000), style: .relative))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The changes an approval would send (its kept work's changes.patch), to read before you answer.
struct KeptChanges: View {
    let session: Session
    let artifact: String
    @State private var text: String?
    @State private var problem: String?
    /// More than this is cut: a patch that big is read in full from Artifacts.
    private static let shown = 200_000

    var body: some View {
        Group {
            if let text { CodeLines(text: text, lang: "diff") }
            else if let problem { ContentUnavailableView("Couldn't read the changes", systemImage: "exclamationmark.triangle", description: Text(problem)) }
            else { ProgressView() }
        }
        .navigationTitle("The changes")
        .inlineTitle()
        .task { await load() }
    }

    private func load() async {
        struct Ask: Encodable { let id: String; let path: String }
        do {
            let data = try await session.client.bytes("/api/artifacts/file", Ask(id: artifact, path: "changes.patch"))
            let start = String(decoding: data.prefix(Self.shown), as: UTF8.self)
            text = data.count > Self.shown ? start + "\n… (cut here: \(data.count) bytes in all, in \(artifact))" : start
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// An approval in full: what it sends and where, who asked and why. Approving asks once more, and a delete is approved
/// only by typing what it deletes.
struct ApprovalSheet: View {
    let session: Session
    let action: ActionView
    /// Opened from its notification's Approve: the yes is given behind Face ID (or the passcode), the request in front of
    /// you (your word, 25 November 2026).
    var guarded = false
    @Environment(\.dismiss) private var dismiss
    @State private var confirming = false
    @State private var typed = ""
    @State private var busy = false
    @State private var problem: String?
    /// Your own words in its texts, before your yes: what you've typed, by argument.
    @State private var editing = false
    @State private var drafts: [String: String] = [:]

    private var destructive: Bool { action.kind == "delete" }
    private var node: String { session.nodeName(of: action.node) }
    /// The texts it carries, which you may change before your yes (never a delete's: what it deletes is typed to approve it).
    private var texts: [String: String] {
        guard !destructive else { return [:] }
        return action.args.compactMapValues { if case .string(let text) = $0 { text } else { nil } }
    }
    /// Only what you changed goes.
    private var edits: [String: String] { drafts.filter { texts[$0.key] != nil && texts[$0.key] != $0.value } }

    var body: some View {
        NavigationStack {
            GroupedList {
                Section {
                    Label {
                        VStack(alignment: .leading, spacing: Space.s1) {
                            Text("\(action.connector).\(action.tool)").font(.headline.monospaced())
                            Text(Approval.classLine(action.kind)).font(.subheadline).foregroundStyle(.secondary)
                        }
                    } icon: {
                        Image(systemName: Approval.symbol(action.kind)).foregroundStyle(.secondary)
                    }
                    if let why = action.why, !why.isEmpty { Text(why) }
                }
                if !action.args.isEmpty {
                    Section {
                        ForEach(action.args.keys.sorted(), id: \.self) { key in
                            VStack(alignment: .leading, spacing: Space.s1) {
                                Text(key).font(.caption.monospaced()).foregroundStyle(.secondary)
                                if editing, let text = texts[key] {
                                    TextField(key, text: Binding(get: { drafts[key] ?? text }, set: { drafts[key] = $0 }), axis: .vertical)
                                        .font(.body.monospaced())
                                        .lineLimit(2...12)
                                } else {
                                    Text(drafts[key] ?? action.args[key]?.text ?? "").font(.body.monospaced()).textSelection(.enabled)
                                }
                            }
                        }
                    } header: {
                        Text("What it sends")
                    } footer: {
                        if !edits.isEmpty { Text("Your version is what \(node) sends. The request as it was asked is declined, saying which it became.") }
                    }
                }
                if let work = Approval.work(action.args) {
                    Section {
                        NavigationLink { KeptChanges(session: session, artifact: work) } label: { Label("Read the changes", systemImage: "doc.plaintext") }
                    } footer: {
                        Text("The work this sends, kept with its SHA-256s: what changes.patch says it changes.")
                    }
                }
                Section {
                    LabeledContent("Where it goes") { Text(action.target).font(.footnote.monospaced()).multilineTextAlignment(.trailing) }
                    LabeledContent("Asked by", value: Approval.askedBy(action.by))
                    LabeledContent("Sent from", value: node)
                    LabeledContent("Expires in") { Text(Date(timeIntervalSince1970: action.expires / 1000), style: .relative).monospacedDigit() }
                }
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
                }
                if !session.can("fleet:admin") {
                    Section { Text("This device can't answer approvals (it has no fleet:admin scope).").foregroundStyle(.secondary) }
                }
            }
            .screen("approval.card")
            .navigationTitle(destructive ? "Delete?" : "Send?")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                if session.can("fleet:admin") && !texts.isEmpty {
                    ToolbarItem(placement: .primaryAction) { Button(editing ? "Done" : "Edit") { editing.toggle() } }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if session.can("fleet:admin") {
                    HStack(spacing: Space.s3) {
                        Button(role: .destructive) {
                            Task { await decide(false) }
                        } label: {
                            Text("Decline").frame(maxWidth: .infinity, minHeight: 34)
                        }
                        .buttonStyle(.glass)
                        Button {
                            typed = ""
                            confirming = true
                        } label: {
                            Text(destructive ? "Approve delete…" : "Approve…").fontWeight(.semibold).foregroundStyle(Prominent.label()).frame(maxWidth: .infinity, minHeight: 34)
                        }
                        .buttonStyle(.glassProminent)
                    }
                    .disabled(busy)
                    .padding(Metrics.margin)
                }
            }
            .alert(destructive ? "Approve this delete?" : edits.isEmpty ? "Approve and send?" : "Approve and send as edited?", isPresented: $confirming) {
                if destructive {
                    TextField(Approval.deleteName(connector: action.connector, tool: action.tool, target: action.target, args: action.args), text: $typed)
                        .capitals(.never)
                        .autocorrectionDisabled()
                }
                Button(destructive ? "Approve delete" : edits.isEmpty ? "Approve and send" : "Approve and send as edited", role: destructive ? .destructive : nil) {
                    Task {
                        if guarded {
                            if let refused = await DeviceOwner.confirm("Approve \(action.connector).\(action.tool)") {
                                problem = refused
                                return
                            }
                        }
                        await decide(true)
                    }
                }
                .disabled(destructive && typed != Approval.deleteName(connector: action.connector, tool: action.tool, target: action.target, args: action.args))
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(destructive
                    ? "\(node) deletes \(action.target) once, as soon as you approve. It can't be brought back. Type its name to approve."
                    : "\(node) sends \(edits.isEmpty ? "it" : "your version") to \(action.target) once, as soon as you approve. It can't be called back, and if it fails it isn't retried.")
            }
        }
        .sheetSize(width: 560, height: 600)
    }

    private func decide(_ approve: Bool) async {
        busy = true
        defer { busy = false }
        do {
            try await session.decide(action, approve: approve, edits: approve && !edits.isEmpty ? edits : nil)
            dismiss()
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// A key the primary asked for: what for, and a secure field that seals it into the vault from here.
struct KeyRequestRow: View {
    let session: Session
    let request: SecretRequestView
    @State private var value = ""
    @State private var sealing = false
    @State private var dismissing = false
    @State private var problem: String?

    var body: some View {
        InboxRow(symbol: "key.fill") {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text("\(Primary.name) asks for \(Text(request.name).font(.body.monospaced()).bold())")
                Text(request.purpose).font(.subheadline)
                if let asked = hlcDate(request.requestedAt) {
                    Text("Asked \(Text(asked, style: .relative)) ago").font(.caption).foregroundStyle(.secondary).monospacedDigit()
                }
            }
            if session.can("vault:write") {
                HStack(spacing: Space.s2) {
                    // (No password content type: an API key is no password of yours for AutoFill to keep. iOS still
                    // offers its Passwords bar on any secure field.)
                    FormField("Paste the key", text: $value, secure: true)
                        .capitals(.never)
                        .autocorrectionDisabled()
                        .quietField()
                        .submitLabel(.done)
                        .onSubmit(seal)
                        .accessibilityIdentifier("key-\(request.name)")
                    Button(action: seal) {
                        Group {
                            if sealing { ProgressView().tint(Color.onAccent) } else { Text("Seal").fontWeight(.semibold).foregroundStyle(Prominent.label(dimmed: value.isEmpty)) }
                        }
                        .frame(maxHeight: .infinity)
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(value.isEmpty || sealing)
                }
                .fixedSize(horizontal: false, vertical: true)
                // One that no longer matters, or that you won't give.
                Button("Dismiss") { Task { await dismiss() } }
                    .buttonStyle(.glass)
                    .disabled(dismissing || sealing)
                    .accessibilityLabel("Dismiss: \(request.name)")
            } else {
                Text("This device can't fill key requests (it has no vault:write scope).").font(.footnote).foregroundStyle(.secondary)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe("Dismiss", when: session.can("vault:write")) { Task { await dismiss() } }
    }

    private func dismiss() async {
        dismissing = true
        defer { dismissing = false }
        do {
            try await session.dismiss(request)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func seal() {
        let key = value.trimmingCharacters(in: .whitespacesAndNewlines)
        // The field is cleared before anything is sent: the key is never shown back.
        value = ""
        guard !key.isEmpty, !sealing else { return }
        sealing = true
        problem = nil
        Task {
            defer { sealing = false }
            do {
                try await session.seal(request, value: key)
            } catch {
                problem = "\(error.localizedDescription). Paste it again."
            }
        }
    }
}

/// A fact about you it proposed: keep it as it put it, or in your words, or drop it.
struct FactRow: View {
    let session: Session
    let fact: Fact
    @State private var rewording = false
    @State private var words = ""
    @State private var problem: String?

    var body: some View {
        InboxRow(symbol: "person.text.rectangle") {
            Text(fact.text)
            if session.can("mind:write") {
                InboxButtons {
                    Button {
                        Task { await act { try await session.keep(fact) } }
                    } label: {
                        Text("Keep").fontWeight(.semibold).foregroundStyle(Prominent.label())
                    }
                    .buttonStyle(.glassProminent)
                    Button("In my words") {
                        words = fact.text
                        rewording = true
                    }
                    .buttonStyle(.glass)
                    Button("Drop", role: .destructive) { Task { await act { try await session.drop(fact) } } }
                        .buttonStyle(.glass)
                }
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe("Drop", systemImage: "trash", when: session.can("mind:write")) { Task { await act { try await session.drop(fact) } } }
        .alert("In your words", isPresented: $rewording) {
            TextField("About you", text: $words)
            Button("Keep") {
                let said = words.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !said.isEmpty else { return }
                Task { await act { try await session.keep(fact, text: said) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("It goes with every answer it gives.")
        }
    }

    private func act(_ work: () async throws -> Void) async {
        do {
            try await work()
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// Something the node noticed for you: what it is, in the node's words (a command as written), where it came from and
/// when; yours to dismiss.
struct NoticeRow: View {
    let session: Session
    let notice: NoticeView
    @State private var dismissing = false
    @State private var problem: String?

    var body: some View {
        InboxRow(symbol: Notices.symbol(notice)) {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text(notice.title).font(.headline)
                ForEach(Array(notice.body.split(separator: "\n").enumerated()), id: \.offset) { _, line in
                    if line.hasPrefix("$ ") {
                        Text(line).font(.footnote.monospaced()).textSelection(.enabled)
                    } else {
                        Text(line).font(.subheadline)
                    }
                }
                Text("\(Notices.from(notice.source)) · \(Text(Date(timeIntervalSince1970: notice.at / 1000), style: .relative)) ago")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            if session.can("fleet:admin") {
                Button("Dismiss") {
                    Task { await dismiss() }
                }
                .buttonStyle(.glass)
                .disabled(dismissing)
                .accessibilityLabel("Dismiss: \(notice.title)")
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe("Dismiss", when: session.can("fleet:admin")) { Task { await dismiss() } }
    }

    private func dismiss() async {
        dismissing = true
        defer { dismissing = false }
        do {
            try await session.dismiss(notice)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// A loop it drafted when you asked for one in a chat (the PWA's loopDraftCard): what it is, when it runs and where,
/// what it runs and what else wakes it (Loops, the PWA's words), why, and whether it replaces one of yours; then Add
/// loop or Dismiss. It runs nothing until you add it. A loop a webhook wakes comes back with its secret, said this once:
/// its sheet holds it until you're done.
struct LoopDraftRow: View {
    let session: Session
    let draft: LoopDraftView
    @Binding var holding: Bool
    /// Its webhook's secret, once it was added (said this once): its sheet's Done, at the top, closes it.
    @Binding var secret: String?
    @State private var busy = false
    @State private var problem: String?

    private var when: String {
        draft.schedule == "never" ? "Only when woken" : "\(draft.schedule)\(draft.tz != "UTC" ? " (\(draft.tz))" : "")"
    }

    var body: some View {
        InboxRow(symbol: "repeat") {
            // Said this once, so first: in view as the sheet stands, under its Done.
            if let secret {
                VStack(alignment: .leading, spacing: Space.s1) {
                    Text("Its webhook's secret, shown this once. Keep it where the sender keeps its keys; a new one, from the loop on a computer, retires it.").font(.footnote)
                    Text(secret).font(.callout.monospaced()).textSelection(.enabled).accessibilityIdentifier("loop.secret")
                }
            }
            VStack(alignment: .leading, spacing: Space.s1) {
                Text(draft.label ?? draft.name).font(.headline)
                if draft.label != nil { Text(draft.name).font(.caption.monospaced()).foregroundStyle(.secondary) }
                Text("\(when)\(draft.on.map { " on \($0)" } ?? "")").font(.subheadline.monospaced())
                Text(Loops.describeTask(draft.task)).font(.subheadline)
                let wakes = Loops.describeWakes(draft.wakes, cooldownMs: draft.cooldownMs)
                if !wakes.isEmpty { Text(wakes).font(.subheadline) }
                if let why = draft.why, !why.isEmpty { Text(why).font(.subheadline).foregroundStyle(.secondary) }
                if draft.replaces { Text("Adding it replaces your loop \(draft.name).").font(.footnote).foregroundStyle(Color.danger) }
                Text("Drafted by \(draft.by == "primary" ? Primary.name : draft.by) · \(Text(Date(timeIntervalSince1970: draft.at / 1000), style: .relative)) ago")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            // Once it's added, what's left is its secret, above, and the sheet's Done.
            if secret == nil, session.can("brain:write") {
                InboxButtons {
                    Button("Dismiss") { Task { await act { try await session.dismiss(draft) } } }
                        .buttonStyle(.glass)
                        .disabled(busy)
                    Button {
                        Task {
                            await act {
                                holding = true
                                let said = try await session.add(draft)
                                if let said { secret = said } else { holding = false }
                            }
                        }
                    } label: {
                        Text(draft.replaces ? "Add, replacing yours" : "Add loop").fontWeight(.semibold).foregroundStyle(Prominent.label())
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(busy)
                }
            } else if secret == nil {
                Text("This device can't add a loop (it has no brain:write scope).").font(.footnote).foregroundStyle(.secondary)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
    }

    private func act(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
            problem = nil
        } catch {
            holding = false
            problem = error.localizedDescription
        }
    }
}

/// A connector it or an agent asked for (the PWA's connectorRequestCard): who asked and why. One that's its alone,
/// installed, it lets the asker use (Allow); one it doesn't have is added from Connectors; or it's dismissed. Asking
/// installs nothing.
struct ConnectorRequestRow: View {
    let session: Session
    let request: ConnectorRequestView
    @State private var busy = false
    @State private var problem: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openPlace) private var openPlace

    private var name: String { request.label ?? request.connector }

    var body: some View {
        InboxRow(symbol: "powerplug") {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text(request.access ? "\(request.by) asks to use \(name)" : "\(request.by) asks for \(name)").font(.headline)
                Text(request.why).font(.subheadline)
                Text(request.access ? "\(name) is \(Primary.name)'s alone: allowed, \(request.by) may read it too, until you stop it." : "Asking installs nothing: it waits for you to add it.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text("Asked \(Text(Date(timeIntervalSince1970: request.at / 1000), style: .relative)) ago")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            if session.can("brain:write") {
                InboxButtons {
                    Button("Dismiss") { Task { await act { try await session.dismiss(request) } } }
                        .buttonStyle(.glass)
                        .disabled(busy)
                    if request.access {
                        Button {
                            Task { await act { try await session.allow(request) } }
                        } label: {
                            Text("Allow \(request.by)").fontWeight(.semibold).foregroundStyle(Prominent.label())
                        }
                        .buttonStyle(.glassProminent)
                        .disabled(busy)
                    } else if let openPlace {
                        Button("Add it in Connectors") {
                            dismiss()
                            openPlace(.connectors)
                        }
                        .buttonStyle(.glass)
                    }
                }
            } else {
                Text("This device can't answer it (it has no brain:write scope).").font(.footnote).foregroundStyle(.secondary)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
    }

    private func act(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// Its ask to use a Mac itself (docs/MAC.md, M4), or its session there: what for (its words), for how long, and your
/// answer; while it runs, watching it and ending it.
/// An MCP server's question, mid-call: its words, quoted as its own, a field for each thing it asks, then Send or No.
struct QuestionRow: View {
    let session: Session
    let question: QuestionView
    @State private var texts: [String: String] = [:]
    @State private var yeses: [String: Bool] = [:]
    @State private var picked: [String: Set<String>] = [:]
    @State private var problem: String?
    @State private var sending = false

    var body: some View {
        InboxRow(symbol: "questionmark.bubble") {
            Text("\(question.label) asks you").font(.headline)
            Text(question.message).font(.subheadline)
            ForEach(question.fields, id: \.name) { field in
                VStack(alignment: .leading, spacing: Space.s1) {
                    input(field)
                    if let description = field.description { Text(description).font(.caption).foregroundStyle(.secondary) }
                }
            }
            Text("Its call waits for your answer until \(Text(Date(timeIntervalSince1970: question.expires / 1000), style: .time)). A service's own form: never a password or a key.")
                .font(.footnote).foregroundStyle(.secondary)
            if let problem { Text(problem).font(.footnote).foregroundStyle(Color.danger) }
            if session.can("fleet:admin") {
                InboxButtons {
                    Button("No") { Task { await send(false) } }.buttonStyle(.bordered)
                    Button("Send") { Task { await send(true) } }.buttonStyle(.borderedProminent)
                }
                .disabled(sending)
            }
        }
        .onAppear(perform: fillDefaults)
    }

    @ViewBuilder private func input(_ field: QuestionField) -> some View {
        let label = field.required ? field.title : "\(field.title) (optional)"
        switch field.kind {
        case "yes-no":
            Toggle(label, isOn: Binding(get: { yeses[field.name] ?? false }, set: { yeses[field.name] = $0 }))
        case "one":
            Picker(label, selection: Binding(get: { texts[field.name] ?? "" }, set: { texts[field.name] = $0 })) {
                Text("Choose…").tag("")
                ForEach(field.options ?? [], id: \.value) { Text($0.title).tag($0.value) }
            }
        case "many":
            Text(label).font(.subheadline)
            ForEach(field.options ?? [], id: \.value) { option in
                Toggle(option.title, isOn: Binding(get: { picked[field.name]?.contains(option.value) ?? false }, set: { on in
                    var chosen = picked[field.name] ?? []
                    if on { chosen.insert(option.value) } else { chosen.remove(option.value) }
                    picked[field.name] = chosen
                }))
            }
        case "number":
            TextField(label, text: Binding(get: { texts[field.name] ?? "" }, set: { texts[field.name] = $0 })).keyboard(.decimal)
        default:
            TextField(label, text: Binding(get: { texts[field.name] ?? "" }, set: { texts[field.name] = $0 }))
                .capitals(.never)
                .autocorrectionDisabled()
        }
    }

    /// What the server suggested, filled in once.
    private func fillDefaults() {
        for field in question.fields where texts[field.name] == nil && yeses[field.name] == nil && picked[field.name] == nil {
            switch field.default {
            case .string(let text): texts[field.name] = text
            case .number(let number): texts[field.name] = number.rounded() == number ? String(Int(number)) : String(number)
            case .bool(let yes): yeses[field.name] = yes
            case .array(let values): picked[field.name] = Set(values.compactMap { value -> String? in
                if case .string(let text) = value { return text }
                return nil
            })
            default: break
            }
        }
    }

    private func send(_ accept: Bool) async {
        var content: [String: QuestionAnswer] = [:]
        for field in question.fields {
            let text = (texts[field.name] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            switch field.kind {
            case "yes-no": content[field.name] = .yes(yeses[field.name] ?? false)
            case "many": if let chosen = picked[field.name], !chosen.isEmpty { content[field.name] = .several(chosen.sorted()) }
            case "number":
                guard !text.isEmpty else { continue }
                guard let number = Double(text.replacingOccurrences(of: ",", with: ".")) else { problem = "\(field.title): a number is needed."; return }
                content[field.name] = .number(number)
            default: if !text.isEmpty { content[field.name] = .text(text) }
            }
        }
        sending = true
        defer { sending = false }
        do {
            try await session.answer(question: question, accept: accept, content: content)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

struct ScreenSessionRow: View {
    let session: Session
    let screen: ScreenSessionView
    @State private var confirming = false
    @State private var problem: String?

    private func clock(_ ms: Double) -> Text {
        Text(Date(timeIntervalSince1970: ms / 1000), style: .time)
    }

    var body: some View {
        InboxRow(symbol: "desktopcomputer") {
            VStack(alignment: .leading, spacing: Space.s1) {
                Text(screen.state == "allowed" ? "\(Primary.name) is using \(screen.nodeName) itself" : "\(Primary.name) asks to use \(screen.nodeName) itself").font(.headline)
                Text(screen.why).font(.subheadline)
                Group {
                    if screen.state == "allowed", let until = screen.until {
                        Text("Until \(clock(until)), or until you end it.")
                    } else {
                        Text("For \(screen.minutes) minutes, if you let it. Answer by \(clock(screen.answerBy)).")
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            if session.can("fleet:admin") {
                InboxButtons {
                    if screen.state == "allowed" {
                        NavigationLink {
                            AgentScreenView(session: session, of: .mac(node: screen.node, name: screen.nodeName))
                        } label: {
                            Text("Watch")
                        }
                        .buttonStyle(.glass)
                        Button("End now", role: .destructive) { Task { await act { try await session.end(screen: screen) } } }
                            .buttonStyle(.glass)
                    } else {
                        Button("Not now") { Task { await act { try await session.decide(screen: screen, allow: false) } } }
                            .buttonStyle(.glass)
                        Button {
                            confirming = true
                        } label: {
                            Text("Let it…").fontWeight(.semibold).foregroundStyle(Prominent.label())
                        }
                        .buttonStyle(.glassProminent)
                    }
                }
            } else {
                Text("This device can't answer (it has no fleet:admin scope).").font(.footnote).foregroundStyle(.secondary)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe(screen.state == "allowed" ? "End now" : "Not now", systemImage: screen.state == "allowed" ? "stop.fill" : "xmark", when: session.can("fleet:admin")) {
            Task {
                await act {
                    if screen.state == "allowed" { try await session.end(screen: screen) } else { try await session.decide(screen: screen, allow: false) }
                }
            }
        }
        .alert("Let \(Primary.name) use \(screen.nodeName) itself?", isPresented: $confirming) {
            Button("Let it, for \(screen.minutes) minutes") { Task { await act { try await session.decide(screen: screen, allow: true) } } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("For \(screen.minutes) minutes from now it sees its screen, uses its apps and runs commands as its user, held to your rules. That account holds the node's keys: let it only for work you want done that way.")
        }
    }

    private func act(_ work: () async throws -> Void) async {
        do {
            try await work()
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// A device asking to join: its name and the code it shows. Let it in only if the codes match. Or a device in the fleet by
/// signing in (Easy Connect) that asks for the rest, in core's words (SignInAsk): what approving gives it and its code,
/// Approve only where this device holds every scope it asks for (the node refuses the rest, and says why in its words).
struct JoinRequestRow: View {
    let session: Session
    let pairing: PairingView
    @State private var confirming = false
    @State private var problem: String?

    var body: some View {
        if let ask = pairing.signInAsk(holds: session.whoami?.scopes) {
            signedIn(ask)
        } else {
            joining
        }
    }

    private func signedIn(_ ask: SignInAsk) -> some View {
        InboxRow(symbol: pairing.symbol) {
            // (Its title, ask.title, is the sheet's.)
            Text(ask.approving).font(.subheadline).accessibilityIdentifier("pairing.asks")
            HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                Text("Its code").font(.subheadline).foregroundStyle(.secondary)
                Text(pairing.sas).font(.system(.title, design: .monospaced).weight(.semibold))
            }
            if session.can("fleet:admin") {
                if ask.mayApprove {
                    Text(ask.codeLine).font(.footnote).foregroundStyle(.secondary)
                    InboxButtons {
                        Button("Decline", role: .destructive) { Task { await answer(false) } }
                            .buttonStyle(.glass)
                            .accessibilityIdentifier("pairing.decline")
                        Button {
                            confirming = true
                        } label: {
                            Text("Approve…").fontWeight(.semibold).foregroundStyle(Prominent.label())
                        }
                        .buttonStyle(.glassProminent)
                        .accessibilityIdentifier("pairing.approve")
                    }
                } else {
                    Text("Only a device that may do all of this can approve it, and this \(ThisDevice.kind) can't: approve it on one that can.")
                        .font(.footnote)
                    Button("Decline", role: .destructive) { Task { await answer(false) } }
                        .buttonStyle(.glass)
                        .accessibilityIdentifier("pairing.decline")
                }
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe("Decline", when: session.can("fleet:admin")) { Task { await answer(false) } }
        .alert(ask.title, isPresented: $confirming) {
            Button("Approve") { Task { await answer(true) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(ask.codeLine)
        }
    }

    private var joining: some View {
        InboxRow(symbol: pairing.symbol) {
            VStack(alignment: .leading, spacing: Space.line) {
                Text(pairing.name).font(.headline)
                Text(pairing.kind == "node" ? "A machine" : "A phone or browser").font(.caption).foregroundStyle(.secondary)
            }
            Text(pairing.sas).font(.system(.title, design: .monospaced).weight(.semibold))
            if pairing.conflict {
                Label("Two devices used this invite: it may have been intercepted. Nothing on it can be approved.", systemImage: "exclamationmark.octagon.fill")
                    .font(.footnote)
                    .foregroundStyle(Color.danger)
            } else if session.can("fleet:admin") {
                InboxButtons {
                    Button("Decline", role: .destructive) { Task { await answer(false) } }
                        .buttonStyle(.glass)
                    Button {
                        confirming = true
                    } label: {
                        Text("Let it in…").fontWeight(.semibold).foregroundStyle(Prominent.label())
                    }
                    .buttonStyle(.glassProminent)
                }
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(Color.danger)
            }
        }
        .inboxSwipe("Decline", when: !pairing.conflict && session.can("fleet:admin")) { Task { await answer(false) } }
        .alert("Let \(pairing.name) in?", isPresented: $confirming) {
            Button("Let it in") { Task { await answer(true) } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Only if its screen shows \(pairing.sas). A different code means someone else holds the invite.")
        }
    }

    private func answer(_ approve: Bool) async {
        do {
            try await session.answer(pairing, approve: approve)
        } catch {
            problem = error.localizedDescription
        }
    }
}
