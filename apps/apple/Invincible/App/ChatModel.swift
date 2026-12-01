import Foundation
import Observation
import Synchronization

/// What `POST /api/chat` takes, as far as this app asks: a role, and either a new kept chat or the one it continues.
struct ChatRequest: Encodable, Sendable {
    struct Message: Encodable, Sendable {
        let role: String
        let content: String
        /// Your files with it, kept on the node first (an absent field when there are none).
        var attachments: [AttachmentRef]?
    }
    let role: String
    /// A model of your choosing for this answer (the Build view's), instead of the role's first.
    var model: String?
    /// A new conversation's project (the Build view's thread): its instructions, and its checkout of it, go with every answer.
    var project: String?
    /// A new conversation, kept in your history from its first message.
    var save: Bool?
    /// The kept conversation this message continues: the node holds what was said, so only the message goes.
    var conversation: String?
    let messages: [Message]
    /// Its latest answer asked again: the node replaces the question before it, and the answer, with this exchange.
    var retry: Bool?
}

/**
 * Your conversation with the primary, as this app shows it. A chat is kept on the node: opening one shows what it holds,
 * and when it is still answering in it, the app attaches to its turn, which the node replays from its start and then
 * streams live. A message starts (or continues) a turn the node owns; its answer streams into its bubble as it comes,
 * with what it's at as its steps (`ChatThread`, the PWA's lib/turns.ts). Leaving a chat ends the watching, never the
 * turn; Stop asks the node to stop it.
 */
@MainActor @Observable final class ChatModel {
    /// The role its answers come from (the PWA's default), until a kept chat says its own.
    private(set) var role = "planner"
    private(set) var thread = ChatThread()
    /// The kept chat on screen (nil: a new one, until the node keeps it).
    private(set) var conversation: String?
    /// A new chat's project, when it is a Build thread: sent with its first message, after which the node keeps it.
    var project: String?
    /// A model of your choosing for what you send (nil: the role's own, first to last).
    var model: String?
    private(set) var title: String?
    /// The turn under way, by its id on the node.
    private(set) var turn: String?
    /// A chat is being read from the node.
    private(set) var loading = false
    /// Why the chat couldn't be read.
    private(set) var problem: String?
    var draft = ""
    /// What you type in the box: edited, what is sent next is another message (Once).
    var typed: String {
        get { draft }
        set {
            guard newValue != draft else { return }
            draft = newValue
            place.edited()
        }
    }
    /// What goes from this chat's box while it works and may have to go again: the chat's, or the one not kept yet's.
    private var place: Once { Once.at("chat \(conversation ?? "unkept")") }
    /// Your message as it was sent, for as long as it may have to go again as it was.
    private struct Asked {
        let one: Once
        let body: [String: JSONValue]
        /// Its answer's row in the thread.
        let answer: Int?
        /// A word of its answer has come: it was taken.
        var taken = false
    }
    private var asked: Asked?
    /// The answer that was lost before a word of it came: its message may have gone through, and Retry sends it as it went.
    private(set) var lostAnswer: Int?
    /// Files waiting to go with your next message.
    let outbox = Outbox()
    /// How many messages this chat screen has sent: the message box is made anew with each one (see `Composer`).
    private(set) var sent = 0
    private var live: Task<Void, Never>?
    /// The watch whose events the chat on screen takes.
    private var watching: UUID?
    /// The primary's latest chat has been looked for since the app opened (its row opens it).
    private var opened = false
    /// Something it answered in the chat on screen hasn't been read yet, on any device.
    private var unread = false
    /// The chat's view is shown (ChatView says so as it comes and goes): only then is what's in it read.
    var onScreen = false
    /// Told the id of the chat on screen when it is read, so what showed its answers there as new stops at once.
    var read: ((String) -> Void)?
    /// What you queued behind this chat, kept on the node, and why it's held when it is (core's QueueHold).
    private(set) var queue: [QueuedMessage] = []
    private(set) var held: String?
    /// Messages sent to steer it that haven't reached it yet (it's mid-tool, or mid-thought).
    private(set) var steering: [String] = []
    /// Every task this chat gave and when, as the node last said (with the chat, then as what is under way is read): each
    /// is drawn in one card under the answer that gave it (TasksGiven).
    private(set) var given: [GivenTask] = []

