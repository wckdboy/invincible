import Foundation
import Observation

/**
 * Your conversation with one agent, as the agent's page shows it: its own room on the node (made the first time you
 * open it), what was said there, and the work it was given. You say something and it replies when its turn comes; you
 * give it a task and it works in its own workspace until its gates and an independent review say whether it is done.
 */
@MainActor @Observable final class AgentRoom {
    /// The agent whose own conversation this is; empty for a room of several.
    let agent: String
    /// A room of several, by its id: it is never made here, only read.
    private let fixed: String?
    /// The room as the node last answered.
    private(set) var view: TeamRoomView?
    /// Why the room couldn't be read.
    private(set) var problem: String?
    /// Why a word of yours, or a task given again, didn't go, or that it may have (`unknown`: its answer was lost): said until
    /// you change it or send it again, whatever is read meanwhile.
    private(set) var unsent: (words: String, unknown: Bool)?
    private(set) var sending = false
    /// A word or a task sent again that had been done already ("Already done at 14:02").
    private(set) var repeated: String?
    var draft = ""
    /// What you type in its box: edited, what is sent next is another message (Once).
    var typed: String {
        get { draft }
        set {
            guard newValue != draft else { return }
            draft = newValue
            (repeated, unsent) = (nil, nil)
            place.edited()
        }
    }
    /// The task this conversation is the thread of (nil: a room's or an agent's own page).
    private let task: String?
    /// What goes from its box and may have to go again: the task's thread's, or the room's.
    private var place: Once { task.map { Self.steers($0) } ?? Once.at("message \(view?.id ?? fixed ?? agent)") }
    /// What goes from a task's box.
    nonisolated static func steers(_ task: String) -> Once { Once.at("task \(task)") }
    /// The tasks given here: its form's, whose words edited are another task.
    let giving = Once()
    private let again = Once()
    /// Files waiting to go with your next message.
    let outbox = Outbox()
    /// There is something to send (words, or a file that is up), no file is still going up, and nothing is on its way.
    var sendable: Bool { (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !outbox.carried.isEmpty) && !outbox.going && !sending && view != nil }

    init(agent: String) {
        self.agent = agent
        fixed = nil
        task = nil
    }

    /// A room of several agents, as the agents lists it.
    init(room: String, task: String? = nil) {
        agent = ""
        fixed = room
        self.task = task
    }

    /// One sent from here whose answer was lost, with these very words: it goes where it went first, as the same change,
    /// whatever it would be now (a steer that landed, sent as a message once its task had ended, was said twice).
    func wentAs(_ words: String) -> ComposerWords.Action? {
        outbox.carried.isEmpty ? place.lostWith(words).map { $0.path == Self.steerPath ? .steer : .queue } : nil
    }

    static let steerPath = "/api/team/steer"

    /// Its replies on their way: the agent is writing (in its own conversation, the agent's alone: the primary's answer, when
    /// you named it there, isn't the agent's).
    var writing: Bool {
        guard let deliveries = view?.deliveries else { return false }
        return deliveries.contains { delivery in (delivery.status == "queued" || delivery.status == "running") && (agent.isEmpty || delivery.agent == agent) }
    }

    /// A message quoted at the start of your next one, with who said it.
    func quote(_ text: String, by speaker: String) {
        typed = Quote.of(text, by: speaker) + draft
    }

