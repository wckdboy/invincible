import SwiftUI

/// An agent: one timeline of what you said to each other and the work you gave it, in the order it happened, with the
/// message box below and its tasks where they were given (the PWA's agent timeline). What it is and how its day stands
/// are a tap away.
struct AgentView: View {
    let session: Session
    let id: String
    @State private var room: AgentRoom
    @State private var giving = false
    @State private var about = false
    @State private var stopping: TeamTask?
    /// The verified work being shipped as a pull request (ShipPrompt asks its title).
    @State private var shipping: TeamTask?
    /// The task whose steps are being chosen from, to give it again from one.
    @State private var stepping: TeamTask?
    @FocusState private var composing: Bool
    @Environment(\.dismiss) private var leave
    @State private var watching = false
    @State private var inTerminal = false
    /// Its workspace as a sheet (an iPhone); beside the conversation where what holds it hosts a column for it.
    @State private var inWorkspace = false
    @Environment(\.workspaceColumn) private var workspaceColumn

    init(session: Session, id: String) {
        self.session = session
        self.id = id
        _room = State(initialValue: AgentRoom(agent: id))
    }

    private var agent: Agent? { session.agent(id) }
    private var row: RosterRow? { session.rows.first { $0.id == id } }
    /// Its orb's colour and its name as the agents draw them, the kept one's until the node has answered.
    private var profile: JSONValue? { session.drawn(id)?.avatar }
    private var name: String { session.drawn(id)?.name ?? "Agent" }