    /// Each answer's tasks, by its turn's id: the card under it.
    var givenByTurn: [Int: [String]] {
        guard !given.isEmpty else { return [:] }
        let turns = thread.turns.compactMap { turn in turn.startedAt.map { TasksGiven.Turn(id: turn.id, assistant: turn.role == .assistant, startedAt: $0, endedAt: turn.endedAt) } }
        return Dictionary(TasksGiven.toTurns(turns, given: given).map { ($0.turn, $0.tasks) }) { first, _ in first }
    }

    /// The tasks the chat's cards show, which the strip at its foot doesn't repeat (UnderwayWords.strip).
    var carded: Set<String> { Set(givenByTurn.values.joined()) }

    /// What the under-way answer said this chat gave, for the chat it asked about (a node before it says nothing).
    func took(given list: [GivenTask]?, for id: String) {
        guard let list, conversation == id, list != given else { return }
        given = list
    }
    /// What became of something sent while it worked, said once above the message box: a message that didn't reach it,
    /// or why one wasn't taken.
    var notice: (title: String, detail: String)?
    /// A message can be queued behind this chat: the node keeps it (a new chat, once its first answer is kept).
    var canQueue: Bool { conversation != nil }

    var answering: Bool { live != nil }
    /// There is something to send (words, or a file that is up), and no file is still going up.
    var sendable: Bool { (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !outbox.carried.isEmpty) && !outbox.going }

    /// What its answer is at: its last step (nil when it has only just started).
    var step: String? { thread.turns.last { $0.role == .assistant }?.steps.last?.text }

    /// Its row opens its latest chat, once; after that the chat on screen stays until you choose another. While its chats
    /// are read it says it is reading, never its welcome: the welcome first and the latest chat over it a moment later moved
    /// everything on the screen the app opens on (an iPhone's, since 27 November 2026). A chat chosen meanwhile (a new one,
    /// a kept one, a message sent) is the one that stays.
    func openLatest(with client: NodeClient) async {
        guard !opened, conversation == nil, thread.isEmpty, live == nil else { return }
        opened = true
        let asked = chosen
        loading = true
        struct Listed: Decodable { let conversations: [ConversationSummary] }
        let latest = try? await Chats.mostRecent(client.get("/api/conversations", as: Listed.self).conversations)
        guard chosen == asked else { return }
        guard let latest, thread.isEmpty, live == nil else {
            loading = false
            return
        }
        await open(latest.id, with: client)
    }

    /// Each chat chosen (a new one, a kept one): the latest, read as the chat first opens, is shown only if none was since.
    private var chosen = 0

    /// A kept chat, as the node holds it; if it is answering in it, its turn is watched from where it stands.
    func open(_ id: String, with client: NodeClient) async {
        leave()
        chosen += 1
        opened = true
        loading = true
        defer { loading = false }
        struct Get: Encodable { let id: String }
        struct Got: Decodable { let conversation: ConversationDetail }
        do {
            let detail = try await client.post("/api/conversations/get", Get(id: id), as: Got.self).conversation
            (conversation, title, role, problem, turn, lostAnswer) = (detail.id, detail.title, detail.role, nil, nil, nil)
            thread = ChatThread(kept: detail.messages, role: detail.role)
            (queue, held, steering, given) = (detail.queue ?? [], detail.held, [], detail.given ?? [])
            unread = detail.unread == true
            markRead(with: client)
            // (A turn this device may not watch is refused if asked for: the chat shows as the node keeps it.)
            if let running = detail.turn, running.watchable != false { attach(running.id, with: client) }
        } catch {
            problem = error.localizedDescription
        }
    }

