import SwiftUI

/// The primary's chat: your messages and its answers as bubbles, its streaming in as it comes, and the message box on the
/// keyboard. A new chat keeps the one before it on the node. On an iPhone and an iPad it is pushed from Home's list (the
/// owner's word of 28 November 2026: Grok Bot's look), its bar your agent's face and name, and its menu.
struct ChatView: View {
    let session: Session
    /// The chat shown, when it isn't the session's (on a Mac, one of its chats in a window of its own).
    private let shown: ChatModel?
    /// Forgets this device (its key, its pairing), from the refusal of a node that proves to be another (nil: Settings has it).
    private let forget: (() throws -> Void)?
    @FocusState private var composing: Bool
    @State private var listing = false
    /// Its own computer, watched from here: its screen, or its terminal.
    @State private var watching = false
    @State private var inTerminal = false
    @State private var inFiles = false
    /// Every ask at once, from •••.
    @State private var asks = false
    @Environment(\.workspaceColumn) private var workspaceColumn
    /// A thread of a project in the Build window, which titles it and has its tools (nil: the primary's chat).
    @Environment(\.buildThread) private var build
    @Environment(\.composerWanted) private var composerWanted
    /// While you were away (PLAN #37), for the primary's own chat: asked once as it opens.
    @State private var away: AwayView?
    /// A side question asked apart (its menu's Ask on the side…, or "/btw …" typed into the box).
    @State private var aside: SideQuestion?

    init(session: Session, chat: ChatModel? = nil, forget: (() throws -> Void)? = nil) {
        self.session = session
        shown = chat
        self.forget = forget
    }

    /// The refusal said on the chat, where the app opens: the node at this device's address proves to be another (NodePin).
    static func refusal(_ trouble: NodeError?) -> NodeError? { trouble?.notYourNode == nil ? nil : trouble }

    private var chat: ChatModel { shown ?? session.chat }

    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var widthClass
    /// Reconnecting, or what went wrong, said over the chat where no sidebar beside it says so (an iPhone's).
    private var saysLink: Bool { widthClass == .compact }
    #else
    private var saysLink: Bool { false }
    #endif
    private var latestAnswer: Int? { chat.thread.turns.last { $0.role == .assistant }?.id }