    private var items: [Timeline.Item] {
        guard let view = room.view else { return [] }
        // Every task given to this agent, wherever: the room's own, and any the team's list holds.
        var tasks = view.tasks
        for task in session.team?.tasks ?? [] where !tasks.contains(where: { $0.id == task.id }) { tasks.append(task) }
        return Timeline.items(messages: view.messages, tasks: Timeline.tasks(room: (view.id, view.direct, view.members), all: tasks))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.margin) {
                // (Not there only once the node has said who is: opened from the agents this device kept, it waits.)
                if agent == nil, session.team != nil {
                    ContentUnavailableView("Not at the table", systemImage: "person.slash", description: Text("This agent isn't among your agents any more."))
                } else if room.view == nil, room.problem == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, Space.s10)
                } else if items.isEmpty, room.view != nil {
                    welcome
                }
                ForEach(items) { item in
                    switch item {
                    case .message(let message):
                        TeamBubble(message: message, agents: session.team?.agents ?? [], profile: session.drawn(message.speaker)?.avatar, client: session.client) { text in
                            room.quote(text, by: Timeline.speaker(message, agents: session.team?.agents ?? []))
                            composing = true
                        }
                    case .task(let task):
                        TaskCardView(task: task, proposer: { task.proposedBy.map { $0 == "primary" ? Primary.name : session.agent($0)?.name ?? $0 } }, node: session.handed(task), fromStep: { stepping = task }) { action in act(action, on: task) }
                    }
                }
                if room.writing {
                    WritingLine(words: "\(name) is writing…")
                }
                RoomNote(room: room)
                #if os(iOS)
                // What waits on you from it, answered in place as the chat's last message (its proposals are answered on
                // their rows above).
                NeedsCard(session: session, agent: id)
                #endif
            }
            .padding(.horizontal, Metrics.margin)
            .padding(.vertical, Space.s3)
            .readingWidth()
        }
        .keepingLatest()
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: Space.s2) {
                if agent != nil {
                    RoomComposer(room: room, name: name, client: session.client, composing: $composing, seats: [Mentions.Seat(id: id, name: name)], primary: true, give: room.view == nil ? nil : { giving = true })
                }
            }
        }
        .screen("agent.screen")
        .navigationTitle(name)
        .inlineTitle()
        .hidingTabBar()
        #if os(macOS)
        // On a Mac, the window's own title and its subtitle; what it is and how its day stands is a button beside them.
        .navigationSubtitle(row?.line ?? "")
        #endif
        .toolbar {
            #if os(macOS)
            ToolbarItem(placement: .barTrailing) {
                Button { about = true } label: { Label("About \(name)", systemImage: "info.circle") }
                    .disabled(agent == nil)
            }
            #else
            ToolbarItem(placement: .principal) {
                // Its face and its name in a pill, as Grok Bot's (the owner's word of 28 November 2026), a tap from what
                // it is and how its day stands. (Not a Button: the bar sizes a button by its whole line, which then runs
                // under the bar's own buttons; a plain pill gets the room between them, its name ending in an ellipsis.)
                HStack(spacing: Space.s2) {
                    // Its glass as Home has it, no state dot on a face; knocking while it waits on you (Session.knocks).
                    AgentFace(id: id, profile: profile, size: 24, mood: row.map { Orb.Mood($0.standing) }, knock: session.knocks[id], dot: false)
                    Text(name).font(.headline).lineLimit(1)
                }
                    .padding(.leading, Space.s1)
                    .padding(.trailing, Space.s3)
                    .frame(minHeight: 36)
                    .glassEffect(.regular.interactive(), in: .capsule)
                    .contentShape(.capsule)
                    .onTapGesture { about = true }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(name)
                    .accessibilityValue(row?.line ?? "")
                    .accessibilityAddTraits([.isButton, .isHeader])
                    .accessibilityAction { about = true }
                    .accessibilityHint("What \(name) is and how its day stands")
                    .accessibilityIdentifier("agent.pill")
            }
            .sharedBackgroundVisibility(.hidden)
            #endif
            // Everything else of its in one menu (I10: one prominent thing a screen, the rest a tap further): a task to
            // give it, its VM's files, screen and terminal once it has one, what it is.
            ToolbarItem(placement: .barTrailing) {
                Menu {
                    Button { giving = true } label: { Label("Give \(name) a task…", systemImage: "square.stack.3d.up") }
                        .disabled(room.view == nil || agent == nil)
                    if let agent, agent.workspace != nil, session.can("sandbox") {
                        Section {
                            Button {
                                if let workspaceColumn { workspaceColumn.wrappedValue.toggle() } else { inWorkspace = true }
                            } label: {
                                Label("Its files", systemImage: workspaceColumn?.wrappedValue == true ? "folder.fill" : "folder")
                            }
                            .accessibilityIdentifier("workspace")
                            Button { watching = true } label: { Label("Its screen", systemImage: "display") }
                            Button { inTerminal = true } label: { Label("Its terminal", systemImage: "apple.terminal") }
                        }
                    }
                    #if os(iOS)
                    // (Its title says the same at a tap; a Mac has its own button beside the title.)
                    Button { about = true } label: { Label("About \(name)", systemImage: "info.circle") }
                        .disabled(agent == nil)
                    #endif
                } label: {
                    Label("More", systemImage: "ellipsis")
                }
                .accessibilityIdentifier("agent.more")
            }
        }
        .sheet(isPresented: $giving) {
            GiveTaskSheet(name: name, edited: { room.giving.edited() }) { title, goal, gates, _, budget in
                let given = try await room.give(title: title, goal: goal, gates: gates, budgetUsd: budget, with: session.client)
                #if os(iOS)
                // Given from this phone: its proof on the Lock Screen from now (LiveActivities).
                if let given {
                    await session.reread(["team"])
                    LiveActivities.shared.begin(given, session: session)
                }
                #endif
            }
        }
        .navigationDestination(isPresented: $watching) {
            if let agent { AgentScreenView(session: session, agent: VMSeat(agent)) }
        }
        .cover(isPresented: $inTerminal) {
            if let agent { AgentTerminalView(session: session, agent: VMSeat(agent)) }
        }
        .sheet(isPresented: $inWorkspace) { WorkspaceView(session: session, id: id, name: name) }
        .sheet(isPresented: $about) {
            AgentAbout(session: session, id: id, row: row) { leave() }
        }
        .confirmationDialog("Stop this task?", isPresented: .init(get: { stopping != nil }, set: { if !$0 { stopping = nil } }), titleVisibility: .visible, presenting: stopping) { task in
            Button("Stop it", role: .destructive) { Task { await room.control(task, "stop", with: session.client) } }
        } message: { task in
            Text("“\(task.title)” stops where it is. What it changed so far stays in \(name)'s workspace.")
        }
        .modifier(ShipPrompt(task: $shipping, room: room, client: session.client))
        .modifier(StepsPicker(task: $stepping, room: room, client: session.client))
        // Read again while you're here, as the node says the agents moved: its replies and its work move on as it goes.
        .task(id: row?.room) {
            let id = row?.room
            await room.load(room: id, with: session.client)
            let stop = session.follow(["team"], every: 4_000, gap: 1_000) { await room.load(room: id, with: session.client) }
            await Session.held()
            stop()
        }
        // On screen, what ended here is read (its replies to you, its tasks): no longer new, on any device.
        .task(id: row?.unread) {
            if row?.unread == true { await session.read(agent: id) }
        }
    }

    private var welcome: some View {
        TimelineWelcome(title: name, words: "Say something to \(name), or give it a task: it works in its own workspace, and its commands and an independent review say whether the work is done.") {
            WorkerFace(id: id, profile: profile, size: Metrics.welcomeFace, expression: row?.expression ?? "idle")
        }
    }

    private func act(_ action: TaskCard.Action, on task: TeamTask) {
        switch action {
        case .approve: Task { await room.control(task, "approve", with: session.client) }
        case .decline: Task { await room.control(task, "stop", with: session.client) }
        case .stop: stopping = task
        case .resume: Task { await room.control(task, "resume", with: session.client) }
        case .again: Task { await room.giveAgain(task, with: session.client) }
        case .ship: shipping = task
        }
    }
}