    func send(with client: NodeClient) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = outbox.carried
        guard live == nil, sendable else { return }
        // (Steered or queued with these very words as it worked, and its answer lost: it goes where it went.)
        if files.isEmpty, place.lostWith(text) != nil { return deliver(enter: .steer, with: client) }
        draft = ""
        // Sent with the message: the box is clear of them (one not taken stays, to remove).
        outbox.sent()
        sent += 1
        thread.begin(question: text, role: role, attachments: files)
        let request = ChatRequest(role: role, model: model, project: conversation == nil ? project : nil, save: conversation == nil ? true : nil, conversation: conversation, messages: [.init(role: "user", content: text, attachments: files.isEmpty ? nil : files)])
        ask(request, one: Once(), with: client)
    }

    /// A message sent, with a key of its own (Once): its answer lost before a word of it came, Retry sends it as it went.
    private func ask(_ request: ChatRequest, one: Once, with client: NodeClient) {
        do {
            ask(try NodeClient.object(request), one: one, with: client)
        } catch {
            thread.fail(error.localizedDescription)
        }
    }

    private func ask(_ body: [String: JSONValue], one: Once, with client: NodeClient) {
        lostAnswer = nil
        asked = Asked(one: one, body: body, answer: thread.turns.last?.id)
        watch(client, mine: true) { client.chat(one, body, alive: $0) }
    }

    /// Your latest message was lost before a word of its answer came: it may have gone through.
    var canRetry: Bool { live == nil && asked != nil && lostAnswer != nil && thread.turns.last?.id == lostAnswer }

    /// Retry: your message goes as it went, as the same message, whose turn is watched where it began one. Past the five
    /// minutes it is held it is another, asked again in the first one's place.
    func retry(with client: NodeClient) {
        guard canRetry, let was = asked, let at = thread.turns.lastIndex(where: { $0.role == .user }) else { return }
        let question = thread.turns[at]
        thread.cut(at: at)
        sent += 1
        thread.begin(question: question.content, role: role, attachments: question.attachments ?? [])
        if was.one.lostWhere({ _ in true }) != nil { return ask(was.body, one: was.one, with: client) }
        ask(was.body["conversation"] == nil ? was.body : was.body.merging(["retry": .bool(true)]) { _, new in new }, one: Once(), with: client)
    }

    /// Its latest answer may be asked again: it has ended, it isn't answering, and the chat is kept.
    var canAskAgain: Bool { live == nil && lostAnswer == nil && conversation != nil && thread.turns.last?.role == .assistant && thread.turns.last?.status != .streaming }

    /// Its latest answer, asked again: the question before it goes again, and the new answer takes the old one's place
    /// (the node replaces both in the kept chat).
    func askAgain(with client: NodeClient) {
        guard canAskAgain, let at = thread.turns.lastIndex(where: { $0.role == .user }) else { return }
        let question = thread.turns[at]
        thread.cut(at: at)
        sent += 1
        thread.begin(question: question.content, role: role, attachments: question.attachments ?? [])
        let request = ChatRequest(role: role, model: model, conversation: conversation, messages: [.init(role: "user", content: question.content, attachments: question.attachments)], retry: true)
        ask(request, one: Once(), with: client)
    }

    /// A message of yours, back in the box to change and send again.
    func edit(_ text: String) {
        typed = text
    }

    /// A message quoted at the start of your next one.
    func quote(_ text: String) {
        typed = Quote.of(text) + draft
    }

    /// A choice it offered, tapped: sent as your reply, through the message box's own checks.
    func reply(_ text: String, with client: NodeClient) {
        guard live == nil else { return }
        draft = text
        send(with: client)
    }

    /// Asks the node to stop the turn under way; the stream then says it stopped, and ends.
    func stop(with client: NodeClient) {
        guard let turn else { live?.cancel(); return }
        Task {
            struct Stop: Encodable { let turn: String }
            _ = try? await client.post("/api/turns/stop", Stop(turn: turn), as: JSONValue.self)
        }
    }

    /// A new chat. The one before stays kept on the node.
    func startNew() {
        guard live == nil else { return }
        thread = ChatThread()
        (conversation, title, problem, role) = (nil, nil, nil, "planner")
        (queue, held, steering, notice, given, lostAnswer) = ([], nil, [], nil, [], nil)
        opened = true
        chosen += 1
        loading = false
    }

    /// The chat on screen was deleted: what's left is a new one.
    func forget(_ id: String) {
        guard conversation == id else { return }
        leave()
        startNew()
    }

    /// A turn already under way: the node replays it from its start, then streams the rest.
    private func attach(_ id: String, with client: NodeClient) {
        struct Attach: Encodable { let turn: String }
        turn = id
        watch(client) { client.events("/api/turns/attach", Attach(turn: id), alive: $0) }
    }

    /// The node's beat (its live stream's hello says it; an older node's is 15 s): a watch silent for three is dead.
    var beat: Double = 15_000
    /// The watch's silence, counted from the last line it carried (the node's beats too).
    private var silence: Task<Void, Never>?
    /// The node the chat on screen is watched from, to find it again there.
    private var watchedFrom: NodeClient?

    /// `mine`: your message, sent with its key (asked), whose answer this is.
    private func watch(_ client: NodeClient, mine: Bool = false, _ events: (@escaping @Sendable () -> Void) -> AsyncThrowingStream<ChatEvent, any Error>) {
        // Each watch is its own: one that was left (another chat opened) says nothing more to the chat on screen.
        let watch = UUID()
        watching = watch
        watchedFrom = client
        // (Told of every line, some hundred a second while it writes: the watch's silence is seconds, and hears of four.)
        let last = Mutex(ContinuousClock.now)
        let events = events({ [weak self] in
            let now = ContinuousClock.now
            guard last.withLock({ last in
                guard now - last >= .milliseconds(250) else { return false }
                last = now
                return true
            }) else { return }
            Task { @MainActor in self?.heard(watch) }
        })
        silence?.cancel()
        (silence, words) = (nil, "")
        heard(watch)
        live = Task {
            do {
                for try await event in events {
                    guard watching == watch else { return }
                    if mine { asked?.taken = true }
                    switch event {
                    case .turn(let id, let kept, _, _, _):
                        turn = id
                        if let kept { conversation = kept }
                    case .conversation(let id, let named):
                        (conversation, title) = (id, named)
                    case .steer(let text):
                        // A steer of yours reached it: no longer on its way.
                        if let at = steering.firstIndex(of: text) { steering.remove(at: at) }
                    case .undelivered(let texts, let queued):
                        steering = []
                        notice = ComposerWords.undelivered(texts: texts.count, queued: queued)
                        // A chat kept nowhere has nowhere to queue them: the words come back to the box.
                        if !queued { typed = ([draft] + texts).filter { !$0.isEmpty }.joined(separator: "\n\n") }
                    default: break
                    }
                    if case .text(let text) = event { say(text, watch) } else {
                        drawWords()
                        thread.apply(event)
                    }
                }
                guard watching == watch, !Task.isCancelled else { return }
                drawWords()
                thread.end()
            } catch {
                // Leaving the chat ends the watching, never the turn: what it has said so far stays as it stands.
                guard watching == watch, !Task.isCancelled, !(error is CancellationError) else { return }
                // The watching was cut (the app was away, the network dropped), not the turn: coming back finds it again. Your
                // message lost before a word of its answer came may have gone through, and Retry sends it as it went.
                drawWords()
                if mine, let asked, !asked.taken, asked.one.lostWhere({ _ in true }) != nil { lostAnswer = asked.answer }
                thread.fail(error.localizedDescription)
            }
            guard watching == watch else { return }
            (live, turn, watching) = (nil, nil, nil)
            silence?.cancel()
            silence = nil
            steering = []
            // How it ended may have held what's queued, or sent the next of it: the queue as the node holds it now.
            await rereadQueue(with: client)
        }
    }

    /// Its answer's words that have come and aren't drawn yet, and when the last were: at most thirty times a second, each
    /// time all that came meanwhile (a model's words come one by one, faster than a screen is worth drawing for). The first
    /// are drawn at once, and whatever else comes (a tool, its end) after all the words before it.
    private var words = ""
    private var drawnAt: ContinuousClock.Instant?
    private var drawing: Task<Void, Never>?
    static let together = Duration.milliseconds(33)

    private func say(_ text: String, _ watch: UUID) {
        words += text
        let since = drawnAt.map { ContinuousClock.now - $0 } ?? Self.together
        guard since < Self.together else { return drawWords() }
        guard drawing == nil else { return }
        drawing = Task { [weak self] in
            try? await Task.sleep(for: Self.together - since)
            guard !Task.isCancelled, let self else { return }
            self.drawing = nil
            if self.watching == watch { self.drawWords() }
        }
    }

    private func drawWords() {
        drawing?.cancel()
        drawing = nil
        guard !words.isEmpty else { return }
        drawnAt = .now
        thread.apply(.text(words))
        words = ""
    }

    /// The queue behind the chat on screen, as the node holds it now (its next may have begun: attached to then).
    func rereadQueue(with client: NodeClient) async {
        guard let conversation else { return }
        struct Get: Encodable { let id: String }
        struct Got: Decodable { let conversation: ConversationDetail }
        guard let detail = try? await client.post("/api/conversations/get", Get(id: conversation), as: Got.self).conversation, self.conversation == conversation else { return }
        (queue, held) = (detail.queue ?? [], detail.held)
        took(given: detail.given, for: conversation)
        if live == nil, let running = detail.turn, running.watchable != false { attach(running.id, with: client) }
    }

    // MARK: Steer or queue, while it works (the PWA's sendMessage)

    /// What's in the box, while it works: steered into the turn under way (it's told at its next safe point), or queued
    /// on the node behind the chat (sent when it's done). With nothing running it is simply sent. `how`: a button's own
    /// choice; otherwise Return's, by this device's choice and `modifier` for the other (ComposerWords.action).
    func deliver(_ how: ComposerWords.Action? = nil, modifier: Bool = false, enter: ComposerWords.Enter, with client: NodeClient) {
        let busy = live != nil
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        // One sent while it worked whose answer was lost, with these very words, goes where it went first, as the same change,
        // whatever it would be now (a steer that landed, sent as a message once its turn had ended, was a second turn).
        let one = place
        let again = outbox.carried.isEmpty ? one.lostWith(text) : nil
        var action = again.map { $0.path == Self.queuePath ? .queue : .steer } ?? how ?? ComposerWords.action(busy: busy, enter: enter, modifier: modifier, canQueue: canQueue)
        guard again != nil || (busy && action != .send) else { send(with: client); return }
        if again == nil, action == .queue, !canQueue { action = .steer }
        guard !text.isEmpty else { return }
        // Files go with a message it answers from its start: not one handed it as it works, nor one queued.
        guard outbox.carried.isEmpty else { notice = ("Not sent yet", ComposerWords.filesWait); return }
        draft = ""
        sent += 1
        notice = nil
        Task {
            do {
                if action == .queue, let to = again?.body["conversation"]?.string ?? conversation {
                    let (view, repeated) = try await client.once(one, Self.queuePath, again?.body ?? ["conversation": .string(to), "text": .string(text), "role": .string(role)], as: QueueView.self)
                    if conversation == to { (queue, held) = (view.queue, view.held) }
                    // It'd finished meanwhile, so its turn came at once (or has had its turn since it was first sent): watched
                    // from here.
                    if view.started != nil || repeated != nil, live == nil { await rereadQueue(with: client) }
                    if let repeated { notice = (repeated, "") }
                } else {
                    guard let to = again?.body["turn"]?.string ?? turn else { draft = text; notice = ("Not sent yet", ComposerWords.justStarting); return }
                    let (_, repeated) = try await client.once(one, Self.steerPath, again?.body ?? ["turn": .string(to), "text": .string(text)], as: JSONValue.self)
                    if let repeated {
                        // (Taken already, by a turn that may have ended since: the chat says how.)
                        notice = (repeated, "")
                        if live == nil { await resume(with: client) }
                    } else if turn == to {
                        steering.append(text)
                    }
                }
            } catch let error as NodeError where error.status == 409 && action == .steer && !error.unknown {
                // It finished while you typed: it's simply your next message.
                await resume(with: client)
                if live == nil {
                    draft = text
                    send(with: client)
                } else {
                    draft = text
                    notice = ("Not sent", error.message)
                }
            } catch {
                draft = text
                notice = Unknown.titled("Not sent", error)
            }
        }
    }

    private static let queuePath = "/api/conversations/queue"
    private static let steerPath = "/api/turns/steer"

    /// A change to the queue (the PWA's queueActions): the queue as the node holds it after, or why it wasn't made.
    private func changeQueue(_ path: String, _ body: some Encodable & Sendable, with client: NodeClient) async {
        guard conversation != nil else { notice = ("Not changed", ComposerWords.notKept); return }
        do {
            let view = try await client.post(path, body, as: QueueView.self)
            (queue, held) = (view.queue, view.held)
            // Send now and Resume may have started a turn (or steered the one under way).
            if live == nil { await rereadQueue(with: client) }
        } catch {
            notice = ("Not changed", error.localizedDescription)
            await rereadQueue(with: client)
        }
    }

    private struct QueueRef: Encodable, Sendable { let conversation: String; var id: Int? = nil; var text: String? = nil }

    func editQueued(_ id: Int, text: String, with client: NodeClient) async {
        guard let conversation else { return }
        await changeQueue("/api/conversations/queue/edit", QueueRef(conversation: conversation, id: id, text: text), with: client)
    }

    func removeQueued(_ id: Int, with client: NodeClient) async {
        guard let conversation else { return }
        await changeQueue("/api/conversations/queue/remove", QueueRef(conversation: conversation, id: id), with: client)
    }

    /// Everything queued behind this chat, discarded.
    func discardQueue(with client: NodeClient) async {
        guard let conversation else { return }
        await changeQueue("/api/conversations/queue/remove", QueueRef(conversation: conversation), with: client)
    }

    /// One queued message now: it steers the turn under way, or starts as a turn at once.
    func sendQueued(_ id: Int, with client: NodeClient) async {
        guard let conversation else { return }
        await changeQueue("/api/conversations/queue/send", QueueRef(conversation: conversation, id: id), with: client)
    }

    /// A held queue goes on.
    func resumeQueue(with client: NodeClient) async {
        guard let conversation else { return }
        await changeQueue("/api/conversations/queue/resume", QueueRef(conversation: conversation), with: client)
    }

    /// What a side question would be about: this kept chat, or the turn under way in a new one (nil: nothing yet).
    var asideAbout: SideQuestion.About? {
        if let conversation { return .conversation(conversation) }
        return turn.map { .turn($0) }
    }

    /// Something came on the watch (a beat at least): it is alive for three more of the node's beats.
    private func heard(_ watch: UUID) {
        guard watching == watch else { return }
        heardAt = .now
        guard silence == nil else { return }
        silence = Task { [weak self] in
            while !Task.isCancelled, let left = self?.quietLeft(watch) {
                // Dead without a word (a half-open connection): found again where the node holds it.
                guard left > .zero else { return self?.linkLost() ?? () }
                try? await Task.sleep(for: left)
            }
        }
    }

    /// How much longer this watch may be silent before it is dead (nil: it is watched no more).
    private func quietLeft(_ watch: UUID) -> Duration? {
        watching == watch ? .milliseconds(3 * beat) - (ContinuousClock.now - heardAt) : nil
    }

    private var heardAt = ContinuousClock.now

    /// The link to the node went (silent, cut, or the network changed under it): the watch is dropped without a word in
    /// the thread, and the chat on screen is found again as the node holds it, its turn attached to again while it runs
    /// (the node owns the turn: nothing of it was lost). A new chat the node hasn't kept yet has nowhere to be found: its
    /// watch ends as a cut one does.
    func linkLost() {
        guard live != nil, let client = watchedFrom else { return }
        guard conversation != nil else {
            // (Your first message of a new chat, with nowhere to be found again and not a word of its answer: lost, to retry.)
            if let asked, !asked.taken, asked.answer == thread.turns.last?.id {
                leave()
                lose(asked, client)
            }
            return
        }
        Task { await resume(with: client) }
    }

    /// Your message, whose watch was left before a word of its answer came: it may have gone through, and stays to retry.
    private func lose(_ asked: Asked, _ client: NodeClient) {
        lostAnswer = asked.answer
        thread.fail(NodeError(status: 0, message: "\(client.origin.host() ?? "The node") stopped answering.", unreachable: true, unknown: true).ofChange(keyed: client.pin.takesKey(NodeClient.chatPath)).message)
    }

    /// Back in the app, after the watching was cut, or a dead watch dropped: the chat on screen as the node holds it now,
    /// whether or not a watch still seemed live (one half-open would otherwise hold it until it timed out).
    func resume(with client: NodeClient) async {
        guard let conversation, !loading else { return }
        // (Your message with no word of its answer yet: where the node doesn't keep it, it stays, to retry.)
        let waiting = live != nil && asked?.taken == false && asked?.answer == thread.turns.last?.id && thread.turns.count >= 2
        leave()
        if waiting, let asked { lose(asked, client) }
        let shown = thread.turns
        await open(conversation, with: client)
        guard waiting, self.conversation == conversation, live == nil, problem == nil else { return }
        // (Kept as many times as it was said here, it was taken.)
        let question = shown[shown.count - 2]
        func times(_ turns: [ChatThread.Turn]) -> Int { turns.count { $0.role == .user && $0.content == question.content } }
        guard times(thread.turns) < times(shown) else { return }
        thread.keep(Array(shown.suffix(2)))
        stillLost()
    }

    /// The answer that was lost, at the thread's end still (drawn again, it is another row); else it is lost no more.
    private func stillLost() {
        let last = thread.turns.last
        let lost = last?.role == .assistant && last?.status == .error && last?.sid == nil ? last?.id : nil
        asked = lost == nil ? nil : asked.map { Asked(one: $0.one, body: $0.body, answer: lost) }
        lostAnswer = lost
    }

    /// Which writing of the chats the node said last (`chats` on `GET /api/turns`; nil: none yet).
    private var seenChats: String?

    /// What the node said on its latest look (every few seconds while the app is open): when anything kept has changed
    /// (a chat begun, answered or renamed on another device), or it is answering in the chat on screen for another
    /// device, the chat on screen as the node holds it. Never while this device is sending or watching.
    func noticed(chats: String?, turns: [TurnView], with client: NodeClient) async {
        let changed = chats != nil && seenChats != nil && chats != seenChats
        if let chats { seenChats = chats }
        guard let conversation, live == nil, !loading else { return }
        guard changed || turns.contains(where: { $0.conversation == conversation }) else { return }
        struct Get: Encodable { let id: String }
        struct Got: Decodable { let conversation: ConversationDetail }
        guard let detail = try? await client.post("/api/conversations/get", Get(id: conversation), as: Got.self).conversation,
              self.conversation == conversation, live == nil, !loading else { return }
        title = detail.title
        unread = detail.unread == true
        (queue, held) = (detail.queue ?? [], detail.held)
        took(given: detail.given, for: conversation)
        markRead(with: client)
        // Shown again only where the node holds what isn't on screen (a send it never took stays, with why); its turn in it,
        // attached to when this device may watch it (one it may not is refused, so it isn't asked for again and again).
        if let again = Chats.shownAgain(shown: thread.turns, kept: detail.messages, role: detail.role) {
            thread = again
            if lostAnswer != nil { stillLost() }
        }
        if let running = detail.turn, running.watchable != false { attach(running.id, with: client) }
    }

    private func leave() {
        drawWords()
        live?.cancel()
        silence?.cancel()
        (live, watching, silence) = (nil, nil, nil)
    }

    /// The chat on screen, read where it is shown: what it answered in it so far is no longer new, on any device. (An
    /// answer that ends while this device watches it is read already: the node knows it was watched.)
    func markRead(with client: NodeClient) {
        guard onScreen, unread, let conversation else { return }
        unread = false
        read?(conversation)
        Task {
            struct Seen: Encodable { let id: String }
            _ = try? await client.post("/api/conversations/seen", Seen(id: conversation), as: JSONValue.self)
        }
    }
}