    var body: some View {
        #if os(iOS)
        let _ = PerfProbe.shared.mark("chat body")
        #endif
        // When it went on, small and centred over the turn it went on with (Grok Bot's): its first, a new day, a pause.
        let marks = Chats.timeMarks(chat.thread.turns)
        // The tasks each answer gave, in one card under it (TasksGiven), from the chat's first frame.
        let given = chat.givenByTurn
        ScrollView {
            // A plain stack: an answer's rows are tall and hold sideways-scrolling code and tables, and a lazy stack
            // pinned to the bottom kept placing them again and never settled (seen in the iOS 26.1 simulator).
            VStack(alignment: .leading, spacing: Metrics.margin) {
                if chat.thread.isEmpty {
                    if chat.loading { ProgressView().frame(maxWidth: .infinity).padding(.top, Space.s10) } else { welcome }
                    // Under the welcome, so its coming moves nothing above it.
                    if let away, !away.lines.isEmpty {
                        AwayCard(away: away) {
                            session.markAwaySeen()
                            self.away = nil
                        }
                    }
                }
                if let problem = chat.problem {
                    Label("This chat couldn't be read: \(problem)", systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(Color.danger)
                }
                ForEach(chat.thread.turns) { turn in
                    if let at = marks[turn.id] {
                        Text(Chats.timeMark(at))
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                            .frame(maxWidth: .infinity)
                            .accessibilityIdentifier("chat.time")
                    }
                    MessageRow(
                        turn: turn,
                        client: session.client,
                        reply: { chat.quote($0); composing = true },
                        edit: turn.role == .user && !chat.answering ? { chat.edit($0); composing = true } : nil,
                        askAgain: turn.id == chat.thread.turns.last?.id && chat.canAskAgain ? { chat.askAgain(with: session.client) } : nil,
                        retry: turn.id == chat.lostAnswer && chat.canRetry ? { chat.retry(with: session.client) } : nil
                    )
                        // (Drawn again only as it changes: each event of a streamed answer drew every message before it.)
                        .equatable()
                        .environment(\.answerLive, turn.status == .streaming)
                        // Choices it offered are yours to tap on its latest finished answer only.
                        .environment(\.choose, turn.id == latestAnswer && turn.status == .done && !chat.answering ? { text in chat.reply(text, with: session.client) } : nil)
                    if let ids = given[turn.id] { GivenCard(session: session, ids: ids) }
                }
                #if os(iOS)
                // What needs you here, its first decision answered in place, as a message of its own.
                if build == nil && shown == nil { NeedsCard(session: session) }
                #endif
                // What is under way from this chat: its agents' tasks given here (Stop on each), its looks that wait.
                UnderwayBar(session: session, chat: chat)
                // What waits to go while it works: steers on their way, the queue, what became of a message.
                QueuePanel(chat: chat, client: session.client)
            }
            .padding(.horizontal, Metrics.margin)
            .padding(.vertical, Space.s3)
            .readingWidth()
        }
        .keepingLatest()
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
        .scrollDismissesKeyboard(.interactively)
        .modifier(LinkTrouble(session: session, said: build == nil && shown == nil, lines: saysLink, forget: forget))
        .safeAreaInset(edge: .bottom) {
            // Nothing between the messages and the box: what needs you, what is under way and what waits to go are the
            // chat's last lines, above.
            Composer(chat: chat, client: session.client, composing: $composing, askAside: { openAside($0) })
        }
        .screen("chat.screen")
        .modifier(ChatTitle(project: build?.project))
        .inlineTitle()
        // A conversation has the screen to itself, as in Messages.
        .hidingTabBar()
        #if os(macOS)
        // On a Mac, the window's own title and its subtitle (a Build thread's: its title, and the branch it works on).
        .navigationSubtitle(build.map { [chat.title ?? "New thread", $0.branch].compactMap { $0 }.joined(separator: " · ") } ?? chat.title ?? session.primary.line)
        #endif
        .toolbar {
            if build == nil {
            #if os(iOS)
            // As Grok Bot's (the owner's word of 28 November 2026): back to the list, your agent's face and name, and its
            // menu (a new chat, your past chats, its computer). A side question is "/btw" in the box.
            ToolbarItem(placement: .principal) {
                ChatBarTitle(session: session, title: chat.title)
            }
            .sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    newChat
                    Button { listing = true } label: { Label("All chats", systemImage: "clock.arrow.circlepath") }
                        .accessibilityIdentifier("chats")
                    // While it works: what is typed, queued behind this turn (Send steers; this, as a long press on Send).
                    if chat.answering && chat.canQueue && !chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Button { chat.deliver(.queue, enter: .steer, with: session.client) } label: { Label("Queue it: send when it's done", systemImage: "text.badge.plus") }
                            .accessibilityIdentifier("chat.queue")
                    }
                    // Every ask at once (no Needs you screen on a phone: each waits in its own chat, answered there).
                    if build == nil && shown == nil {
                        Button { asks = true } label: { Label(session.needsYou > 0 ? "Everything that waits on you · \(session.needsYou)" : "Everything that waits on you", systemImage: "tray") }
                            .accessibilityIdentifier("chat.asks")
                    }
                    if session.team?.computer != nil && session.can("sandbox") {
                        Section("Its computer") {
                            Button { watching = true } label: { Label("Its screen", systemImage: "display") }
                            Button { inTerminal = true } label: { Label("Its terminal", systemImage: "apple.terminal") }
                            Button { inFiles = true } label: { Label("Its files", systemImage: "folder") }
                        }
                    }
                } label: {
                    Label("More", systemImage: "ellipsis")
                }
                .accessibilityIdentifier("chat.more")
            }
            #else
            ToolbarItem(placement: .navigation) {
                PrimaryOrb(size: 26, tone: session.primaryTone, mood: session.primaryMood)
            }
            ToolbarItemGroup(placement: .barTrailing) {
                newChat
                // The rest in one menu (I10: one thing in full, the rest a tap further): its chats, and its own computer
                // once it has one (made from the web app or a terminal, as an agent's VM is).
                Menu {
                    Button { listing = true } label: { Label("All chats", systemImage: "clock.arrow.circlepath") }
                        .accessibilityIdentifier("chats")
                    // Something about the work in hand, without changing its course (the PWA's Ask on the side…).
                    Button { openAside("") } label: { Label("Ask on the side…", systemImage: "bubble.left") }
                        .accessibilityIdentifier("chat.aside")
                    if session.team?.computer != nil && session.can("sandbox") {
                        Section("Its computer") {
                            Button {
                                if let workspaceColumn { workspaceColumn.wrappedValue.toggle() } else { inFiles = true }
                            } label: {
                                Label("Its files", systemImage: "folder")
                            }
                            Button { watching = true } label: { Label("Its screen", systemImage: "display") }
                            Button { inTerminal = true } label: { Label("Its terminal", systemImage: "apple.terminal") }
                        }
                    }
                } label: {
                    Label("More", systemImage: "ellipsis")
                }
                .accessibilityIdentifier("chat.more")
            }
            #endif
            }
        }
        .navigationDestination(isPresented: $watching) {
            if let computer = session.team?.computer { AgentScreenView(session: session, agent: VMSeat(computer: computer)) }
        }
        .cover(isPresented: $inTerminal) {
            if let computer = session.team?.computer { AgentTerminalView(session: session, agent: VMSeat(computer: computer)) }
        }
        .sheet(isPresented: $inFiles) { WorkspaceView(session: session, id: "primary", name: Primary.name) }
        #if os(iOS)
        .sheet(isPresented: $asks) {
            NavigationStack {
                InboxView(session: session)
                    .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Done") { asks = false } } }
            }
        }
        #endif
        .sheet(isPresented: .init(get: { aside != nil }, set: { if !$0 { aside = nil } })) {
            if let aside {
                AsideSheet(side: aside, client: session.client) { words in chat.notice = (words, "") }
            }
        }
        .sheet(isPresented: $listing) {
            ChatsView(session: session) { id in
                listing = false
                Task { await chat.open(id, with: session.client) }
            } startNew: {
                listing = false
                chat.startNew()
                composing = true
            }
        }
        .task {
            await chat.openLatest(with: session.client)
            #if os(iOS)
            // Its first frame with what it shows, its latest chat or its welcome: a launch is usable here.
            PerfProbe.shared.usable()
            #endif
            if build == nil && shown == nil { away = await session.away() }
        }
        // Shown, what it answered in it is read (and stops being new everywhere); gone from the screen, nothing more is.
        .onAppear {
            if chat.read == nil { chat.read = Self.noting(session) }
            chat.onScreen = true
            chat.markRead(with: session.client)
        }
        .onDisappear { chat.onScreen = false }
        // A new chat asked for from the menus (⌘N, a Mac's or an iPad's): the message box takes the keys.
        .task(id: composerWanted.wrappedValue) {
            guard composerWanted.wrappedValue else { return }
            composerWanted.wrappedValue = false
            composing = true
        }
    }

    /// What a chat tells as its answers are read: the session's list of chats with something new, the session held weakly
    /// (it holds its own chat, which keeps this). Made apart from the view's closure, which holds the session strongly
    /// itself: made there, Swift warns that the weak hold inside it differs from that one (ImplicitStrongCapture).
    private static func noting(_ session: Session) -> (String) -> Void {
        { [weak session] id in session?.noteRead(id) }
    }

    /// A new chat, its message box taking the keys: none while it answers, nor over one with nothing in it yet.
    private var newChat: some View {
        Button {
            chat.startNew()
            composing = true
        } label: {
            Label("New chat", systemImage: "square.and.pencil")
        }
        .disabled(chat.answering || chat.thread.isEmpty)
        .accessibilityIdentifier("chat.new")
    }

    /// A side question, asked apart: about this kept chat, or the turn under way in a new one; nothing yet, said so.
    private func openAside(_ question: String) {
        guard let about = chat.asideAbout else {
            chat.notice = ComposerWords.nothingYet
            return
        }
        aside = SideQuestion(about: about, working: chat.answering, question: question)
    }

    /// A new chat: the primary itself, as its orb (PrimaryHome.swift), what you might ask it, and what it asks you.
    private var welcome: some View {
        PrimaryWelcome(session: session) { text in
            chat.typed = text
            composing = true
        }
        #if os(iOS)
        // Its "N more in Needs you": every ask at once, over this chat (the sheet its ••• opens), as NeedsCard's "N more
        // need you" opens it. Going to your agent's chat (NeedsCard.place) from here would go nowhere: this is it.
        .environment(\.showInbox) { asks = true }
        #endif
    }
}