/// A word in an agent's room: yours on the right in the ink, the agent's and the primary's on the left beside their orbs
/// (still: a conversation's history keeps no state of its own), the team's own notes in the middle. `named`: in a
/// room of several, every agent's name is said.
struct TeamBubble: View {
    let message: TeamMessage
    /// Who may have said it. (Who did is named here, not by its room: your agent named otherwise draws its own words again,
    /// not the whole room.)
    let agents: [Agent]
    /// The speaker's saved avatar: the colour you chose for its orb, if you did.
    var profile: JSONValue? = nil
    var named = false
    /// Where a picture you sent is read from, to show it (nil: shown only once it is known here).
    var client: NodeClient? = nil
    /// Quoting it in your next message (MessageMenu's Reply), with who said it.
    var reply: ((String) -> Void)? = nil

    private var speaker: String { Timeline.speaker(message, agents: agents) }

    var body: some View {
        switch message.speaker {
        case "owner":
            VStack(alignment: .trailing, spacing: Space.s2) {
                // What it carried, above its words (a message may be files alone).
                if let refs = message.attachments, !refs.isEmpty { AttachedView(refs: refs, client: client) }
                if !message.text.isEmpty {
                    HStack {
                        Spacer(minLength: Metrics.yoursInset)
                        Text(message.text)
                            .foregroundStyle(Color.onAccent)
                            .padding(Metrics.bubblePadding)
                            .background(Color.ink, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                            .messageMenu(message.text, reply: reply)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case "system":
            Text(message.text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        default:
            HStack(alignment: .top, spacing: Space.s2) {
                WorkerFace(id: message.speaker, profile: profile, size: Metrics.speakerFace)
                VStack(alignment: .leading, spacing: Space.s1) {
                    if named || message.speaker == "primary" { Text(speaker).font(.caption.weight(.semibold)).foregroundStyle(.secondary) }
                    MarkdownView(message.text)
                        .padding(Metrics.bubblePadding)
                        .background(.fill.tertiary, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                        .messageMenu(message.text, reply: reply)
                }
                Spacer(minLength: Space.s6)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(speaker): \(message.text)")
        }
    }
}

/// A task where it was given, compact (the owner's word of 27 November 2026, the web's: a line shorter): its title and how it
/// stands on one line (a dot and its word while it is in hand, its verdict as its proof allows once it ended, never
/// "Verified"), one muted line for who gave or proposed it and how you stepped in, and one fixed line for its latest step,
/// or how it ended and why; then its answers, none filled (the screen's one is its message box's send): Approve, Ship it,
/// Give again, each a tap. A tap on its title opens its thread, where its proof is in full.
struct TaskCardView: View {
    let task: TeamTask
    /// The name of the agent that proposed it, when one did (asked here, not by its room: your agent's as it is now).
    var proposer: () -> String? = { nil }
    /// The name of the node that handed it over, when one did.
    var node: String? = nil
    /// Opens its steps, to give it again from one (PLAN #15); nil: not offered here.
    var fromStep: (() -> Void)? = nil
    let act: (TaskCard.Action) -> Void
    @Environment(\.openPlace) private var openPlace
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // A compact row in the chat's flow: its title and how it stands, nothing around it; the rest a tap away.
        VStack(alignment: .leading, spacing: Space.s1) {
            Button { openPlace?(.task(task.id)) } label: {
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.s1)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.s2))
                layout {
                    Text(task.title).font(Typeset.row).foregroundStyle(.primary).multilineTextAlignment(.leading).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: Space.s1) }
                    standing.font(.caption)
                }
                .frame(minHeight: Metrics.touch)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .disabled(openPlace == nil)
            .accessibilityIdentifier("card.\(task.id)")
            proof
            // What it said of its work, as its result (ResultWords): its headline, and its line of detail at two lines at
            // most; the rest is in its thread.
            if let said = TaskCard.saidBesideProof(TaskCard.end(task)?.said) {
                let result = ResultWords.of(said)
                if let headline = result.headline {
                    Text(headline).font(.footnote.weight(.medium)).foregroundStyle(.primary).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    if let detail = result.detail {
                        Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    }
                }
            }
            // Who gave it or proposed it, and how you stepped in: one muted line.
            let who = [TaskCard.who(task, node: node, proposer: proposer()), TaskCard.sensitive(task), TaskCard.stepped(task)].compactMap(\.self)
            if !who.isEmpty {
                Text(who.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            }
            if task.status == "proposed" {
                Text(task.goal).font(Typeset.body).lineLimit(4).fixedSize(horizontal: false, vertical: true)
                if let gates = task.gates, !gates.isEmpty {
                    Label("Done when \(gates.joined(separator: " · ")) pass\(gates.count == 1 ? "es" : "")", systemImage: "checkmark.seal")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            if task.status == "running" {
                // One line kept from the start, so the row doesn't grow as its latest step comes and lengthens.
                let latest = Roster.firstLine(task.progress)
                Text(latest.isEmpty ? " " : latest).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1, reservesSpace: true)
            }
            // How it ended and why, and what it kept: one line.
            let ended = [TaskCard.end(task).flatMap { end in verdict.flatMap { TaskCard.because(end.why, verdict: $0.word) } }, TaskCard.kept(task)].compactMap(\.self)
            if !ended.isEmpty {
                Text(ended.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            }
            if let shipped = TaskCard.shipped(task), let url = URL(string: shipped.url) {
                Link(destination: url) { Label(shipped.text, systemImage: "arrow.up.forward.square") }.font(.caption.weight(.semibold))
            }
            // Its answers, each a tap (TaskCard.answers: none for a task at work, whose Stop is in its thread): its one in
            // full first, the rest beside it.
            let answers = TaskCard.offered(task)
            if answers.prominent != nil || (task.status != "running" && task.status != "queued" && !answers.rest.isEmpty) {
                HStack(spacing: Space.s2) {
                    if let answer = answers.prominent {
                        NeedButton(title: Self.title(answer)) { act(answer) }.accessibilityIdentifier("card.\(task.id).\(answer.rawValue)")
                    }
                    ForEach(task.status == "running" || task.status == "queued" ? [] : answers.rest, id: \.rawValue) { action in
                        NeedButton(title: Self.title(action)) { act(action) }.accessibilityIdentifier("card.\(task.id).\(action.rawValue)")
                    }
                }
                .padding(.top, Space.s1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .contextMenu { rest }
        .accessibilityElement(children: .contain)
    }

    /// Its other answers, and giving it again from one of its steps where it can be given again.
    @ViewBuilder private var rest: some View {
        let answers = TaskCard.offered(task)
        ForEach(answers.rest, id: \.rawValue) { action in
            Button(Self.title(action)) { act(action) }
        }
        if answers.prominent == .again || answers.rest.contains(.again), let fromStep {
            Button("From a step…") { fromStep() }
        }
    }

    /// Its verdict as its proof allows (from its record), once it has ended.
    private var verdict: (word: String, verdict: Steps.Verdict)? {
        Steps.verdict(status: task.status, verified: task.verified, error: task.error, record: task.record, facts: Steps.facts(record: task.record))
    }

    /// How it stands beside its title, while it is in hand: one grey word (TaskCard.word, every app's taskWord). Once it
    /// has ended, its proof is said under its title instead (`proof`).
    @ViewBuilder private var standing: some View {
        if verdict == nil { Text(TaskCard.word(task.status)).foregroundStyle(.secondary) }
    }

    /// Its proof in one line under its title once it has ended (Steps.proofLine, every app's proofLine), in its verdict's
    /// ink: proven in the ink, a failure red, the rest quiet.
    @ViewBuilder private var proof: some View {
        if let verdict, let line = Steps.proofLine(status: task.status, verified: task.verified, error: task.error, record: task.record) {
            let failed = verdict.verdict == .failed || verdict.verdict == .rejected || verdict.verdict == .gaveUp
            Text(line)
                .font(.caption.weight(.semibold))
                .foregroundStyle(failed ? AnyShapeStyle(Color.danger) : verdict.verdict == .proven ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                .lineLimit(1)
        }
    }

    static func title(_ action: TaskCard.Action) -> String {
        switch action {
        case .ship: "Ship it…"
        case .again: "Give again"
        default: label[action] ?? action.rawValue.capitalized
        }
    }

    private static let label: [TaskCard.Action: String] = [.approve: "Approve", .decline: "Decline", .stop: "Stop", .resume: "Resume", .again: "Give again"]
}

/// The steps of a task another can be given from (PLAN #15), asked of the node as the sheet opens: each command and
/// when it ended, with Give again from here (the PWA's task card, its steps).
struct StepsPicker: ViewModifier {
    @Binding var task: TeamTask?
    let room: AgentRoom
    let client: NodeClient
    @State private var steps: [TaskStep]?
    @State private var problem: String?

    struct TaskStep: Decodable, Identifiable { let step: Int; let command: String; let at: Double; var id: Int { step } }
    private struct Asked: Encodable { let task: String }
    private struct Kept: Decodable { let steps: [TaskStep] }

    func body(content: Content) -> some View {
        content.sheet(item: Binding(get: { task.map { Picked(task: $0) } }, set: { if $0 == nil { task = nil } })) { picked in
            NavigationStack {
                List {
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger)
                    } else if let steps, steps.isEmpty {
                        Text("No steps were kept: they are kept for an agent's task in a repository, on \(Primary.name)'s own harness.").foregroundStyle(.secondary)
                    } else if let steps {
                        Section {
                            ForEach(steps) { step in
                                Button {
                                    Task { await room.giveAgain(picked.task, from: step.step, with: client); task = nil }
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(step.step). \(step.command)").font(.callout.monospaced()).lineLimit(2)
                                        Text(Date(timeIntervalSince1970: step.at / 1000), style: .relative).font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        } footer: {
                            Text("Its workspace as it stood after that step. What came after is set aside, and stays this task's.")
                        }
                    } else {
                        ProgressView()
                    }
                }
                .navigationTitle("Give again from a step")
                .inlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { task = nil } } }
            }
            .task {
                steps = nil
                problem = nil
                do { steps = try await client.post("/api/team/steps", Asked(task: picked.task.id), as: Kept.self).steps } catch { problem = error.localizedDescription }
            }
            .sheetSize(width: 520, height: 560)
        }
    }

    private struct Picked: Identifiable { let task: TeamTask; var id: String { task.id } }
}

/// Asks a pull request's title (the task's, to change) before an agent's verified work is shipped: the PWA's shipTask.
/// Then says what came of it as the node says it (Ship.outcome): its pull request, with Open, only where the node names
/// one; sent, with its receipt; waiting on your word; or refused, in the node's words.
struct ShipPrompt: ViewModifier {
    @Binding var task: TeamTask?
    let room: AgentRoom
    let client: NodeClient
    @State private var title = ""
    @State private var said: Said?
    @Environment(\.openURL) private var openURL

    /// What came of it, said: its words, and its pull request's address where it opened one.
    private struct Said: Identifiable {
        let id = UUID()
        let words: String
        let url: URL?
    }

    func body(content: Content) -> some View {
        content
            .alert("Ship it as a pull request?", isPresented: .init(get: { task != nil }, set: { if !$0 { task = nil } }), presenting: task) { task in
                TextField("Pull request title", text: $title)
                Button("Open pull request") {
                    Task {
                        guard let outcome = await room.ship(task, title: title, with: client) else { return }
                        said = Said(words: outcome.said, url: outcome.shipped.flatMap { URL(string: $0.url) })
                    }
                }
                .disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel", role: .cancel) {}
            } message: { task in
                Text("\(task.changes.map { "\($0.files) file\($0.files == 1 ? "" : "s")" } ?? "Its changes"), on a new invincible/… branch of its repository, as it was verified. Its checks are followed after.")
            }
            .alert(said?.words ?? "", isPresented: .init(get: { said != nil }, set: { if !$0 { said = nil } }), presenting: said) { said in
                if let url = said.url { Button("Open") { openURL(url) } }
                Button("OK", role: .cancel) {}
            }
            .onChange(of: task?.id) { title = String(task?.title.prefix(120) ?? "") }
    }
}

/// The message box at the foot of a conversation: an agent's own, or a room's.
struct RoomComposer: View {
    @Bindable var room: AgentRoom
    /// Who it goes to, as the box and its button say: an agent's name, or the room's.
    let name: String
    let client: NodeClient
    var composing: FocusState<Bool>.Binding
    /// Who may be named here with @ (MentionChoices), and your agent with them.
    var seats: [Mentions.Seat] = []
    var primary = false
    /// What the empty box says (nil: "Message" and its name).
    var prompt: String? = nil
    /// Gives it a task, from the box's own line (the web's): nil where the box has none.
    var give: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            MentionChoices(draft: $room.typed, seats: primary ? seats + [Mentions.Seat(id: "primary", name: Primary.name)] : seats)
            OutboxLines(outbox: room.outbox)
            field
        }
        .padding(.horizontal, Metrics.margin)
        .padding(.vertical, Space.s2)
        .readingWidth()
        .takingFiles(room.outbox, client: client, composing: composing)
    }

    private var field: some View {
        ComposerBox(composing: composing) {
            TextField(prompt ?? "Ask \(name)…", text: $room.typed, axis: .vertical)
                .plainField()
                .lineLimit(1...8)
                .focused(composing)
                .sendsOnReturn { if room.sendable { Task { await room.send(with: client) } } }
                .accessibilityIdentifier("room.composer")
        } leading: {
            // Giving it a task is the first thing in +, as attaching is the rest (Grok Bot's pill: nothing beside the words
            // but what sends).
            AttachButton(outbox: room.outbox, client: client, give: give)
        } trailing: {
            // Filled only while there is something to send: the one prominent thing on the screen then.
            ComposerSend(ready: room.sendable, label: "Send to \(name)") { Task { await room.send(with: client) } }
        }
    }
}

/// Giving an agent a task: a concrete result, what it should do and what proves it done, and the commands that check it.
/// In a room of several, `members` are those it may go to: you choose one.
struct GiveTaskSheet: View {
    let name: String
    var members: [(id: String, name: String)] = []
    /// Its words edited: what is given next is another task (Once).
    var edited: () -> Void = {}
    let give: (String, String, [String], String?, Double?) async throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var goal = ""
    @State private var gates = ""
    @State private var budget = ""
    @State private var assignee = ""
    @State private var working = false
    @State private var problem: String?

    private var ready: Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (members.isEmpty || !assignee.isEmpty)
    }
    /// Whose workspace the commands run in.
    private var worker: String { members.first { $0.id == assignee }?.name ?? name }

    var body: some View {
        NavigationStack {
            Form {
                if !members.isEmpty {
                    Section("Who takes it") {
                        Picker("Agent", selection: $assignee) {
                            ForEach(members, id: \.id) { member in Text(member.name).tag(member.id) }
                        }
                    }
                }
                Section("Title") { FormField("A concrete result", text: $title) }
                Section("Goal") {
                    FormField("What should be built or investigated, and what proves it is complete?", text: $goal, axis: .vertical).lineLimit(4...12)
                }
                Section {
                    FormField("bun run check", text: $gates, axis: .vertical)
                        .lineLimit(2...8)
                        .font(.body.monospaced())
                        .capitals(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Done when these pass")
                } footer: {
                    Text("One shell command a line, up to 16. They run in \(worker)'s workspace; they and an independent reviewer decide whether the work is verified.")
                }
                Section {
                    FormField("0.50", text: $budget).keyboard(.decimal).monospacedDigit()
                } header: {
                    Text("Budget in US dollars (optional)")
                } footer: {
                    Text("What its model calls may spend, at your prices. It is told what it has spent, and stops with what it has when it is spent.")
                }
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
                }
            }
            .navigationTitle(members.isEmpty ? "Give \(name) a task" : "Give a task")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Give") { Task { await submit() } }.disabled(!ready || working)
                }
            }
            .onAppear { if assignee.isEmpty { assignee = members.first?.id ?? "" } }
            .onChange(of: [title, goal, gates, budget, assignee]) { edited() }
        }
        .sheetSize(width: 560, height: 640)
    }

    private func submit() async {
        let money: Double?
        switch AgentRoom.budget(from: budget) {
        case .failure(let error): problem = error.message; return
        case .success(let usd): money = usd
        }
        switch AgentRoom.gates(from: gates) {
        case .failure(let error): problem = error.message
        case .success(let commands):
            working = true
            defer { working = false }
            do {
                try await give(title.trimmingCharacters(in: .whitespacesAndNewlines), goal.trimmingCharacters(in: .whitespacesAndNewlines), commands, members.isEmpty ? nil : assignee, money)
                dismiss()
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}

/// What an agent is and how its day stands, and what you may change: its settings, whether it works, whether it stays.
private struct AgentAbout: View {
    let session: Session
    let id: String
    let row: RosterRow?
    /// It was taken off the agents: its page closes too.
    let removed: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var editing = false
    @State private var removing = false
    @State private var working = false
    @State private var problem: String?

    private var agent: Agent? { session.agent(id) }

    var body: some View {
        NavigationStack {
            GroupedList {
                if let agent {
                    Section {
                        HStack(spacing: Space.s4) {
                            WorkerFace(id: agent.id, profile: agent.avatar, size: 96, expression: row?.expression ?? "idle")
                            VStack(alignment: .leading, spacing: Space.s1) {
                                Text(agent.name).font(.title2.bold())
                                Text(agent.models?.isEmpty == false ? Agents.worksOn(role: agent.role.capitalized, models: agent.models, sensitive: agent.sensitive == true) : agent.role.capitalized).font(.subheadline).foregroundStyle(.secondary)
                                if let row { Text(row.line).font(.subheadline).foregroundStyle(row.needs ? Color.needs : .primary) }
                            }
                        }
                        .padding(.vertical, Space.s1)
                    }
                    if !agent.instructions.isEmpty {
                        Section(head: "Its job") { Text(agent.instructions) }
                    }
                    Section(head: "Today") {
                        LabeledContent("State", value: agent.enabled ? "At the table" : "Paused")
                        LabeledContent("Turns") { Text("\(agent.turnsToday) of \(agent.dailyTurns)").monospacedDigit() }
                        LabeledContent("Harness", value: Agents.harnesses.first { $0.id == agent.harness }?.name ?? agent.harness)
                        LabeledContent("Its VM", value: agent.workspace != nil ? "Yes" : agent.workspaceNode != nil ? "Being made" : "None yet")
                        if let repository = agent.repository { LabeledContent("Repository") { Text(repository).font(.footnote.monospaced()) } }
                    }
                    if session.can("fleet:admin") {
                        Section {
                            Button { editing = true } label: { Label("Edit \(agent.name)", systemImage: "slider.horizontal.3") }
                            Button { Task { await setWorking(!agent.enabled) } } label: {
                                Label(agent.enabled ? "Pause \(agent.name)" : "Let \(agent.name) work again", systemImage: agent.enabled ? "pause.circle" : "play.circle")
                            }
                            .disabled(working)
                        } footer: {
                            Text(agent.enabled ? "Paused, it takes no new work, and what it is doing now stops where it is." : "It takes up what waited for it.")
                        }
                        Section {
                            Button("Remove \(agent.name) from the agents", role: .destructive) { removing = true }
                        }
                    }
                    if let problem {
                        Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
                    }
                } else {
                    ContentUnavailableView("Not at the table", systemImage: "person.slash", description: Text("This agent isn't among your agents any more."))
                }
            }
            .screen("agent.about.screen")
            .navigationTitle(agent?.name ?? "Agent")
            .inlineTitle()
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(isPresented: $editing) {
                if let agent { AgentEditor(session: session, existing: agent) }
            }
            .sheet(isPresented: $removing) {
                if let agent {
                    RemoveAgentSheet(session: session, agent: agent) {
                        dismiss()
                        removed()
                    }
                }
            }
        }
        .sheetSize(width: 560, height: 640)
    }

    private func setWorking(_ on: Bool) async {
        working = true
        defer { working = false }
        do {
            try await session.control(agent: id, on ? "resume" : "pause")
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }
}

/// Taking an agent off the agents, for good: what that does said first (lib/team.ts' removal plan), and its handle
/// typed to say you mean it.
private struct RemoveAgentSheet: View {
    let session: Session
    let agent: Agent
    let done: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""
    @State private var working = false
    @State private var problem: String?

    private var plan: Agents.Removal {
        Agents.removal(id: agent.id, name: agent.name, workspace: agent.workspace != nil, workspaceNode: agent.workspaceNode != nil, maySandbox: session.can("sandbox"))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(plan.lines, id: \.self) { Text($0) }
                }
                if let blocked = plan.blocked {
                    Section { Label(blocked, systemImage: "lock.fill").foregroundStyle(Color.danger) }
                } else {
                    Section {
                        FormField(agent.id, text: $typed)
                            .font(.body.monospaced())
                            .capitals(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("remove-handle")
                    } header: {
                        Text("Type \(agent.id) to remove \(agent.name)")
                    }
                    Section {
                        Button(plan.destroyWorkspace ? "Remove and destroy its VM" : "Remove \(agent.name)", role: .destructive) { Task { await remove() } }
                            .disabled(typed != agent.id || working)
                    }
                }
                if let problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Color.danger) }
                }
            }
            .navigationTitle("Remove \(agent.name)?")
            .inlineTitle()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .sheetSize(width: 520, height: 480)
    }

    private func remove() async {
        working = true
        defer { working = false }
        do {
            try await session.remove(agent: agent.id, destroyWorkspace: plan.destroyWorkspace)
            dismiss()
            done()
        } catch {
            problem = error.localizedDescription
        }
    }
}