    /// The room on the node: the one the agents knows, or the agent's own, made now if it has none yet.
    func load(room known: String?, with client: NodeClient) async {
        do {
            var id = known ?? view?.id ?? fixed
            if id == nil, !agent.isEmpty {
                struct Direct: Encodable { let id: String }
                struct Made: Decodable { struct Room: Decodable { let id: String }; let room: Room }
                id = try await client.post("/api/team/direct", Direct(id: agent), as: Made.self).room.id
            }
            struct Get: Encodable { let id: String }
            view = try await client.post("/api/team/room", Get(id: id ?? ""), as: TeamRoomView.self)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    /// What's in the box, said in the room with the files that are up; the agent replies when its turn comes.
    func send(with client: NodeClient) async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = outbox.carried
        guard let room = view?.id, sendable else { return }
        sending = true
        defer { sending = false }
        struct Post: Encodable { let room: String; let text: String; let attachments: [AttachmentRef]? }
        let one = place
        let again = files.isEmpty ? one.lostWith(text) : nil
        do {
            let body = try again?.body ?? NodeClient.object(Post(room: room, text: text, attachments: files.isEmpty ? nil : files))
            repeated = try await client.once(one, again?.path ?? "/api/team/messages", body, as: JSONValue.self).repeated
            unsent = nil
            if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
            outbox.sent()
            await load(room: room, with: client)
        } catch {
            failed(error)
        }
    }

    /// A task for this agent (in a room of several, for `assignee`): what it should do, and the commands that prove it done.
    /// A task given here; its id, as the node made it (nil: the node didn't say).
    @discardableResult
    func give(title: String, goal: String, gates: [String], dependsOn: [String] = [], assignee: String? = nil, budgetUsd: Double? = nil, with client: NodeClient) async throws -> String? {
        guard let room = view?.id else { throw NodeError(status: 0, message: "The conversation isn't open yet.") }
        struct Task: Encodable { let room: String; let assignee: String; let title: String; let goal: String; let dependsOn: [String]; let gates: [String]; let budgetUsd: Double? }
        struct Made: Decodable { struct Task: Decodable { let id: String }; let task: Task? }
        let (made, repeated) = try await client.once(giving, "/api/team/tasks", Task(room: room, assignee: assignee ?? agent, title: title, goal: goal, dependsOn: dependsOn, gates: gates, budgetUsd: budgetUsd), as: Made.self)
        self.repeated = repeated
        await load(room: room, with: client)
        return made.task?.id
    }

    /// Stop work in hand, or resume work that ended unverified.
    func control(_ task: TeamTask, _ action: String, with client: NodeClient) async {
        struct Control: Encodable { let task: String; let action: String }
        do {
            _ = try await client.post("/api/team/control", Control(task: task.id, action: action), as: JSONValue.self)
            await load(room: view?.id, with: client)
        } catch {
            problem = error.localizedDescription
        }
    }

    /// Why a change didn't go, or that it may have.
    private func failed(_ error: any Error) {
        unsent = (error.localizedDescription, (error as? NodeError)?.unknown == true)
    }

    /// The same task, given again as a new one: what was asked, of whom and where, and which it gives again (your
    /// stepping in, counted on the new one), with what came of it last time (TaskCard.againGoal).
    func giveAgain(_ task: TeamTask, from step: Int? = nil, with client: NodeClient) async {
        do {
            // (One in sensitive mode is again, on the same models. `from`: a step of it, its workspace as it stood then.)
            struct From: Encodable { let task: String; let step: Int }
            struct Again: Encodable { let room: String; let assignee: String; let title: String; let goal: String; let dependsOn: [String]; let gates: [String]; let models: [String]?; let from: From?; let again: String }
            repeated = try await client.once(again, "/api/team/tasks", Again(room: task.room, assignee: task.assignee, title: task.title.trimmingCharacters(in: .whitespaces), goal: TaskCard.againGoal(task), dependsOn: task.dependsOn, gates: task.gates ?? [], models: task.models?.isEmpty == false ? task.models : nil, from: step.map { From(task: task.id, step: $0) }, again: task.id), as: JSONValue.self).repeated
            unsent = nil
            await load(room: view?.id, with: client)
        } catch {
            failed(error)
        }
    }

    /// Its verified work as a pull request, on your word, under the title you gave it: what came of it, as the node says
    /// it (Ship.outcome), or why it was refused ("Not opened: …", and Ship it offered again); nil where it was under way
    /// or sent already from this device (ShipHold), which never sends it twice.
    func ship(_ task: TeamTask, title: String, with client: NodeClient) async -> Ship.Outcome? {
        struct Asked: Encodable { let task: String; let title: String }
        let hold = ShipHold.shared
        guard hold.offered(task.id) else { return nil }
        hold.underWay(task.id)
        do {
            let answer = try await client.post("/api/team/ship", Asked(task: task.id, title: title.trimmingCharacters(in: .whitespacesAndNewlines)), as: Ship.Answer.self)
            hold.answered(task.id, sent: true)
            await load(room: view?.id, with: client)
            return Ship.outcome(answer)
        } catch {
            hold.answered(task.id, sent: false)
            return Ship.Outcome(shipped: nil, said: Ship.refused(error.localizedDescription))
        }
    }

    /// The commands that prove it done, one a line: at most 16, each at most 1,000 characters (lib/give.ts).
    nonisolated static func gates(from text: String) -> Result<[String], NodeError> {
        let gates = text.split(separator: "\n", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if gates.count > 16 { return .failure(NodeError(status: 0, message: "At most 16 commands: this has \(gates.count).")) }
        if let long = gates.firstIndex(where: { $0.utf16.count > 1000 }) { return .failure(NodeError(status: 0, message: "A command can be at most 1,000 characters: line \(long + 1) is longer.")) }
        return .success(gates)
    }

    /// A task's budget as typed: US dollars above 0 and at most 100 ("0.50", "$2", "1,5"), or nil when nothing is typed
    /// (the PWA's `budgetFrom`).
    nonisolated static func budget(from text: String) -> Result<Double?, NodeError> {
        var typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if typed.hasPrefix("$") { typed = String(typed.dropFirst()).trimmingCharacters(in: .whitespaces) }
        if let comma = typed.firstIndex(of: ",") { typed.replaceSubrange(comma...comma, with: ".") }
        if typed.isEmpty { return .success(nil) }
        let parts = typed.split(separator: ".", omittingEmptySubsequences: false)
        let digits = parts.count <= 2 && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } }
        guard digits, let usd = Double(typed) else { return .failure(NodeError(status: 0, message: "A budget is an amount in US dollars, like 0.50.")) }
        guard usd > 0, usd <= 100 else { return .failure(NodeError(status: 0, message: "A budget is more than $0 and at most $100.")) }
        return .success(usd)
    }
}