/// A chat's title: its project's, or your agent's name. (Asked here, not by the chat: named otherwise, its title is drawn
/// again, not its messages.)
private struct ChatTitle: ViewModifier {
    let project: String?

    func body(content: Content) -> some View {
        content.navigationTitle(project ?? Primary.name)
    }
}

#if os(iOS)
/// Your agent's face and name in a chat's bar, as they are now.
private struct ChatBarTitle: View {
    let session: Session
    let title: String?

    var body: some View {
        HStack(spacing: Space.s2) {
            PrimaryOrb(size: 24, tone: session.primaryTone, mood: session.primaryMood)
            Text(Primary.name).font(.headline).lineLimit(1)
        }
        .padding(.leading, Space.s1)
        .padding(.trailing, Space.s3)
        .frame(minHeight: 36)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Primary.name)
        .accessibilityValue(title ?? "New chat")
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("chat.title")
    }
}
#endif

/// The link's trouble over the chat. A node that proves to be another is said wherever the chat is the session's own, with
/// Try again and Forget this device (confirmed first). Where no sidebar beside it says the rest (an iPhone's), it is said
/// here too (`lines`): reconnecting, or what went wrong.
private struct LinkTrouble: ViewModifier {
    let session: Session
    /// The chat is the session's own (not a Build thread's, nor one in a window of its own).
    let said: Bool
    let lines: Bool
    let forget: (() throws -> Void)?
    @State private var forgetting = false
    @State private var problem: String?

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) { line }
            .confirmationDialog("Forget this device?", isPresented: $forgetting, titleVisibility: .visible) {
                Button("Forget this device", role: .destructive) {
                    do { try forget?() } catch { problem = error.localizedDescription }
                }
            } message: {
                Text("Its key is deleted and can't be brought back.")
            }
            .alert("That didn't go through", isPresented: .init(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(problem ?? "")
            }
    }

    @ViewBuilder private var line: some View {
        if said, let refused = ChatView.refusal(session.trouble) {
            NotYourNodeCard(trouble: refused, retry: { Task { await session.refresh() } }, forget: forget.map { _ in { forgetting = true } })
        } else if lines {
            if Session.showsReconnecting(session.reconnecting, trouble: session.trouble) {
                ReconnectingLine(session: session).padding(.horizontal, Metrics.margin).background(.bar)
            } else if let trouble = session.trouble {
                TroubleRow(trouble: trouble).font(.callout).padding(.horizontal, Metrics.margin).padding(.vertical, Space.s2).frame(maxWidth: .infinity, alignment: .leading).background(.bar)
            }
        }
    }
}

/// The node at this device's address proves to be another (NodePin): said on the chat, where the app opens, with Try again
/// (whoami asked again, nothing else) and Forget this device, to pair it anew (Settings has it too). The lead's word of 27
/// November 2026: Android found the refusal said only on the old Home and Agents once its app opened on the chat.
struct NotYourNodeCard: View {
    let trouble: NodeError
    let retry: () -> Void
    /// Asks to forget this device (nil: not offered here; Settings has it).
    let forget: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s3) {
            TroubleRow(trouble: trouble).font(.callout)
            HStack(spacing: Space.s2) {
                NeedButton(title: "Try again", prominent: true, action: retry)
                    .accessibilityIdentifier("chat.refused.retry")
                if let forget {
                    NeedButton(title: "Forget this device…", action: forget)
                        .accessibilityIdentifier("chat.refused.forget")
                }
            }
        }
        .padding(.horizontal, Metrics.margin)
        .padding(.vertical, Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.refused")
    }
}

/// While you were away (PLAN #37): what happened since this device last showed you, each line led by its state's dot
/// (the ink, grey, or red for what went wrong), between hairlines, and a press to say it's read.
struct AwayCard: View {
    let away: AwayView
    let read: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            Divider()
            HStack(alignment: .firstTextBaseline) {
                SectionHead("While you were away")
                Text(Date(timeIntervalSince1970: away.since / 1000), style: .relative).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(away.lines, id: \.self) { line in
                HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                    Circle().fill(Self.tint(line.tone)).frame(width: 8, height: 8)
                    Text(line.text).font(.subheadline)
                }
            }
            HStack {
                Spacer()
                Button("Got it", action: read).font(.subheadline.weight(.semibold)).frame(minHeight: Metrics.touch)
            }
            Divider()
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("While you were away")
    }

    private static func tint(_ tone: String) -> Color {
        switch tone {
        case "ok": .done
        case "warn": .needs
        case "danger": .failed
        default: .secondary
        }
    }
}

/// One message: yours on the right in the ink, its on the left beside its drawing, with what it did above it. The same turn
/// with the same things to do is the same row: what is done is done to the chat as it is then.
struct MessageRow: View, @MainActor Equatable {
    static func == (a: MessageRow, b: MessageRow) -> Bool {
        a.turn == b.turn && (a.client == nil) == (b.client == nil) && (a.reply == nil) == (b.reply == nil) && (a.edit == nil) == (b.edit == nil)
            && (a.askAgain == nil) == (b.askAgain == nil) && (a.retry == nil) == (b.retry == nil)
    }


    let turn: ChatThread.Turn
    /// Where a picture you attached is read from, to show it (nil: shown only once it is known here).
    var client: NodeClient? = nil
    /// What holding it offers beyond copying and sharing (MessageMenu): quoting it, editing yours, asking its again.
    var reply: ((String) -> Void)? = nil
    var edit: ((String) -> Void)? = nil
    var askAgain: (() -> Void)? = nil
    /// Sends your message again as it went: its answer was lost, and it may have gone through (nil: it wasn't).
    var retry: (() -> Void)? = nil
    /// Its tools' steps, opened from their one line.
    @State private var stepsOpen = false

    var body: some View {
        switch turn.role {
        case .user where turn.look != nil:
            // A look of its come back: its own note, never shown as yours.
            Label(UnderwayWords.looked(turn.look!), systemImage: "clock")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .accessibilityLabel(UnderwayWords.looked(turn.look!))
        case .user:
            VStack(alignment: .trailing, spacing: Space.s2) {
                // What it carried, above its words (a message may be files alone).
                if let refs = turn.attachments, !refs.isEmpty { AttachedView(refs: refs, client: client) }
                if !turn.content.isEmpty {
                    HStack {
                        Spacer(minLength: Metrics.yoursInset)
                        Text(turn.content)
                            .foregroundStyle(Color.onAccent)
                            .padding(Metrics.bubblePadding)
                            .background(Color.ink, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                            .messageMenu(turn.content, reply: reply, edit: edit)
                    }
                }
            }
        case .assistant:
            // Its answer in a quiet bubble, as a chat app's (who answers, the bar's pill says): what its tools did one muted
            // line over it, opened with a tap.
            HStack(alignment: .top, spacing: Space.s2) {
                VStack(alignment: .leading, spacing: Space.s2) {
                    let tools = turn.steps.filter { $0.tool != nil }
                    if !tools.isEmpty {
                        Button { stepsOpen.toggle() } label: {
                            Label(ChatWords.toolSteps(tools.count), systemImage: stepsOpen ? "chevron.down" : "chevron.right")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("answer.steps")
                        if stepsOpen {
                            ForEach(Array(tools.enumerated()), id: \.offset) { _, step in StepLine(step: step) }
                        }
                    }
                    if !turn.content.isEmpty {
                        MarkdownView(turn.content, kept: turn.status != .streaming)
                            .padding(Metrics.bubblePadding)
                            .background(.fill.tertiary, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                            .messageMenu(turn.content, reply: reply, askAgain: turn.status == .streaming ? nil : askAgain)
                            .accessibilityIdentifier("primary-answer")
                    }
                    footer
                }
                Spacer(minLength: Space.s6)
            }
        }
    }

    @ViewBuilder private var footer: some View {
        switch turn.status {
        case .streaming:
            HStack(spacing: Space.s2) {
                LiveDot(color: .secondary)
                Text(turn.steps.last?.text ?? "Starting")
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        case .error:
            if let retry {
                // (Not a failure: nobody knows. Its own words say what is known, and what Retry does.)
                VStack(alignment: .leading, spacing: 0) {
                    Label(turn.error ?? "It may have gone through.", systemImage: "questionmark.circle").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    Button("Retry", action: retry).font(.caption.weight(.semibold)).buttonStyle(.borderless).frame(minWidth: Metrics.touch, minHeight: Metrics.touch, alignment: .leading)
                        .accessibilityIdentifier("answer.retry")
                }
            } else {
                HStack(spacing: Space.s2) {
                    Label("Couldn't answer: \(turn.error ?? "no reason given")", systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Color.danger)
                    if let askAgain { Button("Ask Again", action: askAgain).font(.caption.weight(.semibold)).buttonStyle(.borderless) }
                }
            }
        case .stopped:
            Label(turn.steps.last { $0.state == .warn && $0.tool == nil }?.text ?? "Stopped", systemImage: "stop.circle").font(.caption).foregroundStyle(.secondary)
        case .steered:
            Label("Your message reached it here", systemImage: "arrow.turn.down.right").font(.caption).foregroundStyle(.secondary)
        case .done:
            EmptyView()
        }
    }
}

/// The message box (ComposerBox): on the keyboard, growing to eight lines; Send, and while it answers Stop, until there
/// are words to send: then one Send that does what Return does (Settings → Chat: steer unless you chose queue), the
/// other way a long press on it.
struct Composer: View {
    @Bindable var chat: ChatModel
    let client: NodeClient
    var composing: FocusState<Bool>.Binding
    /// Told once a message has gone (the iPhone's home shows the chat it began).
    var sent: (() -> Void)? = nil
    /// What the empty box says.
    var prompt = "Ask your agent…"
    /// A side question typed into the box ("/btw …"): asked apart, never sent as a message (nil: not offered here).
    var askAside: ((String) -> Void)? = nil
    /// What Return does while it works, on this device (Settings → Chat; steer unless you chose otherwise).
    @AppStorage("chat.enter") private var enter = ComposerWords.Enter.steer.rawValue
    @Environment(\.dynamicTypeSize) private var typeSize

    private var choice: ComposerWords.Enter { ComposerWords.Enter(rawValue: enter) ?? .steer }
    /// While it works, a message can go: words, and no files (they go with a message it answers from its start).
    private var ready: Bool { !chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && chat.outbox.carried.isEmpty && !chat.outbox.going }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            OutboxLines(outbox: chat.outbox)
            field
        }
        .padding(.horizontal, Metrics.margin)
        .padding(.vertical, Space.s2)
        .readingWidth()
        .takingFiles(chat.outbox, client: client, composing: composing)
    }

    private var field: some View {
        ComposerBox(composing: composing) {
            // Made anew with each message sent: clearing a focused multi-line field can leave what was sent on screen, or
            // let the keyboard put back what it still held (a word it was correcting, a dictation finishing). A new one is
            // empty, and nothing late reaches it. While it works it stays open: what you write steers it or is queued
            // (the PWA's words for it).
            TextField(chat.answering ? ComposerWords.placeholder(canQueue: chat.canQueue) : prompt, text: $chat.typed, axis: .vertical)
                .plainField()
                .id(chat.sent)
                .lineLimit(1...8)
                .focused(composing)
                .sendsOnReturn(modified: { send(modifier: $0) })
                .accessibilityIdentifier("composer")
        } leading: {
            AttachButton(outbox: chat.outbox, client: client)
        } trailing: {
            if chat.answering && !ready {
                ComposerStop(label: "Stop \(Primary.name) answering") { chat.stop(with: client) }
                    .accessibilityIdentifier("composer.stop")
            } else if chat.answering {
                // One Send while it works: Return's way (steer, unless Settings → Chat says queue); the other on a long press.
                let other: ComposerWords.Action = choice == .queue && chat.canQueue ? .steer : .queue
                ComposerSend(ready: ready, label: choice == .queue && chat.canQueue ? "Queue" : "Steer") { send() }
                    .contextMenu {
                        if other == .steer || chat.canQueue {
                            Button(other == .queue ? "Queue it: send when it's done" : "Steer: tell it now", systemImage: other == .queue ? "text.badge.plus" : "arrow.turn.down.right") { send(how: other) }
                                .accessibilityIdentifier(other == .queue ? "composer.queue" : "composer.steer")
                        }
                    }
                    .accessibilityHint(chat.canQueue ? "Touch and hold to \(other == .queue ? "queue it instead" : "steer with it instead")" : "")
            } else {
                ComposerSend(ready: chat.sendable, label: "Send") { send() }
            }
        }
    }

    /// What's in the box, by its button or Return: a side question typed into it is asked apart; while it works the
    /// words steer it or are queued (`how`: a button's own; otherwise Return's, `modifier` for the other); otherwise
    /// they are sent, with files that are up.
    private func send(modifier: Bool = false, how: ComposerWords.Action? = nil) {
        if let askAside, let question = ComposerWords.aside(chat.draft) {
            chat.typed = ""
            askAside(question)
            return
        }
        if chat.answering {
            chat.deliver(how, modifier: modifier, enter: choice, with: client)
            return
        }
        guard chat.sendable else { return }
        let typing = composing.wrappedValue
        chat.send(with: client)
        // Shown elsewhere now (over the iPhone's home): the keyboard goes with this box.
        if let sent {
            composing.wrappedValue = false
            sent()
            return
        }
        // The new box takes the keyboard where the old one had it, so it stays up for the next message.
        if typing { Task { @MainActor in composing.wrappedValue = true } }
    }
}

/// A tool's step in its answer, as a work log: what it used, the command it ran (when it ran one), and the first lines of
/// what came back.
private struct StepLine: View {
    let step: ChatThread.Step

    var body: some View {
        let (command, answer) = WorkLog.parts(step.detail)
        VStack(alignment: .leading, spacing: Space.line) {
            Label {
                HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                    Text(step.text)
                    if let command {
                        Text(command).font(.caption.monospaced()).foregroundStyle(.primary).lineLimit(1).truncationMode(.tail).textSelection(.enabled)
                    }
                }
            } icon: {
                Image(systemName: step.state == .active ? "gearshape" : step.state == .done ? "checkmark.circle" : "exclamationmark.circle")
            }
            if command != nil, let answer {
                Text(answer)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
                    .lineLimit(2)
                    .padding(.leading, Space.s4 + Space.s1)
            }
        }
        .font(.caption)
        // Red only for a step that failed; a warning is said in the ink.
        .foregroundStyle(step.state == .error ? AnyShapeStyle(Color.danger) : step.state == .warn ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
    }
}


/// A chat's words said in more than one place.
enum ChatWords {
    /// What an answer's tools did, in its one muted line over the answer: "1 step", "3 steps".
    static func toolSteps(_ count: Int) -> String { count == 1 ? "1 step" : "\(count) steps" }
}
